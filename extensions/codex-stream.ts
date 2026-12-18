/**
 * Load a patched `openai-codex-responses` implementation with protocol-3 WebSocket receipt stripping
 * and strictly partitioned per-instance authenticated WebSocket socket caches.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	ensureTranscriptContext,
	isGptPrimaryRoute,
	moveGptInstructionsToInput,
	reshapeConfigurationUpdates,
	wrapStreamForServiceTier,
} from "./codex-effort.ts";
import { attributeCodexError, GATEWAY_BODY_FIELD } from "./codex-error.ts";
import {
	computePatchedModuleCachePath,
	defaultCodexCacheDir,
	EXTRACT_ACCOUNT_ID_PATCH,
	ensurePatchedModuleCache,
	keeperSendsUncompressed,
	patchWebSocketTransport,
	resolveOriginalCodexModulePath,
	SERVICE_TIER_PRICING_PATCH,
} from "./codex-loader.ts";
import type { FastServiceTier } from "./fast.ts";
import type { GatewayAccount } from "./gateway.ts";
import { canonicalDir } from "./readings/cache.ts";
import { withSupportedEfforts, withSupportedLevel } from "./thinking-levels.ts";

export {
	applyServiceTierPayloadHook,
	ensureTranscriptContext,
	reshapeConfigurationUpdates,
	withServiceTier,
	wrapStreamForServiceTier,
} from "./codex-effort.ts";
export {
	computePatchedModuleCachePath,
	defaultCodexCacheDir,
	ensurePatchedModuleCache,
	ensureSecureCacheDir,
	type ResolveOriginalCodexModulePathOptions,
	resolveCodexModuleFromNodeEntry,
	resolveOriginalCodexModulePath,
	rewritePatchedModuleImports,
	wellKnownCodexModuleCandidates,
	writePatchedModuleCache,
} from "./codex-loader.ts";

export const PROVIMUX_CODEX_API = "provimux-codex-responses" as const;

export type ProvimuxCodexStreamSimple = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

export type CloseCodexWebSocketSessions = (sessionId?: string) => void;
export type CloseScopedCodexWebSocketSessions = (instanceId: string, sessionId?: string) => void;

export interface CodexPartitionKeyInput {
	instanceId: string;
	canonicalAgentDir: string;
	wsUrl: string;
	effectiveApiKey: string;
	jwtAccountId: string;
}

export type ProvimuxCodexStreams = {
	streamSimple: ProvimuxCodexStreamSimple;
	stream: ProvimuxCodexStreamSimple;
	rawStreamSimple: ProvimuxCodexStreamSimple;
	rawStream: ProvimuxCodexStreamSimple;
	api: typeof PROVIMUX_CODEX_API;
	instanceId: string;
	closeOpenAICodexWebSocketSessions: CloseCodexWebSocketSessions;
	closeScopedCodexWebSocketSessions: CloseScopedCodexWebSocketSessions;
	getWebSocketDebugStats: (sessionId: string) => Record<string, unknown> | undefined;
	/** A pinned Keeper send leaves over HTTP SSE with its JSON body uncompressed (`keeperSendsUncompressed`). */
	keeperFetchSupported: boolean;
};

export interface ProvimuxCodexStreamOptions {
	resolveServiceTier?: (model: Model<Api>) => FastServiceTier | undefined;
	instanceId?: string;
	agentDir?: string;
	cacheDir?: string;
}

/** Authenticated internal partition key isolating Codex WS sockets/continuations per extension instance. */
export function computeCodexPartitionKey(input: CodexPartitionKeyInput): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([input.canonicalAgentDir, input.wsUrl, input.effectiveApiKey, input.jwtAccountId]))
		.digest("hex")
		.slice(0, 32);
	return `pmx:${input.instanceId}:${digest}`;
}

function resolveCodexWebSocketUrlForKey(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : "https://chatgpt.com/backend-api";
	const normalized = raw.replace(/\/+$/, "");
	const httpUrl = normalized.endsWith("/codex/responses")
		? normalized
		: normalized.endsWith("/codex")
			? `${normalized}/responses`
			: `${normalized}/codex/responses`;
	try {
		const url = new URL(httpUrl);
		if (url.protocol === "https:") url.protocol = "wss:";
		if (url.protocol === "http:") url.protocol = "ws:";
		return url.toString();
	} catch {
		return httpUrl;
	}
}

function extractJwtAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return "";
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
		const claim = payload["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined;
		return typeof claim?.chatgpt_account_id === "string" && claim.chatgpt_account_id.trim()
			? claim.chatgpt_account_id
			: "";
	} catch {
		return "";
	}
}

function patchProtocol3AndSocketIsolation(source: string): string {
	let src = source;

	// 1. Remove process-global cleanup registration and export per-instance scoped helpers.
	const globalCleanupCall = "registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions);";
	if (!src.includes(globalCleanupCall)) {
		throw new Error("openai-codex-responses source no longer registers closeOpenAICodexWebSocketSessions");
	}
	src = src.replace(/^import \{ registerSessionResourceCleanup \} from [^\n]+\n/m, "");
	src = src.replace(
		globalCleanupCall,
		`function matchesScopedCodexKey(key, instanceId, sessionId) {
    if (typeof key !== "string") return false;
    const sep = key.indexOf("\\0");
    if (sep === -1) return false;
    const part = key.slice(0, sep);
    const sid = key.slice(sep + 1);
    if (!part.startsWith(\`pmx:\${instanceId}:\`)) return false;
    return sessionId === undefined ? true : sid === sessionId;
}
export function closeScopedCodexWebSocketSessions(instanceId, sessionId) {
    const closeEntry = (entry) => {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        closeWebSocketSilently(entry.socket, 1000, "debug_close");
    };
    for (const [key, accountEntries] of [...websocketSessionCache.entries()]) {
        if (!matchesScopedCodexKey(key, instanceId, sessionId)) continue;
        for (const entry of accountEntries.values()) closeEntry(entry);
        websocketSessionCache.delete(key);
    }
    for (const key of [...websocketSseFallbackSessions]) {
        if (matchesScopedCodexKey(key, instanceId, sessionId)) websocketSseFallbackSessions.delete(key);
    }
    for (const key of [...websocketDebugStats.keys()]) {
        if (matchesScopedCodexKey(key, instanceId, sessionId)) websocketDebugStats.delete(key);
    }
}
export function getScopedCodexWebSocketDebugStats(instanceId, sessionId) {
    if (!sessionId) return undefined;
    for (const [key, stats] of websocketDebugStats.entries()) {
        if (matchesScopedCodexKey(key, instanceId, sessionId)) return { ...stats };
    }
    return undefined;
}`,
	);

	// 2. Forward the internal partition key, WS attempt hooks, error attribution and Keeper's SSE flag through
	// streamSimple -> stream (Pi's buildBaseOptions keeps only the options it knows).
	const streamSimpleCall = /return stream\(model, context, \{\s*\.\.\.base,\s*reasoningEffort,\s*\}\);/;
	if (!streamSimpleCall.test(src)) {
		throw new Error("openai-codex-responses source no longer has expected streamSimple -> stream call");
	}
	src = src.replace(
		streamSimpleCall,
		`return stream(model, context, {
        ...base,
        reasoningEffort,
        ...(options?.__pmxPartitionKey !== undefined ? { __pmxPartitionKey: options.__pmxPartitionKey } : {}),
        ...(options?.__pmxWsHooks !== undefined ? { __pmxWsHooks: options.__pmxWsHooks } : {}),
        ...(options?.__pmxAttributeError !== undefined ? { __pmxAttributeError: options.__pmxAttributeError } : {}),
        ...(options?.__pmxKeeperSse !== undefined ? { __pmxKeeperSse: options.__pmxKeeperSse } : {}),
    });`,
	);

	// 3. Partition internal WebSocket session/continuation/fallback/debug maps without altering wire headers/body.
	const codexSessionLine = "const codexSessionId = clampOpenAIPromptCacheKey(cacheSessionId);";
	if (!src.includes(codexSessionLine)) {
		throw new Error("openai-codex-responses source no longer defines codexSessionId");
	}
	src = src.replace(
		codexSessionLine,
		`${codexSessionLine}
            const pmxPartKey = typeof options?.__pmxPartitionKey === "string" && options.__pmxPartitionKey ? options.__pmxPartitionKey : "";
            const socketPartitionKey = pmxPartKey || accountId;
            const scopedSessionKey = cacheSessionId ? (pmxPartKey ? \`\${pmxPartKey}\\0\${cacheSessionId}\` : cacheSessionId) : undefined;`,
	);

	const fallbackCheck = "isWebSocketSseFallbackActive(cacheSessionId)";
	const wsCallArgs = ", cacheSessionId, accountId, grammarToolInputProperties, options);";
	if (!src.includes(fallbackCheck) || !src.includes(wsCallArgs)) {
		throw new Error("openai-codex-responses source no longer supports WebSocket session partitioning");
	}
	src = src
		.replaceAll("isWebSocketSseFallbackActive(cacheSessionId)", "isWebSocketSseFallbackActive(scopedSessionKey)")
		.replaceAll("recordWebSocketSseFallback(cacheSessionId)", "recordWebSocketSseFallback(scopedSessionKey)")
		.replaceAll("recordWebSocketFailure(cacheSessionId, error)", "recordWebSocketFailure(scopedSessionKey, error)")
		.replace(wsCallArgs, ", scopedSessionKey, socketPartitionKey, grammarToolInputProperties, options);");

	const wsCatchMarker =
		/catch \(error\) \{\s*const aborted = options\?\.signal\?\.aborted;\s*const connectionLimitBeforeStart =/;
	if (!wsCatchMarker.test(src)) {
		throw new Error("openai-codex-responses source no longer has expected WebSocket catch block");
	}
	src = src.replace(
		wsCatchMarker,
		`catch (error) {
                        options?.__pmxWsHooks?.onAttemptReset?.();
                        const aborted = options?.signal?.aborted;
                        const connectionLimitBeforeStart =`,
	);

	// 4. Strip protocol-3 sideband frames and provimux_request_id in parseWebSocket before native processing.
	const parseWsSig = "async function* parseWebSocket(socket, signal, idleTimeoutMs) {";
	const parseWsCall = "parseWebSocket(socket, options?.signal, idleTimeoutMs)";
	const parseWsType = 'const type = typeof parsed.type === "string" ? parsed.type : "";';
	const parseWsCatch =
		"failed = new CodexProtocolError(`Invalid Codex WebSocket JSON: $" + "{formatThrownValue(cause)}`, {";
	const parseWsOnError = "const onError = (event) => {\n        failed = extractWebSocketError(event);";
	const parseWsOnClose = "if (!failed) {\n            failed = extractWebSocketCloseError(event);";
	const parseWsOnAbort = 'const onAbort = () => {\n        failed = new Error("Request was aborted");';
	const parseWsIdleTimeout = "const error = new Error(`WebSocket idle timeout after $" + "{idleTimeoutMs}ms`);";
	for (const marker of [
		parseWsSig,
		parseWsCall,
		parseWsType,
		parseWsCatch,
		parseWsOnError,
		parseWsOnClose,
		parseWsOnAbort,
		parseWsIdleTimeout,
	]) {
		if (!src.includes(marker)) {
			throw new Error(
				`openai-codex-responses source missing expected parseWebSocket marker: ${marker.slice(0, 60)}`,
			);
		}
	}

	return src
		.replace(parseWsSig, "async function* parseWebSocket(socket, signal, idleTimeoutMs, wsHooks) {")
		.replace(parseWsCall, "parseWebSocket(socket, options?.signal, idleTimeoutMs, options?.__pmxWsHooks)")
		.replace(
			parseWsType,
			`${parseWsType}
                if (type === "provimux.answered_attempt") {
                    wsHooks?.onProvisionalReceipt?.(parsed.data);
                    return;
                }
                if (type === "response.created") {
                    wsHooks?.onWsTurnStart?.({
                        socket,
                        requestId: parsed.provimux_request_id,
                        auth: {
                            kind: parsed.cpa_auth_kind,
                            provider: parsed.cpa_auth_provider,
                            host: parsed.cpa_auth_host,
                        },
                        responseId: parsed.response?.id,
                    });
                    if ("provimux_request_id" in parsed) {
                        delete parsed.provimux_request_id;
                    }
                }
                else if (type === "response.failed" || type === "error" || (type === "response.incomplete" && !(parsed.error == null && parsed.response != null && typeof parsed.response === "object" && parsed.response.error == null && (typeof parsed.response.status !== "string" || parsed.response.status === "" || parsed.response.status === "incomplete") && parsed.response.incomplete_details?.reason === "max_output_tokens"))) {
                    wsHooks?.onAttemptReset?.();
                }`,
		)
		.replace(parseWsCatch, `wsHooks?.onAttemptReset?.();\n                ${parseWsCatch}`)
		.replace(
			parseWsOnError,
			"const onError = (event) => {\n        wsHooks?.onAttemptReset?.();\n        failed = extractWebSocketError(event);",
		)
		.replace(
			parseWsOnClose,
			"wsHooks?.onAttemptReset?.();\n        if (!failed) {\n            failed = extractWebSocketCloseError(event);",
		)
		.replace(
			parseWsOnAbort,
			'const onAbort = () => {\n        wsHooks?.onAttemptReset?.();\n        failed = new Error("Request was aborted");',
		)
		.replace(parseWsIdleTimeout, `wsHooks?.onAttemptReset?.();\n                        ${parseWsIdleTimeout}`);
}

/**
 * Let `__pmxAttributeError` reword the final error message. The HTTP error keeps the text Pi throws, since Pi's own
 * retry loop reads it, and carries the gateway's body beside it. Only wording changes, so a Pi without these lines
 * keeps its own messages instead of losing the Codex transport.
 */
function patchErrorAttribution(source: string): string {
	return source
		.replace(
			"throw new Error(info.friendlyMessage || info.message);",
			`throw Object.assign(new Error(info.friendlyMessage || info.message), { ${GATEWAY_BODY_FIELD}: errorText });`,
		)
		.replace(
			"output.errorMessage = formatProviderError(normalizeProviderError(error));",
			`output.errorMessage = formatProviderError(normalizeProviderError(error));
            if (typeof options?.__pmxAttributeError === "function") {
                output.errorMessage = options.__pmxAttributeError(error, output.errorMessage);
            }`,
		);
}

export function patchCodexSource(source: string, providerIds: string[]): string {
	let src = source;
	if (!/function extractAccountId\(token\) \{/.test(src)) {
		throw new Error("openai-codex-responses source no longer contains extractAccountId(token)");
	}
	src = src.replace(/function extractAccountId\(token\) \{[\s\S]*?\n\}/, EXTRACT_ACCOUNT_ID_PATCH);

	if (!src.includes(`headers.set("chatgpt-account-id", accountId);`)) {
		throw new Error("openai-codex-responses source no longer sets chatgpt-account-id");
	}
	src = src.replace(
		`headers.set("chatgpt-account-id", accountId);`,
		`if (accountId) {\n        headers.set("chatgpt-account-id", accountId);\n    }`,
	);

	const providersMatch = src.match(/const CODEX_TOOL_CALL_PROVIDERS = new Set\(\[([^\]]*)\]\);/);
	if (!providersMatch) {
		throw new Error("openai-codex-responses source no longer defines CODEX_TOOL_CALL_PROVIDERS");
	}
	const extras = providerIds
		.filter((id) => id.trim())
		.map((id) => JSON.stringify(id.trim()))
		.join(", ");
	src = src.replace(
		/const CODEX_TOOL_CALL_PROVIDERS = new Set\(\[([^\]]*)\]\);/,
		`const CODEX_TOOL_CALL_PROVIDERS = new Set([${providersMatch[1]}${extras ? `, ${extras}` : ""}]);`,
	);

	if (!/function applyServiceTierPricing\(usage, serviceTier, model\) \{[\s\S]*?\n\}/.test(src)) {
		throw new Error(
			"openai-codex-responses source no longer defines applyServiceTierPricing(usage, serviceTier, model)",
		);
	}
	src = src.replace(
		/function applyServiceTierPricing\(usage, serviceTier, model\) \{[\s\S]*?\n\}/,
		SERVICE_TIER_PRICING_PATCH,
	);
	src = src.replaceAll(`api: "openai-codex-responses"`, `api: ${JSON.stringify(PROVIMUX_CODEX_API)}`);
	src = patchWebSocketTransport(src);
	src = patchProtocol3AndSocketIsolation(src);
	src = patchErrorAttribution(src);
	return src.replace(/^\/\/# sourceMappingURL=.*$/gm, "");
}

export async function loadProvimuxCodexStreams(
	providerIds: string[] = ["provimux"],
	options: ProvimuxCodexStreamOptions = {},
): Promise<ProvimuxCodexStreams> {
	const { path: originalPath } = resolveOriginalCodexModulePath();
	const source = readFileSync(originalPath, "utf8");
	const patched = patchCodexSource(source, providerIds);
	const cacheDir = options.cacheDir?.trim() || defaultCodexCacheDir(options.agentDir);
	const outPath = computePatchedModuleCachePath(originalPath, patched, cacheDir);
	ensurePatchedModuleCache(outPath, patched, originalPath);

	const mod = (await import(pathToFileURL(outPath).href)) as {
		streamSimple: ProvimuxCodexStreamSimple;
		stream: ProvimuxCodexStreamSimple;
		closeScopedCodexWebSocketSessions: CloseScopedCodexWebSocketSessions;
		getScopedCodexWebSocketDebugStats: (instanceId: string, sessionId: string) => Record<string, unknown> | undefined;
	};
	if (
		typeof mod.streamSimple !== "function" ||
		typeof mod.stream !== "function" ||
		typeof mod.closeScopedCodexWebSocketSessions !== "function"
	) {
		throw new Error(
			"patched openai-codex-responses module missing streamSimple/stream/closeScopedCodexWebSocketSessions exports",
		);
	}

	const instanceId = options.instanceId?.trim() || randomUUID();
	const canonicalAgentDir = options.agentDir ? canonicalDir(options.agentDir) : "";
	const closeOpenAICodexWebSocketSessions: CloseCodexWebSocketSessions = (sessionId) => {
		mod.closeScopedCodexWebSocketSessions(instanceId, sessionId);
	};

	const adaptOptions = (model: Model<Api>, streamOptions?: SimpleStreamOptions): SimpleStreamOptions => {
		const raw = (streamOptions ?? {}) as SimpleStreamOptions & { __pmxPartitionKey?: string };
		const effectiveApiKey = typeof raw.apiKey === "string" ? raw.apiKey : "";
		const partitionKey =
			typeof raw.__pmxPartitionKey === "string" && raw.__pmxPartitionKey
				? raw.__pmxPartitionKey
				: computeCodexPartitionKey({
						instanceId,
						canonicalAgentDir,
						wsUrl: resolveCodexWebSocketUrlForKey(model.baseUrl),
						effectiveApiKey,
						jwtAccountId: extractJwtAccountId(effectiveApiKey),
					});
		return {
			...raw,
			__pmxPartitionKey: partitionKey,
			__pmxAttributeError: attributeCodexError,
			onPayload: async (payload, payloadModel) => {
				const nextPayload = await streamOptions?.onPayload?.(payload, payloadModel);
				const effective = nextPayload === undefined ? payload : nextPayload;
				if (!effective || typeof effective !== "object" || Array.isArray(effective)) return effective;
				const modelMeta = model as unknown as { reasoningDefault?: unknown; route?: readonly GatewayAccount[] };
				const stated = modelMeta.reasoningDefault;
				const reshaped = withSupportedEfforts(
					model,
					reshapeConfigurationUpdates(
						effective as Record<string, unknown>,
						typeof stated === "string" ? stated : undefined,
					),
				);
				const sameModel = reshaped.model === undefined || reshaped.model === model.id;
				return moveGptInstructionsToInput(reshaped, sameModel && isGptPrimaryRoute(modelMeta.route));
			},
		} as SimpleStreamOptions;
	};

	const adaptedStreamSimple: ProvimuxCodexStreamSimple = (model, context, streamOptions) =>
		mod.streamSimple(
			model,
			ensureTranscriptContext(context),
			adaptOptions(model, withSupportedLevel(model, streamOptions)),
		);
	const adaptedStream: ProvimuxCodexStreamSimple = (model, context, streamOptions) =>
		mod.stream(
			model,
			ensureTranscriptContext(context),
			adaptOptions(model, withSupportedLevel(model, streamOptions)),
		);

	return {
		api: PROVIMUX_CODEX_API,
		instanceId,
		streamSimple: wrapStreamForServiceTier(adaptedStreamSimple, options.resolveServiceTier),
		stream: wrapStreamForServiceTier(adaptedStream, options.resolveServiceTier),
		rawStreamSimple: adaptedStreamSimple,
		rawStream: adaptedStream,
		closeOpenAICodexWebSocketSessions,
		closeScopedCodexWebSocketSessions: mod.closeScopedCodexWebSocketSessions,
		getWebSocketDebugStats: (sessionId: string) => mod.getScopedCodexWebSocketDebugStats(instanceId, sessionId),
		keeperFetchSupported: keeperSendsUncompressed(source),
	};
}

/**
 * Load a patched openai-codex-responses implementation for CLIProxyAPI.
 *
 * Differences from stock pi-ai:
 * - extractAccountId never throws; plain API keys are allowed
 * - chatgpt-account-id header is omitted when account id is unavailable
 * - provider id(s) are added to CODEX_TOOL_CALL_PROVIDERS for tool-call id handling
 * - model/message api id uses provimux-codex-responses
 * - a GPT request's base prompt is its first developer input item, also when a hook set `instructions`
 * - configuration_update items are moved to the documented mid-conversation placement
 *
 * The patched module is derived at runtime from the installed
 * @earendil-works/pi-ai openai-codex-responses implementation so we track
 * upstream protocol fixes without vendoring 1200+ lines.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { FastServiceTier } from "./fast.ts";
import { canonicalDir } from "./readings/cache.ts";
import { withSupportedEfforts, withSupportedLevel } from "./thinking-levels.ts";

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
};

export interface ProvimuxCodexStreamOptions {
	resolveServiceTier?: (model: Model<Api>) => FastServiceTier | undefined;
	instanceId?: string;
	agentDir?: string;
}

type PayloadHook = NonNullable<SimpleStreamOptions["onPayload"]>;

function isGptModelId(id: unknown): boolean {
	return typeof id === "string" && id.trim().toLowerCase().startsWith("gpt-");
}

/**
 * Ensure a classic context with top-level systemPrompt/tools is represented as a TranscriptContext.
 * If the context already contains a system message in context.messages, it is returned untouched.
 */
export function ensureTranscriptContext(context: Context | { messages?: unknown[]; [key: string]: unknown }): Context {
	if (!context || !Array.isArray(context.messages)) return context as Context;
	const hasSystemMessage = (context.messages as Array<{ role?: string }>).some((m) => m && m.role === "system");
	if (hasSystemMessage) return context as Context;

	const hasSystemPrompt = typeof context.systemPrompt === "string" && context.systemPrompt.length > 0;
	const hasTools = Array.isArray(context.tools) && context.tools.length > 0;
	if (!hasSystemPrompt && !hasTools) return context as Context;

	return {
		...(context as Record<string, unknown>),
		messages: [
			{
				role: "system",
				content: context.systemPrompt ?? "",
				...(hasTools ? { toolsAdded: context.tools } : {}),
				timestamp: 0,
			},
			...context.messages,
		] as Context["messages"],
	};
}

/**
 * pi builds no `instructions`: the system prompt is its leading developer item. A `gpt-` request whose final body
 * has `instructions` (set by a hook) gets them as that leading developer item instead, and one that starts without a
 * developer message gets the default base prompt there, so the prompt cache keeps being read.
 */
function moveGptInstructionsToInput(body: Record<string, unknown>): Record<string, unknown> {
	if (!isGptModelId(body.model)) return body;

	const { input, instructions, ...rest } = body;
	if (input !== undefined && typeof input !== "string" && !Array.isArray(input)) return body;
	const messages =
		typeof input === "string" ? [{ role: "user", content: [{ type: "input_text", text: input }] }] : (input ?? []);
	const text = typeof instructions === "string" && instructions.trim() ? instructions : "You are a helpful assistant.";

	// A leading developer message is the base prompt already.
	const first = messages[0];
	if (
		instructions === undefined &&
		first?.role === "developer" &&
		(first.type === undefined || first.type === "message") &&
		(typeof first.content === "string" || Array.isArray(first.content))
	) {
		return body;
	}

	return {
		...rest,
		input: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }, ...messages],
	};
}

export function withServiceTier(payload: unknown, tier: FastServiceTier): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return payload;
	}
	return {
		...(payload as Record<string, unknown>),
		service_tier: tier,
	};
}

/** Apply the tier before pi's shared payload hooks so later extensions retain final control. */
export async function applyServiceTierPayloadHook(
	payload: unknown,
	model: Model<Api>,
	tier: FastServiceTier,
	onPayload?: PayloadHook,
): Promise<unknown> {
	const tierPayload = withServiceTier(payload, tier);
	const nextPayload = await onPayload?.(tierPayload, model);
	return nextPayload === undefined ? tierPayload : nextPayload;
}

export function wrapStreamForServiceTier(
	stream: ProvimuxCodexStreamSimple,
	resolveServiceTier?: (model: Model<Api>, options?: SimpleStreamOptions) => FastServiceTier | undefined,
): ProvimuxCodexStreamSimple {
	return (model, context, streamOptions) => {
		const tier = resolveServiceTier?.(model, streamOptions);
		if (!tier) return stream(model, context, streamOptions);
		return stream(model, context, {
			...streamOptions,
			onPayload: (payload, payloadModel) =>
				applyServiceTierPayloadHook(payload, payloadModel, tier, streamOptions?.onPayload),
		});
	};
}

/** Pi's tier multiplier, made a no-op: the registered price is already the tier's published one. */
const SERVICE_TIER_PRICING_PATCH = `function applyServiceTierPricing(usage, serviceTier, model) {
    // pi-provimux: the model's cost is providers.dev's price for the tier sent; nothing is multiplied.
    void usage;
    void serviceTier;
    void model;
}`;

const EXTRACT_ACCOUNT_ID_PATCH = `function extractAccountId(token) {
    // CLIProxyAPI accepts plain API keys as well as ChatGPT JWTs.
    // Never throw: missing account id simply means no chatgpt-account-id header.
    try {
        const parts = token.split(".");
        if (parts.length !== 3)
            return "";
        const payload = JSON.parse(atob(parts[1]));
        const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
        return typeof accountId === "string" && accountId.trim() ? accountId : "";
    }
    catch {
        return "";
    }
}`;

interface WireInputItemLike {
	type?: string;
	role?: string;
	reasoning?: { effort?: unknown };
}

/**
 * Reshape configuration_update placement to the documented mid-conversation
 * semantics (https://developers.openai.com/api/docs/guides/reasoning#change-reasoning-mid-conversation):
 * the effort in force for the first assistant turn becomes the request-level
 * reasoning.effort (which then never changes), and each later effort change
 * is a single configuration_update item placed immediately before the user
 * message it applies to. The shared converter instead emits one update
 * immediately before the assistant turn it governed, plus a trailing one
 * for the current turn; that layout must be mapped per turn: the update
 * before an assistant turn belongs before the user message that prompted
 * it, and a trailing update is pulled back before the last user message.
 * Only effort changes survive, so adjacent duplicates cannot occur.
 *
 * Bodies without any configuration_update item are returned unchanged.
 *
 * The request-level effort is the first turn's. Two shapes of Pi's request are read, told apart by the body itself:
 * - Pi 1.7.0 and later (`effortBaseline: "initial"`) pin the first turn's effort as `reasoning.effort` and send only
 *   later changes as updates, so an answer always comes before the first update. That effort and those updates are
 *   kept as Pi built them; only their placement is moved.
 * - Pi 1.6.0 sends a fixed request-level effort and an update before every answer, the first one included, so the
 *   first update comes before any answer. That update is taken up to the request level. Where it names none, the
 *   request-level effort is the one providers.dev publishes as the model's default (`defaultEffort`, the summary's
 *   `effort` for the model's format, API 1.28.0); where none is published either, Pi's own request is left as Pi
 *   built it: no effort is put in.
 */
export function reshapeConfigurationUpdates<T extends Record<string, unknown>>(body: T, defaultEffort?: string): T {
	const input = (body as { input?: unknown }).input;
	if (!Array.isArray(input)) {
		return body;
	}
	const items = input as WireInputItemLike[];
	const firstUpdate = items.find((item) => item?.type === "configuration_update");
	if (!firstUpdate) {
		return body;
	}
	const firstEffort = typeof firstUpdate.reasoning?.effort === "string" ? firstUpdate.reasoning.effort : undefined;
	const bodyReasoning = (body as { reasoning?: { effort?: unknown } }).reasoning;
	const piEffort = typeof bodyReasoning?.effort === "string" ? bodyReasoning.effort : undefined;

	const ASSISTANT_ITEM_TYPES = new Set([
		"reasoning",
		"message",
		"function_call",
		"custom_tool_call",
		"tool_search_call",
		"web_search_call",
		"programmatic_tool_calling",
	]);
	const isAssistantItem = (item: WireInputItemLike | undefined): boolean => {
		if (!item || item.type === undefined || !ASSISTANT_ITEM_TYPES.has(item.type)) {
			return false;
		}
		// Typed user/developer messages are prompts, not assistant output.
		return item.type !== "message" || item.role === "assistant" || item.role === undefined;
	};
	const isTurnStart = (item: WireInputItemLike | undefined): boolean =>
		item?.role === "user" || item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
	const isPertinent = (item: WireInputItemLike | undefined): boolean => isTurnStart(item) || isAssistantItem(item);
	const effortOf = (update: WireInputItemLike): string | undefined =>
		typeof update.reasoning?.effort === "string" ? update.reasoning.effort : undefined;
	/** Pi 1.7.0's shape: its pinned effort at the request level, and an answer before the first update. */
	const pinnedByPi =
		piEffort !== undefined && items.slice(0, items.indexOf(firstUpdate)).some((item) => isAssistantItem(item));
	/** The request-level effort: Pi's pinned one, else the first turn's, else the published default; undefined: Pi's. */
	const baseline = pinnedByPi ? piEffort : (firstEffort ?? defaultEffort);

	// Gather the turns of a single origin pass: each turn starts at a user
	// message or a block of tool outputs and ends at the next turn start.
	// Tool-continuation turns remember the exact prompt boundary where their
	// update was transmitted (last tool output, trailing metadata included).
	interface TurnSegment {
		startIndex: number;
		update: WireInputItemLike | undefined;
		answered: boolean;
		toolContinuation: boolean;
		lastToolOutputIndex: number;
		promptBoundaryIndex: number;
	}
	const turns: TurnSegment[] = [];
	// Pi 1.6.0's first update is the first turn's effort, taken up to the request level; Pi 1.7.0's is a change.
	let seenFirstUpdate = pinnedByPi;
	let pendingForwardUpdate: WireInputItemLike | undefined;
	let trailingForwardUpdate: WireInputItemLike | undefined;
	let trailingForwardIsTrailing = false;
	const orphanUpdates: Array<{ update: WireInputItemLike; anchorIndex: number }> = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const previousPertinent = [...items.slice(0, index)].reverse().find((entry) => isPertinent(entry));
		if (isTurnStart(item) && !(previousPertinent && isTurnStart(previousPertinent))) {
			turns.push({
				startIndex: index,
				update: pendingForwardUpdate,
				answered: false,
				toolContinuation: item?.role !== "user",
				lastToolOutputIndex: -1,
				promptBoundaryIndex: -1,
			});
			pendingForwardUpdate = undefined;
		}
		const currentTurn = turns[turns.length - 1];
		if (currentTurn) {
			if (isAssistantItem(item)) {
				currentTurn.answered = true;
			} else if (currentTurn.toolContinuation && !currentTurn.answered && item?.type !== "configuration_update") {
				if (isTurnStart(item)) {
					currentTurn.lastToolOutputIndex = index;
				}
				currentTurn.promptBoundaryIndex = index;
			}
		}
		if (item?.type !== "configuration_update") {
			continue;
		}
		if (!seenFirstUpdate) {
			seenFirstUpdate = true;
			continue;
		}
		let nextPertinent: WireInputItemLike | undefined;
		for (let scan = index + 1; scan < items.length; scan++) {
			if (isPertinent(items[scan])) {
				nextPertinent = items[scan];
				break;
			}
		}
		if (nextPertinent && isAssistantItem(nextPertinent)) {
			// Historical update governing the assistant output that follows.
			if (currentTurn) {
				currentTurn.update ??= item;
			} else {
				orphanUpdates.push({ update: item, anchorIndex: index });
			}
		} else {
			// Forward or trailing update; the last one of a run wins.
			pendingForwardUpdate = item;
			trailingForwardUpdate = item;
			trailingForwardIsTrailing = items.slice(index + 1).every((entry) => !isPertinent(entry));
		}
	}

	// Orphan updates (history starting mid-conversation, before any turn)
	// stay at the exact chronological boundary where they were recorded;
	// seed the tracked effort from them in order so later changes compare
	// against the actual wire state.
	let trackedEffort = baseline ?? piEffort;
	const orphanByAnchorIndex = new Map<number, WireInputItemLike>();
	for (const orphan of orphanUpdates) {
		const orphanEffort = effortOf(orphan.update);
		if (orphanEffort !== undefined) {
			trackedEffort = orphanEffort;
		}
		orphanByAnchorIndex.set(orphan.anchorIndex, orphan.update);
	}
	const announcementByIndex = new Map<number, WireInputItemLike>();
	const announcementAfterIndex = new Map<number, WireInputItemLike>();
	let currentEffort = trackedEffort;
	for (const turn of turns) {
		const effort = turn.update ? effortOf(turn.update) : undefined;
		if (effort !== undefined && effort !== currentEffort) {
			if (turn.toolContinuation) {
				// Tool continuations announce right after their full prompt
				// (tool outputs plus any trailing metadata), the same boundary
				// the update occupied when first transmitted.
				const boundaryIndex =
					turn.promptBoundaryIndex !== -1
						? turn.promptBoundaryIndex
						: turn.lastToolOutputIndex !== -1
							? turn.lastToolOutputIndex
							: turn.startIndex;
				announcementAfterIndex.set(boundaryIndex, turn.update!);
			} else {
				announcementByIndex.set(turn.startIndex, turn.update!);
			}
			currentEffort = effort;
		}
	}
	const trailingTarget = [...turns].reverse().find((turn) => !turn.answered);
	let trailingAtEnd = false;
	if (trailingForwardUpdate && trailingForwardIsTrailing) {
		// The last forward update governs the current (unanswered) turn. The
		// converter already attached it to that turn; re-decide it here so its
		// announcement is placed before the turn's user message.
		if (trailingTarget && announcementByIndex.get(trailingTarget.startIndex) === trailingForwardUpdate) {
			announcementByIndex.delete(trailingTarget.startIndex);
			// Announcing it advanced the tracked effort; step back to the
			// effort announced by the preceding turns before comparing.
			let effortBefore = baseline ?? piEffort;
			for (const turn of turns) {
				if (turn === trailingTarget) {
					break;
				}
				const announced = announcementByIndex.get(turn.startIndex);
				const announcedEffort = announced ? effortOf(announced) : undefined;
				if (announcedEffort !== undefined) {
					effortBefore = announcedEffort;
				}
			}
			currentEffort = effortBefore;
		}
		const effort = effortOf(trailingForwardUpdate);
		if (effort === undefined || effort !== currentEffort) {
			if (trailingTarget && items[trailingTarget.startIndex]?.role === "user") {
				announcementByIndex.set(trailingTarget.startIndex, trailingForwardUpdate);
			} else {
				// Tool-loop continuation or no turn to attach to: keep the
				// update in force from the end instead of rewriting history.
				trailingAtEnd = true;
			}
		}
	}

	const reshaped: WireInputItemLike[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		if (item?.type === "configuration_update") {
			const orphan = orphanByAnchorIndex.get(index);
			if (orphan) {
				reshaped.push(orphan);
			}
			continue;
		}
		const announced = announcementByIndex.get(index);
		if (announced) {
			reshaped.push(announced);
		}
		reshaped.push(item);
		const announcedAfter = announcementAfterIndex.get(index);
		if (announcedAfter) {
			reshaped.push(announcedAfter);
		}
	}
	if (trailingAtEnd && trailingForwardUpdate) {
		reshaped.push(trailingForwardUpdate);
	}

	// Pi's pinned effort, or no effort known for the request level: Pi's own request level, as it built it.
	if (pinnedByPi || baseline === undefined) return { ...body, input: reshaped };
	const nextReasoning =
		bodyReasoning && typeof bodyReasoning === "object"
			? { ...bodyReasoning, effort: baseline }
			: { effort: baseline, summary: "auto" };
	return { ...body, input: reshaped, reasoning: nextReasoning };
}

const IMPORT_FROM_SPECIFIER = /from\s+(["'])([^"']+)\1/g;

function stripSourceMappingUrl(source: string): string {
	return source.replace(/^\/\/# sourceMappingURL=.*$/gm, "");
}

const CODEX_MODULE_RELATIVE = join(
	"node_modules",
	"@earendil-works",
	"pi-ai",
	"dist",
	"api",
	"openai-codex-responses.js",
);

const CODEX_DIST_SUBPATH = join("dist", "api", "openai-codex-responses.js");

/**
 * Well-known filesystem locations for openai-codex-responses.js on bundled hosts.
 *
 * @param homeDirectory - User home used as the root for the `.pi` and per-user global package trees
 * @returns Candidate absolute paths in probe order
 */
export function wellKnownCodexModuleCandidates(homeDirectory: string): string[] {
	return [
		join(homeDirectory, ".pi", "agent", "npm", CODEX_MODULE_RELATIVE),
		join(
			homeDirectory,
			".pi",
			"agent",
			"npm",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			CODEX_MODULE_RELATIVE,
		),
		join(homeDirectory, ".bun", "install", "global", CODEX_MODULE_RELATIVE),
		join(
			homeDirectory,
			".bun",
			"install",
			"global",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			CODEX_MODULE_RELATIVE,
		),
		join(homeDirectory, ".npm-global", CODEX_MODULE_RELATIVE),
		join(homeDirectory, ".npm-global", "lib", CODEX_MODULE_RELATIVE),
		join(
			homeDirectory,
			".npm-global",
			"lib",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			CODEX_MODULE_RELATIVE,
		),
		join(homeDirectory, "Library", "pnpm", "global", "5", CODEX_MODULE_RELATIVE),
		join(
			homeDirectory,
			"Library",
			"pnpm",
			"global",
			"5",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			CODEX_MODULE_RELATIVE,
		),
		join(homeDirectory, ".local", "share", "pnpm", "global", "5", CODEX_MODULE_RELATIVE),
		join(
			homeDirectory,
			".local",
			"share",
			"pnpm",
			"global",
			"5",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			CODEX_MODULE_RELATIVE,
		),
		join("/usr", "local", "lib", CODEX_MODULE_RELATIVE),
		join("/usr", "local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", CODEX_MODULE_RELATIVE),
		join("/opt", "homebrew", "lib", CODEX_MODULE_RELATIVE),
		join("/opt", "homebrew", "lib", "node_modules", "@earendil-works", "pi-coding-agent", CODEX_MODULE_RELATIVE),
	];
}

/**
 * Rewrite one module so relative and bare imports become absolute file URLs
 * resolved from `originalPath`'s package graph.
 *
 * @param source - Module source containing `from "..."` specifiers
 * @param originalPath - Physical file used as the resolve base
 * @returns Source with resolvable file URL imports
 */
export function rewritePatchedModuleImports(source: string, originalPath: string): string {
	const requireFromOriginal = createRequire(pathToFileURL(originalPath));
	const originalDir = dirname(originalPath);
	return stripSourceMappingUrl(
		source.replace(IMPORT_FROM_SPECIFIER, (full, _quote: string, specifier: string) => {
			if (specifier.startsWith("node:") || isBuiltin(specifier)) {
				return full;
			}
			if (specifier.startsWith(".")) {
				return `from ${JSON.stringify(pathToFileURL(join(originalDir, specifier)).href)}`;
			}
			const resolved = requireFromOriginal.resolve(specifier);
			return `from ${JSON.stringify(pathToFileURL(resolved).href)}`;
		}),
	);
}

/**
 * Write a patched module so a cache file outside the original tree
 * can still resolve bare and relative dependencies.
 *
 * @param outputPath - Destination `.mjs` path, typically under tmpdir
 * @param source - Patched entry source
 * @param originalPath - Physical openai-codex-responses.js used for resolution
 */
export function writePatchedModuleCache(outputPath: string, source: string, originalPath: string): void {
	mkdirSync(dirname(outputPath), { recursive: true });
	const rewritten = rewritePatchedModuleImports(source, originalPath);
	writeFileSync(outputPath, rewritten, "utf8");
}

function patchWebSocketTransport(source: string): string {
	const sessionIdExpression = String.raw`(?:options\?\.sessionId|cacheSessionId)`;
	const retryVariables = /let retriedWebSocketConnectionLimit\s*=\s*false;/;
	const connectionLimitRetry =
		/if \(!aborted && connectionLimitBeforeStart && !retriedWebSocketConnectionLimit\) \{\s*retriedWebSocketConnectionLimit = true;\s*continue;\s*\}/;
	const websocketFailureHandling = new RegExp(
		String.raw`if \(aborted \|\| \(isCodexNonTransportError\(error\) && !connectionLimitBeforeStart\)\) \{[\s\S]*?recordWebSocketFailure\((${sessionIdExpression}), error\);[\s\S]*?recordWebSocketSseFallback\(\1\);\s*break;`,
	);
	const idleTtlDefinition = "const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;";
	const transportDefinition = 'const transport = options?.transport || "auto";';

	if (!source.includes(idleTtlDefinition)) {
		throw new Error("openai-codex-responses source no longer defines SESSION_WEBSOCKET_CACHE_TTL_MS");
	}
	if (!source.includes(transportDefinition)) {
		throw new Error("openai-codex-responses source no longer defines transport");
	}
	for (const pattern of [retryVariables, connectionLimitRetry, websocketFailureHandling]) {
		if (!pattern.test(source)) {
			throw new Error("openai-codex-responses source no longer supports the WebSocket transport patch");
		}
	}

	return source
		.replace(
			transportDefinition,
			'const transport = (process.env.PROVIMUX_TRANSPORT || options?.transport || "auto");\n            options = options ? { ...options, transport } : { transport };',
		)
		.replace(
			retryVariables,
			`let websocketRetries = 0;
                const maxWebSocketRetries = Number.isFinite(options?.maxRetries)
                    ? Math.min(Math.max(0, Math.floor(options.maxRetries)), 5)
                    : 3;`,
		)
		.replace(connectionLimitRetry, "")
		.replace(
			websocketFailureHandling,
			(
				_match,
				activeSessionId: string,
			) => `if (aborted || (isCodexNonTransportError(error) && !connectionLimitBeforeStart)) {
                            throw error;
                        }
                        if (!websocketStarted && websocketRetries < maxWebSocketRetries) {
                            websocketRetries++;
                            continue;
                        }
                        appendAssistantMessageDiagnostic(output, createAssistantMessageDiagnostic("provider_transport_failure", error, {
                            configuredTransport: transport,
                            fallbackTransport: websocketStarted ? undefined : "sse",
                            eventsEmitted: websocketStarted,
                            phase: websocketStarted ? "after_message_stream_start" : "before_message_stream_start",
                            requestBytes: new TextEncoder().encode(bodyJson).byteLength,
                        }));
                        recordWebSocketFailure(${activeSessionId}, error);
                        if (websocketStarted) {
                            throw error;
                        }
                        recordWebSocketSseFallback(${activeSessionId});
                        break;`,
		)
		.replace(
			idleTtlDefinition,
			'const SESSION_WEBSOCKET_CACHE_TTL_MS = (() => { const raw = Number.parseInt(process.env.PROVIMUX_WS_IDLE_TTL_MS || "", 10); return Number.isFinite(raw) && raw > 0 && raw <= 2147483647 ? raw : 30 * 60 * 1000; })();',
		);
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

	// 2. Forward internal partition key and WS attempt hooks through streamSimple -> stream.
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

	// Reset provisional WS attempt state on any WS failure before retry or SSE fallback.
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

	src = src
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
                else if (type === "response.failed" || type === "response.incomplete" || type === "error") {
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

	return src;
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
	const existing = providersMatch[1];
	const extras = providerIds
		.filter((id) => id.trim())
		.map((id) => JSON.stringify(id.trim()))
		.join(", ");
	src = src.replace(
		/const CODEX_TOOL_CALL_PROVIDERS = new Set\(\[([^\]]*)\]\);/,
		`const CODEX_TOOL_CALL_PROVIDERS = new Set([${existing}${extras ? `, ${extras}` : ""}]);`,
	);

	// The price of a request that names a service tier is registered as providers.dev publishes it for that tier
	// (lib.ts, tierCosts). Pi's own adapter then multiplies the cost again by its table (priority x2, x2.5 on gpt-5.5;
	// flex x0.5; ultrafast x1), whenever the reply or the request names the tier: Fast would count twice. In this copy,
	// which only this provider's models use, Pi's multiplier applies none.
	if (!/function applyServiceTierPricing\(usage, serviceTier, model\) \{[\s\S]*?\n\}/.test(src)) {
		throw new Error(
			"openai-codex-responses source no longer defines applyServiceTierPricing(usage, serviceTier, model)",
		);
	}
	src = src.replace(
		/function applyServiceTierPricing\(usage, serviceTier, model\) \{[\s\S]*?\n\}/,
		SERVICE_TIER_PRICING_PATCH,
	);

	// Keep assistant message api metadata aligned with the registered custom api id.
	src = src.replaceAll(`api: "openai-codex-responses"`, `api: ${JSON.stringify(PROVIMUX_CODEX_API)}`);

	// CLIProxyAPI prefers a persistent WebSocket transport. Reconnect before the
	// response starts, and gracefully fall back to SSE if retries are exhausted.
	src = patchWebSocketTransport(src);

	// Strip protocol-3 WebSocket sideband frames/request IDs and isolate WebSocket state per authenticated instance.
	src = patchProtocol3AndSocketIsolation(src);

	// The generated module lives outside the original source map directory.
	src = src.replace(/^\/\/# sourceMappingURL=.*$/gm, "");

	return src;
}

export function resolveCodexModuleFromNodeEntry(entryPath: string): string | undefined {
	const visited = new Set<string>();
	const queue = [entryPath];

	while (queue.length > 0) {
		const current = queue.shift();
		if (!current || visited.has(current)) continue;
		visited.add(current);

		try {
			if (!existsSync(current)) continue;
			const real = realpathSync(current);
			const require = createRequire(pathToFileURL(real));
			for (const nodeModulesDir of require.resolve.paths("@earendil-works/pi-ai") ?? []) {
				const directCandidate = join(nodeModulesDir, "@earendil-works", "pi-ai", CODEX_DIST_SUBPATH);
				if (existsSync(directCandidate)) {
					return directCandidate;
				}
				const nestedCandidate = join(
					nodeModulesDir,
					"@earendil-works",
					"pi-coding-agent",
					"node_modules",
					"@earendil-works",
					"pi-ai",
					CODEX_DIST_SUBPATH,
				);
				if (existsSync(nestedCandidate)) {
					return nestedCandidate;
				}
			}

			// Managed Pi launcher (<agentDir>/bin/pi -> <agentDir>/install/releases/<version>)
			const managedInstallDir = join(dirname(dirname(real)), "install");
			const managedCurrentVersionPath = join(managedInstallDir, "current-version");
			if (existsSync(managedCurrentVersionPath)) {
				const currentVersion = readFileSync(managedCurrentVersionPath, "utf8").trim();
				if (currentVersion) {
					queue.push(join(managedInstallDir, "releases", currentVersion, "package.json"));
				}
			}

			// If current is a small text script (wrapper / trampoline), inspect it for referenced entry paths or imports
			if (statSync(real).size < 8192) {
				const content = readFileSync(real, "utf8");
				// Look for path-like string literals (e.g. "/foo/bar", "./cli.js", "../dist/cli.js")
				const pathMatches = content.matchAll(/["'`]((\/|[A-Za-z]:[\\/]|\.{1,2}[\\/])[^"'`\r\n]+)["'`]/g);
				for (const match of pathMatches) {
					const ref = match[1]?.trim();
					if (ref) {
						queue.push(resolve(dirname(real), ref));
					}
				}
				const defaultHome = process.env.HOME || process.env.USERPROFILE || homedir();
				for (const homeJoinMatch of content.matchAll(
					/join\s*\(\s*(homedir\(\)|process\.env\.HOME\b|process\.env\.USERPROFILE\b)\s*,([^)]*)\)/g,
				)) {
					const baseExpr = homeJoinMatch[1] ?? "";
					const baseHomes =
						baseExpr === "process.env.USERPROFILE"
							? [process.env.USERPROFILE || defaultHome]
							: baseExpr === "process.env.HOME"
								? [process.env.HOME || defaultHome]
								: Array.from(new Set([homedir(), defaultHome].filter(Boolean)));
					const argsText = homeJoinMatch[2] ?? "";
					const segments = [...argsText.matchAll(/["'`]([^"'`\r\n]+)["'`]/g)]
						.map((m) => m[1]?.trim())
						.filter((s): s is string => Boolean(s));
					if (segments.length > 0) {
						for (const baseHome of baseHomes) {
							queue.push(join(baseHome, ...segments));
						}
					}
				}
				for (const shellHomeMatch of content.matchAll(/["'`]?(?:~|\$HOME|\$\{HOME\})([\\/][^"'`\s\r\n]+)["'`]?/g)) {
					const rel = shellHomeMatch[1]?.trim();
					if (rel) {
						queue.push(join(defaultHome, rel.replace(/^[\\/]+/, "")));
					}
				}
			}
		} catch {
			// Ignore invalid or unavailable runtime entrypoints.
		}
	}
	return undefined;
}

function resolveManagedInstallCandidates(homeDirectory: string): string[] {
	const installDirs = [join(homeDirectory, ".pi", "agent", "install")];
	const candidates: string[] = [];
	for (const installDir of installDirs) {
		try {
			const currentVersionPath = join(installDir, "current-version");
			if (!existsSync(currentVersionPath)) continue;
			const currentVersion = readFileSync(currentVersionPath, "utf8").trim();
			if (!currentVersion) continue;
			const releaseDir = join(installDir, "releases", currentVersion);
			candidates.push(
				join(releaseDir, CODEX_MODULE_RELATIVE),
				join(releaseDir, "node_modules", "@earendil-works", "pi-coding-agent", CODEX_MODULE_RELATIVE),
			);
		} catch {
			// Ignore unreadable managed install state.
		}
	}
	return candidates;
}

export function computePatchedModuleCachePath(
	originalPath: string,
	patchedSource: string,
	cacheDir: string = join(tmpdir(), "pi-provimux"),
): string {
	const hash = createHash("sha1")
		.update("resolved-imports-v3\n")
		.update(originalPath)
		.update("\n")
		.update(patchedSource)
		.digest("hex")
		.slice(0, 16);
	return join(cacheDir, `openai-codex-responses-cpa-${hash}.mjs`);
}

export interface ResolveOriginalCodexModulePathOptions {
	/** Override `import.meta.resolve`. Throw to simulate a bundled host with no package graph. */
	resolveSpecifier?: (specifier: string) => string;
	/** Override `process.argv[1]`. Pass a non-Node host path to skip createRequire success. */
	nodeEntry?: string | undefined;
	/** Override `HOME` / `USERPROFILE` for well-known filesystem fallbacks. */
	homeDirectory?: string | undefined;
}

/**
 * Locate the physical openai-codex-responses.js used as the patch source.
 *
 * Probe order: host nodeEntry, import.meta.resolve, then HOME/well-known paths.
 *
 * @param options - Optional resolve/argv/home overrides for tests and bundled hosts
 * @returns Existing module path and its directory
 * @throws If no candidate exists on disk
 */
export function resolveOriginalCodexModulePath(options: ResolveOriginalCodexModulePathOptions = {}): {
	path: string;
	dir: string;
} {
	// Under pi's extension loader, `@earendil-works/pi-ai` may resolve to dist/compat.js
	// and package subpath resolve for `/api/*` can fail. Prefer locating the physical
	// dist file next to the resolved package entry.
	const resolveSpecifier = options.resolveSpecifier ?? ((specifier: string) => import.meta.resolve(specifier));
	const nodeEntry = "nodeEntry" in options ? options.nodeEntry : process.argv[1];
	const homeDirectory =
		"homeDirectory" in options ? options.homeDirectory : process.env.HOME || process.env.USERPROFILE;
	const candidates: string[] = [];

	// pi bundled Node CLI exposes pi-ai as a virtual module to
	// extensions. Resolve its physical nested dependency from the CLI entry first so
	// the extension shares the exact same module instances (e.g. session resources) with the host.
	if (nodeEntry) {
		const bundledHostModule = resolveCodexModuleFromNodeEntry(nodeEntry);
		if (bundledHostModule && existsSync(bundledHostModule)) {
			return { path: bundledHostModule, dir: dirname(bundledHostModule) };
		}
	}

	// Also check the active pi-coding-agent package root and well-known CLI binaries
	// if nodeEntry wasn't explicitly provided in options (e.g. inside subagent runners).
	if (!("nodeEntry" in options) && !("resolveSpecifier" in options)) {
		try {
			const packageDir = getPackageDir();
			if (packageDir) {
				const bundledHostModule = resolveCodexModuleFromNodeEntry(join(packageDir, "package.json"));
				if (bundledHostModule && existsSync(bundledHostModule)) {
					return { path: bundledHostModule, dir: dirname(bundledHostModule) };
				}
			}
		} catch {
			// Ignore when host does not expose a resolvable package directory.
		}
	}

	if (!("nodeEntry" in options) && homeDirectory) {
		const wellKnownEntries = [
			join(homeDirectory, ".pi", "agent", "bin", "pi"),
			join(homeDirectory, ".bun", "bin", "pi"),
			join(homeDirectory, ".local", "bin", "pi"),
			join(homeDirectory, ".npm-global", "bin", "pi"),
			"/usr/local/bin/pi",
			"/opt/homebrew/bin/pi",
		];
		for (const entry of wellKnownEntries) {
			if (entry !== nodeEntry && existsSync(entry)) {
				const bundledHostModule = resolveCodexModuleFromNodeEntry(entry);
				if (bundledHostModule && existsSync(bundledHostModule)) {
					return { path: bundledHostModule, dir: dirname(bundledHostModule) };
				}
			}
		}
	}

	try {
		const subpath = resolveSpecifier("@earendil-works/pi-ai/api/openai-codex-responses");
		candidates.push(fileURLToPath(subpath));
	} catch {
		// ignore and try filesystem candidates
	}

	try {
		const main = fileURLToPath(resolveSpecifier("@earendil-works/pi-ai"));
		const distDir = dirname(main);
		const directCandidate = join(distDir, "api", "openai-codex-responses.js");
		candidates.push(directCandidate);
		// pi maps @earendil-works/pi-ai to pi-coding-agent's extension view
		// rather than pi-ai/dist. Resolve the physical pi-ai module from that host entry.
		if (!existsSync(directCandidate)) {
			const hostModule = resolveCodexModuleFromNodeEntry(main);
			if (hostModule) {
				candidates.push(hostModule);
			}
		}
	} catch {
		// ignore
	}

	if (!candidates.some((candidate) => candidate && existsSync(candidate))) {
		try {
			const hostEntry = fileURLToPath(resolveSpecifier("@earendil-works/pi-coding-agent"));
			const hostModule = resolveCodexModuleFromNodeEntry(hostEntry);
			if (hostModule) {
				candidates.push(hostModule);
			}
		} catch {
			// ignore
		}
	}

	if (homeDirectory) {
		candidates.push(...resolveManagedInstallCandidates(homeDirectory));
		candidates.push(...wellKnownCodexModuleCandidates(homeDirectory));
	}

	for (const path of candidates) {
		if (path && existsSync(path)) {
			return { path, dir: dirname(path) };
		}
	}

	throw new Error(`Cannot resolve openai-codex-responses.js (tried: ${candidates.join(", ") || "none"})`);
}

export async function loadProvimuxCodexStreams(
	providerIds: string[] = ["provimux"],
	options: ProvimuxCodexStreamOptions = {},
): Promise<ProvimuxCodexStreams> {
	const { path: originalPath } = resolveOriginalCodexModulePath();
	const originalSource = readFileSync(originalPath, "utf8");

	const patched = patchCodexSource(originalSource, providerIds);

	const outPath = computePatchedModuleCachePath(originalPath, patched);
	const cacheDir = dirname(outPath);
	mkdirSync(cacheDir, { recursive: true });
	if (!existsSync(outPath)) {
		writePatchedModuleCache(outPath, patched, originalPath);
	}

	const mod = (await import(pathToFileURL(outPath).href)) as {
		streamSimple: ProvimuxCodexStreamSimple;
		stream: ProvimuxCodexStreamSimple;
		closeOpenAICodexWebSocketSessions: CloseCodexWebSocketSessions;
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

	// Must come from the patched module and be scoped strictly to this instance so closing or
	// releasing one session/folder never tears down another instance's persistent WebSockets.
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
			onPayload: async (payload, payloadModel) => {
				const nextPayload = await streamOptions?.onPayload?.(payload, payloadModel);
				const effective = nextPayload === undefined ? payload : nextPayload;
				if (!effective || typeof effective !== "object" || Array.isArray(effective)) return effective;

				// pi's own configuration_update items are moved to the documented placement. The efforts recovered from the
				// history (the first turn's at the request level, later turns' in configuration_update items) are checked
				// against the model as it is now: a level the catalog no longer has is moved, as pi moves it, and never sent.
				// The model's default effort as providers.dev publishes it (registered as reasoningDefault), where it does.
				const stated = (model as unknown as { reasoningDefault?: unknown }).reasoningDefault;
				const reshaped = withSupportedEfforts(
					model,
					reshapeConfigurationUpdates(
						effective as Record<string, unknown>,
						typeof stated === "string" ? stated : undefined,
					),
				);
				// Prefix the final full body before either transport, including WebSocket delta detection.
				return moveGptInstructionsToInput(reshaped);
			},
		} as SimpleStreamOptions;
	};

	// A level the model lacks never reaches the proxy, which would pick a variant of its own: it is moved first.
	const adaptedStreamSimple: ProvimuxCodexStreamSimple = (model, context, streamOptions) => {
		const levelled = withSupportedLevel(model, streamOptions);
		return mod.streamSimple(model, ensureTranscriptContext(context), adaptOptions(model, levelled));
	};
	const adaptedStream: ProvimuxCodexStreamSimple = (model, context, streamOptions) => {
		const levelled = withSupportedLevel(model, streamOptions);
		return mod.stream(model, ensureTranscriptContext(context), adaptOptions(model, levelled));
	};

	const streamSimple = wrapStreamForServiceTier(adaptedStreamSimple, options.resolveServiceTier);
	const stream = wrapStreamForServiceTier(adaptedStream, options.resolveServiceTier);

	return {
		api: PROVIMUX_CODEX_API,
		instanceId,
		streamSimple,
		stream,
		rawStreamSimple: adaptedStreamSimple,
		rawStream: adaptedStream,
		closeOpenAICodexWebSocketSessions,
		closeScopedCodexWebSocketSessions: mod.closeScopedCodexWebSocketSessions,
		getWebSocketDebugStats: (sessionId: string) => mod.getScopedCodexWebSocketDebugStats(instanceId, sessionId),
	};
}

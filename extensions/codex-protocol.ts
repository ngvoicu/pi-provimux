/**
 * Patch Pi's Codex source after the transport rewrite. Keep the required source markers next to each
 * replacement so a changed upstream structure fails before a patched module can be cached or loaded.
 */
export function patchProtocol3AndSocketIsolation(source: string): string {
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

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveOriginalCodexModulePath } from "../extensions/codex-module-path.ts";
import { patchCodexSource } from "../extensions/codex-stream.ts";

describe("Codex protocol and socket isolation patch", () => {
	// Pi 1.10.0 and the lockfile's Pi 1.9.0 ship identical Codex source. Use it as the fixture.
	const source = readFileSync(resolveOriginalCodexModulePath().path, "utf8");

	it("preserves the complete transformed module for the pinned Pi source", () => {
		const patched = patchCodexSource(source, ["provimux"]);
		expect(createHash("sha256").update(patched).digest("hex")).toBe(
			"8ef6fcbce8ff2e08a19a8e228d4bdb1ae31c7714ba011e44b8cd57b7fcaf5f1b",
		);
	});

	it.each([
		["registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions);", /no longer registers/],
		["return stream(model, context, {", /streamSimple -> stream/],
		["const codexSessionId = clampOpenAIPromptCacheKey(cacheSessionId);", /defines codexSessionId/],
		["isWebSocketSseFallbackActive(cacheSessionId)", /WebSocket session partitioning/],
		[", cacheSessionId, accountId, grammarToolInputProperties, options);", /WebSocket session partitioning/],
		["const aborted = options?.signal?.aborted;", /WebSocket catch block/],
		["async function* parseWebSocket(socket, signal, idleTimeoutMs)", /parseWebSocket marker/],
		["parseWebSocket(socket, options?.signal, idleTimeoutMs)", /parseWebSocket marker/],
		['const type = typeof parsed.type === "string" ? parsed.type : "";', /parseWebSocket marker/],
		["Invalid Codex WebSocket JSON", /parseWebSocket marker/],
		["failed = extractWebSocketError(event);", /parseWebSocket marker/],
		["failed = extractWebSocketCloseError(event);", /parseWebSocket marker/],
		['failed = new Error("Request was aborted");', /parseWebSocket marker/],
		["WebSocket idle timeout after", /parseWebSocket marker/],
	] as const)("rejects an upstream change to %s", (marker, reason) => {
		const changed = source.replace(marker, "changed");
		expect(() => patchCodexSource(changed, ["provimux"])).toThrow(reason);
	});
});

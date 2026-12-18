/**
 * Comprehensive Protocol 3 verification suite (`PPX-04`):
 * 1. Negotiated `GET /v1/models` (`X-Provimux-Protocol: 3`), `forecast: null` preservation, live marker
 *    validation vs fixture oracle, HTTP 406 & non-protocol-3 fail-closed degradation, and `--api-key`
 *    fail-closed rebinding (`rebind_pending` + `session_start` rebind + 406/offline fail-closed).
 * 2. Receipt stripping across JSON (`provimux_answered_attempt`), Anthropic SSE (arbitrary chunk splits),
 *    OpenAI Responses SSE, Codex SSE fallback, and persistent Codex WebSocket (`provimux.answered_attempt`
 *    + `provimux_request_id` stripped with native frames & `configuration_update` untouched).
 * 3. Fail-closed correlation discards (missing HTTP/WS request_id, mismatch, conflicting duplicate vs
 *    idempotent duplicate, WS->SSE fallback isolation, prior-turn WS request_id replay, invalid marker).
 * 4. All 5 Pi completion gate discards (SSE EOF before terminal, WS disconnect before completion,
 *    post-terminal SDK error, aborted signal, error/aborted stopReason).
 * 5. Unattributed ordinary invalidation, built-in warm isolation, and guarded Keeper passthrough.
 * 6. Codex WebSocket per-instance socket isolation (shared URL + identical sessionId, distinct keys,
 *    independent SSE failover, instance-scoped close, zero `registerSessionResourceCleanup`).
 * 7. Regime-aware settlement (`>200K`/`>272K`, `included`/`usage_credits`/`null`, `receipt.api: null`,
 *    unknown region never `"global"`, `observeCacheBody`, Claude multi-bucket writes, UTC peak/off-peak,
 *    Fast/Priority/Ultrafast + `date_range`).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as openaiResponsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	AttemptTracker,
	type ConfirmedAttempt,
	confirmedAttemptOf,
	type KeeperAttemptOutcome,
	type TurnOutcomeEvent,
} from "../extensions/attempt-tracker.ts";
import { resolveOriginalCodexModulePath } from "../extensions/codex-module-path.ts";
import {
	computeCodexPartitionKey,
	loadProvimuxCodexStreams,
	PROVIMUX_CODEX_API,
	patchCodexSource,
} from "../extensions/codex-stream.ts";
import { CONFIG_FILE_NAME, KEEPER_PIN_PATHS } from "../extensions/config.ts";
import { fetchGatewaySources, parseLiveAccountForecast, parseLiveAnsweredAttempt } from "../extensions/gateway.ts";
import providerExtension from "../extensions/index.ts";
import { CLIENT_PATH } from "../extensions/lifetimes.ts";
import type { PiProviderModel } from "../extensions/model-map.ts";
import {
	createProtocol3Fetch,
	type KeeperFetchMode,
	PROVIMUX_KEEPER_PIN_HEADER,
	wrapStreamWithProtocol3,
} from "../extensions/protocol3-transport.ts";
import { combineRoute, parseAccountForecast, parseAnsweredAttempt, type Ref } from "../extensions/readings/index.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
import { resetStartRecords, startRecord } from "../extensions/start.ts";
import { catalogOf, exampleDataset, providersDevAnswer } from "./providers-dev-fixture.ts";
import {
	answeredAttempt,
	hasProtocol3Header,
	marker,
	provimuxList,
	sseAnsweredFrame,
	wsAnsweredFrame,
} from "./provimux-fixture.ts";
import { acceptWebSocket } from "./websocket-fixture.ts";

const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const originalArgv = [...process.argv];

function mkTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setEnv(name: string, value: string | undefined): void {
	if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	process.argv.splice(0, process.argv.length, ...originalArgv);
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	savedEnv.clear();
	resetStartRecords();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// =================================================================================================
// 1. Gateway Protocol 3 discovery, live marker boundary, 406/non-p3, and `--api-key` rebinding
// =================================================================================================

describe("1. Gateway Protocol 3 discovery & live ingress boundary", () => {
	it("enforces live marker format /^[as]\\.[a-z2-7]{20}$/ at live boundary while readings/validate.ts accepts fixture markers", () => {
		const fixtureForecast = {
			gateway_protocol: 3,
			account: "claude-account",
			model: "opus",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: {},
			billing_mode: "included",
		};
		const fixtureAttempt = {
			gateway_protocol: 3,
			request_id: "req-1",
			attempt_id: "att-1",
			account: "claude-account",
			entry: "claude-subscription/claude-fable-5-2",
			api: "messages",
			billing_mode: "included",
			block_ttls: ["1h"],
			write_tokens: null,
		};
		// Fixture oracle accepts arbitrary non-empty string markers:
		expect(parseAccountForecast(fixtureForecast).account).toBe("claude-account");
		expect(parseAnsweredAttempt(fixtureAttempt).account).toBe("claude-account");
		// Live gateway boundary rejects non-live markers and accepts valid [as].<20 base32> markers:
		expect(parseLiveAccountForecast(fixtureForecast, "opus")).toBeNull();
		expect(parseLiveAnsweredAttempt(fixtureAttempt)).toBeNull();
		const validMarker = marker("live-claude");
		expect(parseLiveAccountForecast({ ...fixtureForecast, account: validMarker }, "opus")?.account).toBe(validMarker);
		expect(parseLiveAnsweredAttempt({ ...fixtureAttempt, account: validMarker })?.account).toBe(validMarker);
		// Session-scoped s.* markers are valid too:
		const sessionMarker = `s.${"a".repeat(20)}`;
		expect(parseLiveAccountForecast({ ...fixtureForecast, account: sessionMarker }, "opus")?.account).toBe(
			sessionMarker,
		);
	});

	it("preserves forecast: null candidate rows so ambiguous models stay ambiguous under combineRoute", async () => {
		const list = provimuxList([
			{
				id: "opus",
				owned_by: "anthropic",
				accounts: [
					{
						provider: "claude",
						kind: "oauth",
						priority: 5,
						answered: ["acme/acme-large"],
						adds: { "cache.retention": "1h" },
					},
					{ provider: "devin", kind: "oauth", priority: 1, account: null },
				],
			},
		]);
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
			expect(String(input)).toBe("http://gw.invalid/v1/models");
			expect(hasProtocol3Header(init?.headers)).toBe(true);
			return Response.json(list);
		});
		const sources = await fetchGatewaySources("http://gw.invalid/v1/models", "sk-1");
		const rows = sources.accounts.get("opus")!;
		expect(rows).toHaveLength(2);
		expect(rows[0]!.forecast?.answered).toEqual(["acme/acme-large"]);
		expect(rows[1]!.forecast).toBeNull();

		const est = combineRoute(catalogOf(exampleDataset()), rows, {
			facts: {
				api: "responses",
				batch: false,
				input_tokens: 0,
				service_tier: "standard",
				cache_hint: "none",
				at: "2027-01-10T06:00:00.000Z",
			},
			client: CLIENT_PATH,
		});
		expect(est.ambiguous).toBe(true);
		expect(est.input_window).toBeNull();
		expect(est.max_output).toBeNull();
		expect(est.price).toEqual([null, null, null, null]);
	});

	it("degrades fail-closed on HTTP 406 (fallback plain GET for owners only) and on non-protocol-3 gateways", async () => {
		const seen406: Array<{ url: string; p3: boolean }> = [];
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
			const p3 = hasProtocol3Header(init?.headers);
			seen406.push({ url: String(input), p3 });
			if (p3) return new Response("Not Acceptable", { status: 406 });
			return Response.json({ object: "list", data: [{ id: "m1", owned_by: "Anthropic" }] });
		});
		const res406 = await fetchGatewaySources("http://gw.invalid/v1/models", "sk-1");
		expect(seen406).toEqual([
			{ url: "http://gw.invalid/v1/models", p3: true },
			{ url: "http://gw.invalid/v1/models", p3: false },
		]);
		expect(res406.protocol).toEqual({ supported: false, reason: "http_406" });
		expect(res406.keeperPinFormats).toEqual([]);
		expect(res406.owners.get("m1")).toBe("anthropic");
		expect(res406.accounts.size).toBe(0);

		vi.stubGlobal("fetch", async () =>
			Response.json({
				object: "list",
				contract: 2,
				data: [{ id: "m1", owned_by: "openai", accounts: [{ provider: "codex", kind: "oauth" }] }],
			}),
		);
		const resLegacy = await fetchGatewaySources("http://gw.invalid/v1/models", "sk-1");
		expect(resLegacy.protocol).toEqual({ supported: false, reason: "not_protocol_3" });
		expect(resLegacy.keeperPinFormats).toEqual([]);
		expect(resLegacy.owners.get("m1")).toBe("openai");
		expect(resLegacy.accounts.size).toBe(0);
	});

	it("handles --api-key fail-closed rebinding: holds startup forecasts behind rebind_pending, re-fetches under runtime key, and fails closed on 406/offline", async () => {
		const baseUrl = "http://127.0.0.1:19401";
		const data = exampleDataset();
		const acctA = marker("tenant-a");
		const acctB = marker("tenant-b");

		function makePiMock() {
			const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
			const pi = {
				registerCommand: vi.fn(),
				unregisterProvider: vi.fn(),
				registerProvider: vi.fn(),
				on: vi.fn((event: string, fn: (...args: any[]) => unknown) => {
					handlers.set(event, [...(handlers.get(event) ?? []), fn]);
				}),
				events: { on: vi.fn(() => () => {}), emit: vi.fn() },
			} as unknown as ExtensionAPI;
			const emit = async (event: string, ...args: unknown[]) => {
				for (const fn of handlers.get(event) ?? []) await fn(...args);
			};
			return { pi, emit };
		}

		// Case 1: --api-key present on argv -> startup holds keyA behind rebind_pending, then session_start rebinds to keyB!
		const dir1 = mkTempDir("pi-p3-rebind-ok-");
		setEnv("PI_CODING_AGENT_DIR", dir1);
		setEnv("PI_OFFLINE", undefined);
		writeFileSync(
			join(dir1, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl, apiKey: "sk-key-a", apiKeyFor: baseUrl, claudeMessages: false }),
		);
		process.argv.push("--api-key", "sk-key-b");

		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
			const url = String(input);
			const pd = providersDevAnswer(data, url, undefined, 200, init);
			if (pd) return pd;
			const auth = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization");
			if (url.includes("client_version")) {
				return Response.json({ models: [{ slug: "m1", display_name: "m1" }] });
			}
			if (auth === "Bearer sk-key-a") {
				return Response.json({
					...provimuxList([
						{
							id: "m1",
							owned_by: "openai",
							accounts: [{ provider: "codex", kind: "oauth", account: acctA, answered: ["acme/acme-small"] }],
						},
					]),
					keeper_pin: ["messages", "responses"],
				});
			}
			if (auth === "Bearer sk-key-b") {
				return Response.json({
					...provimuxList([
						{
							id: "m1",
							owned_by: "openai",
							accounts: [
								{ provider: "codex", kind: "apikey", account: acctB, answered: ["acme-plan/acme-large"] },
							],
						},
					]),
					keeper_pin: ["messages", "responses"],
				});
			}
			return new Response("Unauthorized", { status: 401 });
		});

		const m1 = makePiMock();
		await providerExtension(m1.pi);
		// Before session_start: keyA's forecasts MUST be held behind rebind_pending (zero leak!).
		const before = startRecord(dir1)!;
		expect(before.protocol).toEqual({ supported: false, reason: "rebind_pending" });
		expect(before.sources?.keeperPinFormats).toEqual([]);
		expect(before.sources?.accounts.size).toBe(0);

		const ctxKeyB = {
			model: { provider: "provimux", id: "m1" } as unknown as PiProviderModel,
			modelRegistry: {
				getProviderAuthStatus: () => ({ source: "runtime" as const }),
				getAll: () => [{ provider: "provimux", id: "m1" }],
				getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "sk-key-b" }),
			},
			ui: { notify: vi.fn() },
		};
		await m1.emit("session_start", { reason: "startup" }, ctxKeyB);
		const after = startRecord(dir1)!;
		expect(after.connection?.apiKey).toBe("sk-key-b");
		expect(after.protocol).toEqual({ supported: true, version: 3 });
		expect(after.sources?.keeperPinFormats).toEqual(["messages", "responses"]);
		expect(after.sources?.accounts.get("m1")?.[0]?.forecast?.account).toBe(acctB);
		expect(after.sources?.accounts.get("m1")?.[0]?.forecast?.answered).toEqual(["acme-plan/acme-large"]);
		// New provider shard (`acme-plan`) was loaded into the catalog on rebind!
		expect(after.catalog.hasProvider("acme-plan")).toBe(true);

		// Case 2: keyB gets HTTP 406 -> keyA's forecasts stay cleared (fail closed)!
		resetStartRecords();
		const dir2 = mkTempDir("pi-p3-rebind-406-");
		setEnv("PI_CODING_AGENT_DIR", dir2);
		writeFileSync(
			join(dir2, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl, apiKey: "sk-key-a", apiKeyFor: baseUrl, claudeMessages: false }),
		);
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
			const url = String(input);
			const pd = providersDevAnswer(data, url, undefined, 200, init);
			if (pd) return pd;
			const auth = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization");
			if (url.includes("client_version")) return Response.json({ models: [{ slug: "m1", display_name: "m1" }] });
			if (auth === "Bearer sk-key-a") {
				// The startup key's gateway pins both formats: none of it may outlive the rebinding.
				return Response.json({
					...provimuxList([
						{
							id: "m1",
							owned_by: "openai",
							accounts: [{ provider: "codex", kind: "oauth", account: acctA, answered: ["acme/acme-small"] }],
						},
					]),
					keeper_pin: ["messages", "responses"],
				});
			}
			if (auth === "Bearer sk-key-b" && hasProtocol3Header(init?.headers)) {
				return new Response("Not Acceptable", { status: 406 });
			}
			return Response.json({ object: "list", data: [{ id: "m1", owned_by: "openai" }] });
		});
		const m2 = makePiMock();
		await providerExtension(m2.pi);
		await m2.emit("session_start", { reason: "startup" }, ctxKeyB);
		const after406 = startRecord(dir2)!;
		expect(after406.connection?.apiKey).toBe("sk-key-b");
		expect(after406.protocol).toEqual({ supported: false, reason: "http_406" });
		expect(after406.sources?.keeperPinFormats).toEqual([]);
		expect(after406.sources?.accounts.size).toBe(0);

		// Case 3: PI_OFFLINE=1 + runtime key differs from initialKey -> fail closed (`offline_key_changed`)!
		// First boot online into dir3 so the saved model list exists, then reboot offline with --api-key sk-key-b.
		resetStartRecords();
		const dir3 = mkTempDir("pi-p3-rebind-offline-");
		setEnv("PI_CODING_AGENT_DIR", dir3);
		writeFileSync(
			join(dir3, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl, apiKey: "sk-key-a", apiKeyFor: baseUrl, claudeMessages: false }),
		);
		const m3Online = makePiMock();
		await providerExtension(m3Online.pi);
		resetStartRecords();
		setEnv("PI_OFFLINE", "1");
		const m3Offline = makePiMock();
		await providerExtension(m3Offline.pi);
		await m3Offline.emit("session_start", { reason: "startup" }, ctxKeyB);
		const afterOffline = startRecord(dir3)!;
		expect(afterOffline.connection?.apiKey).toBe("sk-key-b");
		expect(afterOffline.protocol).toEqual({ supported: false, reason: "offline_key_changed" });
		expect(afterOffline.sources?.keeperPinFormats).toEqual([]);
		expect(afterOffline.sources?.accounts.size).toBe(0);
	});
});

// =================================================================================================
// 2. Receipt stripping (JSON, Anthropic SSE, Responses SSE, Codex SSE, Codex WS) & Keeper bypass
// =================================================================================================

describe("2. Protocol-3 transport stripping, header gating, and guarded Keeper passthrough", () => {
	const ACCT = marker("strip-acct");

	it("sends X-Provimux-Protocol: 3 ONLY when enabled and strips provimux_answered_attempt from non-stream JSON", async () => {
		const seenHeaders: boolean[] = [];
		const receipt = answeredAttempt({ request_id: "req-json-1", account: ACCT, entry: "openai/gpt-6.2-astra" });
		const baseFetch = (async (_input: unknown, init?: RequestInit) => {
			seenHeaders.push(hasProtocol3Header(init?.headers));
			return new Response(
				JSON.stringify({ id: "resp_1", output: [{ text: "hello" }], provimux_answered_attempt: receipt }),
				{
					status: 200,
					headers: { "content-type": "application/json", "X-Provimux-Request-Id": "req-json-1" },
				},
			);
		}) as unknown as typeof fetch;

		// Enabled: header sent, JSON unwrapped before caller sees it, receipt committed cleanly!
		const outcomes: TurnOutcomeEvent[] = [];
		const trackerOn = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-6.2-astra",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
			onOutcome: (e) => outcomes.push(e),
		});
		const fetchOn = createProtocol3Fetch(baseFetch, trackerOn, { protocol3Enabled: true });
		const resOn = await fetchOn("http://gw.invalid/v1/responses", { method: "POST" });
		const bodyOn = (await resOn.json()) as Record<string, unknown>;
		expect(bodyOn).toEqual({ id: "resp_1", output: [{ text: "hello" }] });
		expect(Object.hasOwn(bodyOn, "provimux_answered_attempt")).toBe(false);
		const committed = trackerOn.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } });
		expect(committed?.receipt).toEqual(receipt);
		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]!.kind).toBe("attributed");

		// Disabled: header omitted, body untouched, no attributed commit!
		const trackerOff = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-6.2-astra",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: false,
		});
		const fetchOff = createProtocol3Fetch(baseFetch, trackerOff, { protocol3Enabled: false });
		const resOff = await fetchOff("http://gw.invalid/v1/responses", { method: "POST" });
		const bodyOff = (await resOff.json()) as Record<string, unknown>;
		expect(bodyOff.provimux_answered_attempt).toEqual(receipt);
		expect(seenHeaders).toEqual([true, false]);
	});

	it("strips event: provimux.answered_attempt across 1-byte SSE chunk splits on real Anthropic Messages and OpenAI Responses parsers", async () => {
		const anthropicReceipt = answeredAttempt({
			request_id: "req-anth-1",
			account: ACCT,
			entry: "claude-subscription/claude-fable-5-2",
			api: "messages",
			block_ttls: ["1h"],
		});
		const responsesReceipt = answeredAttempt({
			request_id: "req-resp-1",
			account: ACCT,
			entry: "openai/gpt-6.2-astra",
			api: "responses",
		});

		const server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				expect(req.headers["x-provimux-protocol"]).toBe("3");
				const writeBySmallChunks = (payload: string, reqId: string) => {
					res.writeHead(200, {
						"content-type": "text/event-stream",
						"X-Provimux-Request-Id": reqId,
						"X-CPA-AUTH-KIND": "oauth",
						"X-CPA-AUTH-PROVIDER": "claude",
					});
					const bytes = Buffer.from(payload, "utf8");
					// Slice into tiny 7-byte chunks so frame boundaries split mid-line and mid-JSON!
					for (let i = 0; i < bytes.length; i += 7) res.write(bytes.subarray(i, i + 7));
					res.end();
				};
				if (req.url?.includes("/messages")) {
					const sse = [
						`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude-fable-5-2", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`,
						`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
						`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok-anth" } })}\n\n`,
						`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
						sseAnsweredFrame(anthropicReceipt),
						`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
						`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
					].join("");
					writeBySmallChunks(sse, "req-anth-1");
				} else if (req.url?.includes("/responses")) {
					const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
					const sse = [
						`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", status: "in_progress" } })}\n\n`,
						`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } })}\n\n`,
						`event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } })}\n\n`,
						`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok-resp" })}\n\n`,
						`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { ...item, content: [{ type: "output_text", text: "ok-resp", annotations: [] }] } })}\n\n`,
						sseAnsweredFrame(responsesReceipt),
						`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`,
					].join("");
					writeBySmallChunks(sse, "req-resp-1");
				}
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		try {
			const ctx: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
			const outcomes: TurnOutcomeEvent[] = [];
			const anthSeenEvents: string[] = [];
			const wrappedAnth = wrapStreamWithProtocol3(anthropicStream, {
				providerId: "provimux",
				isProtocol3: () => true,
				onOutcome: (e) => outcomes.push(e),
			});
			const anthMsg = await wrappedAnth(
				{
					id: "claude-fable-5-2",
					name: "claude-fable-5-2",
					api: "anthropic-messages",
					provider: "provimux",
					baseUrl: origin,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 1000,
				} as Model<"anthropic-messages">,
				normalizeContext(ctx),
				{
					apiKey: "sk-test",
					onProviderStreamEvent: (d) => {
						if (d && typeof d === "object" && "type" in d)
							anthSeenEvents.push(String((d as { type: unknown }).type));
					},
				},
			).result();
			await Promise.resolve();
			expect(anthMsg.stopReason).toBe("stop");
			expect(anthSeenEvents).not.toContain("provimux.answered_attempt");
			expect(confirmedAttemptOf(anthMsg)?.receipt).toEqual(anthropicReceipt);

			const respSeenEvents: string[] = [];
			const wrappedResp = wrapStreamWithProtocol3(openaiResponsesStream, {
				providerId: "provimux",
				isProtocol3: () => true,
				onOutcome: (e) => outcomes.push(e),
			});
			const respMsg = await wrappedResp(
				{
					id: "gpt-6.2-astra",
					name: "gpt-6.2-astra",
					api: "openai-responses",
					provider: "provimux",
					baseUrl: `${origin}/v1`,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 1000,
				} as Model<"openai-responses">,
				normalizeContext(ctx),
				{
					apiKey: "sk-test",
					onProviderStreamEvent: (d) => {
						if (d && typeof d === "object" && "type" in d)
							respSeenEvents.push(String((d as { type: unknown }).type));
					},
				},
			).result();
			await Promise.resolve();
			expect(respMsg.stopReason).toBe("stop");
			expect(respSeenEvents).not.toContain("provimux.answered_attempt");
			expect(confirmedAttemptOf(respMsg)?.receipt).toEqual(responsesReceipt);
			expect(outcomes.map((o) => (o.kind === "attributed" ? o.receipt.request_id : o.kind))).toEqual([
				"req-anth-1",
				"req-resp-1",
			]);
		} finally {
			server.closeAllConnections();
			await new Promise((r) => server.close(r));
		}
	});

	it("passes guarded Keeper fetches straight through untouched (zero X-Provimux-Protocol: 3, zero ordinary outcomes) and isolates unpinned_responses", async () => {
		const sent: Array<{ url: string; p3: boolean; pin: string | null }> = [];
		const baseFetch = (async (input: unknown, init?: RequestInit) => {
			const h = new Headers(init?.headers);
			sent.push({
				url: String(input),
				p3: hasProtocol3Header(h),
				pin: h.get(PROVIMUX_KEEPER_PIN_HEADER),
			});
			const receipt = answeredAttempt({ request_id: "req-k", account: ACCT, entry: "anthropic/claude-fable-5-2" });
			return new Response(JSON.stringify({ id: "k1", provimux_answered_attempt: receipt }), {
				status: 200,
				headers: { "content-type": "application/json", "X-Provimux-Request-Id": "req-k" },
			});
		}) as unknown as typeof fetch;

		// 1. Guarded URL path (/v1/provimux/keeper/messages) -> bypasses Protocol 3 completely!
		const outcomes: TurnOutcomeEvent[] = [];
		const t1 = new AttemptTracker({
			providerId: "provimux",
			modelId: "m",
			registeredApi: "anthropic-messages",
			operation: "ordinary",
			protocolNegotiated: true,
			onOutcome: (e) => outcomes.push(e),
		});
		const f1 = createProtocol3Fetch(baseFetch, t1, { protocol3Enabled: true });
		await f1(`http://gw.invalid${KEEPER_PIN_PATHS.messages}`, { method: "POST" });
		expect(t1.isBypassed()).toBe(true);
		expect(t1.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } })).toBeNull();

		// 2. X-Provimux-Keeper-Pin header -> bypasses Protocol 3 completely!
		const t2 = new AttemptTracker({
			providerId: "provimux",
			modelId: "m",
			registeredApi: "anthropic-messages",
			operation: "ordinary",
			protocolNegotiated: true,
			onOutcome: (e) => outcomes.push(e),
		});
		const f2 = createProtocol3Fetch(baseFetch, t2, { protocol3Enabled: true });
		await f2("http://gw.invalid/v1/messages", {
			method: "POST",
			headers: { [PROVIMUX_KEEPER_PIN_HEADER]: "pin-abc" },
		});
		expect(t2.isBypassed()).toBe(true);
		expect(t2.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } })).toBeNull();

		// 3. Registered WeakMap keeperFetches ("guarded_messages" bypasses; "unpinned_responses" strips but emits zero outcomes)
		const keeperFetches = new WeakMap<typeof fetch, KeeperFetchMode>();
		const guardedFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
			baseFetch(input, init)) as typeof fetch;
		const unpinnedFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
			baseFetch(input, init)) as typeof fetch;
		keeperFetches.set(guardedFetch, "guarded_messages");
		keeperFetches.set(unpinnedFetch, "unpinned_responses");
		const dispatches: unknown[] = [];
		const keeperOutcomes: KeeperAttemptOutcome[] = [];

		const wrapped = wrapStreamWithProtocol3(
			(
				_m: { provider: string; id: string; api: string; baseUrl?: string },
				_c: unknown,
				opts?: { fetch?: typeof fetch },
			) => {
				const f = opts?.fetch ?? baseFetch;
				const p = (async () => {
					const r = await f("http://gw.invalid/v1/responses", { method: "POST" });
					return { role: "assistant", stopReason: "stop", body: await r.json() };
				})();
				return { result: () => p };
			},
			{
				providerId: "provimux",
				isProtocol3: () => true,
				keeperFetches,
				getKeeperFetchOutcome: (fn) => (fn === unpinnedFetch ? (e) => keeperOutcomes.push(e) : undefined),
				onDispatch: (h) => dispatches.push(h),
				onOutcome: (e) => outcomes.push(e),
			},
		);

		const guardedMsg = await wrapped(
			{ provider: "provimux", id: "m", api: "anthropic-messages" },
			{},
			{ fetch: guardedFetch },
		).result();
		expect((guardedMsg as { body: Record<string, unknown> }).body).toHaveProperty("provimux_answered_attempt");

		const unpinnedMsg = await wrapped(
			{ provider: "provimux", id: "m", api: "openai-responses" },
			{},
			{ fetch: unpinnedFetch },
		).result();
		expect((unpinnedMsg as { body: Record<string, unknown> }).body).not.toHaveProperty("provimux_answered_attempt");

		expect(sent).toEqual([
			{ url: `http://gw.invalid${KEEPER_PIN_PATHS.messages}`, p3: false, pin: null },
			{ url: "http://gw.invalid/v1/messages", p3: false, pin: "pin-abc" },
			{ url: "http://gw.invalid/v1/responses", p3: false, pin: null },
			{ url: "http://gw.invalid/v1/responses", p3: true, pin: null },
		]);
		expect(outcomes).toEqual([]);
		expect(keeperOutcomes).toHaveLength(1);
		expect(keeperOutcomes[0]).toMatchObject({
			kind: "attributed",
			attempt: { operation: "keeper_paid", modelId: "m", registeredApi: "openai-responses" },
			receipt: { request_id: "req-k", account: "a.cbe7nfnm7t6vg5vo3p6h", entry: "anthropic/claude-fable-5-2" },
		});
		expect(dispatches).toEqual([]);
	});
});

// =================================================================================================
// 3 & 4. Fail-closed correlation discards & all 5 Pi completion gate discards
// =================================================================================================

describe("3. Fail-closed correlation discards & 4. All 5 Pi completion gates", () => {
	const ACCT_A = marker("corr-a");
	const ACCT_B = marker("corr-b");

	function makeTracker(
		opts: {
			operation?: "ordinary" | "builtin_warm";
			protocolNegotiated?: boolean;
			signal?: AbortSignal;
			outcomes?: TurnOutcomeEvent[];
		} = {},
	) {
		return new AttemptTracker({
			providerId: "provimux",
			modelId: "claude-fable-5-2",
			registeredApi: "anthropic-messages",
			operation: opts.operation ?? "ordinary",
			protocolNegotiated: opts.protocolNegotiated ?? true,
			signal: opts.signal,
			onOutcome: (e) => opts.outcomes?.push(e),
		});
	}

	it("discards missing HTTP/WS request_id, mismatched request_id, invalid marker, conflicting duplicate, WS->SSE leak, and replayed WS request_id", () => {
		const okMsg = { role: "assistant", stopReason: "stop" };

		// 1. Missing HTTP X-Provimux-Request-Id
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onHttpAttemptStart(new Headers({ "content-type": "text/event-stream" }));
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-1", account: ACCT_A }));
			t.onProviderStreamEvent({ type: "message_stop" });
			const res = t.finalize({ ok: true, message: { ...okMsg } });
			expect(res?.receipt).toBeNull();
			expect(outcomes).toEqual([expect.objectContaining({ kind: "unattributed_ordinary", reason: "uncorrelated" })]);
		}

		// 2. Missing WS response.created.provimux_request_id
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onWsTurnStart({ socket: {}, requestId: undefined, responseId: "r1" });
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-1", account: ACCT_A }));
			t.onProviderStreamEvent({ type: "response.completed", response: { id: "r1", status: "completed" } });
			const res = t.finalize({ ok: true, message: { ...okMsg } });
			expect(res?.receipt).toBeNull();
			expect(outcomes).toEqual([expect.objectContaining({ kind: "unattributed_ordinary", reason: "uncorrelated" })]);
		}

		// 3. Mismatched receipt.request_id
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-1" }));
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-other", account: ACCT_A }));
			t.onProviderStreamEvent({ type: "message_stop" });
			const res = t.finalize({ ok: true, message: { ...okMsg } });
			expect(res?.receipt).toBeNull();
			expect(outcomes).toEqual([expect.objectContaining({ kind: "unattributed_ordinary", reason: "uncorrelated" })]);
		}

		// 4. Conflicting duplicate receipt -> 0 attributed commits; identical duplicate -> exact-once 1 commit!
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-dup" }));
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-dup", account: ACCT_A }));
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-dup", account: ACCT_B }));
			t.onProviderStreamEvent({ type: "message_stop" });
			expect(t.finalize({ ok: true, message: { ...okMsg } })?.receipt).toBeNull();
			expect(outcomes).toEqual([
				expect.objectContaining({ kind: "unattributed_ordinary", reason: "invalid_receipt" }),
			]);

			const outcomesIdem: TurnOutcomeEvent[] = [];
			const tIdem = makeTracker({ outcomes: outcomesIdem });
			const same = answeredAttempt({ request_id: "req-idem", account: ACCT_A });
			tIdem.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-idem" }));
			tIdem.onProvisionalReceipt(same);
			tIdem.onProvisionalReceipt({ ...same });
			tIdem.onProviderStreamEvent({ type: "message_stop" });
			expect(tIdem.finalize({ ok: true, message: { ...okMsg } })?.receipt).toEqual(same);
			expect(outcomesIdem).toHaveLength(1);
			expect(outcomesIdem[0]!.kind).toBe("attributed");
		}

		// 5. WS->SSE fallback after provisional WS receipt: MUST NOT leak WS receipt into SSE attempt!
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			const sock = {};
			t.onWsTurnStart({ socket: sock, requestId: "req-ws-1", responseId: "r-ws" });
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-ws-1", account: ACCT_A }));
			t.onAttemptReset(); // WS dropped, falling back to SSE
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-sse-2" }));
			// SSE succeeds with NO receipt -> must be unattributed, NEVER reusing ACCT_A!
			t.onProviderStreamEvent({ type: "response.completed", response: { id: "r-sse", status: "completed" } });
			const res = t.finalize({ ok: true, message: { ...okMsg } });
			expect(res?.receipt).toBeNull();
			expect(outcomes).toEqual([expect.objectContaining({ kind: "unattributed_ordinary", reason: "no_receipt" })]);
		}

		// 6. Prior-turn request_id replayed on the same persistent Codex WebSocket -> 0 attributed commits!
		{
			const sock = {};
			const o1: TurnOutcomeEvent[] = [];
			const t1 = makeTracker({ outcomes: o1 });
			t1.onWsTurnStart({ socket: sock, requestId: "req-turn-1", responseId: "r1" });
			t1.onProvisionalReceipt(answeredAttempt({ request_id: "req-turn-1", account: ACCT_A }));
			t1.onProviderStreamEvent({ type: "response.completed", response: { id: "r1", status: "completed" } });
			expect(t1.finalize({ ok: true, message: { ...okMsg } })?.receipt?.account).toBe(ACCT_A);

			const o2: TurnOutcomeEvent[] = [];
			const t2 = makeTracker({ outcomes: o2 });
			t2.onWsTurnStart({ socket: sock, requestId: "req-turn-1", responseId: "r2" }); // replayed request_id!
			t2.onProvisionalReceipt(answeredAttempt({ request_id: "req-turn-1", account: ACCT_A }));
			t2.onProviderStreamEvent({ type: "response.completed", response: { id: "r2", status: "completed" } });
			expect(t2.finalize({ ok: true, message: { ...okMsg } })?.receipt).toBeNull();
			expect(o2).toEqual([expect.objectContaining({ kind: "unattributed_ordinary", reason: "uncorrelated" })]);
		}

		// 7. Invalid live marker -> 0 attributed commits (invalid_receipt)
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-bad-marker" }));
			t.onProvisionalReceipt(answeredAttempt({ request_id: "req-bad-marker", account: "not-a-live-marker" }));
			t.onProviderStreamEvent({ type: "message_stop" });
			expect(t.finalize({ ok: true, message: { ...okMsg } })?.receipt).toBeNull();
			expect(outcomes).toEqual([
				expect.objectContaining({ kind: "unattributed_ordinary", reason: "invalid_receipt" }),
			]);
		}
	});

	it("discards provisional receipt (0 commits, 0 outcomes) on all 5 Pi completion gate failures", async () => {
		const validReceipt = answeredAttempt({ request_id: "req-g", account: ACCT_A });

		// Gate 2a: SSE EOF after valid correlated receipt BEFORE message_stop
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-g" }));
			t.onProvisionalReceipt(validReceipt);
			// No message_stop!
			expect(t.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } })).toBeNull();
			expect(outcomes).toEqual([]);
		}

		// Gate 2b: WS disconnect after valid correlated receipt BEFORE response.completed
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onWsTurnStart({ socket: {}, requestId: "req-g", responseId: "r1" });
			t.onProvisionalReceipt(validReceipt);
			t.onAttemptReset(); // disconnect
			expect(t.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } })).toBeNull();
			expect(outcomes).toEqual([]);
		}

		// Gate 3: Signal aborted even after terminal frame
		{
			const controller = new AbortController();
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ signal: controller.signal, outcomes });
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-g" }));
			t.onProvisionalReceipt(validReceipt);
			t.onProviderStreamEvent({ type: "message_stop" });
			controller.abort();
			expect(t.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } })).toBeNull();
			expect(outcomes).toEqual([]);
		}

		// Gate 4: Post-terminal SDK error (stream.result() rejects after message_stop!)
		{
			const outcomes: TurnOutcomeEvent[] = [];
			const wrapped = wrapStreamWithProtocol3(
				(_m: { provider: string; id: string; api: string }, _c: unknown, opts?: any) => {
					opts.onResponse({ status: 200, headers: { "x-provimux-request-id": "req-g" } }, _m);
					opts.onProviderStreamEvent({ type: "message_stop" }, _m);
					return { result: () => Promise.reject(new Error("SDK post-terminal parse failure")) };
				},
				{ providerId: "provimux", isProtocol3: () => true, onOutcome: (e) => outcomes.push(e) },
			);
			await expect(
				wrapped({ provider: "provimux", id: "m", api: "anthropic-messages" }, {}).result(),
			).rejects.toThrow("SDK post-terminal parse failure");
			await Promise.resolve();
			expect(outcomes).toEqual([]);
		}

		// Gate 5: Error or aborted stopReason even after terminal frame
		for (const stopReason of ["error", "aborted"]) {
			const outcomes: TurnOutcomeEvent[] = [];
			const t = makeTracker({ outcomes });
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-g" }));
			t.onProvisionalReceipt(validReceipt);
			t.onProviderStreamEvent({ type: "message_stop" });
			expect(t.finalize({ ok: true, message: { role: "assistant", stopReason } })).toBeNull();
			expect(outcomes).toEqual([]);
		}
	});

	it("keeps built-in warm refreshes distinct from ordinary turns (never emits unattributed_ordinary)", () => {
		const outcomes: TurnOutcomeEvent[] = [];
		const t = makeTracker({ operation: "builtin_warm", outcomes });
		t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-warm" }));
		t.onProviderStreamEvent({ type: "message_stop" });
		const res = t.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } });
		expect(res?.operation).toBe("builtin_warm");
		expect(res?.receipt).toBeNull();
		expect(outcomes).toEqual([]);
	});
});

// =================================================================================================
// 6. Codex WebSocket receipt stripping & per-instance socket isolation
// =================================================================================================

describe("6. Codex WebSocket receipt stripping & per-instance socket isolation", () => {
	let server: Server;
	let baseUrl: string;
	const sockets = new Set<Socket>();
	let wsSeq = 0;
	const wsConnections: Array<{
		auth: string;
		chatgptAccountId: string | undefined;
		remotePort: number;
		closed: boolean;
	}> = [];
	const wsMessages: Array<{
		auth: string;
		remotePort: number;
		body: Record<string, unknown>;
	}> = [];
	const sseHits: Array<{ auth: string }> = [];
	let failWsForAuth: string | null = null;

	beforeAll(async () => {
		server = createServer((req: IncomingMessage, res: ServerResponse) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				const auth = String(req.headers.authorization ?? "");
				sseHits.push({ auth });
				const reqId = `sse-fb-${++wsSeq}`;
				const item = { type: "message", id: "m_sse", role: "assistant", status: "completed" };
				const receipt = answeredAttempt({
					request_id: reqId,
					account: marker(`sse-${auth}`),
					entry: "openai-codex/gpt-6.1-sol",
					api: "responses",
				});
				res.writeHead(200, { "content-type": "text/event-stream", "X-Provimux-Request-Id": reqId });
				res.write(
					`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r_sse", status: "in_progress" } })}\n\n`,
				);
				res.write(
					`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } })}\n\n`,
				);
				res.write(
					`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "sse-ok" })}\n\n`,
				);
				res.write(
					`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { ...item, content: [{ type: "output_text", text: "sse-ok", annotations: [] }] } })}\n\n`,
				);
				res.write(sseAnsweredFrame(receipt));
				res.write(
					`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r_sse", status: "completed", usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`,
				);
				res.end();
			});
		});

		server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
			const auth = String(req.headers.authorization ?? "");
			if (failWsForAuth && auth === failWsForAuth) {
				socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			sockets.add(socket);
			const conn = {
				auth,
				chatgptAccountId:
					typeof req.headers["chatgpt-account-id"] === "string" ? req.headers["chatgpt-account-id"] : undefined,
				remotePort: socket.remotePort ?? 0,
				closed: false,
			};
			wsConnections.push(conn);
			socket.on("close", () => {
				conn.closed = true;
				sockets.delete(socket);
			});
			acceptWebSocket(req, socket, (send, text) => {
				const parsed = JSON.parse(text) as Record<string, unknown>;
				wsMessages.push({ auth, remotePort: conn.remotePort, body: parsed });
				const turnId = ++wsSeq;
				const reqId = `ws-iso-${turnId}`;
				const respId = `resp_${turnId}`;
				const item = { type: "message", id: `msg_${turnId}`, role: "assistant", status: "completed" };
				send(
					JSON.stringify({
						type: "response.created",
						response: { id: respId, status: "in_progress" },
						provimux_request_id: reqId,
						cpa_auth_kind: "oauth",
						cpa_auth_provider: "codex",
					}),
				);
				send(
					JSON.stringify({
						type: "response.output_item.added",
						output_index: 0,
						item: { ...item, status: "in_progress", content: [] },
					}),
				);
				send(
					JSON.stringify({
						type: "response.output_text.delta",
						item_id: item.id,
						output_index: 0,
						content_index: 0,
						delta: "ws-ok",
					}),
				);
				send(
					JSON.stringify({
						type: "response.output_item.done",
						output_index: 0,
						item: { ...item, content: [{ type: "output_text", text: "ws-ok", annotations: [] }] },
					}),
				);
				send(
					wsAnsweredFrame(
						answeredAttempt({
							request_id: reqId,
							account: marker(`ws-${auth}`),
							entry: "openai-codex/gpt-6.1-sol",
							api: "responses",
						}),
					),
				);
				send(
					JSON.stringify({
						type: "response.completed",
						response: {
							id: respId,
							status: "completed",
							usage: {
								input_tokens: 3,
								output_tokens: 1,
								total_tokens: 4,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					}),
				);
			});
		});

		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		for (const s of sockets) s.destroy();
		server.closeAllConnections();
		await new Promise((r) => server.close(r));
	});

	it("isolates sockets, continuation, SSE fallback, and instance-scoped close across two instances sharing URL + copied sessionId, while omitting wire chatgpt-account-id and stripping WS receipts", async () => {
		wsConnections.length = 0;
		wsMessages.length = 0;
		sseHits.length = 0;
		failWsForAuth = null;

		const dirA = mkTempDir("pi-ws-iso-a-");
		const dirB = mkTempDir("pi-ws-iso-b-");
		const streamsA = await loadProvimuxCodexStreams(["provimux"], { instanceId: "inst-a", agentDir: dirA });
		const streamsB = await loadProvimuxCodexStreams(["provimux"], { instanceId: "inst-b", agentDir: dirB });
		const wrappedA = wrapStreamWithProtocol3(streamsA.streamSimple, {
			providerId: "provimux",
			isProtocol3: () => true,
			isCodex: true,
		});
		const wrappedB = wrapStreamWithProtocol3(streamsB.streamSimple, {
			providerId: "provimux",
			isProtocol3: () => true,
			isCodex: true,
		});

		const codexModel: Model<Api> = {
			id: "gpt-6.1-sol",
			name: "gpt-6.1-sol",
			api: PROVIMUX_CODEX_API as Api,
			provider: "provimux",
			baseUrl: `${baseUrl}/v1`,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1000,
		} as Model<Api>;

		const sharedSessionId = "copied-session-123";
		const seenEventsA: Array<Record<string, unknown>> = [];
		const ctx1: Context = { messages: [{ role: "user", content: "turn 1", timestamp: 0 }] };

		try {
			// Turn 1 on A and Turn 1 on B with IDENTICAL sessionId + URL, distinct plain API keys:
			const msgA1 = await wrappedA(codexModel, ctx1, {
				apiKey: "sk-key-a",
				transport: "websocket-cached",
				sessionId: sharedSessionId,
				onProviderStreamEvent: (d) => {
					if (d && typeof d === "object") seenEventsA.push(d as Record<string, unknown>);
				},
			} as SimpleStreamOptions).result();
			const msgB1 = await wrappedB(codexModel, ctx1, {
				apiKey: "sk-key-b",
				transport: "websocket-cached",
				sessionId: sharedSessionId,
			} as SimpleStreamOptions).result();
			await Promise.resolve();

			// Receipts stripped before Pi sees events (no provimux.answered_attempt and no provimux_request_id on response.created):
			expect(seenEventsA.some((e) => e.type === "provimux.answered_attempt")).toBe(false);
			expect(seenEventsA.find((e) => e.type === "response.created")).not.toHaveProperty("provimux_request_id");
			expect(confirmedAttemptOf(msgA1)?.receipt?.account).toBe(marker("ws-Bearer sk-key-a"));
			expect(confirmedAttemptOf(msgB1)?.receipt?.account).toBe(marker("ws-Bearer sk-key-b"));

			// Two separate sockets opened; plain gateway keys omit wire `chatgpt-account-id`!
			expect(wsConnections).toHaveLength(2);
			expect(wsConnections[0]!.remotePort).not.toBe(wsConnections[1]!.remotePort);
			expect(wsConnections.map((c) => c.auth)).toEqual(["Bearer sk-key-a", "Bearer sk-key-b"]);
			expect(wsConnections.every((c) => c.chatgptAccountId === undefined)).toBe(true);

			// Closing A's sockets closes ONLY A's socket; B's socket stays open and reusable!
			streamsA.closeOpenAICodexWebSocketSessions(sharedSessionId);
			await vi.waitFor(() => expect(wsConnections[0]!.closed).toBe(true));
			expect(wsConnections[1]!.closed).toBe(false);

			// B's second turn reuses B's still-open socket with B's continuation!
			const ctx2: Context = {
				messages: [
					{ role: "user", content: "turn 1", timestamp: 0 },
					msgB1,
					{ role: "user", content: "turn 2", timestamp: 1 },
				],
			};
			const msgB2 = await wrappedB(codexModel, ctx2, {
				apiKey: "sk-key-b",
				transport: "websocket-cached",
				sessionId: sharedSessionId,
			} as SimpleStreamOptions).result();
			expect(msgB2.stopReason).toBe("stop");
			expect(wsConnections).toHaveLength(2); // Reused B's existing socket!
			expect(wsMessages.at(-1)?.remotePort).toBe(wsConnections[1]!.remotePort);

			// Independent SSE failover: if A's WS fails, A falls back to SSE while B keeps using WS!
			failWsForAuth = "Bearer sk-key-a";
			const msgAFallback = await wrappedA(codexModel, ctx1, {
				apiKey: "sk-key-a",
				transport: "websocket-cached",
				sessionId: sharedSessionId,
			} as SimpleStreamOptions).result();
			await Promise.resolve();
			expect(msgAFallback.stopReason).toBe("stop");
			expect(sseHits).toEqual([{ auth: "Bearer sk-key-a" }]);
			expect(confirmedAttemptOf(msgAFallback)?.receipt?.account).toBe(marker("sse-Bearer sk-key-a"));

			// B still uses WS (not poisoned by A's SSE fallback for the identical sessionId!):
			const msgB3 = await wrappedB(codexModel, ctx1, {
				apiKey: "sk-key-b",
				transport: "websocket-cached",
				sessionId: sharedSessionId,
			} as SimpleStreamOptions).result();
			expect(msgB3.stopReason).toBe("stop");
			expect(sseHits).toEqual([{ auth: "Bearer sk-key-a" }]); // B never fell back to SSE!
		} finally {
			streamsA.closeOpenAICodexWebSocketSessions();
			streamsB.closeOpenAICodexWebSocketSessions();
		}
	});

	it("computeCodexPartitionKey varies on instanceId, agentDir, wsUrl, apiKey, and jwtAccountId; patched source drops process-global cleanup", async () => {
		const base = {
			instanceId: "i1",
			canonicalAgentDir: "/tmp/a",
			wsUrl: "ws://127.0.0.1:9999/v1/responses",
			effectiveApiKey: "sk-1",
			jwtAccountId: "",
		};
		const k0 = computeCodexPartitionKey(base);
		expect(k0).toMatch(/^pmx:i1:[0-9a-f]{32}$/);
		expect(computeCodexPartitionKey({ ...base, instanceId: "i2" })).not.toBe(k0);
		expect(computeCodexPartitionKey({ ...base, canonicalAgentDir: "/tmp/b" })).not.toBe(k0);
		expect(computeCodexPartitionKey({ ...base, wsUrl: "ws://127.0.0.1:9998/v1/responses" })).not.toBe(k0);
		expect(computeCodexPartitionKey({ ...base, effectiveApiKey: "sk-2" })).not.toBe(k0);
		expect(computeCodexPartitionKey({ ...base, jwtAccountId: "acct-jwt" })).not.toBe(k0);

		// Verify generated source contains NO `registerSessionResourceCleanup(` call!
		const { readFileSync } = await import("node:fs");
		const origPath = resolveOriginalCodexModulePath().path;
		const patched = patchCodexSource(readFileSync(origPath, "utf8"), ["provimux"]);
		expect(patched).not.toMatch(/registerSessionResourceCleanup\s*\(/);
		expect(patched).toContain("closeScopedCodexWebSocketSessions");
	});
});

// =================================================================================================
// 7. Regime-aware settlement (`extensions/settle.ts`)
// =================================================================================================

describe("7. Regime-aware settlement from ConfirmedAttempt + ReadingsCatalog", () => {
	const catalog = catalogOf(exampleDataset());

	function attempt(opts: {
		entry: Ref | null;
		api?: string | null;
		billing_mode?: string | null;
		block_ttls?: readonly ("5m" | "1h" | null)[] | null;
		write_tokens?: { "5m": number | null; "1h": number | null } | null;
		dispatchAt?: string;
		sentServiceTier?: string | null;
		sentBody?: unknown;
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
	}): ConfirmedAttempt {
		const ts = opts.dispatchAt ?? "2027-01-10T06:00:00.000Z";
		return {
			version: 3,
			providerId: "provimux",
			modelId: "m",
			registeredApi: "anthropic-messages",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: ts,
			completedAt: ts,
			receipt: answeredAttempt({
				account: marker("settle-regime"),
				entry: opts.entry,
				api: opts.api === undefined ? "responses" : opts.api,
				billing_mode: opts.billing_mode ?? null,
				block_ttls: opts.block_ttls ?? null,
				write_tokens: opts.write_tokens ?? null,
			}),
			auth: null,
			sentBody: opts.sentBody,
			sentServiceTier: opts.sentServiceTier ?? null,
			usage: opts.usage,
			stopReason: "stop",
		};
	}

	it("handles >200K (acme/acme-large) and >272K (amazon-bedrock/global.openai.gpt-6.2-astra) context thresholds cleanly", () => {
		const at200k = settleConfirmedAttempt(
			catalog,
			attempt({ entry: "acme/acme-large", usage: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 } }),
		)!;
		const over200k = settleConfirmedAttempt(
			catalog,
			attempt({ entry: "acme/acme-large", usage: { input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0 } }),
		)!;
		expect(at200k.cost.input).toBeCloseTo((200_000 * 2) / 1e6, 9);
		expect(over200k.cost.input).toBeCloseTo((200_001 * 4) / 1e6, 9);

		const at272k = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: "amazon-bedrock/global.openai.gpt-6.2-astra",
				usage: { input: 272_000, output: 1_000, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		const over272k = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: "amazon-bedrock/global.openai.gpt-6.2-astra",
				usage: { input: 272_001, output: 1_000, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(at272k.cost.input).toBeCloseTo((272_000 * 8) / 1e6, 9);
		expect(at272k.cost.output).toBeCloseTo((1_000 * 40) / 1e6, 9);
		expect(over272k.cost.input).toBeCloseTo((272_001 * 16) / 1e6, 9);
		expect(over272k.cost.output).toBeCloseTo((1_000 * 60) / 1e6, 9);
	});

	it("settles included vs usage_credits vs null billing_mode without backfilling null from forecast, and never backfills receipt.api: null", () => {
		const ref = "claude-subscription/claude-fable-5-2" as Ref;
		const u = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 };

		const inc = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: "messages", billing_mode: "included", usage: u }),
		)!;
		expect(inc.billing).toBe("included");
		expect(inc.cost.total).toBeCloseTo((1000 * 8 + 1000 * 40) / 1e6, 12);

		const cred = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: "messages", billing_mode: "usage_credits", usage: u }),
		)!;
		expect(cred.billing).toBe("per_use");

		const nul = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: "messages", billing_mode: null, usage: u }),
		)!;
		expect(nul.billing).toBeNull();

		// receipt.api === null MUST NOT backfill from registeredApi ("anthropic-messages"):
		// Claude multi-bucket write settlement does not invent api: "messages" when receipt.api is null.
		const nullApi = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: null, billing_mode: null, block_ttls: ["1h"], usage: { ...u, cacheWrite: 1000 } }),
		)!;
		expect(nullApi.billing).toBeNull();
	});

	it("never coerces unknown region to 'global' on google-vertex and applies observeCacheBody when explicit region is supplied", () => {
		const ref = "openai/gpt-6.2-astra" as Ref;
		const vertexRef = "google-vertex/claude-fable-5-2@default" as Ref;
		const u = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 1000 };

		// Unknown/absent region on non-anthropic/openai providers (e.g. google-vertex) stays undefined -> priceUnknown: true ($0).
		const unknownRegion = settleConfirmedAttempt(
			catalog,
			attempt({ entry: vertexRef, api: "messages", block_ttls: ["1h"], usage: u }),
		)!;
		expect(unknownRegion.priceUnknown).toBe(true);
		expect(unknownRegion.cost.total).toBe(0);

		// Explicit null region on openai also fails closed -> priceUnknown: true ($0).
		const explicitNull = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: "responses", sentBody: { prompt_cache_options: { ttl: "12h" } }, usage: u }),
			{ region: null },
		)!;
		expect(explicitNull.priceUnknown).toBe(true);
		expect(explicitNull.cost.total).toBe(0);

		// Explicit region: "global" + observeCacheBody("12h") -> $8 in, $40 out, $20 write (12h)!
		const global12h = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: "responses", sentBody: { prompt_cache_options: { ttl: "12h" } }, usage: u }),
			{ region: "global" },
		)!;
		expect(global12h.priceUnknown).toBe(false);
		expect(global12h.cost.input).toBeCloseTo((1000 * 8) / 1e6, 12);
		expect(global12h.cost.output).toBeCloseTo((1000 * 40) / 1e6, 12);
		expect(global12h.cost.cacheWrite).toBeCloseTo((1000 * 20) / 1e6, 12);

		// Explicit region: "regional" + observeCacheBody("30m") -> $8.8 in, $44 out, $11 write (30m)!
		const regional30m = settleConfirmedAttempt(
			catalog,
			attempt({ entry: ref, api: "responses", sentBody: { prompt_cache_options: { ttl: "30m" } }, usage: u }),
			{ region: "regional" },
		)!;
		expect(regional30m.priceUnknown).toBe(false);
		expect(regional30m.cost.input).toBeCloseTo((1000 * 8.8) / 1e6, 12);
		expect(regional30m.cost.output).toBeCloseTo((1000 * 44) / 1e6, 12);
		expect(regional30m.cost.cacheWrite).toBeCloseTo((1000 * 11) / 1e6, 12);
	});

	it("settles Claude multi-bucket cache writes (all-equal TTL, mixed split, mixed unsplit, and zero cacheWrite)", () => {
		const ref = "claude-subscription/claude-fable-5-2" as Ref;
		const all1h = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: ref,
				api: "messages",
				block_ttls: ["1h", "1h"],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000 },
			}),
		)!;
		expect(all1h.writeUsd).toBeCloseTo(0.016, 12);
		expect(all1h.priceUnknown).toBe(false);

		const mixedUnsplit = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: ref,
				api: "messages",
				block_ttls: ["5m", "1h"],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000 },
			}),
		)!;
		expect(mixedUnsplit.writeUsd).toBeNull();
		expect(mixedUnsplit.priceUnknown).toBe(true);

		const mixedSplit = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: ref,
				api: "messages",
				block_ttls: ["5m", "1h"],
				write_tokens: { "5m": 400, "1h": 600 },
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000 },
			}),
		)!;
		expect(mixedSplit.writeUsd).toBeCloseTo((400 * 10 + 600 * 16) / 1e6, 12);
		expect(mixedSplit.priceUnknown).toBe(false);

		const zeroWrite = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: ref,
				api: "messages",
				block_ttls: ["5m", "1h"],
				usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(zeroWrite.writeUsd).toBe(0);
		expect(zeroWrite.priceUnknown).toBe(false);
	});

	it("settles UTC peak/off-peak windows (alibaba/deepseek-v4.1-flash) and Fast/Ultrafast + date_range tiers", () => {
		const u = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 };
		// alibaba/deepseek-v4.1-flash: 14:00-24:00 UTC off-peak ($0.15/$0.60) vs 08:00 UTC peak ($0.30/$1.20)
		const peak = settleConfirmedAttempt(
			catalog,
			attempt({ entry: "alibaba/deepseek-v4.1-flash", dispatchAt: "2027-01-10T08:00:00.000Z", usage: u }),
		)!;
		const offPeak = settleConfirmedAttempt(
			catalog,
			attempt({ entry: "alibaba/deepseek-v4.1-flash", dispatchAt: "2027-01-10T16:00:00.000Z", usage: u }),
		)!;
		expect(peak.cost.input).toBeCloseTo(0.3, 12);
		expect(peak.cost.output).toBeCloseTo(1.2, 12);
		expect(offPeak.cost.input).toBeCloseTo(0.15, 12);
		expect(offPeak.cost.output).toBeCloseTo(0.6, 12);

		// amazon-bedrock/global.openai.gpt-6.2-astra ultrafast before vs after 2027-03-01:
		const ultraBefore = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: "amazon-bedrock/global.openai.gpt-6.2-astra",
				dispatchAt: "2027-02-28T12:00:00.000Z",
				sentServiceTier: "ultrafast",
				usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		const ultraAfter = settleConfirmedAttempt(
			catalog,
			attempt({
				entry: "amazon-bedrock/global.openai.gpt-6.2-astra",
				dispatchAt: "2027-03-01T12:00:00.000Z",
				sentServiceTier: "ultrafast",
				usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(ultraBefore.cost.input).toBeCloseTo((1000 * 24) / 1e6, 12);
		expect(ultraBefore.cost.output).toBeCloseTo((1000 * 120) / 1e6, 12);
		expect(ultraAfter.cost.input).toBeCloseTo((1000 * 48) / 1e6, 12);
		expect(ultraAfter.cost.output).toBeCloseTo((1000 * 240) / 1e6, 12);
	});
});

describe("response.incomplete max_output_tokens handling", () => {
	const mkReceipt = (reqId: string, acct = marker("inc-primary")) =>
		answeredAttempt({
			request_id: reqId,
			attempt_id: "att-1",
			account: acct,
			entry: "openai/gpt-5",
			api: "responses",
		});

	const lengthMsg = { stopReason: "length", usage: { input: 40, output: 16, cacheRead: 100_000, cacheWrite: 0 } };

	it("keeper_paid emits attributed when receipt precedes response.incomplete (max_output_tokens) and unattributed no_receipt when absent", () => {
		const attributed: KeeperAttemptOutcome[] = [];
		const ordinary: TurnOutcomeEvent[] = [];
		const tAttr = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "keeper_paid",
			protocolNegotiated: true,
			onKeeperOutcome: (e) => attributed.push(e),
			onOutcome: (e) => ordinary.push(e),
		});
		const rec = mkReceipt("req-inc-1");
		tAttr.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-inc-1" }));
		tAttr.onProvisionalReceipt(rec);
		tAttr.onProviderStreamEvent({
			type: "response.incomplete",
			response: { id: "r1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
		});
		const confirmed = tAttr.finalize({ ok: true, message: lengthMsg });
		expect(confirmed?.receipt).toEqual(rec);
		expect(confirmed?.stopReason).toBe("length");
		expect(ordinary).toHaveLength(0);
		expect(attributed).toHaveLength(1);
		expect(attributed[0]?.kind).toBe("attributed");

		const unattributed: KeeperAttemptOutcome[] = [];
		const tNoRec = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "keeper_paid",
			protocolNegotiated: true,
			onKeeperOutcome: (e) => unattributed.push(e),
		});
		tNoRec.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-inc-2" }));
		tNoRec.onProviderStreamEvent({
			type: "response.incomplete",
			response: { id: "r2", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
		});
		const unconf = tNoRec.finalize({ ok: true, message: lengthMsg });
		expect(unconf?.receipt).toBeNull();
		expect(unconf?.unattributedReason).toBe("no_receipt");
		expect(unattributed).toEqual([
			expect.objectContaining({
				kind: "unattributed",
				reason: "no_receipt",
				attempt: expect.objectContaining({ stopReason: "length" }),
			}),
		]);
	});

	it("ordinary turns finalize uniformly on response.incomplete (max_output_tokens) and on response.completed/done with incomplete max_output_tokens", () => {
		const events: TurnOutcomeEvent[] = [];
		for (const [idx, type] of (["response.incomplete", "response.completed", "response.done"] as const).entries()) {
			const reqId = `req-ord-${idx}`;
			const t = new AttemptTracker({
				providerId: "provimux",
				modelId: "gpt-5",
				registeredApi: "openai-responses",
				operation: "ordinary",
				protocolNegotiated: true,
				onOutcome: (e) => events.push(e),
			});
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": reqId }));
			t.onProvisionalReceipt(mkReceipt(reqId));
			t.onProviderStreamEvent({
				type,
				response: { id: `r-${idx}`, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			});
			expect(t.finalize({ ok: true, message: lengthMsg })?.receipt?.request_id).toBe(reqId);
		}
		expect(events.map((e) => e.kind)).toEqual(["attributed", "attributed", "attributed"]);

		// response.completed carrying status "incomplete" with content_filter fails closed (term = -1).
		const rejected: KeeperAttemptOutcome[] = [];
		const tBadStatus = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "keeper_paid",
			protocolNegotiated: true,
			onKeeperOutcome: (e) => rejected.push(e),
		});
		tBadStatus.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-bad-st" }));
		tBadStatus.onProvisionalReceipt(mkReceipt("req-bad-st"));
		tBadStatus.onProviderStreamEvent({
			type: "response.completed",
			response: { id: "r-bad", status: "incomplete", incomplete_details: { reason: "content_filter" } },
		});
		expect(tBadStatus.finalize({ ok: true, message: lengthMsg })).toBeNull();
		expect(rejected).toHaveLength(0);
	});

	it("validates wsResId identically on response.incomplete (max_output_tokens)", () => {
		const sock = {};
		const okOut: KeeperAttemptOutcome[] = [];
		const tOk = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-5",
			registeredApi: "openai-codex-responses",
			operation: "keeper_paid",
			protocolNegotiated: true,
			onKeeperOutcome: (e) => okOut.push(e),
		});
		tOk.onWsTurnStart({ socket: sock, requestId: "ws-1", responseId: "resp-ws-1" });
		tOk.onProvisionalReceipt(mkReceipt("ws-1"));
		tOk.onProviderStreamEvent({
			type: "response.incomplete",
			response: { id: "resp-ws-1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
		});
		expect(tOk.finalize({ ok: true, message: lengthMsg })?.receipt?.request_id).toBe("ws-1");
		expect(okOut[0]?.kind).toBe("attributed");

		const badOut: KeeperAttemptOutcome[] = [];
		const tMismatch = new AttemptTracker({
			providerId: "provimux",
			modelId: "gpt-5",
			registeredApi: "openai-codex-responses",
			operation: "keeper_paid",
			protocolNegotiated: true,
			onKeeperOutcome: (e) => badOut.push(e),
		});
		tMismatch.onWsTurnStart({ socket: sock, requestId: "ws-2", responseId: "resp-ws-2" });
		tMismatch.onProvisionalReceipt(mkReceipt("ws-2"));
		tMismatch.onProviderStreamEvent({
			type: "response.incomplete",
			response: { id: "resp-ws-other", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
		});
		expect(tMismatch.finalize({ ok: true, message: lengthMsg })).toBeNull();
		expect(badOut).toHaveLength(0);
	});

	it("resets tracker state and emits no outcome for response.incomplete without max_output_tokens or with error", () => {
		const payloads = [
			{
				type: "response.incomplete",
				response: { id: "r1", status: "incomplete", incomplete_details: { reason: "content_filter" } },
			},
			{
				type: "response.incomplete",
				response: { id: "r2", status: "incomplete", incomplete_details: { reason: "interrupted" } },
			},
			{ type: "response.incomplete", response: { id: "r3", status: "incomplete" } },
			{ type: "response.incomplete" },
			{
				type: "response.incomplete",
				response: {
					id: "r4",
					status: "incomplete",
					error: { message: "boom" },
					incomplete_details: { reason: "max_output_tokens" },
				},
			},
		];
		for (const [idx, payload] of payloads.entries()) {
			const out: KeeperAttemptOutcome[] = [];
			const t = new AttemptTracker({
				providerId: "provimux",
				modelId: "gpt-5",
				registeredApi: "openai-responses",
				operation: "keeper_paid",
				protocolNegotiated: true,
				onKeeperOutcome: (e) => out.push(e),
			});
			t.onHttpAttemptStart(new Headers({ "x-provimux-request-id": `req-rst-${idx}` }));
			t.onProvisionalReceipt(mkReceipt(`req-rst-${idx}`));
			t.onProviderStreamEvent(payload);
			expect(t.finalize({ ok: true, message: lengthMsg })).toBeNull();
			expect(out).toHaveLength(0);
		}
	});
});

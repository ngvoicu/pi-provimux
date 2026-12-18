// The pinned Responses summary: which formats a gateway pins, how long it keeps its record of a conversation, what
// the bridge tells Keeper, and how a guarded Responses send is carried — tracked as `keeper_paid`, its receipt
// reported to Keeper alone, sent exactly once.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { stream as openaiResponsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, describe, expect, it } from "vitest";
import { AttemptTracker, type SentAttemptHandle } from "../extensions/attempt-tracker.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import type { ConfirmedTurnOutcomeEvent, KeeperFetchMode, KeeperTurnOutcome } from "../extensions/bridge-contract.ts";
import { KEEPER_PIN_PATHS, PROVIDER_ID } from "../extensions/config.ts";
import {
	fetchGatewaySources,
	type GatewaySources,
	GatewayState,
	parseKeeperPinFormats,
	parseKeeperRecord,
} from "../extensions/gateway.ts";
import { registerNativeApiWrap } from "../extensions/native-api-wrap.ts";
import {
	createProtocol3Fetch,
	isGuardedKeeperTarget,
	PROVIMUX_KEEPER_PIN_HEADER,
	wrapStreamWithProtocol3,
} from "../extensions/protocol3-transport.ts";
import { canonicalDir, ReadingsClient } from "../extensions/readings/index.ts";
import { attachModelBinding, type ModelBinding } from "../extensions/runtime.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { answeredAttempt, hasProtocol3Header, marker, sseAnsweredFrame } from "./provimux-fixture.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];
const disposers: Array<() => void> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dispose of disposers.splice(0)) dispose();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ACCOUNT = marker("responses-pin");
const ENTRY = "openai/gpt-6.2-astra";
const MODEL_ID = "gpt-6.2-astra";
const SESSION_ID = "session-responses-pin";
/** The gateway's fixed refusal body (`internal/provimux/keeperpin/pin.go`). */
const REFUSAL_BODY = `{"type":"error","error":{"type":"provimux_keeper_pin_refused","message":"The requested account cannot serve this conversation."}}`;

/** A protocol-3 `GET /v1/models` body, with `keeper_pin` set to `keeperPin` unless that is `"omitted"`. */
const protocol3List = (keeperPin: unknown, topLevel: Record<string, unknown> = {}) => ({
	object: "list",
	gateway_protocol: 3,
	data: [{ id: MODEL_ID, object: "model", owned_by: "openai", accounts: [] }],
	...(keeperPin === "omitted" ? {} : { keeper_pin: keeperPin }),
	...topLevel,
});

const RECORD_LIFETIME = { keeper_record: "lifetime" };

const sourcesFor = (list: unknown) =>
	fetchGatewaySources("http://gw.invalid/v1/models", "sk-test", 1_000, undefined, (async () =>
		Response.json(list)) as unknown as typeof fetch);

function miniEvents() {
	const listeners = new Map<string, Set<(raw: unknown) => void>>();
	return {
		on(channel: string, listener: (raw: unknown) => void) {
			const set = listeners.get(channel) ?? new Set();
			set.add(listener);
			listeners.set(channel, set);
			return () => set.delete(listener);
		},
		emit(channel: string, raw: unknown) {
			for (const listener of [...(listeners.get(channel) ?? [])]) listener(raw);
		},
	};
}

/** A bridge host on `baseUrlInput` whose gateway state the test sets; settled past `session_start` by default. */
function bridgeHost(baseUrlInput = "http://gw.invalid", { settled = true } = {}) {
	const dir = makeTempDir("pipmx-responses-pin-");
	const gateway = new GatewayState();
	const readingsClient = new ReadingsClient({ agentDir: dir, offline: () => true });
	const host = new ProvimuxBridgeHost({
		pi: { events: miniEvents() } as never,
		agentDir: dir,
		gateway,
		readingsClient,
		lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() }),
		hasStartRecord: () => true,
		isSessionStartSettled: () => settled,
		getConnection: () => ({ baseUrlInput, apiKey: "sk-test" }),
		getModelById: () => undefined,
	});
	disposers.push(() => host.dispose());
	return { gateway, host };
}

describe("keeper_pin on the protocol-3 model list", () => {
	it("names the formats a gateway pins; a list without it pins Claude Messages only", () => {
		expect(parseKeeperPinFormats({ keeper_pin: ["messages", "responses"] })).toEqual(["messages", "responses"]);
		expect(parseKeeperPinFormats({ keeper_pin: ["responses", "messages", "responses"] })).toEqual([
			"messages",
			"responses",
		]);
		expect(parseKeeperPinFormats({ keeper_pin: ["messages"] })).toEqual(["messages"]);
		expect(parseKeeperPinFormats({ keeper_pin: ["responses"] })).toEqual(["responses"]);
		expect(parseKeeperPinFormats({ keeper_pin: [] })).toEqual([]);
		expect(parseKeeperPinFormats({})).toEqual(["messages"]);
		// A name this version does not know is skipped, not a reason to distrust the rest.
		expect(parseKeeperPinFormats({ keeper_pin: ["messages", "chat_completions"] })).toEqual(["messages"]);
	});

	it("pins nothing for a keeper_pin that is not an array of strings", () => {
		for (const malformed of [
			null,
			true,
			"responses",
			{ responses: true },
			1,
			["responses", 1],
			[null],
			[["messages"]],
		])
			expect(parseKeeperPinFormats({ keeper_pin: malformed }), JSON.stringify(malformed)).toEqual([]);
		// Names are exact: no case folding, no trimming.
		expect(parseKeeperPinFormats({ keeper_pin: ["Responses", " messages"] })).toEqual([]);
	});

	it("reads it from the list a protocol-3 gateway serves, and never from a list without protocol 3", async () => {
		expect((await sourcesFor(protocol3List(["messages", "responses"]))).keeperPinFormats).toEqual([
			"messages",
			"responses",
		]);
		expect((await sourcesFor(protocol3List("omitted"))).keeperPinFormats).toEqual(["messages"]);
		expect((await sourcesFor(protocol3List([]))).keeperPinFormats).toEqual([]);
		expect((await sourcesFor(protocol3List("responses"))).keeperPinFormats).toEqual([]);
		const plain = await sourcesFor({ object: "list", data: [{ id: MODEL_ID }], keeper_pin: ["responses"] });
		expect(plain.protocol).toEqual({ supported: false, reason: "not_protocol_3" });
		expect(plain.keeperPinFormats).toEqual([]);
		expect(Object.isFrozen((await sourcesFor(protocol3List(["responses"]))).keeperPinFormats)).toBe(true);
	});
});

describe("the bridge tells Keeper each format and its guarded endpoint", () => {
	it("exposes keeperPinFormats and keeperResponsesUrl beside the Messages fields", async () => {
		const { gateway, host } = bridgeHost("http://gw.invalid:8318/root/v1");
		gateway.set(await sourcesFor(protocol3List(["messages", "responses"])));
		const capabilities = host.bridge.getCapabilities();
		expect(capabilities).toMatchObject({
			protocol: { supported: true, version: 3 },
			keeperPinSupported: true,
			keeperPinFormats: ["messages", "responses"],
			keeperMessagesUrl: "http://gw.invalid:8318/root/v1/provimux/keeper/messages",
			keeperResponsesUrl: "http://gw.invalid:8318/root/v1/provimux/keeper/responses",
		});
		expect(capabilities.endpoints).toMatchObject({
			keeperMessagesUrl: capabilities.keeperMessagesUrl,
			keeperResponsesUrl: capabilities.keeperResponsesUrl,
		});
		expect(Object.isFrozen(capabilities.keeperPinFormats)).toBe(true);
	});

	it("keeps keeperPinSupported meaning the Messages pin, so a Responses-only gateway never turns it on", async () => {
		const { gateway, host } = bridgeHost();
		const cases: Array<[unknown, boolean, readonly string[]]> = [
			["omitted", true, ["messages"]],
			[["messages"], true, ["messages"]],
			[["responses"], false, ["responses"]],
			[[], false, []],
			[{ messages: true }, false, []],
		];
		for (const [keeperPin, messagesPinned, formats] of cases) {
			gateway.set(await sourcesFor(protocol3List(keeperPin)));
			const capabilities = host.bridge.getCapabilities();
			expect(
				{ pin: capabilities.keeperPinSupported, formats: capabilities.keeperPinFormats },
				JSON.stringify(keeperPin),
			).toEqual({ pin: messagesPinned, formats });
			// The URL is the gateway's address, known either way; the formats say whether it pins.
			expect(capabilities.keeperResponsesUrl).toBe("http://gw.invalid/v1/provimux/keeper/responses");
		}
	});

	it("names no format while rebinding, without protocol 3, or once disposed", async () => {
		const { gateway, host } = bridgeHost();
		gateway.set(await sourcesFor(protocol3List(["messages", "responses"])));
		gateway.beginRebind();
		expect(host.bridge.getCapabilities()).toMatchObject({
			rebindPending: true,
			keeperPinSupported: false,
			keeperPinFormats: [],
			keeperResponsesUrl: "http://gw.invalid/v1/provimux/keeper/responses",
		});
		gateway.set(await sourcesFor({ object: "list", data: [], keeper_pin: ["messages", "responses"] }));
		expect(host.bridge.getCapabilities()).toMatchObject({ keeperPinSupported: false, keeperPinFormats: [] });
		host.dispose();
		expect(host.bridge.getCapabilities()).toMatchObject({
			keeperPinSupported: false,
			keeperPinFormats: [],
			keeperMessagesUrl: null,
			keeperResponsesUrl: null,
		});
	});
});

describe("keeper_record on the protocol-3 model list", () => {
	it("says lifetime only for the exact value; anything else, or no field, says nothing", () => {
		expect(parseKeeperRecord(RECORD_LIFETIME)).toBe("lifetime");
		expect(parseKeeperRecord({})).toBeUndefined();
		for (const other of [
			"Lifetime",
			" lifetime",
			"lifetime ",
			"12h",
			"affinity",
			"",
			null,
			true,
			1,
			["lifetime"],
			{},
		])
			expect(parseKeeperRecord({ keeper_record: other }), JSON.stringify(other)).toBeUndefined();
	});

	it("reads it from the list a protocol-3 gateway serves, beside keeper_pin and whatever that says", async () => {
		expect((await sourcesFor(protocol3List(["messages", "responses"], RECORD_LIFETIME))).keeperRecord).toBe(
			"lifetime",
		);
		for (const keeperPin of ["omitted", [], "responses"])
			expect((await sourcesFor(protocol3List(keeperPin, RECORD_LIFETIME))).keeperRecord).toBe("lifetime");
		const older = await sourcesFor(protocol3List(["messages", "responses"]));
		expect(older.protocol).toEqual({ supported: true, version: 3 });
		expect(Object.hasOwn(older, "keeperRecord")).toBe(false);
		expect((await sourcesFor(protocol3List("omitted", { keeper_record: "12h" }))).keeperRecord).toBeUndefined();
	});

	it("never reads it from a list without protocol 3, nor after a 406", async () => {
		const plain = await sourcesFor({ object: "list", data: [{ id: MODEL_ID }], ...RECORD_LIFETIME });
		expect(plain.protocol).toEqual({ supported: false, reason: "not_protocol_3" });
		expect(plain.keeperRecord).toBeUndefined();
		const refused = await fetchGatewaySources("http://gw.invalid/v1/models", "sk-test", 1_000, undefined, (async (
			_input: unknown,
			init?: RequestInit,
		) =>
			hasProtocol3Header(init?.headers)
				? new Response("", { status: 406 })
				: Response.json(protocol3List("omitted", RECORD_LIFETIME))) as unknown as typeof fetch);
		expect(refused.protocol).toEqual({ supported: false, reason: "http_406" });
		expect(refused.keeperRecord).toBeUndefined();
	});
});

describe("the bridge tells Keeper how long the gateway keeps its record", () => {
	it("publishes keeperRecord where the protocol-3 list says lifetime, and leaves it out where it does not", async () => {
		const { gateway, host } = bridgeHost();
		gateway.set(await sourcesFor(protocol3List([], RECORD_LIFETIME)));
		expect(host.bridge.getCapabilities()).toMatchObject({
			protocol: { supported: true, version: 3 },
			keeperPinFormats: [],
			keeperRecord: "lifetime",
		});
		for (const older of [protocol3List(["messages", "responses"]), protocol3List("omitted", { keeper_record: 1 })]) {
			gateway.set(await sourcesFor(older));
			const capabilities = host.bridge.getCapabilities();
			expect(capabilities.protocol).toEqual({ supported: true, version: 3 });
			expect(Object.hasOwn(capabilities, "keeperRecord"), JSON.stringify(older)).toBe(false);
		}
	});

	it("leaves it out before session_start settles, while rebinding, without protocol 3, and once disposed", async () => {
		const listed = await sourcesFor(protocol3List(["messages", "responses"], RECORD_LIFETIME));
		const unsettled = bridgeHost(undefined, { settled: false });
		unsettled.gateway.set(listed);
		expect(unsettled.host.bridge.getCapabilities().rebindPending).toBe(true);
		expect(unsettled.host.bridge.getCapabilities().keeperRecord).toBeUndefined();

		const { gateway, host } = bridgeHost();
		gateway.set(listed);
		expect(host.bridge.getCapabilities().keeperRecord).toBe("lifetime");
		gateway.beginRebind();
		expect(host.bridge.getCapabilities()).toMatchObject({ rebindPending: true, protocol: { supported: false } });
		expect(host.bridge.getCapabilities().keeperRecord).toBeUndefined();
		// The bridge holds the field to protocol 3 itself, whatever sources it is handed.
		const withoutProtocol3: GatewaySources = { ...listed, protocol: { supported: false, reason: "not_protocol_3" } };
		gateway.set(withoutProtocol3);
		expect(host.bridge.getCapabilities().keeperRecord).toBeUndefined();
		gateway.set(listed);
		expect(host.bridge.getCapabilities().keeperRecord).toBe("lifetime");
		host.dispose();
		expect(host.bridge.getCapabilities().keeperRecord).toBeUndefined();
	});
});

describe("which requests count as guarded Keeper sends", () => {
	it("matches each guarded endpoint exactly, and never the ordinary /v1/responses", () => {
		const guarded = (url: string) => isGuardedKeeperTarget(url);
		expect(guarded(`http://gw.invalid${KEEPER_PIN_PATHS.responses}`)).toBe(true);
		expect(guarded(`http://gw.invalid${KEEPER_PIN_PATHS.responses}/`)).toBe(true);
		expect(guarded(`http://gw.invalid/root${KEEPER_PIN_PATHS.responses}?stream=1`)).toBe(true);
		expect(guarded(`http://gw.invalid${KEEPER_PIN_PATHS.messages}`)).toBe(true);
		expect(guarded("http://gw.invalid/v1/responses")).toBe(false);
		expect(guarded("http://gw.invalid/v1/responses/compact")).toBe(false);
		expect(guarded(`http://gw.invalid${KEEPER_PIN_PATHS.responses}/compact`)).toBe(false);
		expect(guarded(`http://gw.invalid${KEEPER_PIN_PATHS.responses}x`)).toBe(false);
		expect(
			isGuardedKeeperTarget("http://gw.invalid/v1/responses", { headers: { [PROVIMUX_KEEPER_PIN_HEADER]: "p" } }),
		).toBe(true);
	});

	it("tracks a guarded Responses request only under guarded_responses; any other mode lets it pass untracked", async () => {
		const receipt = answeredAttempt({ request_id: "req-pin", account: ACCOUNT, entry: ENTRY, api: "responses" });
		const seen: Array<{ p3: boolean; pin: string | null }> = [];
		const send = (async (_input: unknown, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			seen.push({ p3: hasProtocol3Header(headers), pin: headers.get(PROVIMUX_KEEPER_PIN_HEADER) });
			return new Response(JSON.stringify({ id: "resp_pin", provimux_answered_attempt: receipt }), {
				status: 200,
				headers: { "content-type": "application/json", "X-Provimux-Request-Id": "req-pin" },
			});
		}) as unknown as typeof fetch;
		const pinnedRequest = { method: "POST", headers: { [PROVIMUX_KEEPER_PIN_HEADER]: "pin" } };
		const run = async (keeperMode: KeeperFetchMode | undefined) => {
			const tracker = new AttemptTracker({
				providerId: PROVIDER_ID,
				modelId: MODEL_ID,
				registeredApi: "openai-responses",
				operation: keeperMode ? "keeper_paid" : "ordinary",
				protocolNegotiated: true,
			});
			const response = await createProtocol3Fetch(send, tracker, { protocol3Enabled: true, keeperMode })(
				`http://gw.invalid${KEEPER_PIN_PATHS.responses}`,
				pinnedRequest,
			);
			const body = (await response.json()) as Record<string, unknown>;
			const attempt = tracker.finalize({ ok: true, message: { role: "assistant", stopReason: "stop" } });
			return { bypassed: tracker.isBypassed(), receiptInBody: "provimux_answered_attempt" in body, attempt };
		};

		const tracked = await run("guarded_responses");
		expect(tracked).toMatchObject({ bypassed: false, receiptInBody: false, attempt: { receipt } });
		for (const mode of [undefined, "unpinned_responses", "guarded_messages"] as const)
			expect(await run(mode), String(mode)).toEqual({ bypassed: true, receiptInBody: true, attempt: null });
		expect(seen).toEqual([
			{ p3: true, pin: "pin" },
			{ p3: false, pin: "pin" },
			{ p3: false, pin: "pin" },
			{ p3: false, pin: "pin" },
		]);
	});

	it("leaves a guarded_responses call to the protocol-3 wrap of Pi's native API, while guarded_messages skips it", () => {
		const dir = makeTempDir("pipmx-responses-pin-native-");
		const api = "test-native-api-responses-pin";
		const guardedResponsesFetch = (async () => new Response()) as unknown as typeof fetch;
		const guardedMessagesFetch = (async () => new Response()) as unknown as typeof fetch;
		const modes = new Map<typeof fetch, KeeperFetchMode>([
			[guardedResponsesFetch, "guarded_responses"],
			[guardedMessagesFetch, "guarded_messages"],
		]);
		const binding = {
			agentDir: canonicalDir(dir),
			instanceId: "inst-responses-pin",
			providerId: PROVIDER_ID,
			getConnection: () => undefined,
			protocol3Enabled: () => true,
			isKeeperFetch: (fetchFn: typeof fetch) => modes.get(fetchFn),
			keeperMessagesUrl: () => undefined,
			transport: {} as never,
		} satisfies ModelBinding;
		const implementation = { stream: () => "native", streamSimple: () => "native" };
		const release = registerNativeApiWrap({
			api,
			getApiProvider: () => implementation,
			instanceId: binding.instanceId,
			agentDir: binding.agentDir,
			binding,
			wrapStream: (native) => (model, context, options) => `wrapped:${String(native(model, context, options))}`,
		});
		disposers.push(release);
		const model = attachModelBinding({ provider: PROVIDER_ID, id: MODEL_ID, api }, binding);
		const call = (fetchFn: typeof fetch) =>
			(implementation.streamSimple as (m: unknown, c: unknown, o: unknown) => unknown)(
				model,
				{},
				{ fetch: fetchFn },
			);
		expect(call(guardedResponsesFetch)).toBe("wrapped:native");
		expect(call(guardedMessagesFetch)).toBe("native");
	});
});

// =================================================================================================
// The real path: Pi's openai-responses adapter → pi-provimux's protocol-3 fetch → Keeper's registered fetch →
// a loopback gateway. Keeper's fetch rewrites the ordinary URL to the guarded one and adds the pin, as Keeper does.
// =================================================================================================

interface SeenRequest {
	readonly method: string;
	readonly path: string;
	readonly headers: Record<string, string | string[] | undefined>;
	readonly body: string;
}

/** A loopback gateway that records every complete request and answers each with `answer`. */
async function loopbackGateway(
	answer: (request: SeenRequest) => { status: number; headers: Record<string, string>; body: string },
) {
	const requests: SeenRequest[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const request = {
				method: req.method ?? "",
				path: req.url ?? "",
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(request);
			const reply = answer(request);
			res.writeHead(reply.status, reply.headers);
			res.end(reply.body);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const responsesModel = (origin: string) =>
	({
		id: MODEL_ID,
		name: MODEL_ID,
		api: "openai-responses",
		provider: PROVIDER_ID,
		baseUrl: `${origin}/v1`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 1000,
	}) as Model<"openai-responses">;

const RECEIPT = answeredAttempt({
	request_id: "req-guarded",
	account: ACCOUNT,
	entry: ENTRY,
	api: "responses",
	billing_mode: "standard",
});

/** A completed Responses stream carrying the gateway's receipt for `RECEIPT.request_id`. */
function answeredStream() {
	const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
	const body = [
		`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", status: "in_progress" } })}\n\n`,
		`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } })}\n\n`,
		`event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } })}\n\n`,
		`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "summary" })}\n\n`,
		`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { ...item, content: [{ type: "output_text", text: "summary", annotations: [] }] } })}\n\n`,
		sseAnsweredFrame(RECEIPT),
		`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", usage: { input_tokens: 900, output_tokens: 7, total_tokens: 907, input_tokens_details: { cached_tokens: 800 } } } })}\n\n`,
	].join("");
	return {
		status: 200,
		headers: { "content-type": "text/event-stream", "X-Provimux-Request-Id": RECEIPT.request_id },
		body,
	};
}

/**
 * Send one summary through Pi's real adapter with a Keeper fetch registered as `mode`, asking Pi for 2 retries.
 * Returns what the gateway and Keeper saw and what pi-provimux reported.
 */
async function sendSummary(
	mode: KeeperFetchMode,
	answer: Parameters<typeof loopbackGateway>[0],
	options: { readonly pin?: boolean } = {},
) {
	const gatewayServer = await loopbackGateway(answer);
	const { gateway, host } = bridgeHost(gatewayServer.origin);
	gateway.set(await sourcesFor(protocol3List(["messages", "responses"])));
	const keeperSaw: Array<{ status: number; body: string }> = [];
	const keeperFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(init?.headers);
		let target = url.href;
		if (options.pin ?? true) {
			target = `${url.origin}${KEEPER_PIN_PATHS.responses}${url.search}`;
			headers.set(PROVIMUX_KEEPER_PIN_HEADER, `${ACCOUNT};entry=${ENTRY}`);
		}
		const response = await fetch(target, { ...init, headers });
		keeperSaw.push({ status: response.status, body: await response.clone().text() });
		return response;
	}) as typeof fetch;
	const keeperOutcomes: KeeperTurnOutcome[] = [];
	disposers.push(host.bridge.registerKeeperFetch(keeperFetch, mode, (outcome) => keeperOutcomes.push(outcome)));
	const ordinaryOutcomes: ConfirmedTurnOutcomeEvent[] = [];
	host.bridge.onConfirmedTurnOutcome((event) => ordinaryOutcomes.push(event));
	const dispatches: SentAttemptHandle[] = [];
	const streamEvents: string[] = [];
	const wrapped = wrapStreamWithProtocol3(openaiResponsesStream, {
		providerId: PROVIDER_ID,
		isProtocol3: () => gateway.isProtocol3(),
		getKeeperFetchMode: (fetchFn) => host.getKeeperFetchMode(fetchFn),
		getKeeperFetchOutcome: (fetchFn) => host.getKeeperFetchOutcome(fetchFn),
		onDispatch: (handle) => dispatches.push(handle),
		onOutcome: (event) => host.onTurnOutcome(event),
	});
	const message = await wrapped(
		responsesModel(gatewayServer.origin),
		normalizeContext({ messages: [{ role: "user", content: "summarize", timestamp: 0 }] }),
		{
			apiKey: "sk-test",
			sessionId: SESSION_ID,
			fetch: keeperFetch,
			maxRetries: 2,
			onProviderStreamEvent: (data) => {
				if (data && typeof data === "object" && "type" in data) streamEvents.push(String(data.type));
			},
		},
	).result();
	await Promise.resolve();
	return {
		requests: gatewayServer.requests,
		keeperSaw,
		message,
		keeperOutcomes,
		ordinaryOutcomes,
		dispatches,
		streamEvents,
	};
}

describe("a guarded_responses summary through Pi's openai-responses adapter", () => {
	it("200: one POST to the guarded endpoint, its receipt reported to Keeper as keeper_paid, nothing ordinary", async () => {
		const run = await sendSummary("guarded_responses", answeredStream);

		expect(run.requests).toHaveLength(1);
		const [request] = run.requests;
		expect(request).toMatchObject({ method: "POST", path: KEEPER_PIN_PATHS.responses });
		expect(request!.headers["x-provimux-protocol"]).toBe("3");
		expect(request!.headers["x-provimux-keeper-pin"]).toBe(`${ACCOUNT};entry=${ENTRY}`);
		expect(request!.headers["x-client-request-id"]).toBe(SESSION_ID);
		expect(JSON.parse(request!.body)).toMatchObject({ model: MODEL_ID, stream: true });

		expect(run.message.stopReason).toBe("stop");
		expect(run.streamEvents).toContain("response.completed");
		expect(run.streamEvents).not.toContain("provimux.answered_attempt");
		expect(run.keeperOutcomes).toHaveLength(1);
		expect(run.keeperOutcomes[0]).toMatchObject({
			kind: "attributed",
			operation: "keeper_paid",
			providerId: PROVIDER_ID,
			modelId: MODEL_ID,
			registeredApi: "openai-responses",
			sessionId: SESSION_ID,
			receipt: RECEIPT,
			stopReason: "stop",
			sentFacts: { api: "responses", billing_mode: "standard" },
		});
		expect(run.keeperOutcomes[0]).toHaveProperty("settlement");
		expect(run.ordinaryOutcomes).toEqual([]);
		expect(run.dispatches).toEqual([]);
	});

	it("412: one POST, the refusal reaches Keeper and Pi as sent, no retry, no outcome of either kind", async () => {
		const run = await sendSummary("guarded_responses", () => ({
			status: 412,
			headers: { "content-type": "application/json" },
			body: REFUSAL_BODY,
		}));

		expect(run.requests).toHaveLength(1);
		expect(run.requests[0]!.path).toBe(KEEPER_PIN_PATHS.responses);
		expect(run.keeperSaw).toEqual([{ status: 412, body: REFUSAL_BODY }]);
		expect(run.message.stopReason).toBe("error");
		expect(run.message.errorMessage).toContain("412");
		expect(run.keeperOutcomes).toEqual([]);
		expect(run.ordinaryOutcomes).toEqual([]);
		expect(run.dispatches).toEqual([]);
	});

	it("is never sent twice, even when the gateway invites a retry", async () => {
		const unavailable = () => ({
			status: 503,
			headers: { "content-type": "application/json", "retry-after-ms": "0", "x-should-retry": "true" },
			body: `{"error":{"message":"busy"}}`,
		});
		const guarded = await sendSummary("guarded_responses", unavailable);
		expect(guarded.requests).toHaveLength(1);
		expect(guarded.message.stopReason).toBe("error");

		// The control: an unpinned summary keeps the retries its caller asked for.
		const unpinned = await sendSummary("unpinned_responses", unavailable, { pin: false });
		expect(unpinned.requests.map((request) => request.path)).toEqual([
			"/v1/responses",
			"/v1/responses",
			"/v1/responses",
		]);
	});
});

describe("ordinary /v1/responses turns are unchanged", () => {
	it("sends the same bytes as Pi's own adapter, plus only X-Provimux-Protocol: 3", async () => {
		const gatewayServer = await loopbackGateway(answeredStream);
		const model = responsesModel(gatewayServer.origin);
		const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
		const options = { apiKey: "sk-test", sessionId: SESSION_ID };
		await openaiResponsesStream(model, context, options).result();
		const ordinaryOutcomes: unknown[] = [];
		const wrapped = wrapStreamWithProtocol3(openaiResponsesStream, {
			providerId: PROVIDER_ID,
			isProtocol3: () => true,
			getKeeperFetchMode: () => undefined,
			onOutcome: (event) => ordinaryOutcomes.push(event),
		});
		const message = await wrapped(model, context, options).result();
		await Promise.resolve();

		const [direct, throughProvimux] = gatewayServer.requests;
		expect(gatewayServer.requests).toHaveLength(2);
		expect(throughProvimux!.path).toBe("/v1/responses");
		expect(throughProvimux!.path).toBe(direct!.path);
		expect(throughProvimux!.body).toBe(direct!.body);
		const { "x-provimux-protocol": protocol, ...headers } = throughProvimux!.headers;
		expect(protocol).toBe("3");
		expect(headers).toEqual(direct!.headers);
		expect(headers["x-client-request-id"]).toBe(SESSION_ID);
		expect(headers).not.toHaveProperty("x-provimux-keeper-pin");
		expect(message.stopReason).toBe("stop");
		expect(ordinaryOutcomes).toHaveLength(1);
	});
});

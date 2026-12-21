// A pinned Keeper send on the Codex format (`provimux-codex-responses`): over HTTP SSE through Keeper's fetch, its body
// plain JSON, sent once, whatever PROVIMUX_TRANSPORT says, with the session identity of the ordinary turns around it.
// And what the bridge tells Keeper about it: each account's keeper_pin and keeperFetchSupportedApis.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProactiveCompactionController } from "../extensions/auto-compact.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import type { ConfirmedTurnOutcomeEvent, KeeperFetchMode, KeeperTurnOutcome } from "../extensions/bridge-contract.ts";
import { keeperSendsUncompressed } from "../extensions/codex-loader.ts";
import { resolveOriginalCodexModulePath } from "../extensions/codex-module-path.ts";
import { loadProvimuxCodexStreams, PROVIMUX_CODEX_API } from "../extensions/codex-stream.ts";
import { KEEPER_PIN_PATHS, PROVIDER_ID } from "../extensions/config.ts";
import { fetchGatewaySources, GatewayState, parseGatewayAccounts } from "../extensions/gateway.ts";
import { createInstanceTransport } from "../extensions/instance-transport.ts";
import { PROVIMUX_KEEPER_PIN_HEADER, wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";
import { ReadingsClient } from "../extensions/readings/index.ts";
import type { ProcessStart } from "../extensions/start.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { accountRow, answeredAttempt, marker, sseAnsweredFrame, wsAnsweredFrame } from "./provimux-fixture.ts";
import { acceptWebSocket } from "./websocket-fixture.ts";

const ACCOUNT = marker("codex-pin");
const MODEL_ID = "gpt-6.2-sol";
const ENTRY = `openai-codex/${MODEL_ID}`;
const SESSION_ID = "session-codex-pin";
const API_KEY = "sk-codex-pin";
const CODEX_PATH = "/backend-api/codex/responses";

const tempDirs: string[] = [];
const servers: Server[] = [];
const disposers: Array<() => void> = [];
const savedTransport = process.env.PROVIMUX_TRANSPORT;

afterEach(async () => {
	for (const dispose of disposers.splice(0).reverse()) dispose();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (savedTransport === undefined) delete process.env.PROVIMUX_TRANSPORT;
	else process.env.PROVIMUX_TRANSPORT = savedTransport;
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pipmx-codex-pin-"));
	tempDirs.push(dir);
	return dir;
}

interface SeenPost {
	readonly path: string;
	readonly headers: IncomingMessage["headers"];
	/** The body as JSON text, decompressed first when it came zstd-encoded. */
	readonly text: string;
}

type HttpAnswer = (reply: { requestId: string; res: ServerResponse }) => void;

/** A completed Codex answer, the gateway's receipt for `requestId` among its frames. */
function answerFrames(requestId: string) {
	const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
	const receipt = answeredAttempt({ request_id: requestId, account: ACCOUNT, entry: ENTRY, api: "responses" });
	return {
		receipt,
		frames: [
			{ type: "response.created", response: { id: `resp_${requestId}`, status: "in_progress" } },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...item, content: [{ type: "output_text", text: "ok", annotations: [] }] },
			},
			{
				type: "response.completed",
				response: {
					id: `resp_${requestId}`,
					status: "completed",
					usage: {
						input_tokens: 900,
						output_tokens: 1,
						total_tokens: 901,
						input_tokens_details: { cached_tokens: 800 },
					},
				},
			},
		],
	};
}

const answerOverSse: HttpAnswer = ({ requestId, res }) => {
	const { receipt, frames } = answerFrames(requestId);
	const [created, ...rest] = frames;
	res.writeHead(200, { "content-type": "text/event-stream", "X-Provimux-Request-Id": requestId });
	res.write(`event: response.created\ndata: ${JSON.stringify(created)}\n\n`);
	res.write(sseAnsweredFrame(receipt));
	for (const frame of rest) res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
	res.end();
};

/** A loopback Provimux: Codex HTTP SSE on every POST, Codex WebSocket on every upgrade, each answer with its receipt. */
async function loopbackGateway(httpAnswer: HttpAnswer = answerOverSse) {
	const posts: SeenPost[] = [];
	const upgrades: Array<{ path: string; headers: IncomingMessage["headers"] }> = [];
	const frames: Array<Record<string, unknown>> = [];
	let seq = 0;
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks);
			const zstd = req.headers["content-encoding"] === "zstd";
			posts.push({
				path: req.url ?? "",
				headers: req.headers,
				text: (zstd ? zstdDecompressSync(raw) : raw).toString("utf8"),
			});
			httpAnswer({ requestId: `req-http-${++seq}`, res });
		});
	});
	server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
		upgrades.push({ path: req.url ?? "", headers: req.headers });
		acceptWebSocket(req, socket, (send, text) => {
			frames.push(JSON.parse(text) as Record<string, unknown>);
			const requestId = `req-ws-${++seq}`;
			const { receipt, frames: answer } = answerFrames(requestId);
			const [created, ...rest] = answer;
			send(JSON.stringify({ ...created, provimux_request_id: requestId }));
			send(wsAnsweredFrame(receipt));
			for (const frame of rest) send(JSON.stringify(frame));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts, upgrades, frames };
}

const sourcesFor = (list: unknown) =>
	fetchGatewaySources("http://gw.invalid/v1/models", API_KEY, 1_000, undefined, (async () =>
		Response.json(list)) as unknown as typeof fetch);

/** A protocol-3 list (or one without protocol 3) whose model's single account says `keeper_pin` as given. */
const modelsList = (rowKeeperPin: unknown, protocol3 = true) => ({
	object: "list",
	...(protocol3 ? { gateway_protocol: 3 } : {}),
	keeper_pin: ["messages", "responses"],
	data: [
		{
			id: MODEL_ID,
			object: "model",
			owned_by: "openai",
			accounts: [
				{
					...accountRow({ account: ACCOUNT, answered: [ENTRY] }, "codex-pin", MODEL_ID),
					...(rowKeeperPin === "omitted" ? {} : { keeper_pin: rowKeeperPin }),
				},
			],
		},
	],
});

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

/** A settled bridge host on `baseUrlInput` whose gateway state the test sets. */
function bridgeHost(dir: string, baseUrlInput: string, codexKeeperFetchSupported = true) {
	const gateway = new GatewayState();
	const readingsClient = new ReadingsClient({ agentDir: dir, offline: () => true });
	const host = new ProvimuxBridgeHost({
		pi: { events: miniEvents() } as never,
		agentDir: dir,
		gateway,
		readingsClient,
		lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() }),
		hasStartRecord: () => true,
		isSessionStartSettled: () => true,
		getConnection: () => ({ baseUrlInput, apiKey: API_KEY }),
		getModelById: () => undefined,
		codexKeeperFetchSupported: () => codexKeeperFetchSupported,
	});
	disposers.push(() => host.dispose());
	return { gateway, host };
}

const codexModel = (origin: string) =>
	({
		id: MODEL_ID,
		name: MODEL_ID,
		api: PROVIMUX_CODEX_API,
		provider: PROVIDER_ID,
		baseUrl: `${origin}/backend-api`,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high" },
		compat: { supportsMidConvoEffort: true },
	}) as unknown as Model<typeof PROVIMUX_CODEX_API>;

interface KeeperSaw {
	readonly url: string;
	readonly body: unknown;
	readonly headers: Headers;
}

/**
 * The Codex stream as pi-provimux composes it (protocol-3 wrap over the proactive-compaction wrap over the patched
 * module), on a loopback gateway, with a Keeper fetch registered as `mode` that rewrites the ordinary Codex URL to the
 * guarded endpoint and adds the pin, as Keeper does.
 */
async function codexStack(options: { mode?: KeeperFetchMode; httpAnswer?: HttpAnswer } = {}) {
	const dir = makeTempDir();
	const gatewayServer = await loopbackGateway(options.httpAnswer);
	const { gateway, host } = bridgeHost(dir, gatewayServer.origin);
	gateway.set(await sourcesFor(modelsList(["responses"])));
	const streams = await loadProvimuxCodexStreams([PROVIDER_ID], {
		instanceId: `codex-pin-${Math.random()}`,
		agentDir: dir,
	});
	disposers.push(() => streams.closeOpenAICodexWebSocketSessions());
	const { codexTransport } = createInstanceTransport({
		agentDir: dir,
		instanceId: streams.instanceId,
		startState: {
			record: { connection: { baseUrlInput: gatewayServer.origin, apiKey: API_KEY } },
		} as unknown as ProcessStart,
		gateway,
		getKeeperFetchMode: (fetchFn) => host.getKeeperFetchMode(fetchFn),
		getKeeperFetchOutcome: (fetchFn) => host.getKeeperFetchOutcome(fetchFn),
		onOutcome: (event) => host.onTurnOutcome(event),
	});
	const send = wrapStreamWithProtocol3(
		new ProactiveCompactionController(dir, PROVIDER_ID).wrapStreamSimple(streams.streamSimple),
		codexTransport,
	);

	const keeperSaw: KeeperSaw[] = [];
	const keeperFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(init?.headers);
		keeperSaw.push({ url: url.href, body: init?.body, headers: new Headers(headers) });
		headers.set(PROVIMUX_KEEPER_PIN_HEADER, `${ACCOUNT}; entry="${ENTRY}"`);
		return fetch(`${url.origin}${KEEPER_PIN_PATHS.responses}${url.search}`, { ...init, headers });
	}) as typeof fetch;
	const keeperOutcomes: KeeperTurnOutcome[] = [];
	const unregister = host.bridge.registerKeeperFetch(keeperFetch, options.mode ?? "guarded_responses", (outcome) =>
		keeperOutcomes.push(outcome),
	);
	disposers.push(unregister);
	const ordinaryOutcomes: ConfirmedTurnOutcomeEvent[] = [];
	host.bridge.onConfirmedTurnOutcome((event) => ordinaryOutcomes.push(event));

	const model = codexModel(gatewayServer.origin);
	const run = async (context: Context, streamOptions: SimpleStreamOptions = {}) => {
		const message = await send(model, context, { sessionId: SESSION_ID, ...streamOptions }).result();
		await Promise.resolve();
		return message;
	};
	return {
		...gatewayServer,
		keeperFetch,
		keeperSaw,
		keeperOutcomes,
		ordinaryOutcomes,
		/** An ordinary turn: no Keeper fetch. */
		ordinary: run,
		/** Keeper's send: its registered fetch, as Keeper passes it. */
		keeper: (context: Context, streamOptions: SimpleStreamOptions = {}) =>
			run(context, { ...streamOptions, fetch: keeperFetch }),
	};
}

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 0 });
const transcript = (...messages: Context["messages"]): Context => ({
	systemPrompt: "You are a test harness.",
	messages,
});

describe("a pinned Keeper send on the Codex format", () => {
	it("goes over HTTP SSE through Keeper's fetch, its body plain JSON, even with PROVIMUX_TRANSPORT=websocket", async () => {
		process.env.PROVIMUX_TRANSPORT = "websocket";
		const stack = await codexStack();

		const message = await stack.keeper(transcript(user("summarize")));

		expect(message.stopReason).toBe("stop");
		expect(stack.upgrades).toEqual([]);
		expect(stack.keeperSaw).toHaveLength(1);
		const [saw] = stack.keeperSaw;
		expect(new URL(saw!.url).pathname).toBe(CODEX_PATH);
		// The body Keeper's fetch reads: the request's JSON as text, never zstd bytes.
		expect(typeof saw!.body).toBe("string");
		expect(JSON.parse(saw!.body as string)).toMatchObject({ model: MODEL_ID, stream: true });
		expect(saw!.headers.get("content-encoding")).toBeNull();
		expect(saw!.headers.get("content-type")).toBe("application/json");
		expect(saw!.headers.get("x-provimux-protocol")).toBe("3");

		expect(stack.posts).toHaveLength(1);
		const [post] = stack.posts;
		expect(post!.path).toBe(KEEPER_PIN_PATHS.responses);
		expect(post!.headers["content-encoding"]).toBeUndefined();
		expect(post!.headers["x-provimux-protocol"]).toBe("3");
		expect(post!.headers[PROVIMUX_KEEPER_PIN_HEADER]).toBe(`${ACCOUNT}; entry="${ENTRY}"`);
		expect(post!.text).toBe(saw!.body);

		expect(stack.keeperOutcomes).toHaveLength(1);
		expect(stack.keeperOutcomes[0]).toMatchObject({
			kind: "attributed",
			operation: "keeper_paid",
			registeredApi: PROVIMUX_CODEX_API,
			modelId: MODEL_ID,
			sessionId: SESSION_ID,
			receipt: { account: ACCOUNT, entry: ENTRY },
		});
		expect(stack.ordinaryOutcomes).toEqual([]);
	});

	it("is sent once, even when the gateway invites a retry and the caller asked for two", async () => {
		const unavailable: HttpAnswer = ({ res }) => {
			res.writeHead(503, { "content-type": "application/json", "retry-after-ms": "0", "x-should-retry": "true" });
			res.end(`{"error":{"message":"busy"}}`);
		};
		process.env.PROVIMUX_TRANSPORT = "websocket";
		const guarded = await codexStack({ httpAnswer: unavailable });
		const message = await guarded.keeper(transcript(user("summarize")), { maxRetries: 2 });
		expect(message.stopReason).toBe("error");
		expect(guarded.keeperSaw).toHaveLength(1);
		expect(guarded.posts.map((post) => post.path)).toEqual([KEEPER_PIN_PATHS.responses]);
		expect(guarded.upgrades).toEqual([]);

		// The control: an ordinary SSE send keeps the retries its caller asked for.
		process.env.PROVIMUX_TRANSPORT = "sse";
		const ordinary = await codexStack({ httpAnswer: unavailable });
		await ordinary.ordinary(transcript(user("hello")), { maxRetries: 2 });
		expect(ordinary.posts.map((post) => post.path)).toEqual([CODEX_PATH, CODEX_PATH, CODEX_PATH]);
	});

	it("leaves every other send as it was: WebSocket where the environment says so, a zstd body over SSE", async () => {
		process.env.PROVIMUX_TRANSPORT = "websocket";
		const overWebSocket = await codexStack();
		expect((await overWebSocket.ordinary(transcript(user("hello")))).stopReason).toBe("stop");
		expect(overWebSocket.upgrades).toHaveLength(1);
		expect(overWebSocket.posts).toEqual([]);
		// A Keeper fetch registered for an unpinned send is not a pinned send: it takes the ordinary transport.
		const unpinned = await codexStack({ mode: "unpinned_responses" });
		expect((await unpinned.keeper(transcript(user("hello")))).stopReason).toBe("stop");
		expect(unpinned.upgrades).toHaveLength(1);
		expect(unpinned.keeperSaw).toEqual([]);

		process.env.PROVIMUX_TRANSPORT = "sse";
		const overSse = await codexStack();
		const callerSaw: unknown[] = [];
		const callerFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			callerSaw.push(init?.body);
			return fetch(input, init);
		}) as typeof fetch;
		expect((await overSse.ordinary(transcript(user("hello")), { fetch: callerFetch })).stopReason).toBe("stop");
		expect(callerSaw).toHaveLength(1);
		expect(callerSaw[0]).toBeInstanceOf(Uint8Array);
		expect(overSse.posts).toHaveLength(1);
		expect(overSse.posts[0]!.headers["content-encoding"]).toBe("zstd");
		expect(JSON.parse(overSse.posts[0]!.text)).toMatchObject({ model: MODEL_ID });
	});

	it("clears a caller's own pinned-send flag: only a guarded_responses fetch makes a send pinned", async () => {
		const spoofed = { __pmxKeeperSse: true } as SimpleStreamOptions;
		process.env.PROVIMUX_TRANSPORT = "websocket";
		const ordinary = await codexStack();
		expect((await ordinary.ordinary(transcript(user("hello")), spoofed)).stopReason).toBe("stop");
		expect(ordinary.upgrades).toHaveLength(1);
		expect(ordinary.posts).toEqual([]);
		const unpinned = await codexStack({ mode: "unpinned_responses" });
		expect((await unpinned.keeper(transcript(user("hello")), spoofed)).stopReason).toBe("stop");
		expect(unpinned.upgrades).toHaveLength(1);
		expect(unpinned.keeperSaw).toEqual([]);

		process.env.PROVIMUX_TRANSPORT = "sse";
		const overSse = await codexStack();
		expect((await overSse.ordinary(transcript(user("hello")), spoofed)).stopReason).toBe("stop");
		expect(overSse.posts).toHaveLength(1);
		expect(overSse.posts[0]!.headers["content-encoding"]).toBe("zstd");
	});
});

describe("whether the Codex stream can make a pinned send plain JSON", () => {
	const installed = () => readFileSync(resolveOriginalCodexModulePath().path, "utf8");
	const compression = "const compressedBody = compressRequestBodyZstd(bodyJson);";

	it("reads the installed Pi as able, and the loaded streams say so", async () => {
		expect(installed()).toContain(compression);
		expect(keeperSendsUncompressed(installed())).toBe(true);
		const streams = await loadProvimuxCodexStreams([PROVIDER_ID], { agentDir: makeTempDir() });
		disposers.push(() => streams.closeOpenAICodexWebSocketSessions());
		expect(streams.keeperFetchSupported).toBe(true);
	});

	it("loads streams that say unable where the source reads so", async () => {
		vi.resetModules();
		vi.doMock("../extensions/codex-loader.ts", async (importOriginal) => ({
			...(await importOriginal<typeof import("../extensions/codex-loader.ts")>()),
			keeperSendsUncompressed: () => false,
		}));
		try {
			const fresh = await import("../extensions/codex-stream.ts");
			const streams = await fresh.loadProvimuxCodexStreams([PROVIDER_ID], { agentDir: makeTempDir() });
			disposers.push(() => streams.closeOpenAICodexWebSocketSessions());
			expect(streams.keeperFetchSupported).toBe(false);
		} finally {
			vi.doUnmock("../extensions/codex-loader.ts");
			vi.resetModules();
		}
	});

	it("reads a Pi that compresses some other way as unable, and one that compresses nothing as able", () => {
		const source = installed();
		const reworded = source.replace(compression, "const compressedBody = compressBody(bodyJson);");
		expect(reworded).not.toBe(source);
		expect(keeperSendsUncompressed(reworded)).toBe(false);
		expect(keeperSendsUncompressed(source.replace(compression, `${compression}\n${compression}`))).toBe(false);
		expect(keeperSendsUncompressed("const sseBody = bodyJson;")).toBe(true);
		expect(keeperSendsUncompressed('sseHeaders.set("Content-Encoding", "gzip");')).toBe(false);
	});
});

describe("one session identity across the ordinary turns and a pinned send", () => {
	it("ordinary WebSocket turn, pinned SSE send, ordinary turn again: the same id everywhere, and the socket stays", async () => {
		delete process.env.PROVIMUX_TRANSPORT;
		const stack = await codexStack();
		const first = await stack.ordinary(transcript(user("first")));
		expect(first.stopReason).toBe("stop");
		expect(stack.upgrades).toHaveLength(1);
		expect(stack.upgrades[0]!.path).toBe(CODEX_PATH);
		expect(stack.upgrades[0]!.headers["x-client-request-id"]).toBe(SESSION_ID);
		expect(stack.upgrades[0]!.headers["session-id"]).toBe(SESSION_ID);
		expect(stack.frames[0]).toMatchObject({ type: "response.create", prompt_cache_key: SESSION_ID });

		const pinned = await stack.keeper(transcript(user("first"), first, user("summarize")));
		expect(pinned.stopReason).toBe("stop");
		expect(stack.posts).toHaveLength(1);
		const [post] = stack.posts;
		expect(post!.headers["x-client-request-id"]).toBe(SESSION_ID);
		expect(post!.headers["session-id"]).toBe(SESSION_ID);
		expect(JSON.parse(post!.text).prompt_cache_key).toBe(SESSION_ID);

		// The pinned send leaves no SSE fallback behind: the next ordinary turn continues on the same socket.
		const second = await stack.ordinary(transcript(user("first"), first, user("second")));
		expect(second.stopReason).toBe("stop");
		expect(stack.upgrades).toHaveLength(1);
		expect(stack.frames).toHaveLength(2);
		expect(stack.frames[1]).toMatchObject({ type: "response.create", prompt_cache_key: SESSION_ID });
		expect(stack.posts).toHaveLength(1);
		expect(stack.ordinaryOutcomes.map((event) => event.kind)).toEqual(["attributed", "attributed"]);
		expect(stack.keeperOutcomes.map((outcome) => outcome.kind)).toEqual(["attributed"]);
	});
});

describe("the payload Keeper's hook sees and the body Keeper's fetch sends", () => {
	/** Two ordinary turns over SSE, the second changing the effort, each request as the hook saw it and as it left. */
	async function twoTurns() {
		const stack = await codexStack();
		const hookSaw: Array<Record<string, unknown>> = [];
		const capture = (payload: unknown) => {
			hookSaw.push(structuredClone(payload) as Record<string, unknown>);
			return undefined;
		};
		const first = (await stack.ordinary(transcript(user("first")), {
			transport: "sse",
			reasoning: "low",
			onPayload: capture,
		})) as AssistantMessage;
		const second = (await stack.ordinary(transcript(user("first"), first, user("second")), {
			transport: "sse",
			reasoning: "high",
			onPayload: capture,
		})) as AssistantMessage;
		const wire = stack.posts.map((post) => JSON.parse(post.text) as Record<string, unknown>);
		return { stack, first, second, hookSaw, wire };
	}

	/**
	 * Keeper's summary check (pi-cache-keeper `cached-request.ts` `prefixMismatch`): every field but the input, the
	 * output limit and `tool_choice` as captured, and the captured input, its trailing effort updates aside, the start of
	 * the new one. The reason it fails, or undefined.
	 */
	function keeperPrefixMismatch(captured: Record<string, unknown>, rebuilt: Record<string, unknown>) {
		const skipped = new Set(["input", "max_output_tokens", "tool_choice"]);
		for (const field of new Set([...Object.keys(captured), ...Object.keys(rebuilt)])) {
			if (skipped.has(field)) continue;
			if (JSON.stringify(captured[field]) !== JSON.stringify(rebuilt[field])) return `field ${field} differs`;
		}
		const before = captured.input as Array<Record<string, unknown>>;
		const after = rebuilt.input as unknown[];
		let end = before.length;
		while (end > 0 && (before[end - 1]!.role === "system" || before[end - 1]!.type === "configuration_update")) end--;
		if (after.length <= end) return "request is shorter than the cached one";
		for (let index = 0; index < end; index++)
			if (JSON.stringify(before[index]) !== JSON.stringify(after[index])) return `message ${index} differs`;
		return undefined;
	}

	it("Keeper's summary check passes at the hook exactly where it passes on the wire, across turns and efforts", async () => {
		delete process.env.PROVIMUX_TRANSPORT;
		const { stack, first, second, hookSaw, wire } = await twoTurns();
		const summaryAfter = async (messages: Context["messages"], reasoning: "low" | "high") => {
			let hook: Record<string, unknown> | undefined;
			await stack.keeper(transcript(...messages, user("summarize")), {
				reasoning,
				onPayload: (payload) => {
					hook = structuredClone(payload) as Record<string, unknown>;
					return undefined;
				},
			});
			const sent = JSON.parse(stack.keeperSaw.at(-1)!.body as string) as Record<string, unknown>;
			return { hook: hook!, sent };
		};
		const cases = [
			{ name: "after turn 1, same effort", turn: 0, messages: [user("first"), first], reasoning: "low" },
			{ name: "after turn 1, effort raised", turn: 0, messages: [user("first"), first], reasoning: "high" },
			{
				name: "after the effort change, same effort",
				turn: 1,
				messages: [user("first"), first, user("second"), second],
				reasoning: "high",
			},
			{
				name: "after the effort change, effort lowered",
				turn: 1,
				messages: [user("first"), first, user("second"), second],
				reasoning: "low",
			},
		] as const;
		for (const { name, turn, messages, reasoning } of cases) {
			const { hook, sent } = await summaryAfter([...messages], reasoning);
			expect(
				{ hook: keeperPrefixMismatch(hookSaw[turn]!, hook), wire: keeperPrefixMismatch(wire[turn]!, sent) },
				name,
			).toEqual({ hook: undefined, wire: undefined });
		}
	});

	it("the hook sees the request before the Codex reshaping; the fetch gets the reshaped body as sent", async () => {
		delete process.env.PROVIMUX_TRANSPORT;
		const { stack, first, hookSaw, wire } = await twoTurns();
		expect(wire).toHaveLength(2);
		// The reshaping moved something on this turn: what a hook sees is not what is sent.
		expect(wire[1]).not.toEqual(hookSaw[1]);

		const keeperHookSaw: unknown[] = [];
		await stack.keeper(transcript(user("first"), first, user("second")), {
			reasoning: "high",
			onPayload: (payload) => {
				keeperHookSaw.push(structuredClone(payload));
				return undefined;
			},
		});
		// Keeper's hook sees what an ordinary turn's hook saw for the same request, and its fetch what an ordinary turn
		// sent: like is compared with like on either side, never a hook's payload with a fetch body.
		expect(keeperHookSaw[0]).toEqual(hookSaw[1]);
		const [saw] = stack.keeperSaw;
		expect(JSON.parse(saw!.body as string)).toEqual(wire[1]);
	});

	it("a refresh replaying the captured request with a smaller limit sends the ordinary turn's request, limit aside", async () => {
		delete process.env.PROVIMUX_TRANSPORT;
		const { stack, first, second, hookSaw, wire } = await twoTurns();
		// Keeper's refresh: the payload its before_provider_request captured, with only the output limit changed.
		const captured = hookSaw[1]!;
		await stack.keeper(transcript(user("first"), first, user("second")), {
			reasoning: "high",
			maxTokens: 16,
			onPayload: () => ({ ...captured, max_output_tokens: 16 }),
		});
		const refresh = JSON.parse(stack.keeperSaw[0]!.body as string) as Record<string, unknown>;
		expect(refresh.max_output_tokens).toBe(16);
		expect({ ...refresh, max_output_tokens: wire[1]!.max_output_tokens }).toEqual(wire[1]);

		// A summary after the second answer: the ordinary request's input is the start of the summary's, as sent.
		await stack.keeper(transcript(user("first"), first, user("second"), second, user("summarize")), {
			reasoning: "high",
		});
		const summary = JSON.parse(stack.keeperSaw[1]!.body as string) as Record<string, unknown>;
		const ordinaryInput = wire[1]!.input as unknown[];
		expect((summary.input as unknown[]).slice(0, ordinaryInput.length)).toEqual(ordinaryInput);
		expect(summary.reasoning).toEqual(wire[1]!.reasoning);
		expect(summary.prompt_cache_key).toBe(wire[1]!.prompt_cache_key);
	});
});

describe("a Codex stream that fails to load", () => {
	it("offers Keeper no Codex fetch, and its sends fail with the load error", async () => {
		vi.resetModules();
		vi.doMock("../extensions/codex-stream.ts", async (importOriginal) => ({
			...(await importOriginal<typeof import("../extensions/codex-stream.ts")>()),
			loadProvimuxCodexStreams: async () => {
				throw new Error("no Codex module here");
			},
		}));
		try {
			const { setupCodexTransport } = await import("../extensions/instance-transport.ts");
			const warnings: string[] = [];
			const setup = await setupCodexTransport({
				pi: { on: () => {} } as never,
				instanceId: "codex-pin-unloaded",
				agentDir: makeTempDir(),
				startState: {} as never,
				fastMode: {} as never,
				proactiveCompaction: {} as never,
				codexTransport: {} as never,
				onWarn: (message) => warnings.push(message),
			});
			expect(setup.keeperFetchSupported).toBe(false);
			expect(warnings).toEqual(["failed to load patched codex protocol: no Codex module here"]);
			expect(() => setup.streamSimple(codexModel("http://gw.invalid"), transcript(user("hello")))).toThrow(
				/no Codex module here/,
			);
		} finally {
			vi.doUnmock("../extensions/codex-stream.ts");
			vi.resetModules();
		}
	});
});

describe("what the bridge tells Keeper about Codex pins", () => {
	it("reads each account's keeper_pin: the formats it names, and none when it is empty, malformed or absent", async () => {
		const row = accountRow({ account: ACCOUNT, answered: [ENTRY] }, "codex-pin", MODEL_ID);
		const cases: Array<[unknown, readonly string[]]> = [
			[["responses"], ["responses"]],
			[
				["responses", "chat_completions", "messages"],
				["messages", "responses"],
			],
			[[], []],
			["responses", []],
			[null, []],
			[["responses", 1], []],
			["omitted", []],
		];
		for (const [keeperPin, expected] of cases) {
			const raw = keeperPin === "omitted" ? row : { ...row, keeper_pin: keeperPin };
			const [account] = parseGatewayAccounts([raw], MODEL_ID);
			expect(account!.keeperPin, JSON.stringify(keeperPin)).toEqual(expected);
			expect(Object.isFrozen(account!.keeperPin)).toBe(true);
		}
	});

	it("shows each account's keeper_pin on the model route, and none where the gateway states none", async () => {
		const { gateway, host } = bridgeHost(makeTempDir(), "http://gw.invalid");
		const routeAccount = () => host.bridge.getModelRoute(MODEL_ID)?.accounts[0];

		gateway.set(await sourcesFor(modelsList(["responses"])));
		expect(routeAccount()).toMatchObject({ provider: "codex", keeperPin: ["responses"] });
		expect(Object.isFrozen(routeAccount())).toBe(true);
		gateway.set(await sourcesFor(modelsList([])));
		expect(routeAccount()!.keeperPin).toEqual([]);
		gateway.set(await sourcesFor(modelsList("omitted")));
		expect(routeAccount()!.keeperPin).toEqual([]);
		// A row the list cannot read at all is kept as an unknown candidate, and pins nothing either.
		gateway.set(await sourcesFor({ ...modelsList([]), data: [{ ...modelsList([]).data[0], accounts: ["?"] }] }));
		expect(routeAccount()).toMatchObject({ provider: "unknown", keeperPin: [] });
	});

	it("names provimux-codex-responses in keeperFetchSupportedApis with protocol 3, and nothing otherwise", async () => {
		const { gateway, host } = bridgeHost(makeTempDir(), "http://gw.invalid");
		const supported = () => host.bridge.getCapabilities().keeperFetchSupportedApis;
		gateway.set(await sourcesFor(modelsList(["responses"])));
		expect(supported()).toEqual([PROVIMUX_CODEX_API]);
		expect(Object.isFrozen(supported())).toBe(true);

		gateway.set(await sourcesFor(modelsList(["responses"], false)));
		expect(supported()).toEqual([]);
		gateway.set(await sourcesFor(modelsList(["responses"])));
		gateway.beginRebind();
		expect(supported()).toEqual([]);
		gateway.set(await sourcesFor(modelsList(["responses"])));
		host.dispose();
		expect(supported()).toEqual([]);
		expect(Object.isFrozen(supported())).toBe(true);
	});

	it("names nothing under protocol 3 when the Codex stream cannot send a pinned body plain", async () => {
		const { gateway, host } = bridgeHost(makeTempDir(), "http://gw.invalid", false);
		gateway.set(await sourcesFor(modelsList(["responses"])));
		expect(host.bridge.getCapabilities()).toMatchObject({
			protocol: { supported: true, version: 3 },
			keeperPinFormats: ["messages", "responses"],
			keeperFetchSupportedApis: [],
		});
	});
});

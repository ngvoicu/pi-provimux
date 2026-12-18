/**
 * Protocol 3 over the real wire: Pi's own transports (Claude Messages SSE, Codex SSE, Codex WebSocket) wrapped with
 * `wrapStreamWithProtocol3` against a local fixture HTTP/WS server.
 *
 * Verifies:
 * - `X-Provimux-Protocol: 3` is sent ONLY when protocol 3 is negotiated.
 * - Correlated `event: provimux.answered_attempt` (SSE) and `{"type":"provimux.answered_attempt","data":...}` (WS)
 *   are stripped cleanly before Pi's parser sees native frames, and emit post-completion `provimux:bridge:v4`
 *   outcomes ONLY AFTER the turn cleanly completes (`answerEnded === true`).
 * - Unattributed turns emit `unattributed_ordinary` (`reason: "no_receipt"` on p3, `"protocol_unnegotiated"` on plain).
 * - Plain non-protocol-3 gateways never send `X-Provimux-Protocol: 3`.
 * - External router-model extensions consume the exact same typed `provimux:bridge:v4` contract.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TurnOutcomeEvent } from "../extensions/attempt-tracker.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import type { ConfirmedTurnOutcomeEvent } from "../extensions/bridge-contract.ts";
import { loadProvimuxCodexStreams, PROVIMUX_CODEX_API, type ProvimuxCodexStreams } from "../extensions/codex-stream.ts";
import { emptyGatewaySources, GatewayState } from "../extensions/gateway.ts";
import { wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";
import { createReadingsCatalog, ReadingsClient, type Ref } from "../extensions/readings/index.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { answeredAttempt, marker, sseAnsweredFrame, wsAnsweredFrame } from "./provimux-fixture.ts";
import { acceptWebSocket } from "./websocket-fixture.ts";

type Naming = "named" | "nobody" | "plain";

let naming: Naming = "named";
let answerEnded = true;
let seq = 0;
const served: Array<{ way: "sse" | "ws"; protocol3Header: boolean }> = [];
const CLAUDE_ENTRY = "claude-subscription/claude-opus-5-5" as Ref;
const CODEX_ENTRY = "openai-codex/gpt-6.1-sol" as Ref;
const CLAUDE_ACCT = marker("wire-claude");
const CODEX_ACCT = marker("wire-codex");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const anthropicFrames = [
	{
		type: "message_start",
		message: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "claude-opus-5-5",
			content: [],
			stop_reason: null,
			usage: { input_tokens: 3, output_tokens: 0 },
		},
	},
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
];

function codexFrames(created: Record<string, unknown> = {}) {
	const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
	return [
		{ type: "response.created", response: { id: "resp_1", status: "in_progress" }, ...created },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{
			type: "response.content_part.added",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "" },
		},
		{ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hi" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text: "hi", annotations: [] }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
}

async function writeSse(
	res: ServerResponse,
	headers: Record<string, string>,
	frames: Array<{ type: string }>,
	receipt?: ReturnType<typeof answeredAttempt>,
) {
	answerEnded = false;
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
	const [first, ...rest] = frames;
	res.write(`event: ${first!.type}\ndata: ${JSON.stringify(first)}\n\n`);
	await pause(30);
	if (receipt) res.write(sseAnsweredFrame(receipt));
	for (const frame of rest) res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
	answerEnded = true;
	res.end();
}

function route(req: IncomingMessage, res: ServerResponse) {
	req.resume();
	req.on("end", () => {
		const p3 = req.headers["x-provimux-protocol"] === "3";
		served.push({ way: "sse", protocol3Header: p3 });
		const reqId = `req-sse-${++seq}`;
		if (req.url?.includes("/messages")) {
			const receipt =
				naming === "named" && p3
					? answeredAttempt({ request_id: reqId, account: CLAUDE_ACCT, entry: CLAUDE_ENTRY, api: "messages" })
					: undefined;
			const headers: Record<string, string> =
				naming === "named"
					? {
							"X-CPA-AUTH-KIND": "oauth",
							"X-CPA-AUTH-PROVIDER": "claude",
							...(p3 ? { "X-Provimux-Request-Id": reqId } : {}),
						}
					: p3
						? { "X-Provimux-Request-Id": reqId }
						: {};
			void writeSse(res, headers, anthropicFrames, receipt);
		} else if (req.url?.includes("/responses")) {
			const receipt =
				naming === "named" && p3
					? answeredAttempt({ request_id: reqId, account: CODEX_ACCT, entry: CODEX_ENTRY, api: "responses" })
					: undefined;
			const headers: Record<string, string> =
				naming === "named"
					? {
							"X-CPA-AUTH-KIND": "oauth",
							"X-CPA-AUTH-PROVIDER": "codex",
							...(p3 ? { "X-Provimux-Request-Id": reqId } : {}),
						}
					: p3
						? { "X-Provimux-Request-Id": reqId }
						: {};
			void writeSse(res, headers, codexFrames(), receipt);
		} else {
			res.writeHead(404);
			res.end();
		}
	});
}

let server: Server;
let baseUrl: string;
let codex: ProvimuxCodexStreams;

beforeAll(async () => {
	server = createServer(route);
	server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
		const p3 = req.headers["x-provimux-protocol"] === "3";
		acceptWebSocket(req, socket, async (send) => {
			served.push({ way: "ws", protocol3Header: p3 });
			answerEnded = false;
			const reqId = `req-ws-${++seq}`;
			const created: Record<string, unknown> =
				naming === "named"
					? { cpa_auth_kind: "oauth", cpa_auth_provider: "codex", ...(p3 ? { provimux_request_id: reqId } : {}) }
					: p3
						? { provimux_request_id: reqId }
						: {};
			const [first, ...rest] = codexFrames(created);
			send(JSON.stringify(first));
			await pause(30);
			if (naming === "named" && p3) {
				send(
					wsAnsweredFrame(
						answeredAttempt({ request_id: reqId, account: CODEX_ACCT, entry: CODEX_ENTRY, api: "responses" }),
					),
				);
			}
			for (const frame of rest) send(JSON.stringify(frame));
			answerEnded = true;
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	codex = await loadProvimuxCodexStreams(["provimux"], { instanceId: "wire-test" });
});

afterAll(async () => {
	codex?.closeOpenAICodexWebSocketSessions();
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

async function setupBridge(protocol3: boolean) {
	const said: Array<{ event: ConfirmedTurnOutcomeEvent; answerEnded: boolean }> = [];
	const pi = { on: () => {} } as unknown as ExtensionAPI;
	const gateway = new GatewayState(
		protocol3
			? {
					protocol: { supported: true, version: 3 },
					owners: new Map([
						["claude-opus-5-5", "anthropic"],
						["gpt-6.1-sol", "openai"],
					]),
					accounts: new Map([
						[
							"claude-opus-5-5",
							[{ provider: "claude", kind: "oauth", priority: 0, host: null, forecast: null, keeperPin: [] }],
						],
						[
							"gpt-6.1-sol",
							[{ provider: "codex", kind: "oauth", priority: 0, host: null, forecast: null, keeperPin: [] }],
						],
					]),
					read: true,
					keeperPinFormats: ["messages"],
				}
			: emptyGatewaySources("not_protocol_3"),
	);
	const host = new ProvimuxBridgeHost({
		pi,
		agentDir: "/tmp/answered-wire-test",
		gateway,
		readingsClient: new ReadingsClient({ offline: () => true }),
		lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => createReadingsCatalog(null, []) }),
		hasStartRecord: () => true,
		isSessionStartSettled: () => true,
		getConnection: () => ({ baseUrlInput: baseUrl, apiKey: "k" }),
		getModelById: () => undefined,
		codexKeeperFetchSupported: () => true,
	});
	host.bridge.onConfirmedTurnOutcome((event) => said.push({ event, answerEnded }));
	return { said, gateway, onOutcome: (ev: TurnOutcomeEvent) => host.onTurnOutcome(ev) };
}

const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
function model(id: string, api: Api, suffix = ""): Model<Api> {
	return {
		id,
		name: id,
		api,
		provider: "provimux",
		baseUrl: `${baseUrl}${suffix}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 1000,
	} as Model<Api>;
}

async function run(events: AsyncIterable<AssistantMessageEvent>) {
	const types: string[] = [];
	for await (const event of events) types.push(event.type);
	// Allow microtask settlement on stream.result()
	await pause(10);
	return types;
}

const named = (modelId: string, entry: Ref, account: string, api: string) => ({
	modelId,
	entry,
	account,
	api,
});
const claudeLogin = named("claude-opus-5-5", CLAUDE_ENTRY, CLAUDE_ACCT, "messages");
const codexLogin = named("gpt-6.1-sol", CODEX_ENTRY, CODEX_ACCT, "responses");

describe("Protocol 3 receipts over real wire transports", () => {
	const transports = [
		{
			name: "Claude Messages over SSE",
			way: "sse" as const,
			expected: claudeLogin,
			send: (isP3: () => boolean, onOutcome: (ev: TurnOutcomeEvent) => void) => {
				const wrapped = wrapStreamWithProtocol3(anthropicStream, {
					providerId: "provimux",
					isProtocol3: isP3,
					onOutcome,
				});
				return wrapped(
					model("claude-opus-5-5", "anthropic-messages") as Model<"anthropic-messages">,
					normalizeContext(context),
					{ apiKey: "sk-test" },
				);
			},
		},
		{
			name: "Codex format over SSE",
			way: "sse" as const,
			expected: codexLogin,
			send: (isP3: () => boolean, onOutcome: (ev: TurnOutcomeEvent) => void) => {
				const wrapped = wrapStreamWithProtocol3(codex.streamSimple, {
					providerId: "provimux",
					isProtocol3: isP3,
					isCodex: true,
					onOutcome,
				});
				return wrapped(model("gpt-6.1-sol", PROVIMUX_CODEX_API, "/v1"), context, {
					apiKey: "sk-test",
					transport: "sse",
				} as SimpleStreamOptions);
			},
		},
		{
			name: "Codex persistent WebSocket",
			way: "ws" as const,
			expected: codexLogin,
			send: (isP3: () => boolean, onOutcome: (ev: TurnOutcomeEvent) => void) => {
				const wrapped = wrapStreamWithProtocol3(codex.streamSimple, {
					providerId: "provimux",
					isProtocol3: isP3,
					isCodex: true,
					onOutcome,
				});
				return wrapped(model("gpt-6.1-sol", PROVIMUX_CODEX_API, "/v1"), context, {
					apiKey: "sk-test",
					transport: "websocket",
					sessionId: `ws-${Math.random()}`,
				} as SimpleStreamOptions);
			},
		},
	];

	for (const transport of transports) {
		it(`${transport.name}: strips sideband receipt, commits post-completion, handles unattributed & non-p3 cleanly`, async () => {
			const provimux = await setupBridge(true);
			const plain = await setupBridge(false);
			const told: unknown[][] = [];
			served.length = 0;
			for (const [each, runner] of [
				["named", provimux],
				["nobody", provimux],
				["named", provimux],
				["plain", plain],
			] as const) {
				naming = each;
				const ends = await run(transport.send(() => runner.gateway.isProtocol3(), runner.onOutcome));
				expect(ends.at(-1)).toBe("done");
				told.push(
					runner.said.splice(0).map(({ event, answerEnded: ended }) =>
						event.kind === "attributed"
							? {
									kind: event.kind,
									modelId: event.modelId,
									entry: event.receipt.entry,
									account: event.receipt.account,
									api: event.receipt.api,
									answerEnded: ended,
								}
							: { kind: event.kind, modelId: event.modelId, reason: event.reason, answerEnded: ended },
					),
				);
			}
			const attributed = { kind: "attributed", ...transport.expected, answerEnded: true };
			expect(told).toEqual([
				[attributed],
				[
					{
						kind: "unattributed_ordinary",
						modelId: transport.expected.modelId,
						reason: "no_receipt",
						answerEnded: true,
					},
				],
				[attributed],
				[
					{
						kind: "unattributed_ordinary",
						modelId: transport.expected.modelId,
						reason: "protocol_unnegotiated",
						answerEnded: true,
					},
				],
			]);
			expect(served).toEqual([
				{ way: transport.way, protocol3Header: true },
				{ way: transport.way, protocol3Header: true },
				{ way: transport.way, protocol3Header: true },
				{ way: transport.way, protocol3Header: false },
			]);
		});
	}
});

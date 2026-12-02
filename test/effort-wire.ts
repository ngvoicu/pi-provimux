/**
 * Pi's real agent loop and this extension's Codex-format transport against a local server that records every request,
 * over the WebSocket and over SSE: what a gateway receives for a conversation in which the reasoning effort changes.
 *
 * Each case is a list of requests. A request with a prompt starts a run of Pi's agent loop (`runAgentLoop`) with that
 * prompt and the conversation so far; a request without one is the next request of the same run (the tool result's
 * turn after a tool call). The effort of each request is Pi's thinking level for it (`prepareRequest`). The server
 * answers each request as the case says (text, an empty token-limited reply, a tool call), and can drop the
 * WebSocket after an answer. Pi's own body is taken in the payload hook, before the transport's, so the body sent can
 * be compared with the one Pi built.
 *
 * Nothing is reached but this loopback server; no model request is made.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import { type AgentMessage, type AgentTool, runAgentLoop } from "@earendil-works/pi-agent-core";
import {
	type Api,
	createInitialSystemMessage,
	type Message,
	type Model,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { type ProvimuxCodexStreams, resolveOriginalCodexModulePath } from "../extensions/codex-stream.ts";
import { acceptWebSocket } from "./websocket-fixture.ts";

export type Effort = "low" | "high";
export type Transport = "websocket" | "sse";

export interface Request {
	/** The prompt that starts a run; none: the next request of the run (after a tool call). */
	prompt?: "user" | "system";
	effort: Effort;
	/** How the server answers: text (the default), an empty token-limited reply, or a tool call. */
	reply?: "text" | "empty" | "tool";
	/** The server drops the WebSocket after this answer. */
	drop?: boolean;
}

export interface Case {
	name: string;
	requests: Request[];
	/** The model takes effort updates (`supportsMidConvoEffort`, providers.dev's `effort_updates`); default true. */
	updates?: boolean;
}

const LOW_HIGH: Effort[] = ["low", "high", "high", "low", "low"];
const swap = (effort: Effort): Effort => (effort === "low" ? "high" : "low");
const users = (efforts: Effort[]): Request[] => efforts.map((effort) => ({ prompt: "user", effort }));
const reverse = (requests: Request[]): Request[] =>
	requests.map((request) => ({ ...request, effort: swap(request.effort) }));

/** The cases of the design's client tests, each followed by its reverse (low and high swapped) where it has one. */
export function cases(): Case[] {
	const plain = users(LOW_HIGH);
	const systemOnly: Request[] = users(["low", "high", "low", "low", "low"]).map((request, index) =>
		index === 2 ? { ...request, prompt: "system" } : request,
	);
	const emptyReply = plain.map((request, index) => (index === 2 ? { ...request, reply: "empty" as const } : request));
	const lostSocket = plain.map((request, index) => (index === 1 ? { ...request, drop: true } : request));
	const toolLoop: Request[] = [
		{ prompt: "user", effort: "low", reply: "tool" },
		{ effort: "high" },
		{ prompt: "user", effort: "high" },
	];
	const firstEmpty = plain.map((request, index) => (index === 0 ? { ...request, reply: "empty" as const } : request));
	const pairs: Array<[string, Request[], Partial<Case>?]> = [
		["plain", plain],
		["system-only", systemOnly],
		["empty-reply", emptyReply],
		["lost-socket", lostSocket],
		["tool-loop", toolLoop],
		["first-empty", firstEmpty],
		["no-updates", plain, { updates: false }],
	];
	const all: Case[] = [];
	for (const [name, requests, extra] of pairs) {
		all.push({ name, requests, ...extra });
		all.push({ name: `${name}-reverse`, requests: reverse(requests), ...extra });
	}
	all.push({ name: "no-change", requests: users(["low", "low", "low", "low", "low"]) });
	return all;
}

type Body = Record<string, any>;

/** One request as the server received it, with the body Pi built for it and the server's answer. */
export interface Sent {
	transport: Transport;
	/** The WebSocket connection it came on, counted from 1 in each case. */
	connection?: number;
	/** As received: the WebSocket's `response.create` frame, or the SSE request's body. */
	frame: Body;
	/** Pi's own body, as the payload hook got it before this extension's. */
	pi: Body;
	/** The server's answer: its id, status and output items. */
	reply: { id: string; status: string; output: Body[]; incomplete_details?: Body };
}

const usage = {
	input_tokens: 10,
	output_tokens: 2,
	total_tokens: 12,
	input_tokens_details: { cached_tokens: 0 },
	output_tokens_details: { reasoning_tokens: 1 },
};

function answer(n: number, reply: Request["reply"]): Sent["reply"] {
	const id = `resp_${n}`;
	if (reply === "empty")
		return { id, status: "incomplete", output: [], incomplete_details: { reason: "max_output_tokens" } };
	const reasoning = { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: `sealed-${n}` };
	const last =
		reply === "tool"
			? {
					type: "function_call",
					id: `fc_${n}`,
					call_id: `call_${n}`,
					name: "probe",
					arguments: "{}",
					status: "completed",
				}
			: {
					type: "message",
					id: `msg_${n}`,
					role: "assistant",
					content: [{ type: "output_text", text: `answer ${n}`, annotations: [] }],
					status: "completed",
				};
	return { id, status: "completed", output: [reasoning, last] };
}

function events(reply: Sent["reply"]): Body[] {
	return [
		...reply.output.map((item, index) => ({ type: "response.output_item.done", output_index: index, item })),
		{
			type: reply.status === "incomplete" ? "response.incomplete" : "response.completed",
			response: { ...reply, usage },
		},
	];
}

/** The recording server: SSE at `/codex/responses`, and the WebSocket on the same path. */
export class WireServer {
	private server?: Server;
	private sockets = new Set<Socket>();
	private plan: Request[] = [];
	private connections = 0;
	private dropped: Promise<void>[] = [];
	sent: Array<Omit<Sent, "pi">> = [];
	origin = "";

	async start(): Promise<void> {
		this.server = createServer((req, res) => void this.http(req, res));
		this.server.on("connection", (socket) => {
			this.sockets.add(socket);
			socket.on("close", () => this.sockets.delete(socket));
		});
		this.server.on("upgrade", (req, socket: Socket) => {
			const connection = ++this.connections;
			acceptWebSocket(req, socket, (send, text) => {
				const frame = JSON.parse(text) as Body;
				const { reply, request } = this.record("websocket", frame, connection);
				for (const event of events(reply)) send(JSON.stringify(event));
				if (request?.drop) {
					this.dropped.push(new Promise((resolve) => socket.once("close", () => resolve())));
					socket.destroy();
				}
			});
		});
		await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
		const port = (this.server.address() as AddressInfo).port;
		if (port === 8317 || port === 8787) throw new Error("the fixture got a reserved port");
		this.origin = `http://127.0.0.1:${port}`;
	}

	/** A new case: its requests, in order, say how each is answered. */
	reset(plan: Request[]): void {
		this.plan = plan;
		this.sent = [];
		this.connections = 0;
		this.dropped = [];
	}

	/** Resolves once every WebSocket the server dropped is closed. */
	async settled(): Promise<void> {
		await Promise.all(this.dropped);
	}

	private record(transport: Transport, frame: Body, connection?: number) {
		const n = this.sent.length + 1;
		const request = this.plan[n - 1];
		const reply = answer(n, request?.reply);
		this.sent.push({ transport, ...(connection ? { connection } : {}), frame, reply });
		return { reply, request };
	}

	private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks);
		const text = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw).toString() : raw.toString();
		const { reply } = this.record("sse", JSON.parse(text) as Body);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			events(reply)
				.map((event) => `data: ${JSON.stringify(event)}\n\n`)
				.join(""),
		);
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		this.server?.closeAllConnections();
		await new Promise((resolve) => this.server?.close(resolve));
	}
}

/** The model as this extension registers a ChatGPT-login model, with providers.dev's effort updates or without. */
export function wireModel(origin: string, updates = true): Model<Api> {
	return {
		id: "gpt-6-sol",
		name: "GPT-6 Sol",
		api: "provimux-codex-responses",
		provider: "provimux",
		baseUrl: origin,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high" },
		...(updates ? { compat: { supportsMidConvoEffort: true } } : {}),
	} as Model<Api>;
}

const probe: AgentTool = {
	name: "probe",
	label: "Probe",
	description: "Answers ok.",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

/** One case over one transport: Pi's agent loop through `streams`, every request as the server received it. */
export async function runCase(
	streams: ProvimuxCodexStreams,
	server: WireServer,
	one: Case,
	transport: Transport,
): Promise<Sent[]> {
	const sessionId = `effort-wire-${one.name}-${transport}`;
	const model = wireModel(server.origin, one.updates ?? true);
	const tools = one.requests.some((request) => request.reply === "tool") ? [probe] : [];
	const system = createInitialSystemMessage("Answer briefly.", tools.map(toToolDeclaration));
	const history: AgentMessage[] = system ? [system] : [];
	const pi: Body[] = [];
	const before = process.env.PROVIMUX_TRANSPORT;
	if (transport === "sse") process.env.PROVIMUX_TRANSPORT = "sse";
	else delete process.env.PROVIMUX_TRANSPORT;
	server.reset(one.requests);
	let next = 0;
	try {
		for (const [index, request] of one.requests.entries()) {
			if (!request.prompt) continue;
			const prompt: AgentMessage =
				request.prompt === "system"
					? { role: "system", content: `Note ${index + 1}.`, timestamp: index + 1 }
					: { role: "user", content: [{ type: "text", text: `prompt ${index + 1}` }], timestamp: index + 1 };
			const added = await runAgentLoop(
				[prompt],
				{ messages: [...history], tools },
				{
					model,
					reasoning: request.effort,
					apiKey: "sk-fixture-client",
					sessionId,
					convertToLlm: (messages) => messages as Message[],
					prepareRequest: () => {
						const effort = one.requests[next++]?.effort;
						return effort ? { thinkingLevel: effort } : undefined;
					},
					onPayload: (payload) => {
						pi.push(structuredClone(payload) as Body);
						return undefined;
					},
				},
				async () => {},
				undefined,
				streams.streamSimple,
			);
			history.push(...added);
			const failed = added.find(
				(message) => message.role === "assistant" && ["error", "aborted"].includes(String(message.stopReason)),
			);
			if (failed) throw new Error(`${one.name} over ${transport}: ${JSON.stringify(failed)}`);
			await server.settled();
		}
	} finally {
		streams.closeOpenAICodexWebSocketSessions(sessionId);
		if (before === undefined) delete process.env.PROVIMUX_TRANSPORT;
		else process.env.PROVIMUX_TRANSPORT = before;
	}
	if (pi.length !== server.sent.length || next !== one.requests.length)
		throw new Error(`${one.name} over ${transport}: ${pi.length} bodies built, ${server.sent.length} received`);
	return server.sent.map((sent, index) => ({ ...sent, pi: pi[index]! }));
}

/** What one request carried, as the gateway reads it. */
export interface Read {
	/** Named the previous answer and carried only the new items. */
	continued: boolean;
	/** The request-level effort. */
	requestLevel?: string;
	/** Its configuration_update items' efforts, in order. */
	updates: string[];
	/** The effort in force for its answer: the request-level effort, then each update in order, over the conversation. */
	inForce?: string;
}

const updatesOf = (input: unknown): string[] =>
	(Array.isArray(input) ? input : [])
		.filter((item: Body) => item?.type === "configuration_update")
		.map((item: Body) => item.reasoning?.effort);

/** Each request as read on the wire: a continued request inherits the effort in force at the answer it names. */
export function read(sent: Sent[]): Read[] {
	const inForceAt = new Map<string, string | undefined>();
	return sent.map(({ frame, reply }) => {
		const continued = typeof frame.previous_response_id === "string";
		const requestLevel = frame.reasoning?.effort as string | undefined;
		const updates = updatesOf(frame.input);
		let inForce = continued ? inForceAt.get(frame.previous_response_id) : requestLevel;
		for (const effort of updates) inForce = effort;
		inForceAt.set(reply.id, inForce);
		return { continued, requestLevel, updates, inForce };
	});
}

/** One line per request: F (full) or c (continued), the request-level effort, the updates, the effort in force. */
export function summary(sent: Sent[]): string[] {
	return read(sent).map(
		(one, index) =>
			`${index + 1} ${one.continued ? "c" : "F"}${sent[index]!.connection ? `@${sent[index]!.connection}` : ""} ` +
			`level=${one.requestLevel} updates=[${one.updates.join(",")}] in-force=${one.inForce}`,
	);
}

/** The installed Pi's version (pi-ai's, which builds the Codex request). */
export function installedPiVersion(): string {
	const { path } = resolveOriginalCodexModulePath();
	const root = path.slice(0, path.lastIndexOf("/dist/"));
	return JSON.parse(readFileSync(`${root}/package.json`, "utf8")).version;
}

/**
 * The frames fixture's text: indented down to each list of requests, and each request on one line, so that a change
 * of one request shows as one changed line.
 */
export function fixtureText(value: unknown, depth = 0): string {
	const pad = "\t".repeat(depth + 1);
	const close = "\t".repeat(depth);
	if (Array.isArray(value)) {
		return `[\n${value.map((item) => `${pad}${JSON.stringify(item)}`).join(",\n")}\n${close}]`;
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value).map(
			([key, item]) => `${pad}${JSON.stringify(key)}: ${fixtureText(item, depth + 1)}`,
		);
		return entries.length === 0 ? "{}" : `{\n${entries.join(",\n")}\n${close}}`;
	}
	return JSON.stringify(value);
}

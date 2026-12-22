/**
 * OpenAI grammar tools (Pi's codemode) on the Codex format: the gateway's `supports_openai_grammar_tools` alone switches
 * them on, and Pi's adapter then sends, reads and replays the tool's raw text.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import type { Context, SimpleStreamOptions, Tool } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadProvimuxCodexStreams, PROVIMUX_CODEX_API, type ProvimuxCodexStreams } from "../extensions/codex-stream.ts";
import { OPENAI_RESPONSES_API } from "../extensions/config.ts";
import type { CodexClientModel } from "../extensions/model-formats.ts";
import { loadMappedModels, toPiModel, UNKNOWN_VALUES } from "../extensions/model-map.ts";
import type { RouteEstimate } from "../extensions/readings/index.ts";
import { catalogOf, exampleDataset, OPENAI_RESPONSES_BLOCK, withEntry } from "./providers-dev-fixture.ts";
import { hasProtocol3Header, served } from "./provimux-fixture.ts";
import { acceptWebSocket } from "./websocket-fixture.ts";

afterEach(() => vi.restoreAllMocks());

describe("supports_openai_grammar_tools in the gateway's list", () => {
	const values: RouteEstimate = { ...UNKNOWN_VALUES, max_output: 128_000 };
	const compatOf = (row: Record<string, unknown>, route = values) =>
		toPiModel({ slug: "gpt-6-sol", ...row } as CodexClientModel, route)?.compat;

	it("true switches Pi's grammar tools on, beside the model's other switches", () => {
		expect(compatOf({ supports_openai_grammar_tools: true })).toEqual({ supportsOpenAIGrammarTools: true });
		const route = { ...values, max_output: null, effort_levels: ["low", "high"], effort_updates: true };
		expect(compatOf({ supports_openai_grammar_tools: true }, route)).toEqual({
			supportsMaxOutputTokens: false,
			supportsMidConvoEffort: true,
			supportsOpenAIGrammarTools: true,
		});
	});

	it.each([
		["false", { supports_openai_grammar_tools: false }],
		["null", { supports_openai_grammar_tools: null }],
		["a string", { supports_openai_grammar_tools: "true" }],
		["absent, as from an older gateway", {}],
		["absent beside a freeform apply_patch, which a translated model has too", { apply_patch_tool_type: "freeform" }],
		[
			"false beside a freeform apply_patch",
			{ supports_openai_grammar_tools: false, apply_patch_tool_type: "freeform" },
		],
	])("%s: no switch, so Pi's own default (off)", (_name, row) => {
		expect(compatOf(row)).toBeUndefined();
	});

	it("a classifier gets no switch", () => {
		expect(compatOf({ supports_openai_grammar_tools: true, supports_decisions: true })).toBeUndefined();
	});

	it("a ChatGPT login follows the gateway's list; an API key on Pi's Responses adapter follows its request facts", async () => {
		const rows = {
			"login-native": { kind: "oauth", entry: "openai/gpt-6.2-sol", grammar: true },
			"login-bridged": { kind: "oauth", entry: "openai/gpt-6.2-sol", grammar: false },
			"key-listed-off": { kind: "apikey", entry: "openai/gpt-6.1-sol", grammar: false },
		};
		const data = ["openai/gpt-6.2-sol", "openai/gpt-6.1-sol"].reduce(
			(set, ref) => withEntry(set, ref),
			exampleDataset(),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).includes("client_version=pi")) {
				return Response.json({
					models: Object.entries(rows).map(([slug, { grammar }]) => ({
						slug,
						supports_openai_grammar_tools: grammar,
						apply_patch_tool_type: "freeform",
					})),
				});
			}
			if (!hasProtocol3Header(init?.headers)) throw new Error(`unexpected request: ${String(input)}`);
			return Response.json(
				served({
					data: Object.entries(rows).map(([id, { kind, entry }]) => ({
						id,
						owned_by: "openai",
						accounts: [{ provider: "codex", kind, answered: [entry] }],
					})),
				}),
			);
		});
		const { models } = await loadMappedModels("http://gw.invalid", "key", false, undefined, undefined, "off", {
			catalog: async () => catalogOf(data),
		});
		expect(OPENAI_RESPONSES_BLOCK.tools_freeform).toEqual(expect.arrayContaining(["lark", "regex"]));
		expect(models.map(({ id, api, compat }) => [id, api, compat?.supportsOpenAIGrammarTools])).toEqual([
			["login-native", undefined, true],
			["login-bridged", undefined, undefined],
			["key-listed-off", OPENAI_RESPONSES_API, true],
		]);
	});
});

describe("a grammar tool on the Codex format", () => {
	const SCRIPT = 'const q = "hello\\nworld";\nreturn await tools.memory_search({ query: q });';
	const GRAMMAR = "start: SOURCE\nSOURCE: /[\\s\\S]+/";
	const codemode = {
		name: "codemode",
		description: "Run JavaScript in a sandbox.",
		parameters: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
		constrainedSampling: { type: "grammar", variants: { openai_lark: GRAMMAR } },
	} as unknown as Tool;
	const user = { role: "user" as const, content: "run the script", timestamp: 0 };

	const call = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "codemode" };
	const message = {
		type: "message",
		id: "msg_1",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "done", annotations: [] }],
	};
	const completed = (id: string, item: object) => [
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				output: [item],
				usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
			},
		},
	];
	const toolCallAnswer = [
		{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...call, input: "" } },
		{ type: "response.custom_tool_call_input.delta", output_index: 0, delta: SCRIPT.slice(0, 24) },
		{ type: "response.custom_tool_call_input.delta", output_index: 0, delta: SCRIPT.slice(24) },
		{ type: "response.custom_tool_call_input.done", output_index: 0, input: SCRIPT },
		...completed("resp_1", { ...call, input: SCRIPT, status: "completed" }),
	];
	const messageAnswer = [
		{ type: "response.created", response: { id: "resp_2", status: "in_progress" } },
		...completed("resp_2", message),
	];

	/** A gateway that answers each request, over SSE or a WebSocket, with `answer`, and keeps what it got. */
	let server: Server;
	let streams: ProvimuxCodexStreams;
	let answer: object[];
	const sent: Array<{ transport: "sse" | "websocket"; body: Record<string, any> }> = [];
	const sockets = new Set<Socket>();

	beforeAll(async () => {
		server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				const raw = Buffer.concat(chunks);
				const text = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw;
				sent.push({ transport: "sse", body: JSON.parse(text.toString("utf8")) });
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(answer.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
			});
		});
		server.on("upgrade", (req, socket: Socket) => {
			sockets.add(socket);
			acceptWebSocket(req, socket, (send, text) => {
				sent.push({ transport: "websocket", body: JSON.parse(text) });
				for (const event of answer) send(JSON.stringify(event));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		streams = await loadProvimuxCodexStreams(["provimux"]);
	});

	afterAll(async () => {
		streams.closeOpenAICodexWebSocketSessions();
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => server.close(resolve));
	});

	/** One turn of a model registered from the list's `row`: the body the gateway got and the message Pi made. */
	async function turn(
		transport: "sse" | "websocket-cached",
		row: Partial<CodexClientModel>,
		messages: Context["messages"],
		events: object[],
	) {
		answer = events;
		sent.length = 0;
		const values = { ...UNKNOWN_VALUES, input_window: 272_000, max_output: 128_000 };
		const model = {
			...toPiModel({ slug: "gpt-6-sol", ...row }, values)!,
			api: PROVIMUX_CODEX_API,
			provider: "provimux",
			baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/backend-api/`,
		};
		const context = { systemPrompt: "You are a test harness.", tools: [codemode], messages };
		const options = { apiKey: "sk-test", transport, sessionId: `grammar-${transport}` } as SimpleStreamOptions;
		const reply = await streams.streamSimple(model as any, context, options).result();
		expect(reply.errorMessage).toBeUndefined();
		expect(sent.map((request) => request.transport)).toEqual([transport === "sse" ? "sse" : "websocket"]);
		return { body: sent[0]!.body, reply };
	}

	it.each([
		"sse",
		"websocket-cached",
	] as const)("listed, over %s: sent as custom, its raw text read as the argument, and the call and its result sent back as custom", async (transport) => {
		const listed = { supports_openai_grammar_tools: true };
		const first = await turn(transport, listed, [user], toolCallAnswer);
		expect(first.body.tools).toEqual([
			{
				type: "custom",
				name: "codemode",
				description: codemode.description,
				format: { type: "grammar", syntax: "lark", definition: GRAMMAR },
			},
		]);
		const toolCall = first.reply.content.find((block) => block.type === "toolCall")!;
		expect(toolCall).toMatchObject({ name: "codemode", arguments: { code: SCRIPT } });

		const result = {
			role: "toolResult" as const,
			toolCallId: toolCall.id,
			toolName: "codemode",
			content: [{ type: "text" as const, text: "ok" }],
			isError: false,
			timestamp: 0,
		};
		const second = await turn(transport, listed, [user, first.reply, result], messageAnswer);
		expect(second.body.tools).toEqual(first.body.tools);
		const output = expect.objectContaining({ type: "custom_tool_call_output", call_id: "call_1", output: "ok" });
		if (transport === "sse") {
			expect(second.body.input.slice(-2)).toEqual([expect.objectContaining({ ...call, input: SCRIPT }), output]);
		} else {
			// The socket continues the first answer, so the call as Pi rebuilt it matched and only its result is new.
			expect(second.body.previous_response_id).toBe("resp_1");
			expect(second.body.input).toEqual([output]);
		}
	});

	it("not listed: the same tool goes as a function", async () => {
		const { body } = await turn("sse", {}, [user], messageAnswer);
		expect(body.tools).toEqual([expect.objectContaining({ type: "function", name: "codemode" })]);
	});
});

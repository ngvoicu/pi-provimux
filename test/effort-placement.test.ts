/**
 * Where Pi puts the first turn's effort on the Codex format, and what goes on the wire for each placement.
 *
 * Pi 1.6.0 sends a fixed request-level effort ("medium") and an update for every turn, the first included. Pi 1.6.1
 * and later send the first turn's effort at the request level and an update only where the effort changes. Either
 * way the request-level effort is the first turn's for the whole conversation, a change goes out as one update before
 * the user message it applies to, and a WebSocket continuation holds on every request.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	codexEffortPlacement,
	loadProvimuxCodexStreams,
	reshapeConfigurationUpdates,
	resolveOriginalCodexModulePath,
} from "../extensions/codex-stream.ts";

type Item = Record<string, any>;
type Body = { model: string; reasoning?: { effort: string; summary: string }; input: Item[] };

const developer: Item = { role: "developer", content: "base" };
const user = (n: number): Item => ({ role: "user", content: [{ type: "input_text", text: `q${n}` }] });
const answer = (n: number): Item => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text: `a${n}`, annotations: [] }],
	status: "completed",
	id: `msg_${n}`,
});
const update = (effort: string): Item => ({ type: "configuration_update", reasoning: { effort } });
const updates = (body: Body) =>
	body.input.filter((item) => item.type === "configuration_update").map((item) => item.reasoning.effort);

/** The body Pi 1.6.0 builds for turn `efforts.length`: "medium" at the request level, an update before every answer and a trailing one. */
function pi160Body(efforts: string[]): Body {
	const input: Item[] = [developer];
	efforts.forEach((effort, index) => {
		input.push(user(index + 1), update(effort));
		if (index < efforts.length - 1) input.push(answer(index + 1));
	});
	return { model: "gpt-6-sol", reasoning: { effort: "medium", summary: "auto" }, input };
}

/** The body Pi 1.6.1 and 1.7.0 build: the first turn's effort at the request level, an update only where it changes. */
function pi161Body(efforts: string[]): Body {
	const input: Item[] = [developer];
	efforts.forEach((effort, index) => {
		input.push(user(index + 1));
		if (index > 0 && effort !== efforts[index - 1]) input.push(update(effort));
		if (index < efforts.length - 1) input.push(answer(index + 1));
	});
	return { model: "gpt-6-sol", reasoning: { effort: efforts[0]!, summary: "auto" }, input };
}

/** Pi's own test for a WebSocket continuation: all but the input the same, the last input and its answer a prefix. */
function continues(previous: Body, next: Body, reply: Item): boolean {
	const { input: previousInput, ...previousRest } = previous;
	const { input: nextInput, ...nextRest } = next;
	if (JSON.stringify(previousRest) !== JSON.stringify(nextRest)) return false;
	const baseline = [...previousInput, reply];
	return JSON.stringify(nextInput.slice(0, baseline.length)) === JSON.stringify(baseline);
}

/** A conversation at low, high, high, low, low: the request-level effort and each request's updates, as sent. */
const conversation = ["low", "high", "high", "low", "low"];
const expectedUpdates = [[], ["high"], ["high"], ["high", "low"], ["high", "low"]];
const expectedLast = [
	developer,
	user(1),
	answer(1),
	update("high"),
	user(2),
	answer(2),
	user(3),
	answer(3),
	update("low"),
	user(4),
	answer(4),
	user(5),
];

describe("Pi's placement of the first turn's effort", () => {
	it("the installed Pi's is known, and is its version's", () => {
		// Fails loudly when Pi renames what codexEffortPlacement reads: the transport then reads it from each body.
		const { path } = resolveOriginalCodexModulePath();
		const version = JSON.parse(readFileSync(join(dirname(path), "..", "..", "package.json"), "utf8")).version;
		const placement = codexEffortPlacement(readFileSync(path, "utf8"));
		expect(placement, `pi-ai ${version}`).toBe(version === "1.6.0" ? "first-update" : "request-level");
	});

	it("neither or both found: not known", () => {
		expect(codexEffortPlacement("const x = 1;")).toBeUndefined();
		expect(
			codexEffortPlacement(
				'const CONFIGURATION_UPDATE_REQUEST_EFFORT = "medium"; f({ effortBaseline: "initial" });',
			),
		).toBeUndefined();
	});

	for (const [name, build, placement] of [
		["Pi 1.6.0", pi160Body, false],
		["Pi 1.6.1 and later", pi161Body, true],
	] as const) {
		for (const known of [true, false]) {
			it(`${name}, placement ${known ? "named" : "read from the body"}: the first turn's effort stays, changes are updates, every request continues`, () => {
				const sent = conversation.map((_, index) =>
					reshapeConfigurationUpdates(
						build(conversation.slice(0, index + 1)),
						undefined,
						known ? placement : undefined,
					),
				);
				sent.forEach((body, index) => {
					expect(body.reasoning, `request ${index + 1}`).toEqual({ effort: "low", summary: "auto" });
					expect(updates(body), `request ${index + 1}`).toEqual(expectedUpdates[index]);
					if (index > 0)
						expect(continues(sent[index - 1]!, body, answer(index)), `request ${index + 1}`).toBe(true);
				});
				expect(sent.at(-1)!.input).toEqual(expectedLast);
			});
		}
	}

	it("on the installed Pi: the WebSocket continues on every request, the first change's included", async () => {
		const frames: Item[] = [];
		class FakeWebSocket extends EventTarget {
			readyState = 0;
			constructor() {
				super();
				queueMicrotask(() => {
					this.readyState = 1;
					this.dispatchEvent(new Event("open"));
				});
			}
			send(data: string): void {
				frames.push(JSON.parse(data));
				const n = frames.length;
				const item = {
					type: "message",
					id: `msg_ws_${n}`,
					role: "assistant",
					content: [{ type: "output_text", text: `reply ${n}`, annotations: [] }],
					status: "completed",
				};
				const usage = {
					input_tokens: 9,
					output_tokens: 2,
					total_tokens: 11,
					input_tokens_details: { cached_tokens: 0 },
					output_tokens_details: { reasoning_tokens: 1 },
				};
				const events = [
					{ type: "response.output_item.done", output_index: 0, item },
					{
						type: "response.completed",
						response: { id: `resp_ws_${n}`, status: "completed", output: [item], usage },
					},
				];
				queueMicrotask(() => {
					for (const event of events)
						this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
				});
			}
			close(): void {
				this.readyState = 3;
			}
		}
		const originalWebSocket = globalThis.WebSocket;
		const originalTransport = process.env.PROVIMUX_TRANSPORT;
		(globalThis as any).WebSocket = FakeWebSocket;
		process.env.PROVIMUX_TRANSPORT = "websocket-cached";
		const streams = await loadProvimuxCodexStreams(["provimux"]);
		try {
			const model: any = {
				id: "gpt-6-sol",
				name: "GPT-6 Sol",
				api: "provimux-codex-responses",
				provider: "provimux",
				baseUrl: "http://127.0.0.1:1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 272000,
				maxTokens: 128000,
				thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high" },
				compat: { supportsMidConvoEffort: true },
			};
			const sessionId = `effort-placement-${Date.now()}`;
			const history: any[] = [];
			for (const [index, reasoning] of conversation.entries()) {
				history.push({ role: "user", content: [{ type: "text", text: `q${index + 1}` }], timestamp: 1 });
				const result = await streams
					.streamSimple(model, { systemPrompt: "base", messages: history }, {
						apiKey: "sk-test",
						sessionId,
						reasoning,
					} as any)
					.result();
				expect(result.errorMessage).toBeUndefined();
				history.push(result);
			}
			const summary = frames.map((frame) => ({
				effort: frame.reasoning?.effort,
				previous: frame.previous_response_id,
				input: frame.input.map((item: Item) =>
					item.type === "configuration_update" ? `update:${item.reasoning.effort}` : (item.role ?? item.type),
				),
			}));
			expect(summary).toEqual([
				{ effort: "low", previous: undefined, input: ["developer", "user"] },
				{ effort: "low", previous: "resp_ws_1", input: ["update:high", "user"] },
				{ effort: "low", previous: "resp_ws_2", input: ["user"] },
				{ effort: "low", previous: "resp_ws_3", input: ["update:low", "user"] },
				{ effort: "low", previous: "resp_ws_4", input: ["user"] },
			]);
		} finally {
			streams.closeOpenAICodexWebSocketSessions();
			(globalThis as any).WebSocket = originalWebSocket;
			if (originalTransport === undefined) delete process.env.PROVIMUX_TRANSPORT;
			else process.env.PROVIMUX_TRANSPORT = originalTransport;
		}
	});
});

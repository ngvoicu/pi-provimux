/**
 * Levels not known on Pi's own two adapters (Claude's Messages format, OpenAI Responses): the level comes off the final
 * payload only where this provider's wrap of pi-ai's implementation is in place (upstreams.ts). These tests call Pi's
 * own implementation, as Pi looks it up, with the wrap in place, and compare the body it sends for a model of unknown
 * levels, at every level, with the body 105.0.14 sent for it (registered with no reasoning, the session at off). Where the
 * wrap is not in place, the model is registered as 105.0.14 registered it.
 *
 * The Codex format (this provider's own stream) is shown through Pi's session in levels-unknown-pi.test.ts.
 */
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asRegistered, isLevelsUnknown, withoutLevel } from "../extensions/levels-unknown.ts";
import {
	ANTHROPIC_MESSAGES_API,
	findClaudeFormatEntry,
	loadBuiltinClaudeFormatCatalog,
	loadBuiltinOpenAIFormatCatalog,
	OPENAI_RESPONSES_API,
	type PiProviderModel,
	toPiModel,
	UNKNOWN_VALUES,
	withSessionAffinity,
} from "../extensions/lib.ts";
import { PI_LEVELS } from "../extensions/thinking-levels.ts";
import { answeredClaudeMessages, levelTakenOff } from "../extensions/upstreams.ts";

const GATEWAY = "http://127.0.0.1:18571";
const realFetch = globalThis.fetch;
let bodies: unknown[] = [];

const claudeFrames = (model: string) => [
	{
		type: "message_start",
		message: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			usage: { input_tokens: 3, output_tokens: 0 },
		},
	},
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
];
const responsesFrames = () => {
	const item = { id: "msg_1", type: "message", role: "assistant", status: "completed" };
	return [
		{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text: "ok", annotations: [] }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				output: [],
				usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
};

beforeAll(() => {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== GATEWAY) throw new Error(`refused: ${url.href}`);
		const text = input instanceof Request ? await input.text() : String(init?.body ?? "{}");
		const body = JSON.parse(text);
		bodies.push(body);
		const frames = url.pathname.endsWith("/messages") ? claudeFrames(body.model) : responsesFrames();
		return new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}) as typeof fetch;
});
afterAll(() => {
	globalThis.fetch = realFetch;
});
const releases: Array<() => void> = [];
afterEach(() => {
	for (const release of releases.splice(0)) release();
	bodies = [];
});

/** What providers.dev states of the entry: a window and an output limit, and no levels (its listing lists none). */
const NO_LEVELS = { ...UNKNOWN_VALUES, entries: ["fixture/entry"], window: 100_000, max_output: 16_000 };

/** The model as lib.ts maps it, on Pi's adapter for `api`, as Pi gets it. */
async function mapped(api: string): Promise<PiProviderModel & { provider: string; baseUrl: string }> {
	const [id, catalog] =
		api === ANTHROPIC_MESSAGES_API
			? ["claude-opus-5-5", await loadBuiltinClaudeFormatCatalog()]
			: ["gpt-6.1-sol", await loadBuiltinOpenAIFormatCatalog()];
	const format = findClaudeFormatEntry(id, catalog);
	expect(format).toBeDefined();
	const model = toPiModel({ slug: id }, NO_LEVELS, undefined, format)!;
	const sent = api === ANTHROPIC_MESSAGES_API ? withSessionAffinity(model) : model;
	return { ...sent, provider: "provimux", baseUrl: api === ANTHROPIC_MESSAGES_API ? GATEWAY : `${GATEWAY}/v1` };
}

/** One request through Pi's own implementation of the model's API, as Pi looks it up: the body sent. */
async function send(model: PiProviderModel & { provider: string }, reasoning: string | undefined): Promise<unknown> {
	const implementation = getApiProvider(model.api as never) as unknown as {
		streamSimple: (model: unknown, context: unknown, options: unknown) => { result(): Promise<unknown> };
	};
	const before = bodies.length;
	const context = {
		systemPrompt: "You are a test.",
		messages: [{ role: "user", content: "hello", timestamp: 1 }],
	};
	const message = (await implementation
		.streamSimple(model, context, { apiKey: "sk-test", sessionId: "s1", ...(reasoning ? { reasoning } : {}) })
		.result()) as { stopReason?: string; errorMessage?: string };
	if (message.stopReason === "error") throw new Error(`the request failed: ${message.errorMessage}`);
	expect(bodies.length).toBe(before + 1);
	return bodies.at(-1);
}

for (const api of [ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API]) {
	describe(`Pi's ${api} adapter`, () => {
		it("with the wrap in place: at every level, the body 105.0.14 sent (no reasoning, at off), so no effort", async () => {
			releases.push(answeredClaudeMessages("provimux", getApiProvider as never, api));
			expect(levelTakenOff(api, getApiProvider as never)).toBe(true);
			const model = await mapped(api);
			expect(model).toMatchObject({ reasoning: true, levelsUnknown: true });
			// As registered: the wrap is in place, so the model keeps its mark.
			const registered = asRegistered(model, (one) => levelTakenOff(one, getApiProvider as never));
			expect(isLevelsUnknown(registered)).toBe(true);
			// 105.0.14: no reasoning; Pi had moved the session to off, so no level was asked.
			const before = await send(
				asRegistered(model, () => false),
				undefined,
			);
			const effortFields = api === ANTHROPIC_MESSAGES_API ? ["thinking", "output_config"] : ["reasoning"];
			for (const field of effortFields) expect(before).not.toHaveProperty(field);
			for (const level of PI_LEVELS) {
				const body = await send(registered, level === "off" ? undefined : level);
				expect(body, level).toEqual(before);
			}
		});

		it("without the wrap: no level can come off the payload, so the model is registered as 105.0.14 registered it", async () => {
			expect(levelTakenOff(api, getApiProvider as never)).toBe(false);
			const model = await mapped(api);
			const registered = asRegistered(model, (one) => levelTakenOff(one, getApiProvider as never));
			expect(registered.reasoning).toBe(false);
			expect(registered).not.toHaveProperty("levelsUnknown");
			expect(registered).not.toHaveProperty("thinkingLevelMap");
			// And Pi's own adapter, unwrapped, would have sent an effort for it as registered with every level offered.
			const unwrapped = await send(model, "high");
			const effort = api === ANTHROPIC_MESSAGES_API ? "thinking" : "reasoning";
			expect(unwrapped).toHaveProperty(effort);
		});
	});
}

describe("withoutLevel: what comes off a final payload", () => {
	it("Claude's Messages format: thinking and the effort of output_config, nothing else", () => {
		expect(
			withoutLevel(ANTHROPIC_MESSAGES_API, {
				model: "m",
				thinking: { type: "adaptive" },
				output_config: { effort: "high", format: { type: "json" } },
				max_tokens: 10,
			}),
		).toEqual({ model: "m", output_config: { format: { type: "json" } }, max_tokens: 10 });
		expect(withoutLevel(ANTHROPIC_MESSAGES_API, { model: "m", output_config: { effort: "low" } })).toEqual({
			model: "m",
		});
	});

	it("the Codex format and OpenAI Responses: reasoning and every configuration_update item", () => {
		expect(
			withoutLevel(undefined, {
				model: "m",
				reasoning: { effort: "medium", summary: "auto" },
				include: ["reasoning.encrypted_content"],
				input: [
					{ type: "configuration_update", reasoning: { effort: "high" } },
					{ role: "user", content: "hi" },
					{ type: "configuration_update", reasoning: { effort: "low" } },
				],
			}),
		).toEqual({ model: "m", include: ["reasoning.encrypted_content"], input: [{ role: "user", content: "hi" }] });
	});
});

/**
 * A model whose window and output limit are unknown, as registered (`toPiModel`), through the request builders Pi uses
 * for it: what is sent. Pi needs a number for each (`pi --list-models` fails on a model with no output limit), so
 * both are 0, Pi's own mark; 0 would be sent as an output limit of 16 tokens, so the model also carries Pi's switch that
 * sends none. Nothing leaves the process: each request is answered by the test's own fetch.
 */
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as responsesStreamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { describe, expect, it } from "vitest";
import { loadProvimuxCodexStreams, PROVIMUX_CODEX_API } from "../extensions/codex-stream.ts";
import { registerUnknownWindowGuard } from "../extensions/commands.ts";
import {
	ANTHROPIC_MESSAGES_API,
	OPENAI_RESPONSES_API,
	PROVIDER_ID,
	UNKNOWN_OUTPUT,
	UNKNOWN_WINDOW,
} from "../extensions/config.ts";
import { type NativeFormat, type PiProviderModel, toPiModel, UNKNOWN_VALUES } from "../extensions/model-map.ts";
import { piSwitchesFor } from "../extensions/pi-switches.ts";
import type { RouteEstimate } from "../extensions/readings/index.ts";
import { requestFacts } from "./providers-dev-fixture.ts";

const LOOPBACK = "http://127.0.0.1:9";

/** What the test's fetch got, and a short answer in the request's format. */
function answering(sent: Array<Record<string, unknown>>): typeof fetch {
	return async (_input, init) => {
		const raw = init?.body;
		const text =
			typeof raw === "string"
				? raw
				: raw instanceof Uint8Array
					? (await import("node:zlib")).zstdDecompressSync(raw).toString("utf8")
					: "{}";
		const body = JSON.parse(text) as Record<string, unknown>;
		sent.push(body);
		const events =
			"max_tokens" in body || "messages" in body
				? [
						{
							type: "message_start",
							message: {
								id: "m1",
								type: "message",
								role: "assistant",
								model: body.model,
								content: [],
								stop_reason: null,
								usage: { input_tokens: 3, output_tokens: 0 },
							},
						},
						{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
						{ type: "message_stop" },
					]
				: [
						{ type: "response.created", response: { id: "r1", status: "in_progress" } },
						{
							type: "response.completed",
							response: {
								id: "r1",
								status: "completed",
								output: [],
								usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
							},
						},
					];
		return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
}

const known = (input_window: number | null, max_output: number | null): RouteEstimate => ({
	...UNKNOWN_VALUES,
	input_window,
	max_output,
});

/** Request facts that place a model of no effort level on either native format, as never thinking. */
const FACTS = requestFacts({ thinking_types: { adaptive: false, enabled: false }, tools_strict: true });

/** The model as pi-provimux registers it, in a request format, with what Pi adds to a registered model. */
function registered(values: RouteEstimate, api: string, native?: NativeFormat): Model<Api> {
	const switches = native
		? piSwitchesFor(native, { ...values, request: FACTS }, { long: false, explicitMode: false })
		: undefined;
	const model = toPiModel({ slug: "gpt-6.2-sol" }, values, undefined, switches) as PiProviderModel;
	return { ...model, api, provider: "provimux", baseUrl: LOOPBACK } as unknown as Model<Api>;
}

// A plain user turn, as Pi's adapters take it.
const userTurn: any = { messages: [{ role: "user", content: "q", timestamp: 0 }] };
const options = (sent: Array<Record<string, unknown>>): SimpleStreamOptions => ({
	apiKey: "not-a-credential",
	transport: "sse",
	fetch: answering(sent),
	sessionId: "unknown-limits",
});

describe("a model of unknown limits, as registered: what Pi sends", () => {
	it("is registered with Pi's 0 for both, and Pi's switch that sends no output limit", () => {
		const model = toPiModel({ slug: "m", context_window: 400_000, max_tokens: 128_000 }, UNKNOWN_VALUES);
		expect(model).toMatchObject({
			contextWindow: UNKNOWN_WINDOW,
			maxTokens: UNKNOWN_OUTPUT,
			compat: { supportsMaxOutputTokens: false },
		});
		// A known output limit is sent: no switch.
		expect(toPiModel({ slug: "m" }, known(null, 64_000))?.compat).toBeUndefined();
	});

	it("the Codex format (pi-provimux's copy of Pi's adapter): no max_output_tokens, where 0 alone would send 16", async () => {
		const streams = await loadProvimuxCodexStreams();
		const send = async (model: Model<Api>) => {
			const sent: Array<Record<string, unknown>> = [];
			const result = await streams.streamSimple(model, userTurn, options(sent)).result();
			expect(result.errorMessage).toBeUndefined();
			expect(sent).toHaveLength(1);
			return sent[0]!;
		};
		for (const values of [known(null, null), known(400_000, null)]) {
			expect(await send(registered(values, PROVIMUX_CODEX_API)), JSON.stringify(values)).not.toHaveProperty(
				"max_output_tokens",
			);
		}
		// Without Pi's switch, the 0 would go out as 16 tokens (clampMaxTokensToContext, then the adapter's minimum).
		const { compat: _switch, ...bare } = registered(known(null, null), PROVIMUX_CODEX_API);
		expect((await send(bare as Model<Api>)).max_output_tokens).toBe(16);
		// A known output limit is sent as it is.
		expect((await send(registered(known(null, 64_000), PROVIMUX_CODEX_API))).max_output_tokens).toBe(64_000);
	});

	it("the Responses format (Pi's own adapter, API-key OpenAI models): no max_output_tokens", async () => {
		const format = OPENAI_RESPONSES_API;
		const send = async (model: Model<Api>) => {
			const sent: Array<Record<string, unknown>> = [];
			const result = await responsesStreamSimple(
				model as Model<"openai-responses">,
				userTurn,
				options(sent),
			).result();
			expect(result.errorMessage).toBeUndefined();
			return sent[0]!;
		};
		for (const values of [known(null, null), known(400_000, null)]) {
			const body = await send(registered(values, OPENAI_RESPONSES_API, format));
			expect(body, JSON.stringify(values)).not.toHaveProperty("max_output_tokens");
		}
		const { compat: _switch, ...bare } = registered(known(null, null), OPENAI_RESPONSES_API, format);
		expect((await send(bare as Model<Api>)).max_output_tokens).toBe(16);
		expect((await send(registered(known(null, 64_000), OPENAI_RESPONSES_API, format))).max_output_tokens).toBe(
			64_000,
		);
	});

	// Why a model of an unknown output limit is never sent in Claude's format (lib.ts, mapCodexModelsToPi): Pi's Claude
	// adapter always sends max_tokens and has no switch; with 0 it sends 1.
	it("Claude's format would send max_tokens 1 for an output limit of 0", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const model = registered(known(null, null), ANTHROPIC_MESSAGES_API, ANTHROPIC_MESSAGES_API);
		await anthropicStreamSimple(model as Model<"anthropic-messages">, userTurn, options(sent)).result();
		expect(sent[0]?.max_tokens).toBe(1);
	});
});

describe("the unknown-window guard before compaction", () => {
	it("lets a pi-virtual model compact, and cancels compaction for a physical model of unknown window", () => {
		const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
		const pi = {
			on(ev: string, fn: (e: unknown, ctx: unknown) => unknown) {
				handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
			},
		};
		registerUnknownWindowGuard(pi as never, PROVIDER_ID);
		const compactGuard = handlers.get("session_before_compact")![0]!;
		expect(
			compactGuard(
				{ reason: "threshold" },
				{ model: { provider: PROVIDER_ID, id: "auto", api: "pi-virtual", contextWindow: 0 } },
			),
		).toBeUndefined();
		expect(
			compactGuard(
				{ reason: "threshold" },
				{ model: { provider: PROVIDER_ID, id: "phys", api: "openai-responses", contextWindow: 0 } },
			),
		).toEqual({ cancel: true });
	});
});

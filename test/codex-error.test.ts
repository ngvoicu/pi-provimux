/**
 * Who refused a Codex-protocol request, offline: a loopback stand-in for Provimux answers with the bodies and frames
 * Provimux sends (shapes from its handlers, selector and executor tests), and every case runs twice: as Pi words it
 * (the patched module called with no attribution hook) and through pi-provimux's own streams. Both runs must make the
 * same attempts, and Pi must react to both alike: retry, compact or stop.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AssistantMessage, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attributeCodexError } from "../extensions/codex-error.ts";
import {
	computePatchedModuleCachePath,
	ensurePatchedModuleCache,
	loadProvimuxCodexStreams,
	type ProvimuxCodexStreamSimple,
	type ProvimuxCodexStreams,
	patchCodexSource,
	resolveOriginalCodexModulePath,
} from "../extensions/codex-stream.ts";
import { wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";
import { normalizeTransientNetworkError } from "../extensions/retry.ts";
import { acceptWebSocket } from "./websocket-fixture.ts";

/** Antigravity's 429 as the gateway passes it through on HTTP. */
const RESOURCE_EXHAUSTED = {
	error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" },
};
/** The same on the Responses WebSocket, where the gateway turns the numeric code into the status string. */
const RESOURCE_EXHAUSTED_FRAME = {
	type: "error",
	status: 429,
	error: { ...RESOURCE_EXHAUSTED.error, code: "RESOURCE_EXHAUSTED" },
};
/** Antigravity's 429 with no message, only its details (shape from the gateway's executor tests). */
const RESOURCE_EXHAUSTED_UNSAID = {
	error: {
		code: 429,
		status: "RESOURCE_EXHAUSTED",
		details: [
			{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED" },
			{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" },
		],
	},
};
/** The gateway's own cooldown of every credential of a model (model_cooldown, its keys in Go's map order). */
const MODEL_COOLDOWN = {
	error: {
		code: "model_cooldown",
		message: "All credentials for model gemini-3-pro are cooling down via provider antigravity",
		model: "gemini-3-pro",
		provider: "antigravity",
		reset_seconds: 30,
		reset_time: "30s",
	},
};
/** The cooldown after an upstream error: the gateway adds its summary to the message and as last_upstream_error. */
const cooldownAfter = (provider: string, lastError: string) => ({
	error: {
		code: "model_cooldown",
		last_upstream_error: lastError,
		message: `All credentials for model gpt-5 are cooling down via provider ${provider} (last error: ${lastError})`,
		model: "gpt-5",
		provider,
		reset_seconds: 60,
		reset_time: "1m0s",
	},
});
/** A ChatGPT plan's usage limit, as the Codex backend sends it. */
const CHATGPT_LIMIT = {
	error: {
		type: "usage_limit_reached",
		message: "The usage limit has been reached",
		plan_type: "team",
		resets_in_seconds: 600,
	},
};
/** The gateway's wrapper for a 429 whose text is not JSON. */
const PLAIN_429 = { error: { message: "Too Many Requests", type: "rate_limit_error", code: "rate_limit_exceeded" } };

const ANTIGRAVITY_SAYS = "Resource has been exhausted (e.g. check quota).";
const COOLDOWN_SAYS =
	"antigravity model_cooldown: All credentials for model gemini-3-pro are cooling down via provider antigravity (resets in 30s)";

type WsAnswer = { frame?: unknown };
type HttpAnswer = { status: number; body: unknown };
type Plan = { ws?: WsAnswer[]; http?: HttpAnswer[] };
type Attempts = { connects: number; creates: number; posts: number };

/** A WebSocket the gateway closes with no frame (closeWithoutError); four of them use up the patched WS retries. */
const closed: WsAnswer = {};
const CLOSED_FOUR_TIMES = [closed, closed, closed, closed];
const frame = (body: unknown): WsAnswer => ({ frame: body });
const http429 = (body: unknown): HttpAnswer => ({ status: 429, body });
const asFrame = (body: { error: object }, status = 429) => frame({ type: "error", status, error: body.error });

const planned: Required<Plan> = { ws: [], http: [] };
const attempts: Attempts = { connects: 0, creates: 0, posts: 0 };
let server: Server;
let baseUrl = "";
let cacheDir = "";
let streams: ProvimuxCodexStreams;
let ourStream: ProvimuxCodexStreamSimple;
let piStream: ProvimuxCodexStreamSimple;
let runs = 0;

beforeAll(async () => {
	server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			attempts.posts++;
			const answer = planned.http.shift() ?? { status: 500, body: { error: { message: "unplanned request" } } };
			res.writeHead(answer.status, { "content-type": "application/json" });
			res.end(JSON.stringify(answer.body));
		});
	});
	server.on("upgrade", (req, socket: Socket) => {
		attempts.connects++;
		const answer = planned.ws.shift() ?? closed;
		// An error the gateway shows is written and the connection closed with no close frame (closeWithPayload).
		acceptWebSocket(req, socket, (send) => {
			attempts.creates++;
			if (answer.frame) send(JSON.stringify(answer.frame));
			socket.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

	cacheDir = realpathSync(mkdtempSync(join(tmpdir(), "pmx-codex-error-")));
	streams = await loadProvimuxCodexStreams(["provimux"], { instanceId: "codex-error-test", cacheDir });
	ourStream = wrapStreamWithProtocol3(streams.streamSimple, {
		providerId: "provimux",
		isProtocol3: () => true,
		isCodex: true,
	});
	// The same patched module, called as Pi calls it: no attribution hook, so the message is Pi's own.
	const original = resolveOriginalCodexModulePath().path;
	const patched = patchCodexSource(readFileSync(original, "utf8"), ["provimux"]);
	const modulePath = computePatchedModuleCachePath(original, patched, cacheDir);
	ensurePatchedModuleCache(modulePath, patched, original);
	piStream = ((await import(pathToFileURL(modulePath).href)) as { streamSimple: ProvimuxCodexStreamSimple })
		.streamSimple;
});

afterAll(async () => {
	streams?.closeOpenAICodexWebSocketSessions();
	await new Promise((resolve) => server?.close(resolve));
	if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

const model = () =>
	({
		id: "gemini-3-pro",
		name: "gemini-3-pro",
		api: "provimux-codex-responses",
		provider: "provimux",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	}) as Parameters<ProvimuxCodexStreamSimple>[0];
const context = { systemPrompt: "test", messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

/** Run `plans` as consecutive requests of one new session; each request's final error message and attempts. */
async function session(streamFn: ProvimuxCodexStreamSimple, plans: Plan[], options: Record<string, unknown> = {}) {
	const sessionId = `codex-error-${++runs}`;
	const results: Array<{ errorMessage: string; attempts: Attempts }> = [];
	for (const plan of plans) {
		planned.ws = [...(plan.ws ?? [])];
		planned.http = [...(plan.http ?? [])];
		const before = { ...attempts };
		const message = await streamFn(model(), context, { apiKey: "sk-test", sessionId, ...options }).result();
		expect(message.stopReason).toBe("error");
		results.push({
			errorMessage: message.errorMessage ?? "",
			attempts: {
				connects: attempts.connects - before.connects,
				creates: attempts.creates - before.creates,
				posts: attempts.posts - before.posts,
			},
		});
	}
	return results;
}

/** What Pi does with a turn that ended with this message: compact an overflow, or retry after this extension's hook. */
function piReaction(errorMessage: string): string {
	const message = { role: "assistant", stopReason: "error", errorMessage } as AssistantMessage;
	if (isContextOverflow(message, 0)) return "compact";
	return isRetryableAssistantError(normalizeTransientNetworkError(message)) ? "retry" : "stop";
}

/** Pi's message and ours for each request of `plans`, after checking both made the same attempts and Pi reacts alike. */
async function piAndOurs(plans: Plan[], options?: Record<string, unknown>) {
	const pi = await session(piStream, plans, options);
	const ours = await session(ourStream, plans, options);
	const effects = (results: typeof pi) =>
		results.map(({ attempts, errorMessage }) => ({ attempts, reaction: piReaction(errorMessage) }));
	expect(effects(ours)).toEqual(effects(pi));
	return {
		pi: pi.map((result) => result.errorMessage),
		ours: ours.map((result) => result.errorMessage),
		attempts: pi.map((result) => result.attempts),
	};
}

describe("a refused Codex-protocol request through the gateway, offline", () => {
	it("WebSocket frame, then the SSE fallback's HTTP 429, then the next request: Pi blames Codex, then ChatGPT", async () => {
		const result = await piAndOurs([
			{ ws: [frame(RESOURCE_EXHAUSTED_FRAME)] },
			{ ws: CLOSED_FOUR_TIMES, http: [http429(RESOURCE_EXHAUSTED)] },
			{ http: [http429(MODEL_COOLDOWN)] },
		]);
		expect(result.pi).toEqual([
			`Codex error: ${ANTIGRAVITY_SAYS}`,
			"You have hit your ChatGPT usage limit.",
			"You have hit your ChatGPT usage limit.",
		]);
		expect(result.ours).toEqual([
			`Upstream RESOURCE_EXHAUSTED: ${ANTIGRAVITY_SAYS}`,
			`Upstream RESOURCE_EXHAUSTED: ${ANTIGRAVITY_SAYS}`,
			COOLDOWN_SAYS,
		]);
		// One WebSocket try; then four (the first and the patched module's three retries) before one HTTP request;
		// then the session stays on HTTP.
		expect(result.attempts).toEqual([
			{ connects: 1, creates: 1, posts: 0 },
			{ connects: 4, creates: 4, posts: 1 },
			{ connects: 0, creates: 0, posts: 1 },
		]);
	});

	const NOT_CHATGPT = [
		{
			name: "RESOURCE_EXHAUSTED, HTTP",
			plan: { ws: CLOSED_FOUR_TIMES, http: [http429(RESOURCE_EXHAUSTED)] },
			says: `Upstream RESOURCE_EXHAUSTED: ${ANTIGRAVITY_SAYS}`,
		},
		{
			name: "RESOURCE_EXHAUSTED with no message, WebSocket frame",
			plan: { ws: [asFrame({ error: { ...RESOURCE_EXHAUSTED_UNSAID.error, code: "RESOURCE_EXHAUSTED" } })] },
			says: "Upstream RESOURCE_EXHAUSTED",
		},
		{
			name: "RESOURCE_EXHAUSTED with no message, HTTP",
			plan: { ws: CLOSED_FOUR_TIMES, http: [http429(RESOURCE_EXHAUSTED_UNSAID)] },
			says: "Upstream RESOURCE_EXHAUSTED",
		},
		{
			name: "model_cooldown after an upstream error, provider named, HTTP",
			plan: { ws: CLOSED_FOUR_TIMES, http: [http429(cooldownAfter("antigravity", ANTIGRAVITY_SAYS))] },
			says: `antigravity model_cooldown: All credentials for model gpt-5 are cooling down via provider antigravity (last error: ${ANTIGRAVITY_SAYS}) (resets in 1m0s)`,
		},
		{
			// The upstream "rate limit" would make Pi retry what it does not retry today: cause and reset stay.
			name: "model_cooldown after a rate-limit error, HTTP",
			plan: {
				ws: CLOSED_FOUR_TIMES,
				http: [http429(cooldownAfter("claude", "This request would exceed the rate limit for your organization"))],
			},
			says: "claude model_cooldown (resets in 1m0s)",
		},
		{
			name: "model_cooldown, WebSocket frame",
			plan: { ws: [asFrame(MODEL_COOLDOWN)] },
			says: COOLDOWN_SAYS,
		},
		{
			name: "model_cooldown with no provider, HTTP",
			plan: {
				ws: CLOSED_FOUR_TIMES,
				http: [
					http429({
						error: {
							code: "model_cooldown",
							message: "All credentials for model gpt-5 are cooling down",
							reset_seconds: 60,
						},
					}),
				],
			},
			says: "Gateway model_cooldown: All credentials for model gpt-5 are cooling down",
		},
		{
			name: "an unknown 429, WebSocket frame",
			plan: { ws: [asFrame(PLAIN_429)] },
			says: "Upstream rate_limit_exceeded: Too Many Requests",
		},
		{
			// "Too Many Requests" would make Pi retry what it does not retry today, so the text is left out.
			name: "an unknown 429, HTTP",
			plan: { ws: CLOSED_FOUR_TIMES, http: [http429(PLAIN_429)] },
			says: "Upstream refused the request",
		},
		{
			// Pi compacts on this text, under either wording.
			name: "an upstream prompt too long, WebSocket frame",
			plan: {
				ws: [
					asFrame(
						{
							error: {
								type: "invalid_request_error",
								message: "prompt is too long: 250000 tokens > 200000 maximum",
							},
						},
						400,
					),
				],
			},
			says: "Upstream invalid_request_error: prompt is too long: 250000 tokens > 200000 maximum",
		},
	];
	it.each(NOT_CHATGPT)("$name: says who refused, never Codex or ChatGPT", async ({ plan, says }) => {
		const { pi, ours } = await piAndOurs([plan]);
		expect(pi[0]).toMatch(/^(Codex error: |You have hit your ChatGPT usage limit)/);
		expect(ours).toEqual([says]);
		expect(ours[0]).not.toMatch(/codex|chatgpt/i);
	});

	const CHATGPT = [
		{
			name: "usage_limit_reached, WebSocket frame",
			plan: { ws: [asFrame(CHATGPT_LIMIT)] },
			says: "Codex error: The usage limit has been reached",
		},
		{
			name: "usage_limit_reached, HTTP",
			plan: { ws: CLOSED_FOUR_TIMES, http: [http429(CHATGPT_LIMIT)] },
			says: "You have hit your ChatGPT usage limit (team plan).",
		},
		{
			name: "the cooldown of ChatGPT accounts (provider codex), HTTP",
			plan: { ws: CLOSED_FOUR_TIMES, http: [http429(cooldownAfter("codex", "The usage limit has been reached"))] },
			says: "You have hit your ChatGPT usage limit.",
		},
	];
	it.each(CHATGPT)("$name: a real ChatGPT limit keeps Pi's words", async ({ plan, says }) => {
		const { pi, ours } = await piAndOurs([plan]);
		expect(pi).toEqual([says]);
		expect(ours).toEqual(pi);
	});

	it("keeps Pi's own HTTP retries: with maxRetries 1 a 429 is retried once, a quota 429 not at all", async () => {
		const QUOTA_EXCEEDED = { error: { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } };
		const options = { maxRetries: 1, maxRetryDelayMs: 5000 };
		const retried = await piAndOurs(
			[{ ws: [closed, closed], http: [http429(RESOURCE_EXHAUSTED), http429(RESOURCE_EXHAUSTED)] }],
			options,
		);
		expect(retried.attempts).toEqual([{ connects: 2, creates: 2, posts: 2 }]);
		expect(retried.ours).toEqual([`Upstream RESOURCE_EXHAUSTED: ${ANTIGRAVITY_SAYS}`]);
		const final = await piAndOurs([{ ws: [closed, closed], http: [http429(QUOTA_EXCEEDED)] }], options);
		expect(final.attempts).toEqual([{ connects: 2, creates: 2, posts: 1 }]);
		expect(final.pi).toEqual(["You have hit your ChatGPT usage limit."]);
		expect(final.ours).toEqual(["Upstream RESOURCE_EXHAUSTED: Quota exceeded"]);
	});

	it("rewords through every entry point: stream, streamSimple and the compat entry's raw streams", async () => {
		const previous = process.env.PROVIMUX_TRANSPORT;
		process.env.PROVIMUX_TRANSPORT = "sse";
		try {
			for (const streamFn of [streams.stream, streams.streamSimple, streams.rawStream, streams.rawStreamSimple]) {
				const [result] = await session(streamFn, [{ http: [http429(MODEL_COOLDOWN)] }]);
				expect(result).toEqual({ errorMessage: COOLDOWN_SAYS, attempts: { connects: 0, creates: 0, posts: 1 } });
			}
		} finally {
			if (previous === undefined) delete process.env.PROVIMUX_TRANSPORT;
			else process.env.PROVIMUX_TRANSPORT = previous;
		}
	});
});

describe("attributeCodexError", () => {
	it("leaves a failure the gateway sent no error for as Pi words it", () => {
		const closedSocket = new Error("WebSocket closed 1006");
		expect(attributeCodexError(closedSocket, "WebSocket closed 1006")).toBe("WebSocket closed 1006");
		const codexWithoutPayload = Object.assign(new Error("Codex error: boom"), { name: "CodexApiError" });
		expect(attributeCodexError(codexWithoutPayload, "Codex error: boom")).toBe("Codex error: boom");
	});
});

describe("patchCodexSource error attribution", () => {
	const source = readFileSync(resolveOriginalCodexModulePath().path, "utf8");

	it("carries the gateway's answer beside the text Pi throws, and rewords only the final message", () => {
		const patched = patchCodexSource(source, ["provimux"]);
		expect(patched).toContain(
			"throw Object.assign(new Error(info.friendlyMessage || info.message), { pmxGatewayBody: errorText });",
		);
		expect(patched).toContain("output.errorMessage = options.__pmxAttributeError(error, output.errorMessage);");
		expect(patched).toContain("__pmxAttributeError: options.__pmxAttributeError");
	});

	it("keeps the Codex transport when a Pi release drops the lines it rewords", () => {
		const withoutLines = source
			.replace("throw new Error(info.friendlyMessage || info.message);", "throw new Error(info.message);")
			.replace(
				"output.errorMessage = formatProviderError(normalizeProviderError(error));",
				"output.errorMessage = '';",
			);
		const patched = patchCodexSource(withoutLines, ["provimux"]);
		expect(patched).not.toContain("pmxGatewayBody");
		expect(patched).not.toContain("options.__pmxAttributeError(error");
	});
});

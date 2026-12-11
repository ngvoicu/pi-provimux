/**
 * The footer's words for what answered (`answeredStatus`), and its switch. How it follows a real session (overlapping
 * requests, the WebSocket, switching models, a proxy without the headers) is in answered-overlap.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ANSWERED_STATUS_KEY,
	answeredStatus,
	isAnswer,
	registerAnsweredFooter,
} from "../extensions/answered-footer.ts";
import {
	attachConfirmedAttempt,
	type CodexWsAttemptHooks,
	type ConfirmedAttempt,
	confirmedAttemptOf,
} from "../extensions/attempt-tracker.ts";
import { PROVIDER_ID, resolveAnsweredDefault } from "../extensions/config.ts";
import { answerLabel, sourceLabel } from "../extensions/gateway.ts";
import { wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the footer's words for what answered", () => {
	it("the owner's four routes", () => {
		const named = (provider: string, kind: string, host?: string) => answeredStatus({ provider, kind, host }, false);
		expect(named("claude", "oauth")).toBe("answered: Anthropic sub");
		expect(named("devin", "oauth")).toBe("answered: Devin sub");
		expect(named("claude", "apikey", "api.anthropic.com")).toBe("answered: Anthropic api");
		expect(named("openai-compatible-openrouter", "apikey", "openrouter.ai")).toBe("answered: OpenRouter api");
	});

	it("the same words as the model names (sourceLabel), whatever the letter case", () => {
		const cases = [
			{ provider: "claude", kind: "oauth" as const },
			{ provider: "claude", kind: "apikey" as const },
			{ provider: "codex", kind: "oauth" as const },
			{ provider: "codex", kind: "apikey" as const, host: "api.openai.com" },
			{ provider: "antigravity", kind: "oauth" as const },
			{ provider: "openai-compatible-openrouter", kind: "apikey" as const },
			{ provider: "openai-compatible-acme", kind: "apikey" as const, host: "api.acme.test" },
			{ provider: "kimi", kind: "oauth" as const },
		];
		for (const credential of cases)
			expect(answerLabel(credential)).toBe(
				sourceLabel([{ ...credential, priority: 0, host: credential.host ?? null }]),
			);
		expect(answeredStatus({ provider: "Claude", kind: "OAuth", host: undefined }, false)).toBe(
			"answered: Anthropic sub",
		);
		expect(answeredStatus({ provider: "openai-compatible-x", kind: "apikey", host: "OpenRouter.AI" }, false)).toBe(
			"answered: OpenRouter api",
		);
	});

	it("names nobody: unknown from a proxy that names answers, nothing from one that names none", () => {
		const nobody = { kind: undefined, provider: undefined, host: undefined };
		expect(answeredStatus(nobody, true)).toBe("answered: unknown");
		expect(answeredStatus(nobody, false)).toBeUndefined();
		expect(answeredStatus({ kind: "  ", provider: "claude", host: undefined }, false)).toBeUndefined();
		expect(answeredStatus({ kind: "magic", provider: "claude", host: undefined }, true)).toBe("answered: unknown");
	});

	it("a kind without a provider names nobody", () => {
		expect(answeredStatus({ kind: "oauth", provider: undefined, host: undefined }, true)).toBe("answered: unknown");
		expect(
			answeredStatus({ kind: "apikey", provider: 42 as unknown as string, host: undefined }, false),
		).toBeUndefined();
	});
});

describe("an answer the user sees", () => {
	const text = (value: string) => ({ type: "text", text: value });
	it("completed or calling tools, with something in it", () => {
		expect(isAnswer({ stopReason: "stop", content: [text("ok")] })).toBe(true);
		expect(
			isAnswer({ stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "x", arguments: {} }] }),
		).toBe(true);
		expect(isAnswer({ stopReason: "stop", content: [{ type: "thinking", thinking: "hm" }] })).toBe(true);
	});
	it("not: failed, aborted, cut short, or empty", () => {
		for (const stopReason of ["error", "aborted", "length", undefined])
			expect(isAnswer({ stopReason, content: [text("ok")] })).toBe(false);
		expect(isAnswer({ stopReason: "stop", content: [] })).toBe(false);
		expect(isAnswer({ stopReason: "stop", content: [text("  "), { type: "thinking", thinking: "" }] })).toBe(false);
		expect(isAnswer({ stopReason: "stop" })).toBe(false);
	});
});

describe("what answered, carried by the message (Protocol 3 ConfirmedAttempt)", () => {
	interface MockCallbacks {
		onResponse: (r: { status: number; headers: Record<string, string> }, m: unknown) => void;
		onProviderStreamEvent: (d: unknown, m: unknown) => void;
		__pmxWsHooks?: CodexWsAttemptHooks;
	}

	async function request(events: (options: MockCallbacks) => void, responseId?: string) {
		const message = { role: "assistant", stopReason: "stop", content: [], ...(responseId ? { responseId } : {}) };
		const stream = wrapStreamWithProtocol3(
			(_model: { provider: string; id: string; api: string }, _context: unknown, options?: MockCallbacks) => {
				events(options!);
				return { result: () => Promise.resolve(message) };
			},
			{ providerId: "provimux", isProtocol3: () => true, isCodex: true },
		);
		await stream(
			{ provider: "provimux", id: "m1", api: "provimux-codex-responses" },
			{},
			{ onResponse: () => {}, onProviderStreamEvent: () => {} },
		).result();
		await Promise.resolve();
		return message;
	}

	it("a shallow copy of the message still says it; the session file does not", async () => {
		const message = await request((options) => {
			options.onResponse(
				{ status: 200, headers: { "X-CPA-AUTH-KIND": "oauth", "X-CPA-AUTH-PROVIDER": "devin" } },
				{},
			);
			options.onProviderStreamEvent({ type: "message_stop" }, {});
		});
		const said = { kind: "oauth", provider: "devin" };
		expect(confirmedAttemptOf(message)?.auth).toEqual(said);
		expect(confirmedAttemptOf({ ...message })?.auth).toEqual(said);
		expect(confirmedAttemptOf(JSON.parse(JSON.stringify(message)))).toBeUndefined();
		expect(confirmedAttemptOf({ role: "assistant" })).toBeUndefined();
	});

	it("a retried request: the last response's headers", async () => {
		const message = await request((options) => {
			options.onResponse(
				{ status: 429, headers: { "X-CPA-AUTH-KIND": "oauth", "X-CPA-AUTH-PROVIDER": "devin" } },
				{},
			);
			const named = {
				"x-cpa-auth-kind": "apikey",
				"x-cpa-auth-provider": "claude",
				"x-cpa-auth-host": "api.anthropic.com",
			};
			options.onResponse({ status: 200, headers: named }, {});
			options.onProviderStreamEvent({ type: "message_stop" }, {});
		});
		expect(confirmedAttemptOf(message)?.auth).toEqual({
			kind: "apikey",
			provider: "claude",
			host: "api.anthropic.com",
		});
	});

	it("a WebSocket replay: the last response.created's fields", async () => {
		const message = await request((options) => {
			options.__pmxWsHooks?.onWsTurnStart({
				requestId: "req-1",
				responseId: "res-1",
				auth: { kind: "oauth", provider: "devin" },
			});
			options.onProviderStreamEvent({ type: "response.failed" }, {});
			options.__pmxWsHooks?.onWsTurnStart({
				requestId: "req-2",
				responseId: "res-2",
				auth: { kind: "apikey", provider: "openai-compatible-openrouter", host: "openrouter.ai" },
			});
			options.onProviderStreamEvent(
				{ type: "response.completed", response: { id: "res-2", status: "completed" } },
				{},
			);
		});
		expect(confirmedAttemptOf(message)?.auth).toEqual({
			kind: "apikey",
			provider: "openai-compatible-openrouter",
			host: "openrouter.ai",
		});
	});
});

describe("each attempt names its own route, or none (Codex WebSocket)", () => {
	interface MockCallbacks {
		onResponse: (r: { status: number; headers: Record<string, string> }, m: unknown) => void;
		onProviderStreamEvent: (d: unknown, m: unknown) => void;
		__pmxWsHooks?: CodexWsAttemptHooks;
	}

	async function runWs(play: (options: MockCallbacks) => void, responseId?: string) {
		const message = { role: "assistant", stopReason: "stop", content: [], ...(responseId ? { responseId } : {}) };
		const stream = wrapStreamWithProtocol3(
			(_model: { provider: string; id: string; api: string }, _context: unknown, options?: MockCallbacks) => {
				play(options!);
				return { result: () => Promise.resolve(message) };
			},
			{ providerId: "provimux", isProtocol3: () => true, isCodex: true },
		);
		await stream(
			{ provider: "provimux", id: "m1", api: "provimux-codex-responses" },
			{},
			{ onResponse: () => {}, onProviderStreamEvent: () => {} },
		).result();
		await Promise.resolve();
		return confirmedAttemptOf(message);
	}

	const devin = { kind: "oauth", provider: "devin" };
	const output = { type: "response.output_text.delta", delta: "ok" };
	const completed = (id: string) => ({ type: "response.completed", response: { id, status: "completed" } });

	it("a failed attempt Devin opened, replayed without response.created: auth is null", async () => {
		const attempt = await runWs((options) => {
			options.__pmxWsHooks?.onWsTurnStart({ requestId: "req-1", responseId: "lost", auth: devin });
			options.onProviderStreamEvent({ type: "response.failed", response: { id: "lost", status: "failed" } }, {});
			options.onProviderStreamEvent(output, {});
			options.onProviderStreamEvent(completed("replay"), {});
		}, "replay");
		expect(attempt?.auth).toBeNull();
	});

	it("a response.created of another response than response.completed fails closed (0 commits)", async () => {
		const mismatched = await runWs((options) => {
			options.__pmxWsHooks?.onWsTurnStart({ requestId: "req-other", responseId: "other", auth: devin });
			options.onProviderStreamEvent(output, {});
			options.onProviderStreamEvent(completed("mine"), {});
		}, "mine");
		expect(mismatched).toBeUndefined();

		const matched = await runWs((options) => {
			options.__pmxWsHooks?.onWsTurnStart({ requestId: "req-mine", responseId: "mine", auth: devin });
			options.onProviderStreamEvent(output, {});
			options.onProviderStreamEvent(completed("mine"), {});
		}, "mine");
		expect(matched?.auth).toEqual(devin);
	});

	it("an answer with no response.created has null auth; an answer with no terminal frame does not commit", async () => {
		const single = await runWs((options) => {
			options.onProviderStreamEvent(output, {});
			options.onProviderStreamEvent(completed("single"), {});
		}, "single");
		expect(single?.auth).toBeNull();
		expect(await runWs(() => {})).toBeUndefined();
	});
});

describe("answered setting", () => {
	it("defaults to on and honours a persisted boolean", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-answered-"));
		tempDirs.push(agentDir);
		expect(resolveAnsweredDefault(agentDir)).toBe(true);
		writeFileSync(join(agentDir, "provimux.json"), '{"answered":false}\n', "utf8");
		expect(resolveAnsweredDefault(agentDir)).toBe(false);
		writeFileSync(join(agentDir, "provimux.json"), '{"answered":true}\n', "utf8");
		expect(resolveAnsweredDefault(agentDir)).toBe(true);
		writeFileSync(join(agentDir, "provimux.json"), '{"answered":"no"}\n', "utf8");
		expect(() => resolveAnsweredDefault(agentDir)).toThrow(/"answered" must be a boolean/);
	});
});

describe("the answered footer under a pi-virtual model", () => {
	it("shows the own answer, clears on a foreign model or answer, and restores from the branch on model_select", () => {
		// answered-footer shows answered: on pi-virtual when assistant message is own, and clears/restores on model_select.
		const afHandlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
		registerAnsweredFooter(
			{ on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => afHandlers.set(ev, fn) } as never,
			PROVIDER_ID,
			() => true,
		);
		const statuses: Array<string | undefined> = [];
		const branch: Array<{ type: string; message: Record<string, unknown> }> = [];
		const virtualModel = { provider: "router", id: "auto", api: "pi-virtual" };
		const foreignModel = { provider: "other", id: "m", api: "anthropic-messages" };
		const ctx = {
			hasUI: true,
			model: virtualModel,
			ui: {
				setStatus: (k: string, v: string | undefined) => {
					if (k === ANSWERED_STATUS_KEY) statuses.push(v);
				},
				theme: { fg: (_c: string, s: string) => s },
			},
			sessionManager: { getBranch: () => branch },
		};
		const ownMsg: Record<string, unknown> = {
			role: "assistant",
			provider: PROVIDER_ID,
			stopReason: "stop",
			timestamp: 1234,
			content: [{ type: "text", text: "hi" }],
		};
		attachConfirmedAttempt(ownMsg, {
			auth: { kind: "oauth", provider: "anthropic" },
		} as ConfirmedAttempt);
		branch.push({ type: "message", message: ownMsg });
		afHandlers.get("message_end")!({ message: ownMsg }, ctx);
		expect(statuses.at(-1)).toBe("answered: anthropic sub");

		// Switch to non-virtual foreign model clears footer; switching back to pi-virtual restores from latest branch answer.
		ctx.model = foreignModel;
		afHandlers.get("model_select")!({ model: foreignModel }, ctx);
		expect(statuses.at(-1)).toBeUndefined();
		ctx.model = virtualModel;
		afHandlers.get("model_select")!({ model: virtualModel }, ctx);
		expect(statuses.at(-1)).toBe("answered: anthropic sub");

		// Foreign answer under virtual model clears footer.
		const otherMsg = {
			role: "assistant",
			provider: "openai",
			stopReason: "stop",
			timestamp: 2345,
			content: [{ type: "text", text: "yo" }],
		};
		branch.push({ type: "message", message: otherMsg });
		afHandlers.get("message_end")!({ message: otherMsg }, ctx);
		expect(statuses.at(-1)).toBeUndefined();
	});
});

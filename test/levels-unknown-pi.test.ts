/**
 * A model whose thinking levels are unknown, through Pi's own session: a real Pi session with this extension, started on
 * the model as Pi starts one (the settings' default model and level), against a stand-in gateway answered in memory (no
 * server, no model). The model is a Devin one: the gateway names no providers.dev entry for it until an answer does.
 *
 * - The session keeps and records the user's level; its requests carry no effort; once an answer names the entry, the
 *   level stays where the model has it, and is Pi's own choice where it does not.
 * - A level the user sets in between is never overridden.
 * - A session written by 105.0.13 or 105.0.14 that holds off is not repaired: Pi's own move from off.
 * - Pi's level picker offers every level while the levels are unknown, the model's own after.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionAPI,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import providerExtension from "../extensions/index.ts";
import { LEVELS_STATUS_KEY } from "../extensions/levels-unknown.ts";
import { exampleDataset, providersDevAnswer, withEntry } from "./providers-dev-fixture.ts";

const ID = "swe-2-1";
const ENTRY = `devin/${ID}`;
const GATEWAY = "http://127.0.0.1:18569";
const MARKER = `a.${"d".repeat(20)}`;
/** providers.dev: the entry's listing lists low, medium and high (a copy of the examples' acme/acme-large). */
const PUBLISHED = withEntry(exampleDataset(), ENTRY);

/** The gateway's account for the model: no answer has named an entry yet, none is expected (`named` flips it). */
let named = false;
/** Every request for the model, as sent: its effort and its configuration_update items. */
let sent: Array<{ effort: unknown; updates: unknown[]; hasReasoning: boolean }> = [];
const realFetch = globalThis.fetch;

function frames(id: string) {
	const item = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed" };
	return [
		{ type: "response.created", response: { id, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
		{
			type: "response.content_part.added",
			item_id: item.id,
			output_index: 0,
			content_index: 0,
			part: { type: "output_text", text: "" },
		},
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, content: [{ type: "output_text", text: "ok", annotations: [] }] },
		},
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				output: [],
				usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
}

/** A request's body as text: Pi's Codex adapter may compress it (zstd or gzip, as its content-encoding says). */
function bodyText(init?: RequestInit): string {
	const raw = init?.body;
	if (typeof raw === "string" || raw === undefined || raw === null) return String(raw ?? "{}");
	const bytes = Buffer.from(raw as Uint8Array);
	const encoding = new Headers(init?.headers).get("content-encoding");
	return (encoding === "zstd" ? zstdDecompressSync(bytes) : encoding === "gzip" ? gunzipSync(bytes) : bytes).toString(
		"utf8",
	);
}

function standIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname === "providers.dev")
		return Promise.resolve(
			providersDevAnswer(structuredClone(PUBLISHED), url.href) ?? Response.json({}, { status: 404 }),
		);
	if (url.origin !== GATEWAY) return Promise.reject(new Error(`refused: ${url.href}`));
	if (url.pathname === "/v1/models") {
		if (url.searchParams.has("client_version"))
			return Promise.resolve(Response.json({ models: [{ slug: ID, display_name: "SWE 2.1" }] }));
		return Promise.resolve(
			Response.json({
				object: "list",
				contract: 2,
				data: [
					{
						id: ID,
						object: "model",
						created: 0,
						owned_by: "devin",
						accounts: [
							{
								provider: "devin",
								kind: "oauth",
								priority: 0,
								account: MARKER,
								answered: named ? [{ entry: ENTRY, on: "2026-12-02" }] : [],
							},
						],
					},
				],
			}),
		);
	}
	if (!url.pathname.endsWith("/responses")) return Promise.reject(new Error(`unexpected ${url.href}`));
	const body = JSON.parse(bodyText(init));
	const updates = (Array.isArray(body.input) ? body.input : [])
		.filter((item: { type?: string }) => item?.type === "configuration_update")
		.map((item: { reasoning?: { effort?: unknown } }) => item.reasoning?.effort);
	sent.push({ effort: body.reasoning?.effort, updates, hasReasoning: "reasoning" in body });
	const encode = (frame: unknown) => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`;
	return Promise.resolve(
		new Response(frames(`resp_${sent.length}`).map(encode).join(""), {
			headers: {
				"content-type": "text/event-stream",
				"x-cpa-auth-kind": "oauth",
				"x-cpa-auth-provider": "devin",
				"x-provimux-account": MARKER,
				// Devin's answers name the model in its catalog, whatever effort variant was sent.
				"x-provimux-entry": ENTRY,
			},
		}),
	);
}

const dirs: string[] = [];
beforeAll(() => {
	globalThis.fetch = standIn as typeof fetch;
});
afterAll(() => {
	globalThis.fetch = realFetch;
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, ready: () => unknown) {
	const deadline = Date.now() + 10_000;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
		await pause();
	}
}

/** A session written by 105.0.13 or 105.0.14 on the model: its level recorded as off, one turn in it. */
function writtenBefore(cwd: string): SessionManager {
	const manager = SessionManager.inMemory(cwd);
	manager.appendModelChange("provimux", ID);
	manager.appendThinkingLevelChange("off");
	manager.appendMessage({ role: "user", content: "before", timestamp: Date.now() } as never);
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "provimux-codex-responses",
		provider: "provimux",
		model: ID,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	} as never);
	return manager;
}

/** A Pi session with this extension, started on the model at `level` (the settings' default), or resuming `resume`. */
async function startPi(level: string, resume?: (cwd: string) => SessionManager) {
	const root = mkdtempSync(join(tmpdir(), "pi-provimux-levels-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	for (const name of ["PROVIMUX_API_KEY", "PROVIMUX_BASE_URL", "PROVIMUX_PROVIDER_ID", "PI_OFFLINE"])
		delete process.env[name];
	writeFileSync(
		join(agentDir, "provimux.json"),
		JSON.stringify({ baseUrl: GATEWAY, apiKey: "sk-stand-in", apiKeyFor: GATEWAY }),
	);
	const statuses: Array<string | undefined> = [];
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "provimux",
		defaultModel: ID,
		defaultThinkingLevel: level as never,
		compaction: { enabled: false },
	});
	settingsManager.setRetryEnabled(false);
	settingsManager.setTransport("sse");
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		resourceLoaderOptions: {
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [providerExtension as (pi: ExtensionAPI) => void],
		},
	});
	const sessionManager = resume ? resume(cwd) : SessionManager.inMemory(cwd);
	const runtime = await createAgentSessionRuntime(
		async (target) => {
			const result = await createAgentSessionFromServices({ ...target, services, noTools: "all" });
			return { ...result, services, diagnostics: services.diagnostics };
		},
		{ cwd, agentDir, sessionManager },
	);
	const session = runtime.session as any;
	const ui = new Proxy(
		{
			theme: { fg: (_color: string, text: string) => text },
			notify: () => {},
			setStatus: (key: string, text: string | undefined) => {
				if (key === LEVELS_STATUS_KEY) statuses.push(text);
			},
		} as any,
		{ get: (target, name) => (name in target ? target[name] : () => undefined) },
	);
	await session.bindExtensions({ mode: "tui", uiContext: ui, onError: (error: unknown) => console.error(error) });
	const model = () => session.modelRuntime.getModel("provimux", ID);
	/** The levels the session's thinking_level_change entries record, in order. */
	const recorded = () =>
		session.sessionManager
			.getEntries()
			.filter((entry: { type: string }) => entry.type === "thinking_level_change")
			.map((entry: { thinkingLevel: string }) => entry.thinkingLevel);
	return {
		session,
		model,
		recorded,
		statuses,
		/** One turn; its answer names the entry, and the gateway's list then names it too (unless `names` is false). */
		turn: async (text: string, names = true) => {
			named ||= names;
			await session.prompt(text);
			const last = session.messages.at(-1);
			if (last?.stopReason === "error") throw new Error(`the turn failed: ${last.errorMessage}`);
		},
		/** The registration after the answer that named the entry: the model has its levels. */
		levelsKnown: () => until("the levels", () => model() && !model().levelsUnknown && model().reasoning),
		dispose: () => runtime.dispose(),
	};
}

const sessions: Array<Awaited<ReturnType<typeof startPi>>> = [];
async function open(level: string, resume?: (cwd: string) => SessionManager) {
	const one = await startPi(level, resume);
	sessions.push(one);
	return one;
}
afterEach(async () => {
	for (const one of sessions.splice(0).reverse()) await one.dispose();
	named = false;
	sent = [];
});

describe("a model whose levels are unknown, through Pi's session", () => {
	it("a session started on it keeps the user's high, sends no effort, and is still at high once the entry is named", async () => {
		const pi = await open("high");
		expect(pi.session.model?.id).toBe(ID);
		expect(pi.model()).toMatchObject({ reasoning: true, levelsUnknown: true });
		// Pi kept and recorded the level asked: the start wrote high, not off.
		expect(pi.session.thinkingLevel).toBe("high");
		expect(pi.recorded()).toEqual(["high"]);
		// The picker offers every level while they are unknown.
		expect(pi.session.getAvailableThinkingLevels()).toEqual([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		// The footer says the level is not sent.
		expect(pi.statuses.at(-1)).toBe(
			"thinking level not sent: levels unknown until an answer names the model's entry",
		);

		await pi.turn("first");
		// The request carried no effort: no reasoning, no configuration_update.
		expect(sent).toEqual([{ effort: undefined, updates: [], hasReasoning: false }]);

		await pi.levelsKnown();
		expect(pi.model().entries).toEqual([ENTRY]);
		expect(pi.session.getAvailableThinkingLevels()).toEqual(["low", "medium", "high"]);
		// The model has high: Pi's level is as the user set it, and nothing new was recorded.
		expect(pi.session.thinkingLevel).toBe("high");
		expect(pi.recorded()).toEqual(["high"]);
		await until("the footer", () => pi.statuses.at(-1) === undefined);

		await pi.turn("second");
		expect(sent.at(-1)).toMatchObject({ effort: "high", hasReasoning: true });
	});

	it("a level the model turns out not to have: Pi's own choice, made once by Pi, and recorded", async () => {
		const pi = await open("xhigh");
		expect(pi.session.thinkingLevel).toBe("xhigh");
		await pi.turn("first");
		expect(sent).toEqual([{ effort: undefined, updates: [], hasReasoning: false }]);
		await pi.levelsKnown();
		await until("Pi's move", () => pi.session.thinkingLevel !== "xhigh");
		// Pi's clampThinkingLevel: the next level up the model has, else the next down.
		expect(pi.session.thinkingLevel).toBe("high");
		expect(pi.recorded()).toEqual(["xhigh", "high"]);
		await pi.turn("second");
		expect(sent.at(-1)).toMatchObject({ effort: "high" });
	});

	it("a level the user sets in between is never overridden, and is never sent before the levels are known", async () => {
		const pi = await open("high");
		pi.session.setThinkingLevel("medium");
		expect(pi.session.thinkingLevel).toBe("medium");
		await pi.turn("first");
		expect(sent).toEqual([{ effort: undefined, updates: [], hasReasoning: false }]);
		// Changed again while the registration may be on its way.
		pi.session.setThinkingLevel("low");
		await pi.levelsKnown();
		await pause(50);
		expect(pi.session.thinkingLevel).toBe("low");
		expect(pi.recorded()).toEqual(["high", "medium", "low"]);
		await pi.turn("second");
		expect(sent.at(-1)).toMatchObject({ effort: "low" });
	});

	it("at every level asked, a request for it carries no effort", async () => {
		const pi = await open("off");
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
			pi.session.setThinkingLevel(level);
			expect(pi.session.thinkingLevel).toBe(level);
			// The gateway's list keeps naming no entry: the levels stay unknown.
			await pi.turn(level, false);
		}
		expect(sent).toHaveLength(7);
		for (const one of sent) expect(one).toEqual({ effort: undefined, updates: [], hasReasoning: false });
	});

	it("a session 105.0.13 or 105.0.14 wrote with off is not repaired: Pi's own move from off, once the levels are known", async () => {
		const pi = await open("high", writtenBefore);
		// Nothing can tell this off from one the user chose: it is kept, as any level is.
		expect(pi.session.thinkingLevel).toBe("off");
		await pi.turn("after the update");
		expect(sent).toEqual([{ effort: undefined, updates: [], hasReasoning: false }]);
		await pi.levelsKnown();
		await until("Pi's move", () => pi.session.thinkingLevel !== "off");
		// The model has no off: Pi moves it up to the lowest level it has. Not high: the notes say to set the level once.
		expect(pi.session.thinkingLevel).toBe("low");
		expect(pi.recorded()).toEqual(["off", "low"]);
	});
});

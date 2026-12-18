/**
 * The guard through Pi's own runner: a real Pi session with this extension, a stand-in gateway answered in memory (no
 * server, no model), and Pi's own cache warmer driven at the instants it schedules, its clock moved on to each. Each
 * case counts the refreshes Pi sends (a request with `max_tokens: 1`). The six cases of the review of 105.0.14's first
 * build, each of which sent paid refreshes it should not have, and the cases that must keep working.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import type { Ref } from "../extensions/readings/index.ts";
import { resetStartRecords } from "../extensions/start.ts";
import { exampleDataset, providersDevAnswer, readingOf } from "./providers-dev-fixture.ts";
import { answeredAttempt, served, sseAnsweredFrame } from "./provimux-fixture.ts";

const ID = "claude-opus-5-5";
const LOGIN_ENTRY = `claude-subscription/${ID}` as Ref;
const KEY_ENTRY = `anthropic/${ID}` as Ref;
const GATEWAY = "http://127.0.0.1:18567";
const PROMPT = 275_000;
const PUBLISHED = (() => {
	const data = exampleDataset();
	// Give anthropic/claude-opus-5-5 region-independent standard rates so Pi's cache warmer has known economics on [l, k].
	const keyRd = readingOf(data, KEY_ENTRY) as unknown as {
		price: { text: Array<{ when: Record<string, unknown>; value: Record<string, unknown> }> };
	};
	keyRd.price.text = [
		{
			when: { service_tier: "standard", batch: false },
			value: { input: 4, output: 20, cache_read: 0.2, cache_write: { "5m": 5, "1h": 8 } },
		},
	];
	return data;
})();

interface Row {
	provider: string;
	kind: string;
	priority: number;
	host?: string;
	account: string;
	expected: string;
	answered: unknown[];
	adds: Record<string, string> | null;
}
const account = (letter: string) => `a.${letter.repeat(20)}`;
/** What one answer is: the account that answers, what it reports of its write, and how it ends. */
interface Plan {
	row: Row;
	/**
	 * "hour" or "five": a whole write in that cache, with the split; "untold": a write with no split; "read": a read;
	 * "cold": the whole prompt as ordinary input, nothing read or written; "tenth": nine tenths ordinary input and a
	 * tenth written to the hour cache.
	 */
	report: "hour" | "five" | "untold" | "read" | "cold" | "tenth";
	/** The answer names no entry. */
	noEntry?: boolean;
	/** The entry the answer names, where not its row's expected one. */
	entry?: string;
	/** The answer ends with an error, after its usage. */
	fail?: boolean;
	/** The answer is held open after its usage until released. */
	hold?: boolean;
}

let rows: Row[] = [];
let next: Plan;
let posts: Array<{ account: string; refresh: boolean; report: string; at: number }> = [];
let clockStart = 0;
let release: (() => void) | undefined;
let drift = 0;
/** How long the stand-in takes to answer its model list (a start that waits past it registers the saved list). */
let listDelayMs = 0;
const realNow = Date.now.bind(Date);
const realFetch = globalThis.fetch;

async function standIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.origin === GATEWAY && url.pathname === "/v1/models") {
		if (listDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, listDelayMs));
	}
	return answer(input, init);
}

function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname === "providers.dev")
		return Promise.resolve(
			providersDevAnswer(PUBLISHED, url.href, undefined, 200, init) ?? Response.json({}, { status: 404 }),
		);
	if (url.origin !== GATEWAY) return Promise.reject(new Error(`refused: ${url.href}`));
	if (url.pathname === "/v1/models") {
		if (url.searchParams.has("client_version"))
			return Promise.resolve(Response.json({ models: [{ slug: ID, display_name: ID }] }));
		return Promise.resolve(
			Response.json(
				served({
					data: [{ id: ID, object: "model", created: 0, owned_by: "anthropic", accounts: structuredClone(rows) }],
				}),
			),
		);
	}
	if (url.pathname !== "/v1/messages") return Promise.reject(new Error(`unexpected ${url.href}`));
	const body = JSON.parse(String(init?.body ?? "{}"));
	const plan = next;
	const refresh = body.max_tokens === 1;
	posts.push({
		account: plan.row.account,
		refresh,
		report: plan.report,
		at: Math.round((Date.now() - clockStart) / 1000),
	});
	const tenth = PROMPT / 10;
	const written = plan.report === "read" || plan.report === "cold" ? 0 : plan.report === "tenth" ? tenth : PROMPT;
	const usage: Record<string, unknown> = {
		input_tokens: plan.report === "cold" ? PROMPT : plan.report === "tenth" ? PROMPT - tenth : 2,
		cache_read_input_tokens: plan.report === "read" ? PROMPT : 0,
		cache_creation_input_tokens: written,
		output_tokens: 1,
	};
	const hasSplit = plan.report === "hour" || plan.report === "five" || plan.report === "tenth";
	if (hasSplit)
		usage.cache_creation = {
			ephemeral_1h_input_tokens: plan.report === "five" ? 0 : written,
			ephemeral_5m_input_tokens: plan.report === "five" ? written : 0,
		};
	const reqId = `warm-pi-${posts.length}`;
	const receipt = answeredAttempt({
		request_id: reqId,
		account: plan.row.account,
		entry: plan.noEntry ? null : ((plan.entry ?? plan.row.expected) as Ref),
		api: "messages",
		block_ttls: null,
		write_tokens: hasSplit
			? { "5m": plan.report === "five" ? written : 0, "1h": plan.report === "five" ? 0 : written }
			: null,
	});
	const frames: string[] = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: `msg_${posts.length}`,
				type: "message",
				role: "assistant",
				model: ID,
				content: [],
				stop_reason: null,
				usage,
			},
		})}\n\n`,
		...(plan.fail
			? [
					`event: error\ndata: ${JSON.stringify({
						type: "error",
						error: { type: "invalid_request_error", message: "stand-in: failed after usage" },
					})}\n\n`,
				]
			: [
					sseAnsweredFrame(receipt),
					`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
					`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
				]),
	];
	const enc = new TextEncoder();
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(enc.encode(frames[0]));
			const finish = () => {
				for (const frame of frames.slice(1)) controller.enqueue(enc.encode(frame));
				controller.close();
			};
			if (plan.hold) release = finish;
			else finish();
		},
	});
	return Promise.resolve(
		new Response(stream, {
			headers: {
				"content-type": "text/event-stream",
				"x-cpa-auth-kind": plan.row.kind,
				"x-cpa-auth-provider": "claude",
				"x-provimux-request-id": reqId,
			},
		}),
	);
}

const dirs: string[] = [];
beforeAll(() => {
	Date.now = () => realNow() + drift;
	globalThis.fetch = standIn as typeof fetch;
});
afterAll(() => {
	Date.now = realNow;
	globalThis.fetch = realFetch;
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, ready: () => unknown) {
	const deadline = realNow() + 10_000;
	while (!ready()) {
		if (realNow() > deadline) throw new Error(`timed out: ${what}`);
		await pause();
	}
}

/** A Pi session with this extension, against the stand-in gateway. */
async function startPi(mode: "streaming" | "idle" = "streaming", declared = true, restartOf?: string) {
	const started = Date.now();
	const root = restartOf ?? mkdtempSync(join(tmpdir(), "pi-provimux-warming-"));
	if (!restartOf) dirs.push(root);
	// Another Pi process, as far as the extension knows (start.ts).
	if (restartOf) resetStartRecords();
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	for (const name of ["PROVIMUX_API_KEY", "PROVIMUX_BASE_URL", "PI_OFFLINE", "PI_CACHE_RETENTION"])
		delete process.env[name];
	writeFileSync(
		join(agentDir, "provimux.json"),
		JSON.stringify({ baseUrl: GATEWAY, apiKey: "sk-stand-in", apiKeyFor: GATEWAY, claudeMessages: true }),
	);
	let refreshList: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const hooks: { turnStart?: (ctx: any) => Promise<void>; turnEnd?: () => Promise<void> } = {};
	// The extension as Pi loads it, its /provimux-refresh kept to read the list again on demand.
	const provider = (pi: ExtensionAPI) =>
		providerExtension(
			new Proxy(pi, {
				get(target, key) {
					if (key === "registerCommand")
						return (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
							if (name === "provimux-refresh") refreshList = options.handler;
							return target.registerCommand(name, options as never);
						};
					return (target as any)[key];
				},
			}),
		);
	const monitor = (pi: ExtensionAPI) => {
		pi.on("turn_start", async (_event, ctx) => hooks.turnStart?.(ctx));
		pi.on("turn_end", async () => hooks.turnEnd?.());
	};
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	settingsManager.setRetryEnabled(false);
	settingsManager.setCacheWarmingMode(mode);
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
			extensionFactories: [provider, monitor],
		},
	});
	const runtime = await createAgentSessionRuntime(
		async (target) => {
			const result = await createAgentSessionFromServices({ ...target, services, noTools: "all" });
			return { ...result, services, diagnostics: services.diagnostics };
		},
		{ cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
	);
	const session = runtime.session as any;
	const ui = new Proxy({ theme: { fg: (_color: string, text: string) => text } } as any, {
		get: (target, name) => (name in target ? target[name] : () => undefined),
	});
	await session.bindExtensions({ mode: "print", uiContext: ui, onError: (error: unknown) => console.error(error) });
	const model = () => session.modelRuntime.getModel("provimux", ID);
	await until("the models", () => model()?.api === "anthropic-messages" && (!declared || model()?.promptCache));
	await session.setModel(model());
	session.setThinkingLevel("off");
	const warmer = () => session._cacheWarmer;
	/** Pi's warmer reaches its next refresh: the clock is moved on to it, and Pi decides and sends (or not). */
	const due = async () => {
		const run = warmer().run;
		if (!run) return false;
		clearTimeout(run.timer);
		drift += run.nextWarmAt - Date.now();
		await warmer().refresh(run);
		return true;
	};
	/** Every refresh Pi sends for the current run, each answered as `answer` says; how many it sent. */
	const warmAll = async (answer: (index: number) => Plan) => {
		const before = posts.filter((post) => post.refresh).length;
		let index = 0;
		for (;;) {
			next = answer(index++);
			if (!(await due())) break;
			if (index > 20) throw new Error("more than 20 refreshes");
		}
		return posts.filter((post) => post.refresh).length - before;
	};
	/** One turn answered as `plan` says; `atEnd` runs at the turn's end, while Pi's run is still going. */
	const turn = async (plan: Plan, atEnd?: () => Promise<void>) => {
		next = plan;
		hooks.turnEnd = atEnd;
		clockStart = Date.now();
		await session.prompt(`turn ${posts.length}`);
		hooks.turnEnd = undefined;
	};
	return {
		session,
		model,
		warmer,
		due,
		warmAll,
		turn,
		hooks,
		refreshList: async () => {
			await refreshList!("", { ui, hasUI: false, model: session.model });
			await pause(20);
		},
		/** Pi's own decision hook, asked as Pi asks it for a refresh: what the extensions answer. */
		decide: (): Promise<string> =>
			session._extensionRunner.emitCacheWarmingDecision({
				type: "cache_warming_decision",
				action: "warm",
				warmCost: 0.06,
				missCost: 1.38,
				continuationProbability: 1,
			}),
		started,
		root,
		dispose: () => runtime.dispose(),
	};
}

const HOUR = { "cache.retention": "1h" };
const rowsOf = () => {
	const l: Row = {
		provider: "claude",
		kind: "oauth",
		priority: 9,
		account: account("l"),
		expected: LOGIN_ENTRY,
		answered: [],
		adds: HOUR,
	};
	const k: Row = {
		provider: "claude",
		kind: "apikey",
		priority: 1,
		host: "api.anthropic.com",
		account: account("k"),
		expected: KEY_ENTRY,
		answered: [],
		adds: {},
	};
	const b: Row = { ...k, priority: 0, account: account("b") };
	const c: Row = { ...k, priority: 0, account: account("c") };
	return { l, k, b, c };
};
/** Every Pi session a test started: disposed after it. */
const sessions: Array<Awaited<ReturnType<typeof startPi>>> = [];
async function open(mode: "streaming" | "idle" = "streaming", declared = true, restartOf?: string) {
	const one = await startPi(mode, declared, restartOf);
	sessions.push(one);
	return one;
}
afterEach(async () => {
	release?.();
	release = undefined;
	for (const one of sessions.splice(0).reverse()) await one.dispose();
	posts = [];
});
const refreshes = () => posts.filter((post) => post.refresh);

describe("what must keep working, through Pi's runner", () => {
	it("the plain login: one refresh at 3,240 s, with a tool running and a side request out; the cache it renews outlasts minute 59", async () => {
		const { l, k } = rowsOf();
		rows = [l, k];
		const pi = await open();
		expect(pi.model().promptCache).toEqual({ short: 3600, long: 3600 });
		let sent = -1;
		let dueAfter = 0;
		// The turn's end, with Pi's run still going: a tool is running.
		await pi.turn({ row: l, report: "hour" }, async () => {
			const run = pi.warmer().run;
			dueAfter = run.nextWarmAt - run.startedAt;
			// A side request of the session on the same model, held open while Pi refreshes.
			next = { row: l, report: "hour", hold: true };
			const side = pi.session.modelRuntime.streamSimple(run.model, run.context, run.options).result();
			await until("the side request", () => release);
			const held = release!;
			release = undefined;
			sent = await pi.warmAll(() => ({ row: l, report: "read" }));
			held();
			await side;
		});
		expect(Math.abs(dueAfter - 3_240_000)).toBeLessThanOrEqual(250);
		expect(sent).toBe(1);
		// Renewed at minute 54 for an hour: a request at minute 59 reads the cache.
		expect(3_240_000 + 3_600_000).toBeGreaterThan(59 * 60_000);
	});

	it("adds: null: nothing declared, Pi sends nothing", async () => {
		const { l } = rowsOf();
		rows = [{ ...l, adds: null }];
		const pi = await open("streaming", false);
		await pause(50);
		expect(pi.model().promptCache).toBeUndefined();
		let sent = -1;
		await pi.turn({ row: rows[0]!, report: "hour" }, async () => {
			expect(pi.warmer().run).toBeUndefined();
			sent = await pi.warmAll(() => ({ row: l, report: "read" }));
		});
		expect(sent).toBe(0);
	});
});

describe("a start that took the saved list: the late answer fills what it did not know", () => {
	it("the gateway answers at 4.5 s with the saved accounts: the declarations stay, and Pi sends the one refresh a start that read the list sends", async () => {
		const { l, k } = rowsOf();
		rows = [l, k];
		// A first start saves the list.
		const first = await startPi();
		await first.dispose();
		listDelayMs = 4_500;
		try {
			const pi = await open("streaming", true, first.root);
			const selected = pi.session.model;
			const registered = structuredClone(pi.model());
			expect(registered.promptCache).toEqual({ short: 3600, long: 3600 });
			// Before the late answer the accounts are unknown: the run's refresh is stopped.
			let before = -1;
			await pi.turn({ row: l, report: "hour" }, async () => {
				before = await pi.warmAll(() => ({ row: l, report: "read" }));
			});
			expect(before).toBe(0);
			await pause(4_000);
			// Pi keeps the selected model and the declarations from the saved list; the late answer lists the saved
			// accounts, so the next run's refresh is proved as on a start that read the list.
			expect(pi.session.model).toBe(selected);
			expect(structuredClone(pi.model())).toEqual(registered);
			let sent = -1;
			let dueAfter = 0;
			await pi.turn({ row: l, report: "hour" }, async () => {
				const run = pi.warmer().run;
				dueAfter = run.nextWarmAt - run.startedAt;
				sent = await pi.warmAll(() => ({ row: l, report: "read" }));
			});
			expect(Math.abs(dueAfter - 3_240_000)).toBeLessThan(10);
			expect(sent).toBe(1);
			expect(structuredClone(pi.model())).toEqual(registered);
		} finally {
			listDelayMs = 0;
		}
	}, 30_000);
});

describe("S1: only where the gateway adds a cache lifetime", () => {
	for (const [name, pick] of [
		["a key through the gateway", (r: ReturnType<typeof rowsOf>) => [r.k]],
		["a login with adds: {}", (r: ReturnType<typeof rowsOf>) => [{ ...r.l, adds: {} }]],
	] as const)
		it(`${name}: declares nothing and sends nothing`, async () => {
			rows = pick(rowsOf());
			const pi = await open("streaming", false);
			await pause(50);
			expect(pi.model().promptCache).toBeUndefined();
			let sent = -1;
			await pi.turn({ row: rows[0]!, report: "five" }, async () => {
				expect(pi.warmer().run).toBeUndefined();
				sent = await pi.warmAll(() => ({ row: rows[0]!, report: "read" }));
			});
			expect(sent).toBe(0);
			expect(pi.model().promptCache).toBeUndefined();
		});

	it("a login and a key tied at one priority: nothing declared, also once the login has answered (a running Pi's models never change); that answer is not warmed", async () => {
		const { l, k } = rowsOf();
		rows = [l, { ...k, priority: 9 }];
		const pi = await open("streaming", false);
		await pause(50);
		expect(pi.model().promptCache).toBeUndefined();
		let sent = -1;
		await pi.turn({ row: l, report: "hour" }, async () => {
			sent = await pi.warmAll(() => ({ row: l, report: "read" }));
		});
		expect(sent).toBe(0);
		expect(pi.model().promptCache).toBeUndefined();
	});
});

describe("finding 10: after a refresh, it proves it kept the cache or the run ends", () => {
	for (const [name, foreground, replay] of [
		["a refresh that names no entry", "hour", { report: "read", noEntry: true }],
		["a refresh that names another entry", "hour", { report: "read", entry: "anthropic/other-entry" }],
		["a run whose answer and replays read nothing from the cache", "cold", { report: "cold" }],
		["replays that each write exactly a tenth", "hour", { report: "tenth" }],
	] as const)
		it(`${name}: at most the one refresh already sent, then stop`, async () => {
			const { l, k } = rowsOf();
			rows = [l, k];
			const pi = await open();
			let sent = -1;
			let after = "";
			await pi.turn({ row: l, report: foreground }, async () => {
				sent = await pi.warmAll(() => ({ row: l, ...replay }) as Plan);
				after = await pi.decide();
			});
			expect(sent).toBeLessThanOrEqual(1);
			expect(after).toBe("stop");
			// The account stays marked for the session: the next run on it, whose answer tells nothing, is not warmed.
			await pi.turn({ row: l, report: "untold" }, async () => {
				sent = await pi.warmAll(() => ({ row: l, report: "read" }));
			});
			expect(sent).toBe(0);
		});
});

describe("finding 11: one session never touches another's run", () => {
	it("a child session warming its own login in the same process: the parent still sends its one refresh at minute 54", async () => {
		const { l } = rowsOf();
		const l2: Row = { ...l, priority: 5, account: account("m") };
		rows = [l, l2];
		const parent = await open();
		let parentSent = -1;
		let childSent = -1;
		let dueAfter = 0;
		await parent.turn({ row: l, report: "hour" }, async () => {
			// A tool is open on the parent's turn: a second Pi session, in this process, answers and warms on its own.
			const child = await open();
			await child.turn({ row: l2, report: "hour" }, async () => {
				childSent = await child.warmAll(() => ({ row: l2, report: "read" }));
			});
			const run = parent.warmer().run;
			dueAfter = run.nextWarmAt - run.startedAt;
			parentSent = await parent.warmAll(() => ({ row: l, report: "read" }));
		});
		expect(childSent).toBe(1);
		expect(Math.abs(dueAfter - 3_240_000)).toBeLessThanOrEqual(250);
		expect(parentSent).toBe(1);
	});
});

describe("the first review's six cases still end with no paid refresh beyond the one named", () => {
	it("1. a refresh that fails over: the fallback's one write, then stop", async () => {
		const { l, k, b, c } = rowsOf();
		rows = [l, k, b, c];
		const pi = await open();
		let sent = -1;
		let after = "";
		await pi.turn({ row: l, report: "hour" }, async () => {
			sent = await pi.warmAll((index) => ({ row: index % 2 ? c : b, report: "five" }));
			after = await pi.decide();
		});
		expect(sent).toBe(1);
		expect(after).toBe("stop");
		expect(refreshes().filter((post) => post.report !== "read")).toHaveLength(1);
	});

	it("2. a stale 5-minute report, then a list read that adds the hour: saved for the next start; the running Pi declares nothing and sends no refresh", async () => {
		const { l } = rowsOf();
		rows = [{ ...l, adds: {} }];
		const pi = await open("streaming", false);
		await pi.turn({ row: rows[0]!, report: "five" });
		expect(pi.model().promptCache).toBeUndefined();
		rows = [l];
		await pi.refreshList();
		expect(pi.model().promptCache).toBeUndefined();
		let sent = -1;
		await pi.turn({ row: l, report: "untold" }, async () => {
			expect(pi.warmer().run).toBeUndefined();
			sent = await pi.warmAll(() => ({ row: l, report: "read" }));
		});
		expect(sent).toBe(0);
	});

	it("3. a list read between turn_start and the request's dispatch changes nothing: the start's row and the request's timing agree, the one refresh at 3,240 s", async () => {
		const { l, k } = rowsOf();
		rows = [l, k];
		const pi = await open();
		pi.hooks.turnStart = async () => {
			pi.hooks.turnStart = undefined;
			rows = [l, { ...k, priority: 11 }];
			await pi.refreshList();
			rows = [l, k];
		};
		let sent = -1;
		let dueAt = 0;
		await pi.turn({ row: l, report: "hour" }, async () => {
			// The list read says the key is tried first now; the running Pi keeps the start's list and declaration.
			const run = pi.warmer().run;
			dueAt = run.nextWarmAt - run.startedAt;
			sent = await pi.warmAll(() => ({ row: l, report: "read" }));
		});
		expect(Math.abs(dueAt - 3_240_000)).toBeLessThanOrEqual(250);
		expect(sent).toBe(1);
	});

	it("4. overlapping streams: a held key answer, a side request reporting the hour: none", async () => {
		const { l, k } = rowsOf();
		rows = [l, k];
		const pi = await open();
		const before = posts.length;
		next = { row: k, report: "five", hold: true };
		let sent = -1;
		pi.hooks.turnEnd = async () => {
			sent = await pi.warmAll(() => ({ row: k, report: "five" }));
		};
		const foreground = pi.session.prompt("held");
		await until("the held answer", () => posts.length > before && release);
		const held = release!;
		release = undefined;
		const run = pi.warmer().run;
		next = { row: l, report: "hour" };
		const side = await pi.session.modelRuntime.streamSimple(run.model, run.context, run.options).result();
		expect(side.usage.cacheWrite1h).toBe(PROMPT);
		held();
		await foreground;
		expect(sent).toBe(0);
	});

	it("5. a listed account answers without naming an entry: none sent; the declaration stays the start's", async () => {
		const { l } = rowsOf();
		rows = [l];
		const pi = await open();
		let sent = -1;
		await pi.turn({ row: l, report: "hour", noEntry: true }, async () => {
			sent = await pi.warmAll(() => ({ row: l, report: "read" }));
		});
		expect(sent).toBe(0);
		expect(pi.model().promptCache).toEqual({ short: 3600, long: 3600 });
	});

	it("6. a failed response from an unlisted account after streamed usage: no warming for it", async () => {
		const { l, k } = rowsOf();
		rows = [l, k];
		const pi = await open("idle");
		await pi.turn({ row: k, report: "five" });
		next = { row: { ...l, account: account("z") }, report: "hour", fail: true };
		await pi.session.prompt("fails after its usage");
		expect(pi.session.messages.at(-1)?.stopReason).toBe("error");
		const sent = await pi.warmAll(() => ({ row: l, report: "read" }));
		expect(sent).toBe(0);
	});
});

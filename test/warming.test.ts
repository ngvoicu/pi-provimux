/**
 * The cache lifetime Pi schedules its refreshes on (lifetimes.ts) and the guard on its warmer (warm-guard.ts): the
 * twelve tests of the design "Warming on a route that keeps one hour" (providers.dev, section 5.1). No gateway and no
 * model request: providers.dev's summaries of six entries as published (test/fixtures/providers-dev-cache-entries.json),
 * its worked examples, and Pi's own exported arithmetic.
 */
import { readFileSync } from "node:fs";
import {
	type Api,
	CACHE_WARMING_MAX_AGE_MS,
	getCacheWarmingDelayMs,
	getPromptCacheTtlMs,
	type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	ANTHROPIC_MESSAGES_API,
	type CodexClientModel,
	loadMappedModels,
	OPENAI_RESPONSES_API,
	toPiModel,
} from "../extensions/lib.ts";
import {
	answeringRoute,
	type DeclaredLifetimes,
	declaredLifetimes,
	forecastRoute,
	tierValue,
} from "../extensions/lifetimes.ts";
import type { Dataset, Route } from "../extensions/reading.ts";
import { type Account, parseAccounts } from "../extensions/sources.ts";
import { answeredClaudeMessages } from "../extensions/upstreams.ts";
import {
	answerLifetime,
	answerRow,
	CacheLifetimes,
	type DeclaringModel,
	guard,
	registerWarmGuard,
	writeReport,
	wroteAgain,
} from "../extensions/warm-guard.ts";
import { EXAMPLES } from "./providers-dev-fixture.ts";
import { marker } from "./provimux-fixture.ts";

/** providers.dev's summaries of six entries as published on 2 Dec 2026 (dataset a074fe7c58c787d7). */
const PUBLISHED: Dataset = JSON.parse(
	readFileSync(new URL("./fixtures/providers-dev-cache-entries.json", import.meta.url), "utf8"),
).dataset;
const published = (): Omit<Dataset, "summaries"> & { summaries: Array<Record<string, any>> } =>
	structuredClone(PUBLISHED) as never;
const AT = "2026-12-02T06:00:00.000Z";

/** Pi's own adapters, as this extension registers a model on them (the compat Pi's catalog gives). */
const MESSAGES = { api: ANTHROPIC_MESSAGES_API, compat: {} };
const RESPONSES = { api: OPENAI_RESPONSES_API, compat: { supportsExplicitPromptCacheMode: true } };
/** The Codex-format transport: no `api` (D1). */
const CODEX = {};

const OPUS = "claude-opus-5-5";
const LOGIN_OPUS = "claude-subscription/claude-opus-5-5";
const KEY_OPUS = "anthropic/claude-opus-5-5";

/** A gateway row as Provimux's contract 2 serves it, read by the extension's own parser. */
function row(spec: {
	kind: "oauth" | "apikey";
	priority: number;
	seed: string;
	entry?: string | null;
	adds?: Record<string, string> | null;
	provider?: string;
}): Account {
	const [account] = parseAccounts([
		{
			provider: spec.provider ?? "claude",
			kind: spec.kind,
			priority: spec.priority,
			...(spec.kind === "apikey" ? { host: "api.anthropic.com" } : {}),
			account: marker(spec.seed),
			answered: spec.entry ? [{ entry: spec.entry, on: "2026-12-01" }] : [],
			expected: spec.entry ?? null,
			adds: spec.adds === undefined ? {} : spec.adds,
		},
	]);
	return account!;
}
const HOUR = { "cache.retention": "1h" };
const login = (
	priority = 5,
	seed = "login",
	entry: string | null = LOGIN_OPUS,
	adds: Record<string, string> | null = HOUR,
) => row({ kind: "oauth", priority, seed, entry, adds });
const key = (priority = 1, seed = "key", entry: string | null = KEY_OPUS) =>
	row({ kind: "apikey", priority, seed, entry, adds: {} });
const route = (rows: Account[]): Route => forecastRoute(OPUS, rows);

describe("1. declaredLifetimes: providers.dev's lifetime for each tier's request, with what the gateway adds (D2)", () => {
	it("on the worked examples' routes: the value each example reads for a request that carries none, and the long tier", () => {
		const data = EXAMPLES.dataset as unknown as Dataset;
		const example = (id: string) => EXAMPLES.examples.find((one) => one.id === id)!;
		for (const [id, expected] of [
			// One account that adds 1h: the long profile, 3600.
			["r5-the-gateway-adds-a-lifetime", { short: 3600, long: 3600 }],
			// One account that adds nothing, an entry whose control names no option: its safe short value; no long.
			["r2-expected-entry", { short: 300 }],
			// A login that adds 1h and a key behind it, before any answer: the smaller one (R8).
			["r8-one-entry-on-two-accounts", { short: 240, long: 3600 }],
		] as const) {
			const one = example(id);
			expect(declaredLifetimes(data, one.route, MESSAGES, one.situation.at)).toEqual(expected);
			// The short tier is the example's own situation (a request that carries no lifetime): its published answer.
			expect(declaredLifetimes(data, one.route, MESSAGES, one.situation.at).short).toBe(one.values.lifetime_s);
		}
		// A login whose adds is null: unknown, nothing declared.
		const unknown = structuredClone(example("r5-the-gateway-adds-a-lifetime").route);
		unknown.accounts[0].adds = null;
		expect(declaredLifetimes(data, unknown, MESSAGES, AT)).toEqual({});
	});

	it("on the Claude entries as published: the rows of section 4.1", () => {
		const data = published();
		// A Claude login within the plan, the gateway adds 1h: the hour for both tiers.
		expect(declaredLifetimes(data, route([login()]), MESSAGES, AT)).toEqual({ short: 3600, long: 3600 });
		// The same login on usage credits, or with cloaking off: it adds nothing.
		expect(declaredLifetimes(data, route([login(5, "login", LOGIN_OPUS, {})]), MESSAGES, AT)).toEqual({
			short: 300,
			long: 3600,
		});
		// An Anthropic API key.
		expect(declaredLifetimes(data, route([key()]), MESSAGES, AT)).toEqual({ short: 300, long: 3600 });
		// Any account under a payload rule that can reach the cache fields: unknown.
		expect(declaredLifetimes(data, route([login(5, "login", LOGIN_OPUS, null)]), MESSAGES, AT)).toEqual({});
		// Before any answer, a login tried first and a key as fallback: the login's row.
		expect(declaredLifetimes(data, route([login(5), key(1)]), MESSAGES, AT)).toEqual({ short: 3600, long: 3600 });
		// Before any answer, a login and a key sharing the highest priority: R8 over the two.
		expect(declaredLifetimes(data, route([login(5), key(5)]), MESSAGES, AT)).toEqual({ short: 300, long: 3600 });
	});

	it("a Codex login through the gateway: nothing, on its transport and on a published 0; an OpenAI key: 1800", () => {
		const data = published();
		const codex = forecastRoute("gpt-6.2-sol", [
			row({ kind: "oauth", priority: 0, seed: "codex", entry: "openai-codex/gpt-6.2-sol", provider: "codex" }),
		]);
		expect(declaredLifetimes(data, codex, CODEX, AT)).toEqual({});
		// Published 0 through this client: no lifetime, even on a format that declares.
		expect(declaredLifetimes(data, codex, RESPONSES, AT)).toEqual({});
		const openai = forecastRoute("gpt-6.1-sol", [
			row({ kind: "apikey", priority: 0, seed: "openai", entry: "openai/gpt-6.1-sol", provider: "codex" }),
		]);
		// Pi's explicit prompt-cache mode (its catalog's OpenAI models): long sends `prompt_cache_options.ttl: "30m"`.
		expect(declaredLifetimes(data, openai, RESPONSES, AT)).toEqual({ short: 1800, long: 1800 });
		// Without it Pi sends `24h` for long, an option providers.dev does not name there (`12h`): no long.
		expect(declaredLifetimes(data, openai, { api: OPENAI_RESPONSES_API, compat: {} }, AT)).toEqual({ short: 1800 });
	});
});

describe("2. answeringRoute: the answering account's row alone (D3)", () => {
	const rows = [login(5), key(1)];
	it("the marker's row, with what it adds; no marker, or one the list has no row for: null", () => {
		expect(answeringRoute(OPUS, rows, marker("key"))).toEqual({
			kind: "provimux",
			model: OPUS,
			accounts: [{ access: "key", answered: [KEY_OPUS], expected: KEY_OPUS, adds: {} }],
		});
		expect(answeringRoute(OPUS, rows, undefined)).toBeNull();
		expect(answeringRoute(OPUS, rows, marker("someone else"))).toBeNull();
		expect(answeringRoute(OPUS, undefined, marker("key"))).toBeNull();
	});
	it("two rows with one marker: both, read by R8; an entry the answer named counts alone", () => {
		const twice = [login(5, "same"), { ...login(1, "same"), adds: {} }];
		const both = answeringRoute(OPUS, twice, marker("same"))!;
		expect(both.accounts).toHaveLength(2);
		expect(declaredLifetimes(published(), both, MESSAGES, AT)).toEqual({ short: 300, long: 3600 });
		const named = answeringRoute(OPUS, [login(5, "pool", null)], marker("pool"), LOGIN_OPUS)!;
		expect(named.accounts[0]).toMatchObject({ answered: [LOGIN_OPUS], expected: null });
	});
});

/** Pi's Codex list for the stand-in: the models' ids. */
const codexList = (ids: string[]) =>
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		if (url.includes("client_version")) return Response.json({ models: ids.map((slug) => ({ slug })) });
		throw new Error(`unexpected ${url}`);
	});
/** Provimux's contract example (prices-and-cache/examples/models-figures.json): its `opus` rows. */
const CONTRACT = JSON.parse(readFileSync(new URL("./fixtures/provimux-contract-2.json", import.meta.url), "utf8")) as {
	data: Array<{ id: string; owned_by: string; accounts: unknown[] }>;
};
async function load(models: Array<{ id: string; owned_by: string; accounts: unknown[] }>, data = published()) {
	codexList(models.map((one) => one.id));
	try {
		return await loadMappedModels("http://127.0.0.1:18531", "sk-stand-in", false, undefined, undefined, "on", {
			readSources: async () => ({
				read: true,
				owners: new Map(models.map((one) => [one.id, one.owned_by])),
				accounts: new Map(models.map((one) => [one.id, parseAccounts(one.accounts)])),
			}),
			dataset: async () => data,
		});
	} finally {
		vi.restoreAllMocks();
	}
}

describe("3. the registered model carries promptCache", () => {
	/**
	 * Provimux's contract-2 example's login (adds 1h), with the Anthropic key behind it that its figures example
	 * (`prices-and-cache/examples/models-figures.json`) lists for `opus`, under Pi's catalog id.
	 */
	const [example] = CONTRACT.data;
	const loginRow = example!.accounts[0] as Record<string, unknown>;
	const keyRow = {
		provider: "claude",
		kind: "apikey",
		priority: 1,
		host: "api.anthropic.com",
		account: "a.vymubsbmffkad6cmardq",
		answered: [{ entry: KEY_OPUS, on: "2026-11-24" }],
		expected: KEY_OPUS,
		adds: {},
	};

	it("loadMappedModels: the login tried first, so its hour; the key behind it is no part of the forecast", async () => {
		const loaded = await load([{ id: OPUS, owned_by: "anthropic", accounts: [loginRow, keyRow] }]);
		expect(loaded.models[0]).toMatchObject({
			id: OPUS,
			api: ANTHROPIC_MESSAGES_API,
			promptCache: { short: 3600, long: 3600 },
		});
		// The key alone: its own values.
		const keyOnly = await load([{ id: OPUS, owned_by: "anthropic", accounts: [keyRow] }]);
		expect(keyOnly.models[0]?.promptCache).toEqual({ short: 300, long: 3600 });
	});

	it("the contract example as served: its Devin fallback names no entry, so no output limit is known (R8) and the model stays on the Codex format, which declares nothing", async () => {
		const loaded = await load([{ ...example!, id: OPUS }]);
		expect(loaded.models[0]?.api).toBeUndefined();
		expect(loaded.models[0]).not.toHaveProperty("promptCache");
		// As the example names it (`opus`), Pi's catalog has no such id either.
		expect(
			(await load([{ id: "opus", owned_by: "anthropic", accounts: [loginRow, keyRow] }])).models[0],
		).not.toHaveProperty("promptCache");
	});

	it("a list that is not contract 2 (no accounts): nothing; toPiModel sets only what it is given, on Pi's adapters", async () => {
		expect((await load([{ id: OPUS, owned_by: "anthropic", accounts: [] }])).models[0]).not.toHaveProperty(
			"promptCache",
		);
		const plain: CodexClientModel = { slug: OPUS };
		const claudeFormat = { api: ANTHROPIC_MESSAGES_API, compat: {} };
		expect(toPiModel(plain, undefined, undefined, claudeFormat, undefined, { short: 3600 })?.promptCache).toEqual({
			short: 3600,
		});
		expect(toPiModel(plain, undefined, undefined, claudeFormat, undefined, {})).not.toHaveProperty("promptCache");
		expect(toPiModel(plain, undefined, undefined, undefined, undefined, { short: 3600 })).not.toHaveProperty(
			"promptCache",
		);
	});
});

/** Pi's warmer for one real request: a refresh every delay while it is within the limit (`CacheWarmer.schedule`). */
function refreshesInTheHour(model: Model<Api>): number {
	const ttlMs = getPromptCacheTtlMs(model, undefined);
	if (ttlMs === undefined) return 0;
	const delayMs = getCacheWarmingDelayMs(ttlMs);
	if (delayMs === undefined) return 0;
	let refreshes = 0;
	for (let next = delayMs; next <= CACHE_WARMING_MAX_AGE_MS; next += delayMs) refreshes++;
	return refreshes;
}

describe("4. Pi's own arithmetic on the declared value (what would have caught the fault)", () => {
	it("{ short: 3600 }: a refresh at 3,240,000 ms, one in the hour; { short: 300 }: 13", async () => {
		const env = process.env.PI_CACHE_RETENTION;
		delete process.env.PI_CACHE_RETENTION;
		try {
			const loaded = await load([{ id: OPUS, owned_by: "anthropic", accounts: [CONTRACT.data[0]!.accounts[0]] }]);
			const declared = { ...loaded.models[0]!, provider: "provimux", baseUrl: "" } as unknown as Model<Api>;
			expect(declared.promptCache).toEqual({ short: 3600, long: 3600 });
			expect(getPromptCacheTtlMs(declared, undefined)).toBe(3_600_000);
			expect(getCacheWarmingDelayMs(3_600_000)).toBe(3_240_000);
			expect(refreshesInTheHour(declared)).toBe(1);
			// The value pi-cache-keeper up to 0.11.5 wrote on top: 13 refreshes for the same hour.
			expect(refreshesInTheHour({ ...declared, promptCache: { short: 300, long: 3600 } })).toBe(13);
			// Nothing declared: Pi sends none.
			expect(refreshesInTheHour({ ...declared, promptCache: undefined })).toBe(0);
		} finally {
			if (env === undefined) delete process.env.PI_CACHE_RETENTION;
			else process.env.PI_CACHE_RETENTION = env;
		}
	});
});

describe("5. the guard's rule: stop unless the run's own request proves the lifetime", () => {
	const proven = {
		piAction: "warm" as const,
		answering: false,
		settled: true,
		named: true,
		scheduledMs: 3_600_000,
		rowSeconds: 3600,
		reportSeconds: 3600,
		spoiled: false,
		against: false,
		unsettled: false,
	};
	it("silent only where every condition holds; any one missing is stop", () => {
		expect(guard(proven)).toBeUndefined();
		expect(guard({ ...proven, reportSeconds: undefined })).toBeUndefined();
		for (const missing of [
			{ answering: true },
			{ settled: false },
			{ named: false },
			{ scheduledMs: undefined },
			{ scheduledMs: 300_000 },
			{ rowSeconds: null },
			{ reportSeconds: 300 },
			{ reportSeconds: null },
			{ spoiled: true },
			{ against: true },
			{ unsettled: true },
		])
			expect(guard({ ...proven, ...missing }), JSON.stringify(missing)).toBe("stop");
		// Where Pi stops, nothing.
		expect(guard({ ...proven, piAction: "stop", settled: false })).toBeUndefined();
	});
	it("never says warm", () => {
		const seen = new Set<unknown>();
		for (const piAction of ["warm", "stop"] as const)
			for (const settled of [false, true])
				for (const named of [false, true])
					for (const scheduledMs of [undefined, 300_000, 3_600_000])
						for (const rowSeconds of [null, 300, 3600])
							for (const spoiled of [false, true])
								seen.add(guard({ ...proven, piAction, settled, named, scheduledMs, rowSeconds, spoiled }));
		expect([...seen].sort()).toEqual(["stop", undefined].sort());
	});
	it("an answer's report and its lifetime, by R5's order", () => {
		expect(writeReport({ cacheWrite: 10 }, { fiveMinutes: 0, hour: 10 })).toBe("hour");
		expect(writeReport({ cacheWrite: 10 }, { fiveMinutes: 10, hour: 0 })).toBe("five");
		expect(writeReport({ cacheWrite: 10 }, { fiveMinutes: 4, hour: 6 })).toBe("split");
		expect(writeReport({ cacheWrite: 10, cacheWrite1h: 0 })).toBe("not told");
		expect(writeReport({ cacheWrite: 10, cacheWrite1h: 10 })).toBe("hour");
		expect(writeReport({ cacheWrite: 0 })).toBe("nothing");
		const row = { asked: 3600, hour: 3600, five: 300 };
		expect(answerLifetime("hour", row)).toBe(3600);
		expect(answerLifetime("five", row)).toBe(300);
		expect(answerLifetime("split", row)).toBeNull();
		expect(answerLifetime("not told", row)).toBe(3600);
		expect(answerLifetime("nothing", row)).toBe(3600);
	});
});

// --- Pi's events and this provider's requests, as the extension hears them -------------------------------------------

type Handler = (event: any, ctx: any) => any;
let harnesses = 0;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** What the stand-in gateway answers a request with. */
interface Plan {
	account?: string;
	/** The entry the answer names; `false`: none. Default: the entry the row of its account expects. */
	entry?: string | false;
	five?: number;
	hour?: number;
	read?: number;
	/** No split in the stream: Pi's usage alone. */
	raw?: boolean;
	fail?: boolean;
}

/**
 * The extension's guard in a stand-in for Pi: its handlers, and each request sent through the extension's own wrap of
 * a pi-ai implementation (a stand-in that answers as the gateway would: headers, its stream's usage, its message).
 */
function piWith(rowsOf: Record<string, Account[]>, options: { data?: Dataset } = {}) {
	const providerId = `provimux-${++harnesses}`;
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
	} as unknown as ExtensionAPI;
	const emit = (name: string, event: unknown, ctx: unknown = {}) => {
		let result: unknown;
		for (const handler of handlers.get(name) ?? []) result = handler(event, ctx) ?? result;
		return result;
	};
	const rows = new Map(Object.entries(rowsOf));
	const data = options.data ?? published();
	const lifetimes = new CacheLifetimes({ rows: (id) => rows.get(id), dataset: () => data, now: () => Date.parse(AT) });
	// As loaded: each model's forecast over the accounts tried first.
	const loaded: DeclaringModel[] = Object.keys(rowsOf).map((id) => {
		const declared = declaredLifetimes(data, forecastRoute(id, rows.get(id)), MESSAGES, AT);
		return { id, ...MESSAGES, ...(Object.keys(declared).length > 0 ? { promptCache: declared } : {}) };
	});
	let registered = new Map(lifetimes.declare(loaded).map((model) => [model.id, model]));
	const registrations: Array<DeclaredLifetimes | undefined> = [];
	let listReads = 0;
	registerWarmGuard(pi, {
		providerId,
		lifetimes,
		registered: (id) => registered.get(id),
		declareAgain: () => {
			registered = new Map(lifetimes.declare(loaded).map((model) => [model.id, model]));
			registrations.push(registered.get(OPUS)?.promptCache);
		},
		readList: () => {
			listReads++;
		},
	});
	// The stand-in implementation, wrapped by the extension as pi-ai's own is.
	let plan: Plan = {};
	const entryOf = (id: string, account: string | undefined) =>
		(rows.get(id) ?? []).find((row) => row.account === account)?.expected;
	const implementation = {
		stream: () => {
			throw new Error("not used");
		},
		streamSimple: (model: { id: string; provider: string }, _context: unknown, given: any) => {
			const five = plan.five ?? 0;
			const hour = plan.hour ?? 0;
			const entry = plan.entry === false ? undefined : (plan.entry ?? entryOf(model.id, plan.account));
			given?.onResponse?.(
				{
					status: 200,
					headers: {
						...(plan.account ? { "X-Provimux-Account": plan.account } : {}),
						...(entry ? { "X-Provimux-Entry": entry } : {}),
					},
				},
				model,
			);
			const split =
				plan.raw === false
					? {}
					: { cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } };
			given?.onProviderStreamEvent?.(
				{
					type: "message_start",
					message: {
						usage: {
							input_tokens: 10,
							cache_read_input_tokens: plan.read ?? 0,
							cache_creation_input_tokens: five + hour,
							...split,
						},
					},
				},
				model,
			);
			const message = {
				role: "assistant",
				provider: model.provider,
				model: model.id,
				stopReason: plan.fail ? "error" : "stop",
				usage: {
					input: 10,
					output: 1,
					cacheRead: plan.read ?? 0,
					cacheWrite: five + hour,
					cacheWrite1h: plan.raw === false ? 0 : hour,
				},
			};
			return { result: async () => message };
		},
	};
	const api = `stand-in-${providerId}`;
	answeredClaudeMessages(providerId, () => implementation, api);
	const piModel = (id = OPUS, promptCache?: DeclaredLifetimes) =>
		({
			...registered.get(id),
			provider: providerId,
			...(promptCache ? { promptCache } : {}),
		}) as unknown as Model<Api>;
	const send = async (model: Model<Api>, given: Record<string, unknown>) => {
		const stream = (implementation.streamSimple as any)(model, {}, given);
		const message = await stream.result();
		await tick();
		return message;
	};
	const callbacks = { onResponse: () => {}, onProviderStreamEvent: () => {} };
	let out: Model<Api> | undefined;
	return {
		providerId,
		rows,
		registrations,
		listReads: () => listReads,
		declared: (id = OPUS) => registered.get(id)?.promptCache,
		/** A turn starts; its request will go out on the model as registered now (or with a value on top). */
		request: (id = OPUS, onTop?: DeclaredLifetimes) => {
			emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, { model: piModel(id, onTop) });
			out = piModel(id, onTop);
		},
		/** The turn's request is sent and answered as `plan` says; its message ends (`message_end`). */
		answer: async (account: string | undefined, write: Plan = {}) => {
			plan = { account, ...write };
			const message = await send(out ?? piModel(), callbacks);
			emit("message_end", { type: "message_end", message });
		},
		/** Pi's refresh of the run (one output token, no continuation), answered as `plan` says. */
		refresh: async (account: string | undefined, write: Plan = {}) => {
			plan = { account, ...write };
			await send(out ?? piModel(), { ...callbacks, maxTokens: 1, disableContinuation: true });
			await tick();
		},
		/** Pi would warm: what the guard answers. */
		decide: (id = OPUS) =>
			emit(
				"cache_warming_decision",
				{ type: "cache_warming_decision", warmCost: 0.05, missCost: 2, continuationProbability: 1, action: "warm" },
				{ model: piModel(id) },
			),
		shutdown: () => emit("session_shutdown", { type: "session_shutdown" }),
		/** The list read again says `next`: registered again where a declaration follows from it (index.ts). */
		listRead: (id: string, next: Account[]) => {
			rows.set(id, next);
			const now = lifetimes.declare(loaded);
			if (
				now.some(
					(model) => JSON.stringify(model.promptCache) !== JSON.stringify(registered.get(model.id)?.promptCache),
				)
			) {
				registered = new Map(now.map((model) => [model.id, model]));
				registrations.push(registered.get(OPUS)?.promptCache);
			}
		},
	};
}
const STOP = { action: "stop" };
const LOGIN = marker("login");
const KEY = marker("key");

describe("6. the settlement: the answering account's lifetimes, registered again where they differ", () => {
	it("a login and a key sharing the highest priority: R8's 300 until the login answers, then 3600 once", async () => {
		const pi = piWith({ [OPUS]: [login(5), key(5)] });
		expect(pi.declared()).toEqual({ short: 300, long: 3600 });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.registrations).toEqual([{ short: 3600, long: 3600 }]);
		// Pi scheduled on 300; the answer wrote the hour: stopped, also as nothing shows the conversation stays.
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.registrations).toHaveLength(1);
		// Scheduled on 3600, the hour, two answers running from the login: Pi's decision stands.
		expect(pi.decide()).toBeUndefined();
		pi.request();
		await pi.answer(KEY, { five: 1000 });
		expect(pi.registrations.at(-1)).toEqual({ short: 300, long: 3600 });
		pi.request();
		await pi.answer(undefined, { five: 1000 });
		expect(pi.registrations.at(-1)).toBeUndefined();
		expect(pi.registrations).toHaveLength(3);
		expect(pi.decide()).toEqual(STOP);
	});

	it("a request that failed: its run is not warmed, and the declaration stays; while an answer streams: stop", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		expect(pi.decide()).toEqual(STOP);
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toBeUndefined();
		pi.request();
		expect(pi.decide()).toEqual(STOP);
		const before = pi.registrations.length;
		await pi.answer(LOGIN, { hour: 1000, fail: true });
		expect(pi.registrations).toHaveLength(before);
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		expect(pi.decide()).toEqual(STOP);
	});
});

describe("7. the reverse case: a refresh that wrote again ends the run and puts the account in against (D6)", () => {
	it("against until an answer reports its whole write in one cache", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toBeUndefined();
		// A refresh that only read: nothing.
		await pi.refresh(LOGIN, { read: 277_262 });
		expect(pi.decide()).toBeUndefined();
		// The one that wrote the context again (30 Nov 03:56 UTC in the records): 277,262 tokens.
		await pi.refresh(LOGIN, { hour: 277_262 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toBeUndefined();
		// Nothing declared, so Pi timed the next request on nothing: not warmed. Its whole 1-hour write clears it.
		pi.request();
		await pi.answer(LOGIN, { hour: 1200 });
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(LOGIN, { hour: 10 });
		expect(pi.decide()).toBeUndefined();
	});
	it("a refresh answered by another account, or that failed, ends the run's warming", async () => {
		const pi = piWith({ [OPUS]: [login(5), key(1)] });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		await pi.refresh(KEY, { read: 1000 });
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(LOGIN, { hour: 10 });
		expect(pi.decide()).toBeUndefined();
		await pi.refresh(LOGIN, { read: 1000, fail: true });
		expect(pi.decide()).toEqual(STOP);
	});
	it("a tenth of the prompt is the line", () => {
		expect(wroteAgain({ input: 0, cacheRead: 900, cacheWrite: 100 })).toBe(false);
		expect(wroteAgain({ input: 0, cacheRead: 899, cacheWrite: 101 })).toBe(true);
		expect(wroteAgain({ input: 5, cacheRead: 0, cacheWrite: 0 })).toBe(false);
	});
});

describe("8. what Pi scheduled on is read from the model the request was sent with", () => {
	it("a models.json value of 300 on top of a declared 3600, an answer that wrote the hour: stop", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request(OPUS, { short: 300, long: 3600 });
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toBeUndefined();
	});
});

describe("9. only providers.dev's values (section 4.8)", () => {
	const FABLE = "claude-fable-5-2";
	const LOGIN_FABLE = "claude-subscription/claude-fable-5-2";
	const fableLogin = () => row({ kind: "oauth", priority: 5, seed: "fable", entry: LOGIN_FABLE, adds: HOUR });
	const summaryOf = (data: ReturnType<typeof published>) => data.summaries.find((one) => one.ref === LOGIN_FABLE)!;

	it("the 1h option through this client says 3300: 3300 declared, and an answer that wrote the hour is not stopped", async () => {
		const data = published();
		expect(declaredLifetimes(data, forecastRoute(FABLE, [fableLogin()]), MESSAGES, AT)).toEqual({
			short: 3300,
			long: 3300,
		});
		const pi = piWith({ [FABLE]: [fableLogin()] }, { data });
		expect(pi.declared(FABLE)).toEqual({ short: 3300, long: 3300 });
		pi.request(FABLE);
		await pi.answer(marker("fable"), { hour: 1000 });
		expect(pi.decide(FABLE)).toBeUndefined();
	});

	it("without that measured item: the safe value; without the option: nothing", () => {
		const data = published();
		summaryOf(data).cache_lifetime.lifetimes = summaryOf(data).cache_lifetime.lifetimes.filter(
			(item: { client: string | null }) => item.client !== "agent+cliproxyapi",
		);
		expect(declaredLifetimes(data, forecastRoute(FABLE, [fableLogin()]), MESSAGES, AT)).toEqual({
			short: 3600,
			long: 3600,
		});
		const control = summaryOf(data).request_controls.items.find(
			(item: { id: string }) => item.id === "cache.retention",
		);
		control.options = control.options.filter((option: { value: string }) => option.value !== "1h");
		expect(declaredLifetimes(data, forecastRoute(FABLE, [fableLogin()]), MESSAGES, AT)).toEqual({});
	});

	it("the two new files hold no lifetime of their own: no number but 0, 1, 2, 10 and 1000", () => {
		for (const file of ["lifetimes.ts", "warm-guard.ts"]) {
			const code = readFileSync(new URL(`../extensions/${file}`, import.meta.url), "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/.*$/gm, "");
			const numbers = [...code.matchAll(/(?<![\w.])\d[\d_]*(?:\.\d+)?(?![\w])/g)].map((match) => match[0]);
			expect(
				numbers.filter((one) => !["0", "1", "2", "10", "1000"].includes(one)),
				file,
			).toEqual([]);
		}
	});
});

describe("10. a model on the Codex-format transport declares nothing (D1)", () => {
	it("whatever its entry publishes: openai-codex/gpt-6.1-sol says 1800 through this client", async () => {
		const data = published();
		const rows = [
			row({ kind: "oauth", priority: 0, seed: "codex", entry: "openai-codex/gpt-6.1-sol", provider: "codex" }),
		];
		// No option for Pi's long ask on that entry: the short tier only.
		expect(declaredLifetimes(data, forecastRoute("gpt-6.1-sol", rows), RESPONSES, AT)).toEqual({ short: 1800 });
		expect(declaredLifetimes(data, forecastRoute("gpt-6.1-sol", rows), CODEX, AT)).toEqual({});
		expect(tierValue(undefined, "short")).toBeUndefined();
		const loaded = await load([
			{
				id: "gpt-6.1-sol",
				owned_by: "openai",
				accounts: [
					{
						provider: "codex",
						kind: "oauth",
						priority: 0,
						account: marker("codex"),
						answered: [{ entry: "openai-codex/gpt-6.1-sol", on: "2026-12-01" }],
						expected: null,
						adds: {},
					},
				],
			},
		]);
		expect(loaded.models[0]?.api).toBeUndefined();
		expect(loaded.models[0]).not.toHaveProperty("promptCache");
	});
});

describe("11. a change of state: the login on usage credits, and back (section 4.10)", () => {
	it("a whole 5-minute write on a row that adds 1h: stop, the 5m value, the list read once; the current row decides after", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toEqual({ short: 300, long: 3600 });
		expect(pi.listReads()).toBe(1);
		// The list still says the hour: the current row (3600) is not what Pi timed this request on (300). Stop.
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.listReads()).toBe(1);
		expect(pi.decide()).toEqual(STOP);
		// The list now says it adds nothing there: the row and the report agree on 300.
		pi.listRead(OPUS, [login(5, "login", LOGIN_OPUS, {})]);
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.decide()).toBeUndefined();
		// Back within the plan: a whole 1-hour write contradicts the row, so stop, and the hour is declared.
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
	});
	it("with Pi's usage alone (no split), the write is not told and the row decides", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { five: 1000, raw: false });
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		expect(pi.listReads()).toBe(0);
		expect(pi.decide()).toBeUndefined();
	});
	it("an earlier answer's report counts for nothing once the list changed", async () => {
		const pi = piWith({ [OPUS]: [login(5, "login", LOGIN_OPUS, {})] });
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.declared()).toEqual({ short: 300, long: 3600 });
		pi.listRead(OPUS, [login(5)]);
		// The reloaded list adds the hour: the old 5-minute report no longer sets the short tier; the row does.
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
	});
});

describe("12. virtual models (section 4.11)", () => {
	it("1: a login tried first, a key as fallback: the login's value before any answer", () => {
		expect(piWith({ [OPUS]: [login(5), key(1)] }).declared()).toEqual({ short: 3600, long: 3600 });
	});

	it("2: two logins at one priority, one entry and adds: declared; stopped until two answers running from one", async () => {
		const pi = piWith({ [OPUS]: [login(5, "a"), login(5, "b")] });
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		pi.request();
		await pi.answer(marker("a"), { hour: 100 });
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(marker("a"), { hour: 100 });
		expect(pi.decide()).toBeUndefined();
		pi.request();
		await pi.answer(marker("b"), { hour: 100 });
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(marker("b"), { hour: 100 });
		expect(pi.decide()).toBeUndefined();
	});

	it("3: a login and a key at one priority: the smaller value", () => {
		expect(piWith({ [OPUS]: [login(5), key(5)] }).declared()).toEqual({ short: 300, long: 3600 });
	});

	it("4: expected null: nothing until an answer names its entry; then that entry on that row", async () => {
		const pi = piWith({ [OPUS]: [login(5, "pool", null)] });
		expect(pi.declared()).toBeUndefined();
		pi.request();
		await pi.answer(marker("pool"), { hour: 100, entry: LOGIN_OPUS });
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
	});

	it("5: a fallback's answer and the return each stop one wait, then declare right", async () => {
		const pi = piWith({ [OPUS]: [login(5), key(1)] });
		pi.request();
		await pi.answer(KEY, { five: 1000 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toEqual({ short: 300, long: 3600 });
		pi.request();
		await pi.answer(KEY, { five: 1000 });
		expect(pi.decide()).toBeUndefined();
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toBeUndefined();
	});

	it("an answer that names its account and no entry: nothing declared, and stop (the row's expected entry is not used)", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000, entry: false });
		expect(pi.declared()).toBeUndefined();
		expect(pi.decide()).toEqual(STOP);
	});

	it("an answer's row for the guard: unknown on adds null and on the Codex transport", () => {
		const data = published();
		const unknown = forecastRoute(OPUS, [login(5, "login", LOGIN_OPUS, null)]);
		expect(answerRow(data, unknown, MESSAGES, "short", AT)).toEqual({ asked: null, hour: null, five: null });
		expect(answerRow(data, route([login()]), CODEX, "short", AT)).toEqual({ asked: null, hour: null, five: null });
		expect(answerRow(data, route([login()]), MESSAGES, "short", AT)).toEqual({ asked: 3600, hour: 3600, five: 300 });
	});
});

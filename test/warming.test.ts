/**
 * The cache lifetime Pi schedules its refreshes on (lifetimes.ts) and the guard on its warmer (warm-guard.ts):
 * driven by providers.dev readings (`examples.json`), Protocol 3 receipts (`write_tokens` / `block_ttls`),
 * and Pi's own exported arithmetic.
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
	attachConfirmedAttempt,
	type ConfirmedAttempt,
	type SentAttemptHandle,
} from "../extensions/attempt-tracker.ts";
import { ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API, PROVIDER_ID } from "../extensions/config.ts";
import { type GatewayAccount, type ListedAccount, parseGatewayAccounts } from "../extensions/gateway.ts";
import {
	answeringAccounts,
	CLIENT_PATH,
	type DeclaredLifetimes,
	declaredLifetimes,
	forecastAccounts,
	tierValue,
} from "../extensions/lifetimes.ts";
import { type CodexClientModel, loadMappedModels, toPiModel } from "../extensions/model-map.ts";
import { registerNativeApiWrap } from "../extensions/native-api-wrap.ts";
import type { PiSwitches } from "../extensions/pi-switches.ts";
import { wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";
import type { AnsweredAttempt, ReadingsCatalog, Ref, Snapshot } from "../extensions/readings/index.ts";
import { attachModelBinding, getRuntime, type ModelBinding } from "../extensions/runtime.ts";
import {
	answerLifetime,
	answerRow,
	CacheLifetimes,
	type DeclaringModel,
	guard,
	keptCache,
	registerWarmGuard,
	writeReportFromAttempt,
} from "../extensions/warm-guard.ts";
import { catalogOf, exampleDataset, makeReading, readingOf } from "./providers-dev-fixture.ts";
import { answeredAttempt, marker, servedRow, sseAnsweredFrame } from "./provimux-fixture.ts";

const published = () => exampleDataset();
const publishedCatalog = () => catalogOf(published());
const LOGIN_FABLE = "claude-subscription/claude-fable-5-2" as Ref;
/** The examples, with the Fable login's 1h profile measured at `seconds` through this extension's gateway client. */
function withFableThrough(seconds: number) {
	const data = published();
	const rd = readingOf(data, LOGIN_FABLE) as { cache: { profiles: Record<string, Record<string, unknown>> } };
	rd.cache.profiles["1h"]!.through = { [CLIENT_PATH]: { rely_on_s: seconds } };
	return data;
}
const AT = "2026-12-06T06:00:00.000Z";

/** Pi's own adapters, as this extension registers a model on them (the compat Pi's catalog gives). */
const MESSAGES = { api: ANTHROPIC_MESSAGES_API, compat: {} };
const RESPONSES = { api: OPENAI_RESPONSES_API, compat: { supportsExplicitPromptCacheMode: true } };
/** The Codex-format transport: no `api` (D1). */
const CODEX = {};

const OPUS = "claude-opus-5-5";
const LOGIN_OPUS = "claude-subscription/claude-opus-5-5" as Ref;
const KEY_OPUS = "anthropic/claude-opus-5-5" as Ref;

/** A gateway row as Provimux Protocol 3 serves it, parsed by `parseGatewayAccounts`. */
function row(spec: {
	kind: "oauth" | "apikey";
	priority: number;
	seed: string;
	entry?: Ref | null;
	adds?: Record<string, string> | null;
	provider?: string;
	model?: string;
}): ListedAccount {
	const model = spec.model ?? OPUS;
	const [account] = parseGatewayAccounts(
		[
			servedRow(
				{
					provider: spec.provider ?? "claude",
					kind: spec.kind,
					priority: spec.priority,
					...(spec.kind === "apikey" ? { host: "api.anthropic.com" } : {}),
					account: marker(spec.seed),
					answered: spec.entry ? [spec.entry] : [],
					expected: spec.entry ?? null,
					adds: spec.adds === undefined ? {} : spec.adds,
				},
				spec.seed,
				model,
			),
		],
		model,
	);
	return account!;
}

const HOUR = { "cache.retention": "1h" };
const login = (
	priority = 5,
	seed = "login",
	entry: Ref | null = LOGIN_OPUS,
	adds: Record<string, string> | null = HOUR,
) => row({ kind: "oauth", priority, seed, entry, adds });
const key = (priority = 1, seed = "key", entry: Ref | null = KEY_OPUS) =>
	row({ kind: "apikey", priority, seed, entry, adds: {} });
const FABLE = "claude-fable-5-2";
const fableLogin = () =>
	row({ kind: "oauth", priority: 5, seed: "fable", entry: LOGIN_FABLE, adds: HOUR, model: FABLE });

describe("1. declaredLifetimes: providers.dev's lifetime where the gateway adds one (D2, S1), else nothing", () => {
	it("on the synthetic acme routes: only the account that adds 1h declares; adds: {} and adds: null declare nothing", () => {
		const cat = publishedCatalog();
		const adds1h = row({ kind: "oauth", priority: 5, seed: "a1", entry: "acme/acme-large", adds: HOUR });
		const addsNone = row({ kind: "oauth", priority: 5, seed: "a2", entry: "acme/acme-large", adds: {} });
		const addsUnknown = row({ kind: "oauth", priority: 5, seed: "a3", entry: "acme/acme-large", adds: null });
		expect(declaredLifetimes(cat, [adds1h], MESSAGES, AT)).toEqual({ short: 3600, long: 3600 });
		expect(declaredLifetimes(cat, [addsNone], MESSAGES, AT)).toEqual({});
		expect(declaredLifetimes(cat, [adds1h, addsNone], MESSAGES, AT)).toEqual({});
		expect(declaredLifetimes(cat, [addsUnknown], MESSAGES, AT)).toEqual({});
	});

	it("on the Claude entries as published: the rows of section 4.1", () => {
		const cat = publishedCatalog();
		expect(declaredLifetimes(cat, forecastAccounts([login()]), MESSAGES, AT)).toEqual({ short: 3600, long: 3600 });
		expect(declaredLifetimes(cat, forecastAccounts([login(5, "login", LOGIN_OPUS, {})]), MESSAGES, AT)).toEqual({});
		expect(declaredLifetimes(cat, forecastAccounts([key()]), MESSAGES, AT)).toEqual({});
		expect(declaredLifetimes(cat, forecastAccounts([login(5, "login", LOGIN_OPUS, null)]), MESSAGES, AT)).toEqual({});
		expect(declaredLifetimes(cat, forecastAccounts([login(5), key(1)]), MESSAGES, AT)).toEqual({
			short: 3600,
			long: 3600,
		});
		expect(declaredLifetimes(cat, forecastAccounts([login(5), key(5)]), MESSAGES, AT)).toEqual({});
		expect(declaredLifetimes(cat, forecastAccounts([login(5, "a"), login(5, "b")]), MESSAGES, AT)).toEqual({
			short: 3600,
			long: 3600,
		});
	});

	it("a Codex login through the gateway: nothing; an OpenAI key adds nothing: nothing (S1)", () => {
		const cat = publishedCatalog();
		const codex = forecastAccounts([
			row({
				kind: "oauth",
				priority: 0,
				seed: "codex",
				entry: "openai-codex/gpt-6.2-sol",
				provider: "codex",
				model: "gpt-6.2-sol",
			}),
		]);
		expect(declaredLifetimes(cat, codex, CODEX, AT)).toEqual({});
		expect(declaredLifetimes(cat, codex, RESPONSES, AT)).toEqual({});
		const openai = forecastAccounts([
			row({
				kind: "apikey",
				priority: 0,
				seed: "openai",
				entry: "openai/gpt-6.1-sol",
				provider: "codex",
				model: "gpt-6.1-sol",
			}),
		]);
		expect(declaredLifetimes(cat, openai, RESPONSES, AT)).toEqual({});
		expect(tierValue(OPENAI_RESPONSES_API, "long", { supportsExplicitPromptCacheMode: true })).toBe("30m");
		expect(tierValue(OPENAI_RESPONSES_API, "long", {})).toBe("24h");
		expect(tierValue(ANTHROPIC_MESSAGES_API, "long", {})).toBe("1h");
		expect(tierValue(ANTHROPIC_MESSAGES_API, "short", {})).toBeNull();
	});
});

describe("2. answeringAccounts: the answering account's row alone (D3)", () => {
	const rows = [login(5), key(1)];
	it("the marker's row, with what it adds; no marker, or one the list has no row for: null", () => {
		expect(answeringAccounts(rows, marker("key"))).toEqual([rows[1]]);
		expect(answeringAccounts(rows, undefined)).toBeNull();
		expect(answeringAccounts(rows, marker("someone else"))).toBeNull();
		expect(answeringAccounts(undefined, marker("key"))).toBeNull();
	});
	it("two rows with one marker: both, and nothing unless both add alike; an entry the answer named counts alone", () => {
		const twice = [login(5, "same"), login(1, "same", LOGIN_OPUS, {})];
		const both = answeringAccounts(twice, marker("same"))!;
		expect(both).toHaveLength(2);
		expect(declaredLifetimes(publishedCatalog(), both, MESSAGES, AT)).toEqual({});
		const named = answeringAccounts([login(5, "pool", null)], marker("pool"), LOGIN_OPUS)!;
		expect(named[0]?.forecast).toMatchObject({ answered: [LOGIN_OPUS], expected: null });
	});
});

const codexList = (ids: string[]) =>
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		if (url.includes("client_version")) return Response.json({ models: ids.map((slug) => ({ slug })) });
		throw new Error(`unexpected ${url}`);
	});

async function load(
	models: Array<{ id: string; owned_by: string; accounts: ListedAccount[] }>,
	cat: ReadingsCatalog = publishedCatalog(),
) {
	codexList(models.map((one) => one.id));
	try {
		return await loadMappedModels("http://127.0.0.1:18531", "sk-stand-in", false, undefined, undefined, "on", {
			readSources: async () => ({
				protocol: { supported: true, version: 3 },
				read: true,
				keeperPinFormats: ["messages"],
				owners: new Map(models.map((one) => [one.id, one.owned_by])),
				accounts: new Map(models.map((one) => [one.id, one.accounts])),
			}),
			catalog: async () => cat,
		});
	} finally {
		vi.restoreAllMocks();
	}
}

describe("3. the registered model carries promptCache", () => {
	const loginRow = login(5, "opus-login", LOGIN_OPUS, HOUR);
	const keyRow = key(1, "opus-key", KEY_OPUS);
	const devinUnnamed = row({ kind: "oauth", priority: 1, seed: "devin", provider: "devin", entry: null, adds: {} });

	it("loadMappedModels: the login tried first, so its hour; the key behind it is no part of the forecast", async () => {
		const loaded = await load([{ id: OPUS, owned_by: "anthropic", accounts: [loginRow, keyRow] }]);
		expect(loaded.models[0]).toMatchObject({
			id: OPUS,
			api: ANTHROPIC_MESSAGES_API,
			promptCache: { short: 3600, long: 3600 },
		});
		const keyOnly = await load([{ id: OPUS, owned_by: "anthropic", accounts: [keyRow] }]);
		expect(keyOnly.models[0]).not.toHaveProperty("promptCache");
	});

	it("a lower-priority unnamed Devin fallback leaves primary promptCache intact, a tied one fails closed, and a renamed alias resolves its primary upstream", async () => {
		const withFallback = await load([{ id: OPUS, owned_by: "anthropic", accounts: [loginRow, devinUnnamed] }]);
		expect(withFallback.models[0]).toMatchObject({
			id: OPUS,
			api: ANTHROPIC_MESSAGES_API,
			promptCache: { short: 3600, long: 3600 },
		});
		expect(withFallback.models[0]?.route).toHaveLength(2);
		const devinTied = row({ kind: "oauth", priority: 5, seed: "devin", provider: "devin", entry: null, adds: {} });
		const tied = await load([{ id: OPUS, owned_by: "anthropic", accounts: [loginRow, devinTied] }]);
		expect(tied.models[0]?.api).toBeUndefined();
		expect(tied.models[0]).not.toHaveProperty("promptCache");
		expect(
			(await load([{ id: "opus", owned_by: "anthropic", accounts: [loginRow, keyRow] }])).models[0],
		).toMatchObject({
			id: "opus",
			api: ANTHROPIC_MESSAGES_API,
			promptCache: { short: 3600, long: 3600 },
		});
	});

	it("no accounts: nothing; toPiModel sets only what it is given, on Pi's adapters", async () => {
		expect((await load([{ id: OPUS, owned_by: "anthropic", accounts: [] }])).models[0]).not.toHaveProperty(
			"promptCache",
		);
		const plain: CodexClientModel = { slug: OPUS };
		const claudeFormat: PiSwitches = { api: ANTHROPIC_MESSAGES_API, reasoning: false, compat: {} };
		expect(toPiModel(plain, undefined, undefined, claudeFormat, undefined, { short: 3600 })?.promptCache).toEqual({
			short: 3600,
		});
		expect(toPiModel(plain, undefined, undefined, claudeFormat, undefined, {})).not.toHaveProperty("promptCache");
		expect(toPiModel(plain, undefined, undefined, undefined, undefined, { short: 3600 })).not.toHaveProperty(
			"promptCache",
		);
	});
});

function refreshesInTheHour(model: Model<Api>): number {
	const ttlMs = getPromptCacheTtlMs(model, undefined);
	if (ttlMs === undefined) return 0;
	const delayMs = getCacheWarmingDelayMs(ttlMs);
	if (delayMs === undefined) return 0;
	let refreshes = 0;
	for (let next = delayMs; next <= CACHE_WARMING_MAX_AGE_MS; next += delayMs) refreshes++;
	return refreshes;
}

describe("4. Pi's own arithmetic on the declared value", () => {
	it("{ short: 3600 }: a refresh at 3,240,000 ms, one in the hour; { short: 300 }: 13", async () => {
		const env = process.env.PI_CACHE_RETENTION;
		delete process.env.PI_CACHE_RETENTION;
		try {
			const loaded = await load([{ id: OPUS, owned_by: "anthropic", accounts: [login()] }]);
			const declared = { ...loaded.models[0]!, provider: "provimux", baseUrl: "" } as unknown as Model<Api>;
			expect(declared.promptCache).toEqual({ short: 3600, long: 3600 });
			expect(getPromptCacheTtlMs(declared, undefined)).toBe(3_600_000);
			expect(getCacheWarmingDelayMs(3_600_000)).toBe(3_240_000);
			expect(refreshesInTheHour(declared)).toBe(1);
			expect(refreshesInTheHour({ ...declared, promptCache: { short: 300, long: 3600 } })).toBe(13);
			expect(refreshesInTheHour({ ...declared, promptCache: undefined })).toBe(0);
		} finally {
			if (env === undefined) delete process.env.PI_CACHE_RETENTION;
			else process.env.PI_CACHE_RETENTION = env;
		}
	});

	it("one refresh per run for every Claude subscription lifetime the gateway adds (3300 measured through it, 3600)", () => {
		const data = withFableThrough(3300);
		const cat = catalogOf(data);
		const seen = new Set<number>();
		for (const rd of data.providers.get("claude-subscription")!.readings) {
			const options = rd.cache?.retention?.options ?? [];
			if (!options.some((option) => option.profile === "1h")) continue;
			const ref = `claude-subscription/${rd.model}` as Ref;
			const declared = declaredLifetimes(
				cat,
				forecastAccounts([row({ kind: "oauth", priority: 5, seed: ref, entry: ref, adds: HOUR, model: rd.model })]),
				MESSAGES,
				AT,
			);
			for (const seconds of [declared.short, declared.long]) {
				if (seconds === undefined) continue;
				seen.add(seconds);
				const model = { promptCache: { short: seconds, long: seconds } } as unknown as Model<Api>;
				expect(refreshesInTheHour(model), `${ref} ${seconds}`).toBe(1);
			}
		}
		expect([...seen].sort()).toEqual([3300, 3600]);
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
	it("writeReportFromAttempt: the hour only from the wire's split; write_tokens toward 5 minutes or a split; block_ttls never", () => {
		const hourTokens = answeredAttempt({ write_tokens: { "5m": 0, "1h": 10 } });
		expect(writeReportFromAttempt(hourTokens, { cacheWrite: 10, cacheWrite1h: 10 })).toBe("hour");
		expect(writeReportFromAttempt(hourTokens, { cacheWrite: 10, cacheWrite1h: 0 })).toBe("not told");
		expect(writeReportFromAttempt(hourTokens, { cacheWrite: 10 })).toBe("not told");
		expect(writeReportFromAttempt(answeredAttempt({ write_tokens: { "5m": 10, "1h": 0 } }), { cacheWrite: 10 })).toBe(
			"five",
		);
		expect(writeReportFromAttempt(answeredAttempt({ write_tokens: { "5m": 4, "1h": 6 } }), { cacheWrite: 10 })).toBe(
			"split",
		);
		for (const block_ttls of [["1h"], ["5m"], ["5m", "1h"]] as const) {
			const asked = answeredAttempt({ block_ttls });
			expect(writeReportFromAttempt(asked, { cacheWrite: 10, cacheWrite1h: 0 }), block_ttls.join()).toBe("not told");
		}
		const unsplit = answeredAttempt({ write_tokens: null, block_ttls: null });
		expect(writeReportFromAttempt(unsplit, { cacheWrite: 10, cacheWrite1h: 0 })).toBe("not told");
		expect(writeReportFromAttempt(unsplit, { cacheWrite: 10, cacheWrite1h: 10 })).toBe("hour");
		expect(writeReportFromAttempt(unsplit, { cacheWrite: 10, cacheWrite1h: 4 })).toBe("split");
		expect(writeReportFromAttempt(unsplit, { cacheWrite: 0 })).toBe("nothing");
		const r = { asked: 3600, hour: 3600, five: 300 };
		expect(answerLifetime("hour", r)).toBe(3600);
		expect(answerLifetime("five", r)).toBe(300);
		expect(answerLifetime("split", r)).toBeNull();
		expect(answerLifetime("not told", r)).toBe(3600);
		expect(answerLifetime("nothing", r)).toBe(3600);
	});
});

// --- Pi's events and Protocol-3 wrapped requests --------------------------------------------------------------------

type Handler = (event: any, ctx: any) => any;
let harnesses = 0;
let seq = 0;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

interface Plan {
	account?: string;
	entry?: Ref | false;
	five?: number;
	hour?: number;
	read?: number;
	/** false = the wire gives no split (`cacheWrite1h: 0`) and the receipt no write_tokens. */
	raw?: boolean;
	/** The receipt's own write_tokens / block_ttls, where the gateway fills in what the wire does not say. */
	receipt?: Partial<Pick<AnsweredAttempt, "write_tokens" | "block_ttls">>;
	fail?: boolean;
}

function piWith(rowsOf: Record<string, GatewayAccount[]>, options: { catalog?: ReadingsCatalog } = {}) {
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
	const cat = options.catalog ?? publishedCatalog();
	const lifetimes = new CacheLifetimes({ rows: (id) => rows.get(id), catalog: () => cat, now: () => Date.parse(AT) });
	const loaded: DeclaringModel[] = Object.keys(rowsOf).map((id) => {
		const declared = declaredLifetimes(cat, forecastAccounts(rows.get(id)), MESSAGES, AT);
		return { id, ...MESSAGES, ...(Object.keys(declared).length > 0 ? { promptCache: declared } : {}) };
	});
	let registered = new Map(lifetimes.declare(loaded).map((model) => [model.id, model]));
	const registrations: Array<DeclaredLifetimes | undefined> = [];
	let listReads = 0;
	const dispatchListeners = new Set<(handle: SentAttemptHandle) => void>();
	registerWarmGuard(pi, {
		providerId,
		lifetimes,
		registered: (id) => registered.get(id),
		subscribeDispatches: (listener) => {
			dispatchListeners.add(listener);
			return () => dispatchListeners.delete(listener);
		},
		declareAgain: () => {
			registered = new Map(lifetimes.declare(loaded).map((model) => [model.id, model]));
			registrations.push(registered.get(OPUS)?.promptCache);
		},
		readList: () => {
			listReads++;
		},
	});
	let plan: Plan = {};
	const entryOf = (id: string, account: string | undefined) =>
		(rows.get(id) ?? []).find((r) => r.forecast?.account === account)?.forecast?.expected ?? undefined;
	const implementation = {
		stream: () => {
			throw new Error("not used");
		},
		streamSimple: (model: { id: string; provider: string }, _context: unknown, given: any) => {
			const current = { ...plan };
			const five = current.five ?? 0;
			const hour = current.hour ?? 0;
			const mockFetch = given?.fetch as typeof fetch | undefined;
			const runPromise = (async () => {
				if (mockFetch && current.account) {
					const res = await mockFetch("http://fixture.invalid/v1/messages", { method: "POST" });
					await res.text();
				}
				if (!current.fail) given?.onProviderStreamEvent?.({ type: "message_stop" }, model);
				return {
					role: "assistant",
					provider: model.provider,
					model: model.id,
					stopReason: current.fail ? "error" : "stop",
					usage: {
						input: 10,
						output: 1,
						cacheRead: current.read ?? 0,
						cacheWrite: five + hour,
						cacheWrite1h: current.raw === false ? 0 : hour,
					},
				};
			})();
			return { result: () => runPromise };
		},
	};
	const api = `stand-in-${providerId}`;
	const binding: ModelBinding = {
		agentDir: `/tmp/warm-${providerId}`,
		instanceId: `inst-${providerId}`,
		providerId,
		getConnection: () => undefined,
		protocol3Enabled: () => true,
		isKeeperFetch: () => undefined,
		keeperMessagesUrl: () => undefined,
		transport: {
			providerId,
			isProtocol3: () => true,
			onDispatch: (h) => {
				for (const l of dispatchListeners) l(h);
			},
		},
	};
	registerNativeApiWrap({
		api,
		getApiProvider: () => implementation,
		instanceId: binding.instanceId,
		agentDir: binding.agentDir,
		binding,
		wrapStream: (orig, b) => wrapStreamWithProtocol3(orig, b.transport),
	});
	const sessionId = `session-${providerId}`;
	emit("session_start", { type: "session_start" }, { sessionManager: { getSessionId: () => sessionId } });
	const piModel = (id = OPUS, promptCache?: DeclaredLifetimes) =>
		attachModelBinding(
			{
				...registered.get(id),
				provider: providerId,
				...(promptCache ? { promptCache } : {}),
			},
			binding,
		) as unknown as Model<Api>;
	const makeMockFetch = (modelId: string, current: Plan): typeof fetch =>
		(async () => {
			const five = current.five ?? 0;
			const hour = current.hour ?? 0;
			const entry = current.entry === false ? null : (current.entry ?? entryOf(modelId, current.account) ?? null);
			const reqId = `warm-req-${++seq}`;
			const receipt = answeredAttempt({
				request_id: reqId,
				account: current.account!,
				entry,
				api: "messages",
				block_ttls: null,
				write_tokens: current.raw === false ? null : { "5m": five, "1h": hour },
				...current.receipt,
			});
			const sseBody = `${sseAnsweredFrame(receipt)}event: message_stop\ndata: {"type":"message_stop"}\n\n`;
			return new Response(sseBody, {
				status: 200,
				headers: { "content-type": "text/event-stream", "X-Provimux-Request-Id": reqId },
			});
		}) as unknown as typeof fetch;
	const send = async (model: Model<Api>, given: Record<string, unknown>) => {
		const current = { ...plan };
		const stream = (implementation.streamSimple as any)(
			model,
			{},
			{ ...given, fetch: makeMockFetch(model.id, current) },
		);
		const message = await stream.result();
		await tick();
		return message;
	};
	const callbacks = { onResponse: () => {}, onProviderStreamEvent: () => {}, sessionId };
	let out: Model<Api> | undefined;
	return {
		providerId,
		rows,
		registrations,
		listReads: () => listReads,
		declared: (id = OPUS) => registered.get(id)?.promptCache,
		request: (id = OPUS, onTop?: DeclaredLifetimes) => {
			emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 }, { model: piModel(id, onTop) });
			out = piModel(id, onTop);
		},
		answer: async (account: string | undefined, write: Plan = {}) => {
			plan = { account, ...write };
			const message = await send(out ?? piModel(), callbacks);
			emit("message_end", { type: "message_end", message });
		},
		refresh: async (account: string | undefined, write: Plan = {}) => {
			plan = { account, ...write };
			await send(out ?? piModel(), { ...callbacks, maxTokens: 1, disableContinuation: true });
			await tick();
		},
		decide: (id = OPUS) =>
			emit(
				"cache_warming_decision",
				{ type: "cache_warming_decision", warmCost: 0.05, missCost: 2, continuationProbability: 1, action: "warm" },
				{ model: piModel(id) },
			),
		shutdown: () => emit("session_shutdown", { type: "session_shutdown" }),
		newSession: () =>
			emit("session_start", { type: "session_start" }, { sessionManager: { getSessionId: () => sessionId } }),
		listRead: (id: string, next: GatewayAccount[]) => {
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

describe("6. the settlement: the answering account's row, registered again where it differs", () => {
	it("a login and a key tied at one priority: nothing until the login answers, then the hour; a key's answer: nothing", async () => {
		const pi = piWith({ [OPUS]: [login(5), key(5)] });
		expect(pi.declared()).toBeUndefined();
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.registrations).toEqual([{ short: 3600, long: 3600 }]);
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.registrations).toHaveLength(1);
		expect(pi.decide()).toBeUndefined();
		pi.request();
		await pi.answer(KEY, { five: 1000 });
		expect(pi.registrations.at(-1)).toBeUndefined();
		expect(pi.decide()).toEqual(STOP);
		pi.request();
		await pi.answer(undefined, { five: 1000 });
		expect(pi.registrations).toHaveLength(2);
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

describe("7. after a refresh: it proves it kept the cache, or the run ends and its account is marked (S3)", () => {
	async function afterOneRefresh(refresh: { account?: string; plan: Plan }) {
		const pi = piWith({ [OPUS]: [login(5), key(1)] });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toBeUndefined();
		await pi.refresh(refresh.account, refresh.plan);
		return pi;
	}
	it("a refresh by the run's account, naming its entry, reading 9/10 or more of its prompt: the run goes on", async () => {
		const pi = await afterOneRefresh({ account: LOGIN, plan: { read: 277_262 } });
		expect(pi.decide()).toBeUndefined();
	});
	for (const [name, refresh] of [
		["answered by another account", { account: KEY, plan: { read: 277_262 } }],
		["naming no entry", { account: LOGIN, plan: { read: 277_262, entry: false } }],
		["naming another entry", { account: LOGIN, plan: { read: 277_262, entry: KEY_OPUS } }],
		["failed", { account: LOGIN, plan: { read: 277_262, fail: true } }],
		["reading nothing from the cache", { account: LOGIN, plan: {} }],
		["writing a tenth and reading nothing", { account: LOGIN, plan: { hour: 27_500 } }],
		["writing its whole prompt again", { account: LOGIN, plan: { hour: 277_262 } }],
	] as const)
		it(`a refresh ${name}: the run ends, and the account is marked until it reports a whole 1-hour write`, async () => {
			const pi = await afterOneRefresh(refresh as { account?: string; plan: Plan });
			expect(pi.decide()).toEqual(STOP);
			expect(pi.declared()).toBeUndefined();
			pi.request();
			await pi.answer(LOGIN, { five: 1000, raw: false });
			expect(pi.declared()).toBeUndefined();
			expect(pi.decide()).toEqual(STOP);
			pi.request();
			await pi.answer(LOGIN, { hour: 1000 });
			expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
			pi.request();
			await pi.answer(LOGIN, { hour: 10 });
			expect(pi.decide()).toBeUndefined();
		});
	it("nine tenths read is the line", () => {
		expect(keptCache({ input: 0, cacheRead: 900, cacheWrite: 100 })).toBe(true);
		expect(keptCache({ input: 1, cacheRead: 899, cacheWrite: 100 })).toBe(false);
		expect(keptCache({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBe(false);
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
	it("the 1h option through agent+cliproxyapi says 3300: 3300 declared, and an answer that wrote the hour is not stopped", async () => {
		const cat = catalogOf(withFableThrough(3300));
		expect(declaredLifetimes(cat, forecastAccounts([fableLogin()]), MESSAGES, AT)).toEqual({
			short: 3300,
			long: 3300,
		});
		const pi = piWith({ [FABLE]: [fableLogin()] }, { catalog: cat });
		expect(pi.declared(FABLE)).toEqual({ short: 3300, long: 3300 });
		pi.request(FABLE);
		await pi.answer(marker("fable"), { hour: 1000 });
		expect(pi.decide(FABLE)).toBeUndefined();
	});

	it("without through['agent+cliproxyapi']: falls back to rely_on_s (3600); without 1h profile: nothing", () => {
		const data = published();
		const rd = readingOf(data, LOGIN_FABLE) as { cache: { profiles: Record<string, unknown> } };
		expect(declaredLifetimes(catalogOf(data), forecastAccounts([fableLogin()]), MESSAGES, AT)).toEqual({
			short: 3600,
			long: 3600,
		});
		delete rd.cache.profiles["1h"];
		expect(declaredLifetimes(catalogOf(data), forecastAccounts([fableLogin()]), MESSAGES, AT)).toEqual({});
	});

	it("the two new files hold no lifetime of their own: no number but 0, 1, 2, 9, 10 and 1000", () => {
		for (const file of ["lifetimes.ts", "warm-guard.ts"]) {
			const code = readFileSync(new URL(`../extensions/${file}`, import.meta.url), "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/.*$/gm, "");
			const numbers = [...code.matchAll(/(?<![\w.])\d[\d_]*(?:\.\d+)?(?![\w])/g)].map((match) => match[0]);
			expect(
				numbers.filter((one) => !["0", "1", "2", "9", "10", "1000"].includes(one)),
				file,
			).toEqual([]);
		}
	});
});

describe("10. a model on the Codex-format transport declares nothing (D1)", () => {
	it("whatever its entry publishes: openai-codex/gpt-6.1-sol says 1800 through this client", async () => {
		const cat = publishedCatalog();
		const rows = [
			row({
				kind: "oauth",
				priority: 0,
				seed: "codex",
				entry: "openai-codex/gpt-6.1-sol",
				provider: "codex",
				model: "gpt-6.1-sol",
			}),
		];
		expect(declaredLifetimes(cat, forecastAccounts(rows), CODEX, AT)).toEqual({});
		expect(tierValue(undefined, "short")).toBeUndefined();
		const loaded = await load([{ id: "gpt-6.1-sol", owned_by: "openai", accounts: rows }], cat);
		expect(loaded.models[0]?.api).toBeUndefined();
		expect(loaded.models[0]).not.toHaveProperty("promptCache");
	});
});

describe("11. a change of state: the login on usage credits, and back (section 4.10)", () => {
	it("a whole 5-minute write on a row that adds 1h: stop, nothing declared, the list read once; back: the hour", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toBeUndefined();
		expect(pi.listReads()).toBe(1);
		pi.listRead(OPUS, [login(5, "login", LOGIN_OPUS, {})]);
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.declared()).toBeUndefined();
		expect(pi.decide()).toEqual(STOP);
		pi.listRead(OPUS, [login(5)]);
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		pi.request();
		await pi.answer(LOGIN, { hour: 1000 });
		expect(pi.decide()).toBeUndefined();
	});
	it("with Pi's usage alone (no split), the write is not told: the row stays declared, and Pi is stopped", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { five: 1000, raw: false });
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
		expect(pi.listReads()).toBe(0);
		expect(pi.decide()).toEqual(STOP);
	});
	it("an earlier answer's report counts for nothing once the list changed", async () => {
		const pi = piWith({ [OPUS]: [login(5)] });
		pi.request();
		await pi.answer(LOGIN, { five: 1000 });
		expect(pi.declared()).toBeUndefined();
		pi.listRead(OPUS, [login(5)]);
		expect(pi.declared()).toBeUndefined();
		pi.listRead(OPUS, [login(6)]);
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

	it("3: a login and a key at one priority: nothing before an answer", () => {
		expect(piWith({ [OPUS]: [login(5), key(5)] }).declared()).toBeUndefined();
	});

	it("4: expected null: nothing until an answer names its entry; then that entry on that row", async () => {
		const pi = piWith({ [OPUS]: [login(5, "pool", null)] });
		expect(pi.declared()).toBeUndefined();
		pi.request();
		await pi.answer(marker("pool"), { hour: 100, entry: LOGIN_OPUS });
		expect(pi.declared()).toEqual({ short: 3600, long: 3600 });
	});

	it("5: a fallback key's answer: nothing declared and no refresh; the login's return: the hour again", async () => {
		const pi = piWith({ [OPUS]: [login(5), key(1)] });
		pi.request();
		await pi.answer(KEY, { five: 1000 });
		expect(pi.decide()).toEqual(STOP);
		expect(pi.declared()).toBeUndefined();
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
		const cat = publishedCatalog();
		const unknown = forecastAccounts([login(5, "login", LOGIN_OPUS, null)]);
		expect(answerRow(cat, unknown, MESSAGES, "short", AT)).toEqual({ asked: null, hour: null, five: null });
		expect(answerRow(cat, forecastAccounts([login()]), CODEX, "short", AT)).toEqual({
			asked: null,
			hour: null,
			five: null,
		});
		expect(answerRow(cat, forecastAccounts([login()]), MESSAGES, "short", AT)).toEqual({
			asked: 3600,
			hour: 3600,
			five: 300,
		});
	});
});

describe("13. with the Keeper active, Pi's own warming of a proven run", () => {
	const ACCT_PRIMARY = "a.aaaaaaaaaaaaaaaaaaaa";

	it("setKeeperActive(true) does not block proven safe built-in warming, while unsafe runs still stop", () => {
		const ref = "openai/gpt-5" as Ref;
		const reading = makeReading(ref);
		const snap: Snapshot = {
			contract_version: 3,
			dataset_version: "2026-12-01",
			generated_at: "2026-12-01T00:00:00Z",
		};
		const catalog = {
			snapshot: snap,
			latest: true,
			lookup: (r: string) => (r === ref ? reading : undefined),
			hasProvider: (p: string) => p === "openai",
			isListedProvider: (p: string) => p === "openai",
		};
		const row: GatewayAccount = {
			provider: "openai",
			kind: "apikey",
			priority: 10,
			host: null,
			forecast: {
				gateway_protocol: 3,
				account: ACCT_PRIMARY,
				model: "gpt-5",
				answered: [ref],
				expected: ref,
				adds: {},
				billing_mode: null,
			},
		};
		const lifetimes = new CacheLifetimes({
			rows: (id) => (id === "gpt-5" ? [row] : undefined),
			catalog: () => catalog as never,
			now: () => Date.parse("2026-12-02T00:00:00Z"),
		});
		const model = { provider: PROVIDER_ID, id: "gpt-5", api: "openai-responses", promptCache: { short: 300 } };
		const handle: SentAttemptHandle = {
			provider: PROVIDER_ID,
			model,
			options: { cacheRetention: "short", sessionId: "s-1" },
			operation: "ordinary",
			done: Promise.resolve(null),
		};
		lifetimes.turnStarted();
		lifetimes.observed(handle);
		const attempt: ConfirmedAttempt = {
			version: 3,
			providerId: PROVIDER_ID,
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-02T00:00:00Z",
			completedAt: "2026-12-02T00:00:01Z",
			receipt: {
				gateway_protocol: 3,
				request_id: "r-1",
				attempt_id: "a-1",
				account: ACCT_PRIMARY,
				entry: ref,
				api: "responses",
				billing_mode: null,
				block_ttls: null,
				write_tokens: null,
			},
			auth: { kind: "apikey", provider: "openai" },
			sentBody: {},
			sentServiceTier: null,
			usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 500 },
			stopReason: "stop",
		};
		const msg: Record<string, unknown> = {
			role: "assistant",
			provider: PROVIDER_ID,
			model: "gpt-5",
			stopReason: "stop",
			usage: attempt.usage,
			[getRuntime().sentAttemptKey]: handle,
		};
		attachConfirmedAttempt(msg, attempt);
		lifetimes.settle(msg, PROVIDER_ID);

		lifetimes.setKeeperActive(true);
		expect(lifetimes.decide("gpt-5", "warm")).toBeUndefined();
		// Unsettled / unknown model is still stopped by safety guard.
		expect(lifetimes.decide("other-model", "warm")).toBe("stop");
	});
});

describe("14. a Messages route past the 5-minute cache: only a 1-hour write the wire confirms proves it", () => {
	const FABLE_LOGIN = marker("fable");
	const through1800 = () => catalogOf(withFableThrough(1800));
	const onFable = () => piWith({ [FABLE]: [fableLogin()] }, { catalog: through1800() });
	const PROMPT = 120_000;

	it("the route: Pi schedules on 1800 s, past the 5-minute cache's 300 s", () => {
		const row = answerRow(through1800(), forecastAccounts([fableLogin()]), MESSAGES, "short", AT);
		expect(row).toEqual({ asked: 1800, hour: 1800, five: 300 });
		expect(onFable().declared(FABLE)).toEqual({ short: 1800, long: 1800 });
	});

	for (const [name, receipt] of [
		["write_tokens filled in with the hour", { write_tokens: { "5m": 0, "1h": PROMPT } }],
		["block_ttls asking the hour and no write_tokens", { block_ttls: ["1h"], write_tokens: null }],
	] as const)
		it(`${name}, the wire's split saying none: not told, and stop`, async () => {
			const usage = { cacheWrite: PROMPT, cacheWrite1h: 0 };
			expect(writeReportFromAttempt(answeredAttempt(receipt), usage)).toBe("not told");
			const pi = onFable();
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { hour: PROMPT, raw: false, receipt });
			expect(pi.declared(FABLE)).toEqual({ short: 1800, long: 1800 });
			expect(pi.decide(FABLE)).toEqual(STOP);
		});

	it("a first answer that only reads: stop; a read after a confirmed 1-hour write: Pi warms; a new session: stop", async () => {
		const pi = onFable();
		pi.request(FABLE);
		await pi.answer(FABLE_LOGIN, { read: PROMPT });
		expect(pi.decide(FABLE)).toEqual(STOP);
		pi.request(FABLE);
		await pi.answer(FABLE_LOGIN, { hour: PROMPT });
		expect(pi.decide(FABLE)).toBeUndefined();
		pi.request(FABLE);
		await pi.answer(FABLE_LOGIN, { read: PROMPT });
		expect(pi.decide(FABLE)).toBeUndefined();
		pi.newSession();
		pi.request(FABLE);
		await pi.answer(FABLE_LOGIN, { read: PROMPT });
		expect(pi.decide(FABLE)).toEqual(STOP);
	});

	for (const [name, write] of [
		["not told", { hour: PROMPT, raw: false }],
		["a 5-minute write", { five: PROMPT }],
		["a split in the receipt", { five: PROMPT / 2, hour: PROMPT / 2 }],
		["a split on the wire alone", { five: PROMPT / 2, hour: PROMPT / 2, receipt: { write_tokens: null } }],
	] as const)
		it(`${name} after a confirmed 1-hour write: stop, and the reads after it stop until the hour is confirmed again`, async () => {
			const pi = onFable();
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { hour: PROMPT });
			expect(pi.decide(FABLE)).toBeUndefined();
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, write as Plan);
			expect(pi.decide(FABLE)).toEqual(STOP);
			for (let read = 0; read < 2; read++) {
				// The second read is sent on the declaration a read restores: only the cleared mark stops it.
				pi.request(FABLE);
				await pi.answer(FABLE_LOGIN, { read: PROMPT });
				expect(pi.declared(FABLE)).toEqual({ short: 1800, long: 1800 });
				expect(pi.decide(FABLE)).toEqual(STOP);
			}
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { hour: PROMPT });
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { read: PROMPT });
			expect(pi.decide(FABLE)).toBeUndefined();
		});

	for (const [name, failed] of [
		["an unconfirmed write", { hour: PROMPT, raw: false, fail: true }],
		["no write in its usage", { fail: true }],
	] as const)
		it(`a failed answer with ${name} after a confirmed 1-hour write: the read after it stops until the hour is confirmed again`, async () => {
			const pi = onFable();
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { hour: PROMPT });
			expect(pi.decide(FABLE)).toBeUndefined();
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, failed as Plan);
			expect(pi.decide(FABLE)).toEqual(STOP);
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { read: PROMPT });
			expect(pi.declared(FABLE)).toEqual({ short: 1800, long: 1800 });
			expect(pi.decide(FABLE)).toEqual(STOP);
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { hour: PROMPT });
			pi.request(FABLE);
			await pi.answer(FABLE_LOGIN, { read: PROMPT });
			expect(pi.decide(FABLE)).toBeUndefined();
		});

	describe("where providers.dev gives no 5-minute lifetime, the route counts as past it", () => {
		const fiveUnknown = () => {
			const data = withFableThrough(1800);
			const reading = readingOf(data, LOGIN_FABLE) as {
				cache: { profiles: Record<string, Record<string, unknown>> };
			};
			delete reading.cache.profiles["5m"]!.rely_on_s;
			return catalogOf(data);
		};

		it("the route: Pi schedules on 1800 s, and the 5-minute cache's lifetime is unknown", () => {
			const row = answerRow(fiveUnknown(), forecastAccounts([fableLogin()]), MESSAGES, "short", AT);
			expect(row).toEqual({ asked: 1800, hour: 1800, five: null });
		});

		for (const [name, write, decision] of [
			["a first answer that only reads: stop", { read: PROMPT }, STOP],
			["an answer not told: stop", { hour: PROMPT, raw: false }, STOP],
			["a confirmed 1-hour write: Pi warms", { hour: PROMPT }, undefined],
		] as const)
			it(name, async () => {
				const pi = piWith({ [FABLE]: [fableLogin()] }, { catalog: fiveUnknown() });
				expect(pi.declared(FABLE)).toEqual({ short: 1800, long: 1800 });
				pi.request(FABLE);
				await pi.answer(FABLE_LOGIN, write as Plan);
				expect(pi.decide(FABLE)).toEqual(decision);
			});
	});

	it("a route the gateway adds 5 minutes to: Pi schedules on the 5-minute cache, and a write not told or a read is warmed", async () => {
		const addsFive = login(5, "login", LOGIN_OPUS, { "cache.retention": "5m" });
		const pi = piWith({ [OPUS]: [addsFive] });
		const row = answerRow(publishedCatalog(), forecastAccounts([addsFive]), MESSAGES, "short", AT);
		expect(row.asked).toBe(row.five);
		expect(pi.declared()?.short).toBe(row.five);
		pi.request();
		await pi.answer(LOGIN, { five: PROMPT, raw: false });
		expect(pi.decide()).toBeUndefined();
		pi.request();
		await pi.answer(LOGIN, { read: PROMPT });
		expect(pi.decide()).toBeUndefined();
	});
});

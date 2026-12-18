// An account's `adds` in Provimux Protocol 3: `{}` adds nothing, an object is what it adds, `null` is unknown (a
// payload rule on the gateway can reach the request's cache fields). With null, non-Claude cache lifetime and write
// price are unknown; for Claude, explicit request TTLs still take precedence over unknown `adds` per forecastClaudeBlock.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachConfirmedAttempt, type ConfirmedAttempt } from "../extensions/attempt-tracker.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import {
	fetchGatewaySources as fetchModelSources,
	type GatewayAccount,
	GatewayState,
	type ListedAccount,
	parseGatewayAccounts,
} from "../extensions/gateway.ts";
import { CLIENT_PATH } from "../extensions/lifetimes.ts";
import {
	type AccountForecast,
	combineRoute,
	createReadingsCatalog,
	evaluateReading,
	forecastClaudeBlock,
	ReadingsClient,
	type Ref,
} from "../extensions/readings/index.ts";
import { answeringAdds, registerAnswerSettlement, settleConfirmedAttempt } from "../extensions/settle.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { catalogOf, exampleDataset } from "./providers-dev-fixture.ts";
import { answeredAttempt, marker, provimuxList } from "./provimux-fixture.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

const ENTRY = "acme/acme-large" as Ref;
const at = "2027-01-10T06:00:00.000Z";
const CATALOG = catalogOf(exampleDataset());

const LIST = provimuxList([
	{
		id: "large",
		accounts: [
			{ answered: [ENTRY], adds: {} },
			{ answered: [ENTRY], adds: { "cache.retention": "1h" } },
			{ answered: [ENTRY], adds: null },
		],
	},
]);

function makeForecast(seed: string, adds: Record<string, string> | null, answered: Ref[] = [ENTRY]): AccountForecast {
	return {
		gateway_protocol: 3,
		account: marker(seed),
		model: "large",
		answered,
		expected: null,
		adds,
		billing_mode: null,
	};
}

function makeAccount(
	seed: string,
	adds: Record<string, string> | null,
	kind: "oauth" | "apikey" = "oauth",
): ListedAccount {
	return {
		provider: "acme",
		kind,
		priority: 0,
		host: null,
		forecast: makeForecast(seed, adds),
		keeperPin: [],
	};
}

describe("read from the gateway's Protocol-3 list", () => {
	it("the wire carries {} / object / null inside forecast.adds", () => {
		expect(LIST.data[0]!.accounts.map((row) => (row as { forecast: { adds: unknown } }).forecast.adds)).toEqual([
			{},
			{ "cache.retention": "1h" },
			null,
		]);
	});

	it("preserves {}, object, and null through fetchModelSources and parseGatewayAccounts", async () => {
		vi.stubGlobal("fetch", async () => Response.json(LIST));
		const [nothing, hour, unknown] = (await fetchModelSources("http://gw/v1/models", "k")).accounts.get("large")!;
		expect(nothing!.forecast?.adds).toEqual({});
		expect(hour!.forecast?.adds).toEqual({ "cache.retention": "1h" });
		expect(unknown!.forecast?.adds).toBeNull();
	});

	it("invalid forecast or forecast: null preserves the candidate row with forecast: null (never drops a route)", () => {
		const [nullFc, badAdds] = parseGatewayAccounts(
			[
				{ provider: "codex", kind: "oauth", priority: 0, host: null, forecast: null },
				{
					provider: "codex",
					kind: "oauth",
					priority: 0,
					host: null,
					forecast: {
						gateway_protocol: 3,
						account: marker("bad"),
						model: "large",
						answered: [],
						expected: null,
						adds: "1h",
						billing_mode: null,
					},
				},
			],
			"large",
		);
		expect(nullFc?.forecast).toBeNull();
		expect(badAdds?.forecast).toBeNull();
	});
});

describe("bridge v3 ModelRouteView account forecasts", () => {
	const accounts = parseGatewayAccounts(LIST.data[0]!.accounts, "large");

	it("preserves {}, the object, and null adds alongside forecast: null undisclosed rows", () => {
		const undisclosed: ListedAccount = {
			provider: "claude",
			kind: "oauth",
			priority: 5,
			host: null,
			forecast: null,
			keeperPin: [],
		};
		const gateway = new GatewayState({
			protocol: { supported: true, version: 3 },
			owners: new Map([["large", "anthropic"]]),
			accounts: new Map([["large", [...accounts, undisclosed]]]),
			read: true,
			keeperPinFormats: ["messages"],
		});
		const host = new ProvimuxBridgeHost({
			pi: { on: vi.fn() } as unknown as ExtensionAPI,
			agentDir: "/tmp/adds-unknown-bridge",
			gateway,
			readingsClient: new ReadingsClient({ offline: () => true }),
			lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => createReadingsCatalog(null, []) }),
			hasStartRecord: () => true,
			isSessionStartSettled: () => true,
			getConnection: () => ({ baseUrlInput: "http://127.0.0.1:19999", apiKey: "k" }),
			getModelById: () => undefined,
			codexKeeperFetchSupported: () => true,
		});
		const route = host.bridge.getModelRoute("large")!;
		expect(
			route.accounts.map((one) => ({ hasForecast: one.forecast !== null, adds: one.forecast?.adds ?? null })),
		).toEqual([
			{ hasForecast: true, adds: {} },
			{ hasForecast: true, adds: { "cache.retention": "1h" } },
			{ hasForecast: true, adds: null },
			{ hasForecast: false, adds: null },
		]);
	});
});

describe("R5 & forecastClaudeBlock: cache lifetime and write price with adds: {} / 1h / null", () => {
	it("forecastClaudeBlock preserves explicit 5m/1h even when adds === null, and falls back to unknown when no explicit TTL", () => {
		const unknownFc = makeForecast("u", null);
		expect(
			forecastClaudeBlock(unknownFc, { ttl: "1h", preserved: true, eligible: true, client_default: null }),
		).toEqual({
			cache_hint: "1h",
			unknown_rewrite: false,
		});
		expect(
			forecastClaudeBlock(unknownFc, { ttl: "5m", preserved: true, eligible: true, client_default: null }),
		).toEqual({
			cache_hint: "5m",
			unknown_rewrite: false,
		});
		expect(
			forecastClaudeBlock(unknownFc, { ttl: null, preserved: true, eligible: true, client_default: null }),
		).toEqual({
			cache_hint: undefined,
			unknown_rewrite: true,
		});
		const hourFc = makeForecast("h", { "cache.retention": "1h" });
		expect(forecastClaudeBlock(hourFc, { ttl: null, preserved: true, eligible: true, client_default: null })).toEqual(
			{
				cache_hint: "1h",
				unknown_rewrite: false,
			},
		);
	});

	it("one non-Claude account: adds: null gives no lifetime and no write price; the rest of the price stays", () => {
		const run = (adds: Record<string, string> | null, hint?: string) =>
			combineRoute(CATALOG, [makeAccount("a", adds)], {
				facts: {
					api: "responses",
					batch: false,
					input_tokens: 0,
					service_tier: "standard",
					cache_hint: hint ?? "none",
					at,
				},
				client: CLIENT_PATH,
			});
		const nothing = run({});
		const hour = run({ "cache.retention": "1h" });
		const unknown = run(null, "1h");
		expect(nothing.price[3]).toBe(2.5);
		expect(hour.price[3]).toBe(4);
		expect(nothing.retention_s).toBe(300);
		expect(hour.retention_s).toBe(3600);
		expect(unknown.retention_s).toBeNull();
		expect(unknown.price).toEqual([nothing.price[0], nothing.price[1], nothing.price[2], null]);
		expect(unknown.entries).toEqual([ENTRY]);
	});

	it("two accounts for one entry, one of them adds: null: lifetime and write price unknown", () => {
		const both = (adds: Record<string, string> | null) =>
			combineRoute(
				CATALOG,
				[makeAccount("l", { "cache.retention": "1h" }, "oauth"), makeAccount("k", adds, "apikey")],
				{
					facts: {
						api: "responses",
						batch: false,
						input_tokens: 0,
						service_tier: "standard",
						cache_hint: "none",
						at,
					},
					client: CLIENT_PATH,
				},
			);
		expect(both({}).price[3]).toBe(4);
		expect(both({}).retention_s).toBe(300);
		const unknown = both(null);
		expect(unknown.retention_s).toBeNull();
		expect(unknown.price[3]).toBeNull();
		expect(unknown.price[0]).toBe(both({}).price[0]);
		expect(unknown.entries).toEqual([ENTRY]);
	});

	it("evaluateReading with unknown_rewrite keeps input/output/read and nulls cache_write and retention", () => {
		const rd = CATALOG.lookup(ENTRY)!;
		const ev = evaluateReading(
			rd,
			{ api: "responses", batch: false, input_tokens: 0, service_tier: "standard", cache_hint: "1h", at },
			CATALOG.snapshot!.generated_at,
			CLIENT_PATH,
			true,
		);
		expect(ev.price).toEqual([2, 10, 0.2, null]);
		expect(ev.retention_s).toBeNull();
	});
});

describe("an answer settled on a non-Claude account whose adds are unknown", () => {
	const usage = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 1000 };
	const makeAttempt = (
		account: string,
		cacheWrite = 1000,
		sentBody: unknown = { cache_control: { ttl: "1h" } },
	): ConfirmedAttempt => ({
		version: 3,
		providerId: "provimux",
		modelId: "large",
		registeredApi: "openai-responses",
		operation: "ordinary",
		protocolNegotiated: true,
		dispatchAt: at,
		completedAt: at,
		receipt: answeredAttempt({ account, entry: ENTRY, api: "responses" }),
		auth: null,
		sentBody,
		sentServiceTier: null,
		usage: { ...usage, cacheWrite },
		stopReason: "stop",
	});

	it("{}: client's 1h ($0.004); adds 1h ($0.004); adds null: cacheWrite 0 and priceUnknown true, rest priced", () => {
		const a = makeAttempt(marker("acct"));
		expect(settleConfirmedAttempt(CATALOG, a, { adds: {} })!.cost.cacheWrite).toBeCloseTo(0.004, 12);
		expect(
			settleConfirmedAttempt(CATALOG, makeAttempt(marker("acct"), 1000, undefined), {
				adds: { "cache.retention": "1h" },
			})!.cost.cacheWrite,
		).toBeCloseTo(0.004, 12);
		const unknown = settleConfirmedAttempt(CATALOG, a, { adds: null })!;
		expect(unknown.cost.cacheWrite).toBe(0);
		expect(unknown.priceUnknown).toBe(true);
		expect(unknown.cost.input).toBeCloseTo(0.002, 12);
		expect(unknown.cost.output).toBeCloseTo(0.01, 12);
	});

	function settleViaHandler(adds: Record<string, string> | null, cacheWrite: number) {
		let handler: ((event: unknown) => unknown) | undefined;
		const pi = { on: (_name: string, fn: (event: unknown) => unknown) => (handler = fn) } as unknown as ExtensionAPI;
		const told: Array<[string, boolean]> = [];
		const asked: Array<[string, string | undefined]> = [];
		const acct = marker("key");
		registerAnswerSettlement(pi, {
			providerId: "provimux",
			catalog: () => CATALOG,
			adds: (model, account) => {
				asked.push([model, account]);
				return adds;
			},
			onSettled: (model, unknown) => told.push([model, unknown]),
		});
		const message: Record<string, unknown> = {
			role: "assistant",
			provider: "provimux",
			model: "large",
			timestamp: Date.parse(at),
			usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite },
		};
		attachConfirmedAttempt(message, makeAttempt(acct, cacheWrite));
		const result = handler!({ message }) as { message: { usage: { cost: { cacheWrite: number } } } };
		return { told, asked, acct, cost: result.message.usage.cost };
	}

	it("the footer says the price is unknown where cache was written with adds: null; {} and 1h do not; 0 cacheWrite does not", () => {
		const unknown = settleViaHandler(null, 1000);
		expect(unknown.asked).toEqual([["large", unknown.acct]]);
		expect(unknown.cost.cacheWrite).toBe(0);
		expect(unknown.told).toEqual([["large", true]]);
		expect(settleViaHandler({}, 1000).told).toEqual([["large", false]]);
		expect(settleViaHandler({ "cache.retention": "1h" }, 1000).told).toEqual([["large", false]]);
		expect(settleViaHandler(null, 0).told).toEqual([["large", false]]);
	});
});

describe("answeringAdds: looking up the answering account in held Protocol-3 rows", () => {
	const mNothing = marker("nothing");
	const mHour = marker("hour");
	const mUnknown = marker("unknown");
	const rows: GatewayAccount[] = [
		makeAccount("nothing", {}),
		makeAccount("hour", { "cache.retention": "1h" }),
		makeAccount("unknown", null),
		{ provider: "acme", kind: "oauth", priority: 0, host: null, forecast: null },
	];

	it("returns {} and object as stated, null when adds is null", () => {
		expect(answeringAdds(rows, mNothing)).toEqual({});
		expect(answeringAdds(rows, mHour)).toEqual({ "cache.retention": "1h" });
		expect(answeringAdds(rows, mUnknown)).toBeNull();
	});

	it("returns null (unknown) for missing account, undefined account, or empty/missing rows", () => {
		expect(answeringAdds(rows, marker("elsewhere"))).toBeNull();
		expect(answeringAdds(rows, undefined)).toBeNull();
		expect(answeringAdds(undefined, mHour)).toBeNull();
		expect(answeringAdds([], mHour)).toBeNull();
	});
});

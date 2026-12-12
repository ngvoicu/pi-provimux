// One identified entry keeps every price it states, even where its input price is unknown: the route shows that
// entry's own card, its reference with it, and Pi registers the known rates. Several possible entries stay under R8:
// the whole card of the dearest, unknown where one has no input price. Offline, on the pinned examples and synthetic
// readings only.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GatewayAccount } from "../extensions/gateway.ts";
import { CLIENT_PATH, forecastAccounts } from "../extensions/lifetimes.ts";
import { applyFastMode, type MappedModels, type PiProviderModel, toPiModel } from "../extensions/model-map.ts";
import { piCostOf, pricesAt } from "../extensions/model-prices.ts";
import { repriceAt } from "../extensions/models-cache.ts";
import {
	type AccountForecast,
	combineRoute,
	createReadingsCatalog,
	evaluateReading,
	type ProviderReadings,
	parseMeta,
	parseProviderReadings,
	type ReadingsCatalog,
	type Ref,
	type RouteAccount,
} from "../extensions/readings/index.ts";
import { catalogOf, exampleDataset, readingOf, withEntry } from "./providers-dev-fixture.ts";

type Price = readonly [number | null, number | null, number | null, number | null];
const UNKNOWN: Price = [null, null, null, null];

function forecast(account: string, answered: Ref[], extra: Partial<AccountForecast> = {}): AccountForecast {
	return {
		gateway_protocol: 3,
		account,
		model: "m",
		answered,
		expected: null,
		adds: {},
		billing_mode: null,
		...extra,
	};
}
const named = (account: string, ...answered: Ref[]): RouteAccount => ({ forecast: forecast(account, answered) });

describe("the pinned examples whose input price is unknown", () => {
	type Case = { id: string; route: { provider: string; model: string }; facts: Record<string, unknown> };
	const raw = JSON.parse(readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8")) as {
		contract_version: 2;
		dataset_version: string;
		generated_at: string;
		directory: { providers: string[]; pi_routes: never[] };
		providers: ProviderReadings[];
		cases: (Case & { expect: { price?: Price } })[];
	};
	const { contract_version, dataset_version, generated_at, directory } = raw;
	const catalog = createReadingsCatalog(
		parseMeta({ contract_version, dataset_version, generated_at, directory }),
		raw.providers.map((shard) => parseProviderReadings(shard, shard.provider)),
		true,
	);
	const vector = (id: string) => {
		const found = raw.cases.find((one) => one.id === id)!;
		const ref = `${found.route.provider}/${found.route.model}` as Ref;
		const price = found.expect.price!;
		// Each states at least one price beside an unknown input price, so none of these checks can pass on all-null.
		expect(price[0], id).toBeNull();
		expect(
			price.some((rate) => rate !== null),
			id,
		).toBe(true);
		return { ref, facts: found.facts, price, reading: catalog.lookup(ref)! };
	};
	const IDS = ["gemini-batch-unknown-200k", "gemini-batch-unknown-200001", "unsupported-image-condition"];

	it.each(IDS)("%s: one account keeps the entry's own card and reference, through combineRoute", (id) => {
		const { ref, facts, price, reading } = vector(id);
		const evaluated = evaluateReading(reading, facts, generated_at);
		expect(evaluated.price).toEqual(price);
		const one = combineRoute(catalog, [named("a", ref)], { facts });
		expect(one.price).toEqual(price);
		expect(one.reference).toEqual(evaluated.reference);
		expect(one.billing).toEqual(evaluated.billing);
		expect(one.entries).toEqual([ref]);
		expect(one.ambiguous).toBe(false);
		// The same entry answered twice within one account is still one candidate.
		const repeated = combineRoute(catalog, [named("a", ref, ref)], { facts });
		expect(repeated.price).toEqual(price);
		expect(repeated.ambiguous).toBe(false);
		// The same entry on two accounts is two candidates (R8): no input price, so no price at all.
		const twoAccounts = combineRoute(catalog, [named("a", ref), named("b", ref)], { facts });
		expect(twoAccounts.price).toEqual(UNKNOWN);
		expect(twoAccounts.reference).toBeNull();
		expect(twoAccounts.entries).toEqual([ref]);
		expect(twoAccounts.ambiguous).toBe(true);
	});

	it("a stated zero stays 0 and an unknown rate stays null; Pi's required numbers show both as 0", () => {
		const { ref, facts } = vector("unsupported-image-condition");
		const route = combineRoute(catalog, [named("a", ref)], { facts });
		expect(route.price[0]).toBeNull();
		expect(Object.is(route.price[1], 0)).toBe(true);
		expect(route.price[2]).toBeNull();
		const accounts: GatewayAccount[] = [
			{ provider: "p", kind: "apikey", priority: 0, host: null, forecast: forecast("a", [ref]) },
		];
		expect(piCostOf(catalog, accounts, { facts })).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		const cacheOnly = vector("gemini-batch-unknown-200k");
		const cacheAccounts: GatewayAccount[] = [{ ...accounts[0]!, forecast: forecast("a", [cacheOnly.ref]) }];
		// Above 200,000 input tokens the pinned cache-read rate is 0.4 (gemini-batch-unknown-200001).
		expect(piCostOf(catalog, cacheAccounts, { facts: cacheOnly.facts })).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0.2,
			cacheWrite: 0,
			tiers: [{ input: 0, output: 0, cacheRead: 0.4, cacheWrite: 0, inputTokensAbove: 200_000 }],
		});
	});
});

/**
 * A dated change like a provider withdrawing its input and cache-read prices from a day on: `acme/acme-dated` is an
 * API key's entry with a priority tier, `acme-plan/acme-dated` a login's, its API reference `acme/acme-dated`, its
 * own card standard only. Before the day both state four prices (no write price), from it the output alone.
 */
const KEY: Ref = "acme/acme-dated";
const PLAN: Ref = "acme-plan/acme-dated";
const BEFORE = "2027-01-11T23:59:59.999Z";
const AT = "2027-01-12T00:00:00.000Z";
const dated = (tier: string, before: [number, number, number], output: number) => [
	{
		when: { service_tier: tier, batch: false, date_range: { from: "2027-01-12", until: null } },
		value: { input: null, output, cache_read: null, cache_write: { "*": null } },
	},
	{
		when: { service_tier: tier, batch: false },
		value: { input: before[0], output: before[1], cache_read: before[2], cache_write: { "*": null } },
	},
];

function datedCatalog(): ReadingsCatalog {
	const data = withEntry(withEntry(exampleDataset(), KEY, "acme/acme-fast"), PLAN, "acme-plan/acme-large");
	const key = readingOf(data, KEY) as unknown as Record<string, any>;
	key.pricing.rates.text = [...dated("standard", [3, 15, 0.15], 15), ...dated("priority", [5.4, 27, 0.27], 27)];
	const plan = readingOf(data, PLAN) as unknown as Record<string, any>;
	plan.pricing.rates.text = dated("standard", [3, 15, 0.15], 15);
	plan.pricing.reference = { status: "known", ref: KEY, rates: structuredClone(key.pricing.rates) };
	const keyTiers = key.controls.service_tier.options.map((option: { value: string }) => option.value);
	if (!keyTiers.includes("priority") || plan.controls.service_tier.options !== null) {
		throw new Error("the key must offer a priority tier and the login name none");
	}
	return catalogOf(data);
}

const factsAt = (at: string, service_tier = "standard") => ({
	api: "responses",
	batch: false,
	input_tokens: 0,
	service_tier,
	cache_hint: "none",
	at,
});
const gatewayAccount = (kind: "apikey" | "oauth", refs: Ref[], account = `acct-${kind}`): GatewayAccount => ({
	provider: kind === "apikey" ? "acme" : "acme-plan",
	kind,
	priority: 0,
	host: null,
	forecast: forecast(account, refs),
});

describe("one identified entry across a dated change that withdraws its input price", () => {
	const catalog = datedCatalog();
	const estimate = (accounts: readonly RouteAccount[], at: string, tier = "standard") =>
		combineRoute(catalog, accounts, { facts: factsAt(at, tier), client: CLIENT_PATH });

	it("the raw route keeps the output and the reference on a key and on a login, at the boundary", () => {
		expect(estimate([named("a", KEY)], BEFORE).price).toEqual([3, 15, 0.15, null]);
		const key = estimate([named("a", KEY)], AT);
		expect(key.price).toEqual([null, 15, null, null]);
		expect(key.reference).toBeNull();
		expect(key.billing).toBe("per_use");
		expect(estimate([named("a", KEY)], AT, "priority").price).toEqual([null, 27, null, null]);
		const plan = estimate([named("a", PLAN)], AT);
		expect(plan.price).toEqual([null, 15, null, null]);
		expect(plan.reference).toMatchObject({ status: "known", ref: KEY });
		expect(plan.billing).toBe("included");
		// The login names no priority tier and has no priority card: nothing, even though its API reference has one.
		const forced = estimate([named("a", PLAN)], BEFORE, "priority");
		expect(forced.price).toEqual(UNKNOWN);
		expect(forced.reference).toMatchObject({ status: "known", ref: KEY });
	});

	it("Pi registers the known rates, standard and priority, and a saved list repriced across the change", () => {
		const accounts = [gatewayAccount("apikey", [KEY])];
		const at = (when: string) => pricesAt(catalog, accounts, undefined, ["priority"], when);
		const before = at(BEFORE);
		expect(before.standardCost).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 });
		expect(before.tierCosts.priority).toEqual({ input: 5.4, output: 27, cacheRead: 0.27, cacheWrite: 0 });
		const after = at(AT);
		expect(after.standardCost).toEqual({ input: 0, output: 15, cacheRead: 0, cacheWrite: 0 });
		expect(after.tierCosts.priority).toEqual({ input: 0, output: 27, cacheRead: 0, cacheWrite: 0 });

		const values = estimate(forecastAccounts(accounts), BEFORE);
		const mapped = toPiModel({ id: "acme-dated" }, values, before.standardCost)!;
		const saved: PiProviderModel = {
			...mapped,
			route: accounts,
			serviceTiers: ["priority"],
			standardCost: before.standardCost,
			tierCosts: before.tierCosts,
		};
		const list = { models: [saved] } as unknown as MappedModels;
		const repriced = repriceAt(list, catalog, AT).models[0]!;
		expect(repriced.cost).toEqual(after.standardCost);
		expect(repriced.tierCosts?.priority).toEqual(after.tierCosts.priority);
		expect(applyFastMode(repriceAt(list, catalog, AT), true).models[0]!.cost).toEqual(after.tierCosts.priority);
		expect(repriceAt(list, catalog, BEFORE).models[0]!.cost).toEqual(before.standardCost);

		const login = [gatewayAccount("oauth", [PLAN])];
		expect(pricesAt(catalog, login, undefined, [], AT).standardCost).toEqual(after.standardCost);
	});
});

describe("several possible entries stay under R8 at the boundary", () => {
	const catalog = datedCatalog();
	const estimate = (accounts: readonly RouteAccount[], at = AT) =>
		combineRoute(catalog, accounts, { facts: factsAt(at), client: CLIENT_PATH });

	it("no winner where any candidate lacks an input price, or nothing is known of one", () => {
		const cases: [string, RouteAccount[]][] = [
			["one entry on two accounts", [named("a", KEY), named("b", KEY)]],
			["two logins naming one entry", [named("a", PLAN), named("b", PLAN)]],
			[
				"one entry on two accounts with different additions",
				[named("a", KEY), { forecast: forecast("b", [KEY], { adds: { "cache.retention": "1h" } }) }],
			],
			["a key and a login", [named("a", KEY), named("b", PLAN)]],
			["two entries answered on one account", [named("a", KEY, PLAN)]],
			["beside an undisclosed account", [named("a", KEY), { forecast: null }]],
			["beside an account that names none", [named("a", KEY), named("b")]],
			["beside an entry not held", [named("a", KEY), named("b", "acme/not-held" as Ref)]],
		];
		for (const [label, accounts] of cases) {
			const route = estimate(accounts);
			expect(route.price, label).toEqual(UNKNOWN);
			expect(route.reference, label).toBeNull();
			expect(route.ambiguous, label).toBe(true);
		}
	});

	it("an undisclosed, unnamed or unheld sole account and an empty route have no winner either", () => {
		const cases: [string, RouteAccount[], boolean][] = [
			["undisclosed", [{ forecast: null }], true],
			["names none", [named("a")], true],
			["not held", [named("a", "acme/not-held" as Ref)], true],
			["no accounts", [], false],
		];
		for (const [label, accounts, ambiguous] of cases) {
			const route = estimate(accounts);
			expect(route.price, label).toEqual(UNKNOWN);
			expect(route.reference, label).toBeNull();
			expect(route.ambiguous, label).toBe(ambiguous);
		}
	});

	it("before the change, the whole card of the dearest; on a full tie, the first ref in code-point order", () => {
		const tie = estimate([named("a", KEY), named("b", PLAN)], BEFORE);
		// Equal input and output: "acme-plan/…" sorts before "acme/…" ("-" before "/"), so the login's card and reference.
		expect(tie.price).toEqual([3, 15, 0.15, null]);
		expect(tie.reference).toMatchObject({ status: "known", ref: KEY });
		expect(tie.billing).toBeNull();
		expect(tie.ambiguous).toBe(true);
		expect(estimate([named("b", PLAN), named("a", KEY)], BEFORE).reference).toMatchObject({ ref: KEY });
		const dearer = combineRoute(catalog, [named("a", KEY), named("b", PLAN)], {
			facts: { ...factsAt(BEFORE), service_tier: "priority" },
			client: CLIENT_PATH,
		});
		// The login has no priority card: one candidate without an input price leaves the route unpriced.
		expect(dearer.price).toEqual(UNKNOWN);
	});
});

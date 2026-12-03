// An account's `adds` in Provimux's contract 2: `{}` adds nothing, an object is what it adds, `null` is unknown (a
// payload rule on the gateway can reach the request's cache fields). With null the lifetime a request gets is unknown
// (R5): pi-provimux keeps null in what it reads, registers, tells other extensions and settles, and times and prices no
// cache on it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchModelSources } from "../extensions/lib.ts";
import { askedLifetime, read, type Situation } from "../extensions/reading.ts";
import { gatewayRoute } from "../extensions/registered.ts";
import { answeringAdds, registerAnswerSettlement, settledCost } from "../extensions/settle.ts";
import { parseAccounts } from "../extensions/sources.ts";
import { accountRow } from "../extensions/upstreams.ts";
import { exampleDataset } from "./providers-dev-fixture.ts";
import { provimuxList } from "./provimux-fixture.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

const ENTRY = "acme/acme-large";
const at = "2027-01-10T06:00:00.000Z";
const situation = (lifetime: string | null = null): Situation => ({
	input_tokens: 0,
	lifetime,
	service_tier: null,
	at,
});
const summary = () => exampleDataset().summaries.find((one) => (one as { ref: string }).ref === ENTRY);

/** The three wire values, as Provimux serves them on one model's three accounts. */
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

describe("read from the gateway's list", () => {
	it("the wire carries null as null", () => {
		expect(LIST.data[0]!.accounts.map((row) => (row as { adds: unknown }).adds)).toEqual([
			{},
			{ "cache.retention": "1h" },
			null,
		]);
	});

	it("{}: nothing stated; an object: kept; null: kept null, never {}", async () => {
		vi.stubGlobal("fetch", async () => Response.json(LIST));
		const [nothing, hour, unknown] = (await fetchModelSources("http://gw/v1/models", "k")).accounts.get("large")!;
		expect(nothing).not.toHaveProperty("adds");
		expect(hour!.adds).toEqual({ "cache.retention": "1h" });
		expect(unknown!.adds).toBeNull();
	});

	it("absent or not an object: nothing stated, as before", () => {
		const [absent, text] = parseAccounts([
			{ provider: "codex", kind: "oauth" },
			{ provider: "codex", kind: "oauth", adds: "1h" },
		]);
		expect(absent).not.toHaveProperty("adds");
		expect(text).not.toHaveProperty("adds");
	});
});

describe("told to other extensions (model-upstreams accounts) and handed to the reader", () => {
	const accounts = parseAccounts(LIST.data[0]!.accounts);

	it("the event's rows: {}, the object, null", () => {
		expect(accounts.map((one) => accountRow(one).adds)).toEqual([{}, { "cache.retention": "1h" }, null]);
	});

	it("the reader's route: {}, the object, null", () => {
		expect(gatewayRoute("large", accounts).accounts.map((one) => one.adds)).toEqual([
			{},
			{ "cache.retention": "1h" },
			null,
		]);
	});
});

// Whether the gateway stated `adds` at all: a Provimux before 8.1.8-pmx.4 lists accounts with no `adds`, which the event
// still gives as {} for an older reader, and now says was not stated, so that pi-cache-keeper never reads it as "adds
// nothing" (it counts accounts sharing the top priority as one only where every one says stated).
describe("addsStated, per account, beside adds", () => {
	const rows = (accounts: unknown[]) => parseAccounts(accounts).map(accountRow);
	const base = { provider: "claude", kind: "oauth", answered: [{ entry: ENTRY, on: "2026-12-03" }] };

	it("{}, an object and null are stated; adds is what it was", () => {
		expect(
			rows([
				{ ...base, adds: {} },
				{ ...base, adds: { "cache.retention": "1h" } },
				{ ...base, adds: null },
			]).map(({ adds, addsStated }) => ({ adds, addsStated })),
		).toEqual([
			{ adds: {}, addsStated: true },
			{ adds: { "cache.retention": "1h" }, addsStated: true },
			{ adds: null, addsStated: true },
		]);
	});

	it("no adds (Provimux before 8.1.8-pmx.4), or one that is no object: not stated, and adds {} as before", () => {
		expect(
			rows([base, { ...base, adds: "1h" }, { ...base, adds: ["1h"] }]).map(({ adds, addsStated }) => ({
				adds,
				addsStated,
			})),
		).toEqual([
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
		]);
	});

	it("an object with a part not read is not stated: a value that is not a string, an array value; adds keeps what was read", () => {
		const shown = rows([
			{ ...base, adds: { "cache.retention": 42 } },
			{ ...base, adds: { "cache.retention": ["1h"] } },
			{ ...base, adds: { "cache.retention": "1h", other: 17 } },
			{ ...base, adds: { "cache.retention": null } },
			{ ...base, adds: { "cache.retention": { value: "1h" } } },
			{ ...base, adds: 42 },
			{ ...base, adds: false },
			{ ...base, adds: [] },
		]).map(({ adds, addsStated }) => ({ adds, addsStated }));
		expect(shown).toEqual([
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
			{ adds: { "cache.retention": "1h" }, addsStated: false },
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
			{ adds: {}, addsStated: false },
		]);
	});

	it("a well-formed map, every value a string, is stated, whatever its controls", () => {
		expect(
			rows([
				{ ...base, adds: { "cache.retention": "1h", service_tier: "priority" } },
				{ ...base, adds: { "cache.retention": "5m" } },
			]).map(({ adds, addsStated }) => ({ adds, addsStated })),
		).toEqual([
			{ adds: { "cache.retention": "1h", service_tier: "priority" }, addsStated: true },
			{ adds: { "cache.retention": "5m" }, addsStated: true },
		]);
	});

	it("two logins at the top that both state {}: both stated; one of them silent: that one not", () => {
		const pool = (second: Record<string, unknown>) =>
			rows([
				{ ...base, priority: -13, account: "a.one", adds: {} },
				{ ...base, priority: -13, account: "a.two", ...second },
			]).map((one) => one.addsStated);
		expect(pool({ adds: {} })).toEqual([true, true]);
		expect(pool({})).toEqual([true, false]);
	});

	it("the account as a list read it is the same with or without the flag for the reader: its route is unchanged", () => {
		const [stated, silent] = parseAccounts([{ ...base, adds: {} }, base]);
		expect(gatewayRoute("large", [stated!]).accounts).toEqual(gatewayRoute("large", [silent!]).accounts);
	});
});

describe("R5: the lifetime asked for", () => {
	it("{}: the client's value, else the entry's default; an object: its value over the client's", () => {
		expect(askedLifetime(summary(), situation(), {})).toMatchObject({
			value: "5m",
			selected: true,
			profile: "short",
		});
		expect(askedLifetime(summary(), situation("1h"), {})).toMatchObject({ value: "1h", profile: "long" });
		expect(askedLifetime(summary(), situation("5m"), { "cache.retention": "1h" })).toMatchObject({
			value: "1h",
			profile: "long",
		});
	});

	it("null: unknown, whatever the client asked for or the entry's default", () => {
		for (const lifetime of [null, "5m", "1h"])
			expect(askedLifetime(summary(), situation(lifetime), null)).toEqual({
				value: null,
				selected: false,
				retention_s: null,
				profile: null,
			});
	});

	it("one account: null gives no lifetime and no write price; the rest of the price stays", () => {
		const data = exampleDataset();
		const route = (adds: Record<string, string> | null) => ({
			kind: "provimux" as const,
			model: "large",
			accounts: [{ access: "login" as const, answered: [ENTRY], expected: null, adds }],
		});
		const nothing = read(data, route({}), situation());
		const hour = read(data, route({ "cache.retention": "1h" }), situation());
		const unknown = read(data, route(null), situation("1h"));
		expect(nothing.price.cache_write).toBe(2.5);
		expect(hour.price.cache_write).toBe(4);
		expect(nothing.lifetime_s).not.toBeNull();
		expect(hour.lifetime_s).not.toBeNull();
		expect(unknown.lifetime_s).toBeNull();
		expect(unknown.price).toEqual({ ...nothing.price, cache_write: null });
		expect(unknown.entries).toEqual([ENTRY]);
	});

	it("R8, one entry on two accounts, one of them null: lifetime and write price unknown", () => {
		const data = exampleDataset();
		const both = (adds: Record<string, string> | null) =>
			read(
				data,
				{
					kind: "provimux",
					model: "large",
					accounts: [
						{ access: "login", answered: [ENTRY], expected: null, adds: { "cache.retention": "1h" } },
						{ access: "key", answered: [ENTRY], expected: null, adds },
					],
				},
				situation(),
			);
		// {} beside the hour: the key's short lifetime, the hour's dearer write.
		expect(both({}).price.cache_write).toBe(4);
		expect(both({}).lifetime_s).not.toBeNull();
		const unknown = both(null);
		expect(unknown.lifetime_s).toBeNull();
		expect(unknown.price.cache_write).toBeNull();
		expect(unknown.price.input).toBe(both({}).price.input);
		expect(unknown.entries).toEqual([ENTRY]);
	});
});

describe("an answer settled on an account whose adds are unknown", () => {
	const usage = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 1000 };
	const facts = (adds: Record<string, string> | null) => ({ at, serviceTier: null, lifetime: "1h", adds });

	it("{}: the client's 1h; an object: what is added; null: its writes count 0, the rest priced", () => {
		const data = exampleDataset();
		expect(settledCost(data, ENTRY, usage, facts({}))!.cacheWrite).toBeCloseTo(0.004, 12);
		expect(settledCost(data, ENTRY, usage, facts({ "cache.retention": "5m" }))!.cacheWrite).toBeCloseTo(0.0025, 12);
		const unknown = settledCost(data, ENTRY, usage, facts(null))!;
		expect(unknown.cacheWrite).toBe(0);
		expect(unknown.input).toBeCloseTo(0.002, 12);
		expect(unknown.output).toBeCloseTo(0.01, 12);
	});

	/** The settlement handler, with `adds` as the gateway's list gives the answering account. */
	function settle(adds: Record<string, string> | null, cacheWrite: number) {
		let handler: ((event: unknown) => unknown) | undefined;
		const pi = { on: (_name: string, fn: (event: unknown) => unknown) => (handler = fn) } as unknown as ExtensionAPI;
		const told: Array<[string, boolean]> = [];
		const asked: Array<[string, string | undefined]> = [];
		registerAnswerSettlement(pi, {
			providerId: "provimux",
			dataset: () => exampleDataset(),
			adds: (model, account) => {
				asked.push([model, account]);
				return adds;
			},
			onSettled: (model, unknown) => told.push([model, unknown]),
		});
		const message: Record<string | symbol, unknown> = {
			role: "assistant",
			provider: "provimux",
			model: "large",
			timestamp: Date.parse(at),
			usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite },
		};
		message[Symbol.for("pi-provimux.answer")] = { entry: ENTRY, account: "a.key", sent: { ttl: "1h" } };
		const result = handler!({ message }) as { message: { usage: { cost: { cacheWrite: number } } } };
		return { told, asked, cost: result.message.usage.cost };
	}

	it("the footer says the price is unknown where cache was written; {} and an object do not", () => {
		const unknown = settle(null, 1000);
		expect(unknown.asked).toEqual([["large", "a.key"]]);
		expect(unknown.cost.cacheWrite).toBe(0);
		expect(unknown.told).toEqual([["large", true]]);
		expect(settle({}, 1000).told).toEqual([["large", false]]);
		expect(settle({ "cache.retention": "1h" }, 1000).told).toEqual([["large", false]]);
		// No cache written: nothing was priced on the unknown lifetime.
		expect(settle(null, 0).told).toEqual([["large", false]]);
	});
});

describe("the account that answered, looked up in the list held", () => {
	const rows: Array<{ account: string; adds?: Record<string, string> | null }> = [
		{ account: "a.nothing", adds: {} },
		{ account: "a.hour", adds: { "cache.retention": "1h" } },
		{ account: "a.unknown", adds: null },
		{ account: "a.silent" },
	];

	it("its row's adds: {} and an object as stated, a row stating none adds nothing, null stays null", () => {
		expect(answeringAdds(rows, "a.nothing")).toEqual({});
		expect(answeringAdds(rows, "a.hour")).toEqual({ "cache.retention": "1h" });
		expect(answeringAdds(rows, "a.silent")).toEqual({});
		expect(answeringAdds(rows, "a.unknown")).toBeNull();
	});

	it("an account the held list has no row for, an answer naming no account, or no list held: unknown, never {}", () => {
		expect(answeringAdds(rows, "a.elsewhere")).toBeNull();
		expect(answeringAdds(rows, undefined)).toBeNull();
		expect(answeringAdds(undefined, "a.hour")).toBeNull();
		expect(answeringAdds([], "a.hour")).toBeNull();
	});

	it("settled through it: an account not in the list writes cache at an unknown price, and the footer says so", () => {
		let handler: ((event: unknown) => unknown) | undefined;
		const pi = { on: (_name: string, fn: (event: unknown) => unknown) => (handler = fn) } as unknown as ExtensionAPI;
		const told: Array<[string, boolean]> = [];
		registerAnswerSettlement(pi, {
			providerId: "provimux",
			dataset: () => exampleDataset(),
			adds: (_model, account) => answeringAdds(rows, account),
			onSettled: (model, unknown) => told.push([model, unknown]),
		});
		const answer = (account: string) => {
			const message: Record<string | symbol, unknown> = {
				role: "assistant",
				provider: "provimux",
				model: "large",
				timestamp: Date.parse(at),
				usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 1000 },
			};
			message[Symbol.for("pi-provimux.answer")] = { entry: ENTRY, account, sent: { ttl: "1h" } };
			return (handler!({ message }) as { message: { usage: { cost: { cacheWrite: number; input: number } } } })
				.message.usage.cost;
		};
		const missing = answer("a.elsewhere");
		expect(missing.cacheWrite).toBe(0);
		expect(missing.input).toBeCloseTo(0.002, 12);
		expect(answer("a.nothing").cacheWrite).toBeCloseTo(0.004, 12);
		expect(told).toEqual([
			["large", true],
			["large", false],
		]);
	});
});

import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstAccountEntries } from "../extensions/figures.ts";
import { loadMappedModels, type PiProviderModel } from "../extensions/lib.ts";
import { applyFast, catalogCost, dearest, fastRules, figuresCost, recordsFromCatalog } from "../extensions/prices.ts";

// The model list Provimux's contract 1 gives as its example (`/v1/models?include=accounts,figures`), as recorded.
const RECORDED = JSON.parse(readFileSync(new URL("./fixtures/provimux-models-figures.json", import.meta.url), "utf8"));
const recorded = () => structuredClone(RECORDED) as { data: any[]; figures: any };

// providers.dev's API (`https://providers.dev/api.json`), recorded on 2026-11-30 (dataset 6f588fc29e74c004), cut down
// to the entries these tests use; each keeps its `providers_dev.pricing` and `providers_dev.safe.price` as published.
const PROVIDERS_DEV = JSON.parse(readFileSync(new URL("./fixtures/providers-dev-api.json", import.meta.url), "utf8"));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

// The gateway's own Codex-client list: the context window and output limit always come from here.
const CODEX_LIST = {
	models: [
		{ slug: "opus", context_window: 200_000, max_tokens: 64_000 },
		{ slug: "claude-opus-5-5", context_window: 200_000, max_tokens: 64_000 },
		{ slug: "claude-opus-4-8", context_window: 200_000, max_tokens: 32_000 },
		{ slug: "gpt-6.1-sol", context_window: 400_000, max_tokens: 100_000, service_tiers: ["priority"] },
		{ slug: "gpt-6.2-sol", context_window: 400_000, max_tokens: 64_000, service_tiers: ["priority"] },
		{ slug: "fast-or-deep", context_window: 200_000 },
		{ slug: "gemini-3.8-flash", context_window: 1_000_000, max_tokens: 65_536 },
		{ slug: "swe-2", context_window: 200_000 },
		{ slug: "mai-code-2" },
		{ slug: "house-model" },
	],
};

/** Every URL any load asked, across the file: none may be models.dev's. */
const asked: string[] = [];

/**
 * Loads the models as Pi registers them, from a gateway whose `?include=accounts` list is `list(url)`, and returns them
 * by id with the list URLs asked. providers.dev's API answers with the recorded fixture; models.dev is never asked.
 */
async function load(list: (url: string) => Response, fast = false, codex = CODEX_LIST) {
	const urls: string[] = [];
	vi.stubGlobal("fetch", async (input: unknown) => {
		const url = String(input);
		asked.push(url);
		if (url.includes("models.dev")) throw new Error(`a request to models.dev: ${url}`);
		if (url === "https://providers.dev/api.json") return Response.json(PROVIDERS_DEV);
		if (url.includes("client_version")) return Response.json(codex);
		urls.push(url);
		return list(url);
	});
	const loaded = await loadMappedModels(
		"http://fixture.invalid",
		"k",
		fast,
		// Its own price cache: each load reads the fixture above.
		mkdtempSync(join(tmpdir(), "pi-provimux-figures-")),
	);
	const models: Record<string, Pick<PiProviderModel, "cost" | "contextWindow" | "maxTokens">> = {};
	for (const { id, cost, contextWindow, maxTokens } of loaded.models) models[id] = { cost, contextWindow, maxTokens };
	return { models, urls };
}

/** A Provimux with figures: the recorded list, asked with or without them. */
const provimux =
	(body = recorded()) =>
	(url: string) =>
		Response.json(url.endsWith(",figures") ? body : { data: body.data });

const row = (body: { data: any[] }, id: string) => body.data.find((item) => item.id === id);

/** The gateway's limits of each model, as Pi registers them whatever the figures say. */
const GATEWAY_LIMITS = Object.fromEntries(
	CODEX_LIST.models.map((model) => [
		model.slug,
		{ contextWindow: model.context_window ?? 128_000, maxTokens: model.max_tokens ?? 16_384 },
	]),
);

describe("the price, always from providers.dev", () => {
	it("one entry: that entry's price as the figures give it, base and tiers as published", async () => {
		const body = recorded();
		// The figures' own number, not the API's for the same entry, nor a lookup by the name.
		body.figures.entries["claude-subscription/claude-opus-5-5"].price.input = 4.4;
		const { models, urls } = await load(provimux(body));
		expect(urls).toEqual([
			"http://fixture.invalid/v1/models?include=accounts",
			"http://fixture.invalid/v1/models?include=accounts,figures",
		]);
		// opus: first the login (claude-subscription/claude-opus-5-5); cache write at the shortest lifetime.
		expect(models.opus?.cost).toEqual({ input: 4.4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		// gpt-6.1-sol: one entry named (the other answer named none); the tier as published, its null cache write 0.
		expect(models["gpt-6.1-sol"]?.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 0 }],
		});
	});

	it("one entry the figures do not hold: providers.dev's API price for that same entry", async () => {
		const body = recorded();
		row(body, "fast-or-deep").accounts[0].answered = [{ entry: "anthropic/claude-haiku-5-5", on: "2026-11-26" }];
		const { models } = await load(provimux(body));
		expect(models["fast-or-deep"]?.cost).toEqual({
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0 }],
		});
	});

	it("several entries under one name: the dearest entry's whole price, in whatever order they answered", async () => {
		for (const order of [
			["anthropic/claude-haiku-5-5", "anthropic/claude-opus-5-5"],
			["anthropic/claude-opus-5-5", "anthropic/claude-haiku-5-5"],
		]) {
			const body = recorded();
			row(body, "fast-or-deep").accounts[0].answered = order.map((entry) => ({ entry, on: "2026-11-26" }));
			const { models } = await load(provimux(body));
			// Opus (figures) over Haiku (the API): Opus's price as a whole, none of Haiku's tier.
			expect(models["fast-or-deep"]?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		}
		// gemini-3.8-flash: its login answered two entries; the one providers.dev prices is the one taken.
		const { models } = await load(provimux());
		expect(models["gemini-3.8-flash"]?.cost).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 });
	});

	it("a subscription (no price per token): the same model's API list price; with no API twin, 0", async () => {
		const body = recorded();
		// As Provimux gives a subscription providers.dev prices not_applicable: no price at all.
		body.figures.entries["claude-subscription/claude-opus-5-5"].price = {
			billing: "unknown",
			reference: null,
			input: null,
			output: null,
			cache_read: null,
			cache_write: [],
			tiers: [],
			other_rates: false,
			source: null,
			date: null,
			sources_differ: false,
		};
		// mai-code-2's login answered as GitHub Copilot's entry: a subscription with no API entry of the model.
		body.data.push({
			id: "mai-code-2",
			object: "model",
			owned_by: "github-copilot",
			accounts: [
				{
					provider: "copilot",
					kind: "oauth",
					answered: [{ entry: "github-copilot/mai-code-2", on: "2026-11-26" }],
				},
			],
		});
		const { models } = await load(provimux(body));
		// opus through the Claude login: Anthropic's API price for claude-opus-5-5, from providers.dev's API.
		const anthropic = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
		expect(models.opus?.cost).toEqual(anthropic);
		expect(models["mai-code-2"]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		// The same without figures, where the login's entry is known only by name in the API: the same twin.
		row(body, "opus").accounts[0].answered = [{ entry: "claude-subscription/claude-fable-5-2", on: "2026-11-26" }];
		body.figures.entries = {};
		const { models: viaApi } = await load(provimux(body));
		expect(viaApi.opus?.cost).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 });
		expect(viaApi["mai-code-2"]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("no figures: providers.dev's API price, by the model id", async () => {
		const plain = { data: recorded().data.map(({ id, owned_by }) => ({ id, object: "model", owned_by })) };
		const { models, urls } = await load(() => Response.json(plain));
		expect(urls).toEqual(["http://fixture.invalid/v1/models?include=accounts"]);
		// openai/gpt-6.1-sol, the model's own provider.
		expect(models["gpt-6.1-sol"]?.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 0 }],
		});
		// google/gemini-3.8-flash: it has no cache write price, so 0.
		expect(models["gemini-3.8-flash"]?.cost).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 });
		// Devin's own price, which only providers.dev has (models.dev lists the entry without one).
		expect(models["swe-2"]?.cost).toMatchObject({ input: 3, output: 15, cacheRead: 0.3 });
		// Names providers.dev does not know: 0.
		expect(models.opus?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(models["house-model"]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		// A Provimux with its figures off or none held, and one that cannot list at all, price the same way.
		const off = recorded();
		off.figures = { contract: 1, state: "off", entries: off.figures.entries };
		for (const data of off.data) for (const account of data.accounts) delete account.answered;
		expect((await load(provimux(off))).models).toEqual(models);
		expect((await load(() => new Response("no", { status: 404 }))).models).toEqual(models);
	});

	it("a price providers.dev gives as unknown is 0, never filled from elsewhere", async () => {
		const body = recorded();
		const gpt = body.figures.entries["openai-codex/gpt-6.1-sol"].price;
		gpt.input = null;
		gpt.cache_write = [];
		// The API's own unknown: Devin states no cache read price for gemini-3-8-flash.
		row(body, "gemini-3.8-flash").accounts[0].answered = [{ entry: "devin/gemini-3-8-flash", on: "2026-11-26" }];
		const { models } = await load(provimux(body));
		expect(models["gpt-6.1-sol"]?.cost).toEqual({
			input: 0,
			output: 10,
			cacheRead: 0.1,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 0 }],
		});
		expect(models["gemini-3.8-flash"]?.cost).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0 });
	});

	it("Fast mode: the price with providers.dev's rules for the priority tier, on a model sent with it", async () => {
		const { models } = await load(provimux(), true);
		// openai-codex/gpt-6.2-sol takes openai/gpt-6.2-sol's rule: every text price twice, the tier too.
		expect(models["gpt-6.2-sol"]?.cost).toEqual({
			input: 4,
			output: 20,
			cacheRead: 0.2,
			cacheWrite: 5,
			tiers: [{ inputTokensAbove: 272_000, input: 8, output: 30, cacheRead: 0.4, cacheWrite: 0 }],
		});
		// A model without the tier keeps its price in Fast mode.
		expect(models.opus?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		// Without figures, the same rule on the price found by the id.
		const plain = { data: recorded().data.map(({ id, owned_by }) => ({ id, object: "model", owned_by })) };
		expect((await load(() => Response.json(plain), true)).models["gpt-6.2-sol"]?.cost.input).toBe(4);
	});
});

describe("the review's five cases", () => {
	it("1 and 2: the limits are the gateway's, never the figures' 128k output or 1M window", async () => {
		const { models } = await load(provimux());
		// The figures give 128000 out and up to 1M in for these entries; the routes behind the names cap lower.
		for (const [id, model] of Object.entries(models)) {
			expect({ id, contextWindow: model.contextWindow, maxTokens: model.maxTokens }).toEqual({
				id,
				...GATEWAY_LIMITS[id],
			});
		}
		expect(models["gpt-6.2-sol"]?.maxTokens).toBe(64_000);
		expect(models.opus?.contextWindow).toBe(200_000);
	});

	it("3: an alias takes its entry's whole price; a field the entry leaves unknown is 0, not a rate from elsewhere", async () => {
		const body = recorded();
		body.figures.entries["claude-subscription/claude-opus-5-5"].price.output = null;
		const { models } = await load(provimux(body));
		// `opus` is a name providers.dev does not know (0 by the id); its entry is priced, its unknown output is 0.
		expect(models.opus?.cost).toEqual({ input: 4, output: 0, cacheRead: 0.2, cacheWrite: 5 });
	});

	it("4: tiers as published: sparse, at 0, and a cache read above a size, none mixed with another source", () => {
		const cost = figuresCost({
			input: 1,
			output: 5,
			cache_read: 0.1,
			cache_write: [
				{ lifetime_s: 3600, price: 2 },
				{ lifetime_s: 300, price: 1.25 },
			],
			tiers: [
				{ input_tokens_above: 200_000, input: 2, output: null, cache_read: 0.25, cache_write: null },
				{ input_tokens_above: 0, input: 1, output: 5, cache_read: null, cache_write: 1.25 },
				{ input_tokens_above: 200_000, input: 99, output: 99, cache_read: 99, cache_write: 99 },
				{ input_tokens_above: -1, input: 99 },
				{ input_tokens_above: 1.5, input: 99 },
			],
		});
		expect(cost).toEqual({
			input: 1,
			output: 5,
			cacheRead: 0.1,
			cacheWrite: 1.25,
			tiers: [
				{ inputTokensAbove: 0, input: 1, output: 5, cacheRead: 0, cacheWrite: 1.25 },
				{ inputTokensAbove: 200_000, input: 2, output: 0, cacheRead: 0.25, cacheWrite: 0 },
			],
		});
	});

	it("5: an alias whose first account answered Opus and Haiku is priced as Opus, not as the newest answer", async () => {
		const body = recorded();
		row(body, "opus").accounts[0].answered = [
			{ entry: "anthropic/claude-haiku-5-5", on: "2026-11-27" },
			{ entry: "claude-subscription/claude-opus-5-5", on: "2026-11-26" },
		];
		const { models } = await load(provimux(body));
		expect(models.opus?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
	});
});

describe("nothing from models.dev", () => {
	it("no load in this file asked models.dev, and no extension names its address", () => {
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.filter((url) => url.includes("models.dev"))).toEqual([]);
		const dir = new URL("../extensions/", import.meta.url);
		for (const file of readdirSync(dir)) {
			expect({ file, names: readFileSync(new URL(file, dir), "utf8").includes("https://models.dev") }).toEqual({
				file,
				names: false,
			});
		}
	});
});

describe("reading providers.dev's prices", () => {
	const entry = (provider: string, model: string) => PROVIDERS_DEV[provider].models[model];

	it("the API's published statement, not the models.dev-shaped cost beside it", () => {
		// openai-codex/gpt-6.2-sol: its own `cost` says 0 (a subscription); providers.dev publishes the API price.
		expect(entry("openai-codex", "gpt-6.2-sol").cost.text.input.price).toBe(0);
		expect(catalogCost(entry("openai-codex", "gpt-6.2-sol"))).toMatchObject({
			input: 2,
			output: 10,
			cacheWrite: 2.5,
		});
		// No price published (a subscription with no reference): no record, so the id finds another entry or none.
		expect(catalogCost(entry("claude-subscription", "claude-opus-5-5"))).toBeUndefined();
		// Such a subscription is recorded at its maker's API entry's price, the twin named; one with none is not.
		const records = recordsFromCatalog(PROVIDERS_DEV);
		expect(records["claude-subscription"]?.["claude-opus-5-5"]).toEqual({
			...records.anthropic?.["claude-opus-5-5"],
			twin: "anthropic/claude-opus-5-5",
		});
		expect(records["github-copilot"]?.["mai-code-2"]).toBeUndefined();
		// The maker's entry keeps the id's case (MiniMax-M2.5); the canonical model names another id (Kimi's).
		const sub = (canonical?: string) => ({
			...(canonical ? { canonical_id: canonical } : {}),
			providers_dev: {
				access: "subscription",
				pricing: { billing: "not_applicable" },
				safe: { price: { source: null } },
			},
		});
		const api = (input: number) => ({
			providers_dev: {
				access: "api",
				safe: { price: { source: "providers.dev", sources: [{ source: "providers.dev", input, output: 1 }] } },
			},
		});
		const plans = recordsFromCatalog({
			minimax: { models: { "MiniMax-M2.5": api(0.3) } },
			moonshotai: { models: { "kimi-k2.7-code": api(1.9) } },
			"minimax-coding-plan": { models: { "MiniMax-M2.5": sub() } },
			"kimi-code-plan": { models: { "kimi-for-coding": sub("moonshotai/kimi-k2.7-code") } },
		});
		expect(plans["minimax-coding-plan"]?.["MiniMax-M2.5"]).toMatchObject({
			twin: "minimax/MiniMax-M2.5",
			cost: { input: 0.3 },
		});
		expect(plans["kimi-code-plan"]?.["kimi-for-coding"]).toMatchObject({ twin: "moonshotai/kimi-k2.7-code" });
		expect(catalogCost(null)).toBeUndefined();
	});

	it("Fast rules: the priority tier alone, read or not at all", () => {
		expect(fastRules(entry("openai", "gpt-6.2-sol"))).toEqual([{ field: "*", op: "multiply", amount: 2 }]);
		expect(fastRules(entry("anthropic", "claude-opus-5-5"))).toBeUndefined();
		const rule = (when: unknown, meter = "text.*", operation = "multiply") => ({
			providers_dev: { pricing: { rules: [{ when, meter, operation, amount: 2 }] } },
		});
		const priority = { kind: "predicate", field: "request.service_tier", op: "eq", value: "priority" };
		// The priority tier with another condition beside it: no Fast rate is known.
		const both = { kind: "all", conditions: [priority, { kind: "predicate", field: "request.context_tokens" }] };
		expect(fastRules(rule(both))).toBeUndefined();
		expect(fastRules(rule(priority, "text.output"))).toEqual([{ field: "output", op: "multiply", amount: 2 }]);
		expect(fastRules(rule(priority, "audio.*"))).toBeUndefined();
		expect(
			applyFast({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, [
				{ field: "*", op: "multiply", amount: 2 },
				{ field: "input", op: "set", amount: 7 },
			]),
		).toEqual({ input: 7, output: 4, cacheRead: 6, cacheWrite: 8 });
	});

	it("the dearest: each field's highest rate over base and tiers, input first; of a full tie, the first id", () => {
		const a = { input: 1, output: 9, cacheRead: 0, cacheWrite: 0 };
		const b = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 };
		// Equal to b at the base, dearer above a size: its highest input is 3.
		const c = { ...b, tiers: [{ inputTokensAbove: 9, input: 3, output: 1, cacheRead: 0, cacheWrite: 0 }] };
		const priced = [
			{ entry: "x/a", cost: a },
			{ entry: "x/b", cost: b },
			{ entry: "x/c", cost: c },
		];
		expect(dearest(priced)).toBe(c);
		expect(dearest([...priced].reverse())).toBe(c);
		// A full tie: the first entry id in alphabetical order, whatever the order given.
		const twin = { ...b };
		expect(
			dearest([
				{ entry: "z/b", cost: twin },
				{ entry: "x/b", cost: b },
			]),
		).toBe(b);
		expect(
			dearest([
				{ entry: "x/b", cost: b },
				{ entry: "z/b", cost: twin },
			]),
		).toBe(b);
		expect(dearest([])).toBeUndefined();
	});

	it("names every entry the first account's answers named, once each, and no other account's", () => {
		expect(
			firstAccountEntries([
				{
					provider: "a",
					kind: "oauth",
					answered: [{ entry: "x/y" }, { entry: null }, { entry: "x/z" }, { entry: "x/y" }],
				},
			]),
		).toEqual(["x/y", "x/z"]);
		expect(
			firstAccountEntries([
				{ provider: "a", kind: "oauth", answered: [] },
				{ provider: "b", kind: "apikey", answered: [{ entry: "x/y" }] },
			]),
		).toEqual([]);
		expect(firstAccountEntries(undefined)).toEqual([]);
	});
});

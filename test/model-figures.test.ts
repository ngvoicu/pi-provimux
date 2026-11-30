import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstAccountEntry, withEntryFigures } from "../extensions/figures.ts";
import { loadMappedModels, type PiProviderModel } from "../extensions/lib.ts";

// The model list Provimux's contract 1 gives as its example (`/v1/models?include=accounts,figures`), as recorded.
const RECORDED = JSON.parse(readFileSync(new URL("./fixtures/provimux-models-figures.json", import.meta.url), "utf8"));
const recorded = () => structuredClone(RECORDED) as { data: any[]; figures: any };

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

// models.dev's prices for the same models: other numbers than providers.dev's, so each field shows its source.
const MODELS_DEV = {
	anthropic: {
		models: {
			"claude-opus-5-5": { cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } },
			"claude-opus-4-8": { cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 } },
		},
	},
	openai: {
		models: {
			"gpt-6.1-sol": {
				cost: {
					input: 1.25,
					output: 10,
					cache_read: 0.125,
					tiers: [{ input: 2.5, output: 20, tier: { size: 300_000 } }],
				},
				experimental: { modes: { fast: { cost: { input: 2.5, output: 20, cache_read: 0.25 } } } },
			},
			"gpt-6.2-sol": {
				cost: { input: 1.5, output: 12, cache_read: 0.15 },
				experimental: { modes: { fast: { cost: { input: 3, output: 24, cache_read: 0.3 } } } },
			},
		},
	},
};

// The gateway's own Codex-client list: where the context window and output limit come from without figures.
const CODEX_LIST = {
	models: [
		{ slug: "opus", context_window: 200_000, max_tokens: 64_000 },
		{ slug: "claude-opus-5-5", context_window: 200_000, max_tokens: 64_000 },
		{ slug: "claude-opus-4-8", context_window: 200_000, max_tokens: 32_000 },
		{ slug: "gpt-6.1-sol", context_window: 400_000, max_tokens: 100_000, service_tiers: ["priority"] },
		{ slug: "gpt-6.2-sol", context_window: 400_000, max_tokens: 100_000, service_tiers: ["priority"] },
		{ slug: "fast-or-deep", context_window: 200_000 },
		{ slug: "house-model" },
	],
};

/**
 * Loads the models as Pi registers them, from a gateway whose `?include=accounts` list is `list(url)`, and returns them
 * by id with the list URLs asked.
 */
async function load(list: (url: string) => Response, fast = false) {
	const urls: string[] = [];
	vi.stubGlobal("fetch", async (input: unknown) => {
		const url = String(input);
		if (url.includes("models.dev")) return Response.json(MODELS_DEV);
		if (url.includes("client_version")) return Response.json(CODEX_LIST);
		urls.push(url);
		return list(url);
	});
	const loaded = await loadMappedModels(
		"http://fixture.invalid",
		"k",
		fast,
		// Its own models.dev cache: each load reads the prices above.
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

/** The same gateway's models as the figures leave them: models.dev's prices, the gateway's limits. */
const today = async () => {
	const body = recorded();
	for (const row of body.data) for (const account of row.accounts) delete account.answered;
	return (await load(() => Response.json({ data: body.data }))).models;
};

describe("models registered with providers.dev's figures", () => {
	it("figures present: the first account's entry gives the price, the tiers, the context window and max output", async () => {
		const { models, urls } = await load(provimux());
		expect(urls).toEqual([
			"http://fixture.invalid/v1/models?include=accounts",
			"http://fixture.invalid/v1/models?include=accounts,figures",
		]);
		// opus: first the login (claude-subscription/claude-opus-5-5, the API list price as a reference).
		expect(models.opus).toEqual({
			cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
		// A tier's null cache write is the base price.
		expect(models["gpt-6.1-sol"]).toEqual({
			cost: {
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 2.5,
				tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 2.5 }],
			},
			contextWindow: 921_500,
			maxTokens: 128_000,
		});
	});

	it("a fallback chain takes the figures of the account tried first, whatever the others answered", async () => {
		const body = recorded();
		// The API key that follows the login is priced otherwise: opus keeps its login's figures.
		body.figures.entries["anthropic/claude-opus-5-5"].price.input = 99;
		body.figures.entries["anthropic/claude-opus-5-5"].input_window.tokens = 7;
		const { models } = await load(provimux(body));
		expect(models.opus?.cost.input).toBe(4);
		expect(models.opus?.contextWindow).toBe(1_000_000);
		// fast-or-deep: two keys at one priority; the first listed answered with anthropic/claude-opus-5-5.
		expect(models["fast-or-deep"]?.cost.input).toBe(99);
		// The first account's newest answer named an entry with no figures: as before, not the next account's.
		body.data.find((row) => row.id === "opus").accounts[0].answered = [{ entry: "claude-subscription/unknown" }];
		body.figures.entries["anthropic/claude-opus-5-5"].price.input = 4;
		expect((await load(provimux(body))).models.opus).toEqual((await today()).opus);
	});

	it("a field the figures leave null keeps models.dev's price or the gateway's limit", async () => {
		const body = recorded();
		const gpt = body.figures.entries["openai-codex/gpt-6.1-sol"];
		gpt.price.input = null;
		gpt.price.cache_read = null;
		gpt.price.cache_write = [];
		gpt.price.tiers = [];
		gpt.input_window.tokens = null;
		const { models } = await load(provimux(body));
		expect(models["gpt-6.1-sol"]).toEqual({
			cost: {
				input: 1.25,
				output: 10,
				cacheRead: 0.125,
				cacheWrite: 0,
				tiers: [{ inputTokensAbove: 300_000, input: 2.5, output: 20, cacheRead: 0.125, cacheWrite: 0 }],
			},
			contextWindow: 400_000,
			maxTokens: 128_000,
		});
	});

	it("models without a recorded entry, or whose newest answer named none, are registered as before", async () => {
		const before = await today();
		const { models } = await load(provimux());
		// claude-opus-4-8: its login has not answered; house-model: its newest answer named no entry.
		expect(models["claude-opus-4-8"]).toEqual(before["claude-opus-4-8"]);
		expect(models["house-model"]).toEqual(before["house-model"]);
		expect(before["claude-opus-4-8"]).toEqual({
			cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});
	});

	it("Fast mode keeps models.dev's Fast price on a model sent with the service tier; the limits are the figures'", async () => {
		const { models } = await load(provimux(), true);
		expect(models["gpt-6.2-sol"]).toEqual({
			cost: { input: 3, output: 24, cacheRead: 0.3, cacheWrite: 0 },
			contextWindow: 922_000,
			maxTokens: 128_000,
		});
		// A model without the tier takes the figures' price in Fast mode too.
		expect(models.opus?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
	});
});

describe("models registered as before", () => {
	it("no figures (a Provimux without them, or with them off): models.dev's prices, the gateway's limits", async () => {
		const before = await today();
		// An alias models.dev does not know is free, as before; a name it knows has its price.
		expect(before.opus).toEqual({
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		expect(before["gpt-6.1-sol"]?.cost.input).toBe(1.25);
		const off = recorded();
		off.figures = { contract: 1, state: "off", entries: off.figures.entries };
		expect((await load(provimux(off))).models).toEqual(before);
		const none = recorded();
		delete none.figures;
		expect((await load(provimux(none))).models).toEqual(before);
	});

	it("plain CLIProxyAPI: one plain list read, models.dev's prices, the gateway's limits", async () => {
		const plain = { data: recorded().data.map(({ id, owned_by }) => ({ id, object: "model", owned_by })) };
		const { models, urls } = await load(() => Response.json(plain));
		expect(urls).toEqual(["http://fixture.invalid/v1/models?include=accounts"]);
		expect(models).toEqual(await today());
		// A CLIProxyAPI that cannot list at all: the same.
		expect((await load(() => new Response("no", { status: 404 }))).models).toEqual(await today());
	});
});

describe("an entry's figures on a model", () => {
	const model = {
		cost: {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			tiers: [{ inputTokensAbove: 9, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }],
		},
		contextWindow: 10,
		maxTokens: 5,
	};

	it("leaves the model as it is for an entry that is not one, or with the price not wanted", () => {
		expect(withEntryFigures(model, null, true)).toBe(model);
		const entry = { price: { input: 7, output: 8 }, input_window: { tokens: 20 }, max_output: { tokens: 0 } };
		expect(withEntryFigures(model, entry, false)).toEqual({ ...model, contextWindow: 20 });
	});

	it("takes no negative, fractional or non-numeric figure", () => {
		const entry = {
			price: {
				input: -1,
				output: "2",
				cache_write: [
					{ lifetime_s: null, price: null },
					{ lifetime_s: 300, price: 6 },
				],
			},
			input_window: { tokens: 1.5 },
			max_output: { tokens: -3 },
		};
		expect(withEntryFigures(model, entry, true)).toEqual({ ...model, cost: { ...model.cost, cacheWrite: 6 } });
	});

	it("names the first account's newest recorded entry only", () => {
		expect(
			firstAccountEntry([{ provider: "a", kind: "oauth", answered: [{ entry: "x/y" }, { entry: "x/z" }] }]),
		).toBe("x/y");
		expect(
			firstAccountEntry([
				{ provider: "a", kind: "oauth", answered: [] },
				{ provider: "b", kind: "apikey", answered: [{ entry: "x/y" }] },
			]),
		).toBeUndefined();
		expect(
			firstAccountEntry([{ provider: "a", kind: "oauth", answered: [{ entry: null }, { entry: "x/y" }] }]),
		).toBeUndefined();
		expect(firstAccountEntry(undefined)).toBeUndefined();
	});
});

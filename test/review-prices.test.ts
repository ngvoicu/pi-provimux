// The second review's replays (findings 5, 6, 7 and 9), on the recorded fixtures: providers.dev's API as published on
// 2026-11-30 (dataset 6f588fc29e74c004, cut to the entries used) and a model cache as 105.0.10 wrote it.
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculateCost } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
	loadMappedModels,
	MODELS_CACHE_FILE_NAME,
	type PiProviderModel,
	resolveMappedModels,
} from "../extensions/lib.ts";
import { buildPriceCatalog, recordsFromCatalog } from "../extensions/prices.ts";

const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const catalog: Record<string, { id: string; models: Record<string, unknown> }> = json(
	"./fixtures/providers-dev-api.json",
);
const held = json("./fixtures/provimux-models-figures.json");
const dir = () => mkdtempSync(join(tmpdir(), "price-"));
/** providers.dev's API with only these entries. */
const slice = (refs: string[]) =>
	Object.fromEntries(
		Object.entries(catalog).flatMap(([provider, value]) => {
			const models = Object.fromEntries(
				Object.entries(value.models).filter(([model]) => refs.includes(`${provider}/${model}`)),
			);
			return Object.keys(models).length > 0 ? [[provider, { id: provider, models }]] : [];
		}),
	);
const base = "http://fixture.invalid";

afterEach(() => {
	vi.unstubAllGlobals();
});

function stub(slugs: string[], data: unknown[], figures: unknown, source: unknown) {
	vi.stubGlobal("fetch", async (input: unknown) => {
		const url = String(input);
		if (url === "https://providers.dev/api.json") {
			if (!source) throw new Error("offline");
			return Response.json(source);
		}
		if (url.includes("client_version"))
			return Response.json({
				models: slugs.map((slug) => ({
					slug,
					max_tokens: 64000,
					context_window: 1000000,
					service_tiers: ["priority"],
				})),
			});
		if (url.startsWith(`${base}/v1/models?include=accounts`))
			return Response.json({ data, ...(url.endsWith(",figures") ? { figures } : {}) });
		throw new Error(`unexpected ${url}`);
	});
}
const row = (id: string, refs: string[]) => ({
	id,
	owned_by: "fixture",
	accounts: [{ provider: "openai", kind: "apikey", answered: refs.map((entry) => ({ entry, on: "2026-11-26" })) }],
});
const bill = (model: PiProviderModel, input: number) =>
	calculateCost(model as never, { input, output: 0, cacheRead: 0, cacheWrite: 0, cost: {} } as never).total;

it("finding 5: Sonnet and GPT on OpenRouter, in either order, are priced as GPT (dearer above 272k)", async () => {
	const sonnet = "openrouter/anthropic/claude-sonnet-5.5";
	const gpt = "openrouter/openai/gpt-6.1-sol";
	const costs: number[] = [];
	for (const refs of [
		[sonnet, gpt],
		[gpt, sonnet],
	]) {
		stub(["alias"], [row("alias", refs)], { contract: 1, state: "held", entries: {} }, slice(refs));
		const [model] = (await loadMappedModels(base, "fixture", false, dir())).models;
		expect(model?.cost).toEqual(buildPriceCatalog(recordsFromCatalog(slice([gpt]))).byEntry.get(gpt)?.cost);
		costs.push(bill(model as PiProviderModel, 300_000));
	}
	expect(costs).toEqual([1.2, 1.2]);
});

it("finding 6: with the gateway's figures off, the history is ignored: opus is looked up by its name, and is 0", async () => {
	const api = slice(["claude-subscription/claude-opus-5-5", "anthropic/claude-opus-5-5"]);
	// Provimux keeps `answered` with its figures off: opus's login still names claude-subscription/claude-opus-5-5.
	expect(held.data.find((item: { id: string }) => item.id === "opus").accounts[0].answered).not.toEqual([]);
	stub(["opus"], held.data, { contract: 1, state: "off", entries: {} }, api);
	const [model] = (await loadMappedModels(base, "fixture", false, dir())).models;
	expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

it("finding 7: a named entry missing from the figures with no API twin is 0, not the shown name's price", async () => {
	const id = "gpt-6.2-sol";
	const sub = "github-copilot/mai-code-2";
	stub([id], [row(id, [sub])], { contract: 1, state: "held", entries: {} }, slice([`openai/${id}`, sub]));
	const [model] = (await loadMappedModels(base, "fixture", false, dir())).models;
	expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

it("finding 7: alibaba-coding-plan/qwen3.6-plus is counted at alibaba/qwen3.6-plus's API price", async () => {
	const sub = "alibaba-coding-plan/qwen3.6-plus";
	const twin = "alibaba/qwen3.6-plus";
	const api = slice([sub, twin]);
	const sample = { billing: "unknown", input: null, output: null, cache_read: null, cache_write: [], tiers: [] };
	stub(["alias"], [row("alias", [sub])], { contract: 1, state: "held", entries: { [sub]: { price: sample } } }, api);
	const [model] = (await loadMappedModels(base, "fixture", false, dir())).models;
	expect(model?.cost).toEqual(buildPriceCatalog(recordsFromCatalog(api)).byEntry.get(twin)?.cost);
	expect(model?.cost).toMatchObject({ input: 0.5, output: 3 });
});

it("finding 9: a 105.0.10 model cache (models.dev's prices) gives no $0.75 for gemini-3-8-flash", async () => {
	const id = "gemini-3-8-flash";
	const cacheDir = dir();
	copyFileSync(
		new URL("./fixtures/provimux-models-105.0.10.json", import.meta.url),
		join(cacheDir, MODELS_CACHE_FILE_NAME),
	);
	stub([id], [{ id }], undefined, slice([`devin/${id}`]));
	const first = await resolveMappedModels(cacheDir, base, "fixture", { fastMode: false });
	expect(first.fromCache).toBe(true);
	expect(first.loaded.models[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	// The refresh that follows a start from the cache registers providers.dev's price.
	const fresh = await resolveMappedModels(cacheDir, base, "fixture", { fastMode: false, forceRefresh: true });
	expect(fresh.loaded.models[0]?.cost.input).toBe(1.5);
	expect(
		(await resolveMappedModels(cacheDir, base, "fixture", { fastMode: false })).loaded.models[0]?.cost.input,
	).toBe(1.5);
});

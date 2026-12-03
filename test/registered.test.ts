// What pi-provimux registers in Pi for each of the gateway's models: every value from providers.dev, read by its rules,
// for the entries the gateway names, and nothing else. providers.dev answers with its worked examples' dataset.
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FastModeController } from "../extensions/fast.ts";
import {
	applyFastMode,
	loadMappedModels,
	type MappedModels,
	type PiProviderModel,
	piCostOf,
	requestLifetime,
	tierPricePublished,
} from "../extensions/lib.ts";
import { fetchDataset } from "../extensions/providers-dev.ts";
import { gatewayRoute, priceSizes, registeredValues } from "../extensions/registered.ts";
import { exampleDataset, providersDevAnswer, type WorkedExamples } from "./providers-dev-fixture.ts";
import { includeOf, served } from "./provimux-fixture.ts";

beforeEach(() => {
	// The examples' instant: before acme/acme-large's dated change of 2027-02-01.
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2027-01-10T06:00:00.000Z"));
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** An account of the gateway's contract-2 list (`?include=entries`). */
const account = (kind: "oauth" | "apikey", answered: string[], extra: Record<string, unknown> = {}) => ({
	provider: kind === "oauth" ? "acme" : "openai-compatible-acme",
	kind,
	priority: 0,
	answered: answered.map((entry) => ({ entry, on: "2027-01-09" })),
	...extra,
});

/** The gateway's Codex-client list: what it serves and how; its limits, levels and kinds are never read as values. */
const CODEX_LIST = {
	models: [
		{ slug: "acme-large", context_window: 1_000_000, max_tokens: 16_384, supported_reasoning_levels: ["minimal"] },
		{ slug: "acme-fast", service_tiers: ["priority"], input_modalities: ["text", "image"] },
		{ slug: "acme-old" },
		{ slug: "acme-pair" },
		{ slug: "unnamed", context_window: 272_000, max_tokens: 128_000 },
	],
};

const ACCOUNTS: Record<string, unknown[]> = {
	"acme-large": [account("oauth", ["acme/acme-large"])],
	"acme-fast": [account("apikey", ["acme/acme-fast"])],
	"acme-old": [account("oauth", ["acme-plan/acme-old"])],
	// A login and its API fallback, each named: R8.
	"acme-pair": [account("oauth", ["acme-plan/acme-large"]), account("apikey", ["acme/acme-small"])],
	// Listed, and its account's answers named nothing yet.
	unnamed: [account("oauth", [])],
};

interface Loaded {
	models: Record<string, PiProviderModel>;
	asked: string[];
	namesEntries: boolean | undefined;
	effortGaps: MappedModels["effortGaps"];
}

async function load(
	options: {
		fast?: false | true | "ultrafast";
		accounts?: Record<string, unknown[]> | null;
		data?: WorkedExamples["dataset"] & { full?: Record<string, unknown> };
		/** providers.dev cannot be reached. */
		unreachable?: boolean;
		claude?: "off" | "on";
		owners?: Record<string, string>;
		agentDir?: string;
	} = {},
): Promise<Loaded> {
	const data = options.data ?? exampleDataset();
	const accounts = options.accounts === undefined ? ACCOUNTS : options.accounts;
	const asked: string[] = [];
	vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
		const url = String(input);
		if (options.unreachable && url.startsWith("https://providers.dev/")) throw new TypeError("fetch failed");
		const answer = providersDevAnswer(data, url, asked, 200, init);
		if (answer) return answer;
		if (url.includes("client_version")) return Response.json(CODEX_LIST);
		if (includeOf(url)) {
			// Plain CLIProxyAPI: its plain list, whatever is asked.
			if (accounts === null) return Response.json({ data: CODEX_LIST.models.map((model) => ({ id: model.slug })) });
			// Provimux, as it serves contract 2 (include=entries): expected and adds on a row with a marker.
			return Response.json(
				served({
					data: CODEX_LIST.models.map((model) => ({
						id: model.slug,
						owned_by: options.owners?.[model.slug] ?? "acme",
						accounts: accounts[model.slug] ?? [],
					})),
				}),
			);
		}
		throw new Error(`not answered: ${url}`);
	});
	const loaded = await loadMappedModels(
		"http://fixture.invalid",
		"k",
		options.fast ?? false,
		options.agentDir ?? mkdtempSync(join(tmpdir(), "pi-provimux-registered-")),
		undefined,
		options.claude ?? "off",
	);
	return {
		models: Object.fromEntries(loaded.models.map((model) => [model.id, model])),
		asked,
		namesEntries: loaded.namesEntries,
		effortGaps: loaded.effortGaps,
	};
}

describe("every value from providers.dev, for the entry the gateway names", () => {
	it("one entry: its price, window, output limit, levels and kinds of input; never the gateway's", async () => {
		const { models } = await load();
		const large = models["acme-large"]!;
		// The entry's default lifetime (5m) gives the write price; above 200,000 tokens its published tier, a part the
		// tier leaves unknown kept from below (R3). The gateway's 1,000,000 and 16,384 are not read.
		expect(large.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
		});
		expect(large.contextWindow).toBe(400_000);
		expect(large.maxTokens).toBe(64_000);
		expect(large.input).toEqual(["text", "image"]);
		expect(large.reasoning).toBe(true);
		// The listing's levels, and no other: the gateway's "minimal" is not offered.
		expect(large.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
		expect(large.entries).toEqual(["acme/acme-large"]);
	});

	it("a price by size: Pi's tiers are the entry's published tiers, every part filled", async () => {
		const { models } = await load();
		expect(models["acme-fast"]!.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 100_000, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
		});
	});

	it("a login and its API fallback (R8): the smallest limits, the dearest entry's whole price", async () => {
		const { models } = await load();
		const pair = models["acme-pair"]!;
		// acme-plan/acme-large (reference: acme/acme-large's price) over acme/acme-small, at every size.
		expect(pair.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
		});
		// acme/acme-small's entry states no window: its listing's (R7), the smaller of the two.
		expect(pair.contextWindow).toBe(120_000);
		expect(pair.maxTokens).toBe(32_000);
		expect(pair.entries).toEqual(["acme-plan/acme-large", "acme/acme-small"]);
	});

	// The review's case (R8): a named login and an eligible API account with neither answered nor expected. The key may
	// answer, as something of which nothing is known: no smallest limit and no dearest price can be told.
	it("a named account and one that names nothing: every value unknown, not the named account's", async () => {
		const { models } = await load({
			accounts: { ...ACCOUNTS, "acme-large": [account("oauth", ["acme/acme-large"]), account("apikey", [])] },
		});
		const large = models["acme-large"]!;
		expect(large.contextWindow).toBe(0);
		expect(large).toMatchObject({ maxTokens: 0, compat: { supportsMaxOutputTokens: false } });
		expect(large.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(large.reasoning).toBe(false);
		expect(large.entries).toEqual(["acme/acme-large"]);
	});

	it("a subscription with no price to count it at (not_applicable): price 0; its output limit from the listing (R7)", async () => {
		const { models } = await load();
		const old = models["acme-old"]!;
		expect(old.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(old.contextWindow).toBe(100_000);
		expect(old.maxTokens).toBe(16_000);
		// Where neither the entry nor the listing states it: unknown, 0, and no output limit sent.
		const data = exampleDataset();
		data.listings = data.listings.filter((one) => one.provider !== "acme-plan");
		expect((await load({ data })).models["acme-old"]).toMatchObject({
			maxTokens: 0,
			compat: { supportsMaxOutputTokens: false },
		});
	});

	it("a model no answer has named: every value unknown, whatever the gateway lists for it", async () => {
		const { models } = await load();
		const unnamed = models.unnamed!;
		expect(unnamed.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(unnamed.contextWindow).toBe(0);
		expect(unnamed).toMatchObject({ maxTokens: 0, compat: { supportsMaxOutputTokens: false } });
		expect(unnamed).not.toHaveProperty("serviceTiers");
		expect(unnamed.reasoning).toBe(false);
		expect(unnamed.thinkingLevelMap).toBeUndefined();
		expect(unnamed.input).toEqual(["text"]);
		expect(unnamed.entries).toEqual([]);
	});

	it("the entry the gateway expects for an account (D2) before any answer names one", async () => {
		const { models } = await load({
			accounts: { ...ACCOUNTS, unnamed: [account("oauth", [], { expected: "acme/acme-large" })] },
		});
		expect(models.unnamed!.contextWindow).toBe(400_000);
		expect(models.unnamed!.entries).toEqual(["acme/acme-large"]);
	});

	it("what the gateway states it adds (the 1-hour cache): the write price of that lifetime", async () => {
		const { models } = await load({
			accounts: {
				...ACCOUNTS,
				"acme-large": [account("oauth", ["acme/acme-large"], { adds: { "cache.retention": "1h" } })],
			},
		});
		expect(models["acme-large"]!.cost.cacheWrite).toBe(4);
	});

	it("adds: {} is nothing added (the default 5m write), an object what is added (1h), null unknown: no write price", async () => {
		const costOf = async (adds: unknown) =>
			(
				await load({
					accounts: { ...ACCOUNTS, "acme-large": [account("oauth", ["acme/acme-large"], { adds })] },
				})
			).models["acme-large"]!.cost;
		const nothing = await costOf({});
		const hour = await costOf({ "cache.retention": "1h" });
		const unknown = await costOf(null);
		expect(nothing.cacheWrite).toBe(2.5);
		expect(hour.cacheWrite).toBe(4);
		// The lifetime the request gets is unknown, so is its write price (0 in Pi); every other part stays.
		expect(unknown).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 0 }],
		});
		// Pi's own 1-hour ask (PI_CACHE_RETENTION=long) does not make it known: the gateway may change it.
		const route = gatewayRoute("acme-large", [
			{ provider: "acme", kind: "oauth", answered: ["acme/acme-large"], adds: null },
		]);
		const situation = { input_tokens: 0, lifetime: "1h", service_tier: null, at: "2027-01-10T06:00:00.000Z" };
		expect(registeredValues(exampleDataset(), route, situation).price.cache_write).toBeNull();
	});

	it("a gateway that names no entry (plain CLIProxyAPI): every model unknown, said by the list, and providers.dev not asked", async () => {
		const { models, asked, namesEntries } = await load({ accounts: null });
		expect(namesEntries).toBe(false);
		expect(asked).toEqual([]);
		for (const model of Object.values(models)) {
			expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			expect(model.contextWindow).toBe(0);
			expect(model).toMatchObject({ maxTokens: 0, compat: { supportsMaxOutputTokens: false } });
		}
	});

	it("an entry ref providers.dev has no summary for: unknown, and no other entry or name is tried", async () => {
		const { models } = await load({
			accounts: { ...ACCOUNTS, "acme-large": [account("oauth", ["acme/acme-large-2"])] },
		});
		expect(models["acme-large"]!.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(models["acme-large"]!.contextWindow).toBe(0);
	});
});

describe("Fast and Ultra Fast: each tier's own published price", () => {
	it("Fast (priority): the tier's rates as published; Ultra Fast, a tier acme/acme-fast's control does not offer: not sent", async () => {
		const standard = (await load()).models["acme-fast"]!;
		const fast = (await load({ fast: true })).models["acme-fast"]!;
		const ultra = (await load({ fast: "ultrafast" })).models["acme-fast"]!;
		expect(standard.serviceTiers).toEqual(["priority"]);
		expect(fast.cost).toEqual({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 });
		// No ultrafast option in the entry's service_tier control: no tier is sent, so the price is the standard one.
		expect(ultra.cost).toEqual(standard.cost);
		// Each saved model holds every tier it offers: a change of mode reprices it without a load.
		expect(applyFastMode({ ...emptyList(), models: [standard] }, true).models[0]!.cost).toEqual(fast.cost);
		expect(applyFastMode({ ...emptyList(), models: [fast] }, false).models[0]!.cost).toEqual(standard.cost);
	});

	it("a tier the entry offers and publishes no price for: offered, counted 0, and marked price unknown", async () => {
		const data = exampleDataset();
		const summary = data.summaries.find((one) => one.ref === "acme/acme-fast")!;
		const control = summary.request_controls.items.find((item: any) => item.id === "service_tier");
		control.options = [...control.options, { value: "ultrafast", attributes: null, settings: null, when: null }];
		const ultra = (await load({ fast: "ultrafast", data })).models["acme-fast"]!;
		expect(ultra.serviceTiers).toEqual(["priority", "ultrafast"]);
		expect(ultra.tierCosts?.ultrafast).toBeNull();
		expect(ultra.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(tierPricePublished(ultra, "ultrafast")).toBe(false);
		expect(tierPricePublished(ultra, "priority")).toBe(true);
		const controller = new FastModeController("ultrafast");
		controller.setServiceTiers([ultra]);
		expect(controller.getServiceTierFor("acme-fast")).toBe("ultrafast");
		expect(controller.isTierPriceUnknown("acme-fast", "ultrafast")).toBe(true);
		expect(controller.isTierPriceUnknown("acme-fast", "priority")).toBe(false);
	});

	it("the tier a model may be sent with is its entry's, not the gateway's list", async () => {
		const { models } = await load({ fast: true });
		// acme-large: the gateway lists no tier and its entry offers none; acme-fast: the gateway lists priority, and so
		// does its entry. A gateway's service_tiers alone offers nothing.
		const controller = new FastModeController(true);
		controller.setServiceTiers(Object.values(models));
		expect(controller.getServiceTierFor("acme-fast")).toBe("priority");
		expect(controller.getServiceTierFor("acme-large")).toBeUndefined();
		expect(controller.getServiceTierFor("unnamed")).toBeUndefined();
	});

	it("a model sent with no tier keeps its price in every mode", async () => {
		const large = (await load({ fast: "ultrafast" })).models["acme-large"]!;
		expect(large.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
		});
		expect(large.tierCosts).toBeUndefined();
	});
});

const emptyList = () => ({ models: [], fastModelIds: [], inferenceBaseUrl: "", modelsUrl: "" });

describe("the Claude Messages format", () => {
	it("needs an output limit from providers.dev: Pi always sends one in that format", async () => {
		const owners = { "acme-large": "anthropic", "acme-old": "anthropic" };
		vi.doMock("@earendil-works/pi-ai/providers/all", () => ({
			getBuiltinModels: () => [
				{
					id: "acme-large",
					compat: { x: 1 },
					thinkingLevelMap: { off: null, low: "l", medium: "m", high: "h", max: "x" },
				},
				{ id: "acme-old", compat: {} },
			],
		}));
		try {
			// acme-plan/acme-old's output limit is only in its listing: without the listing, none.
			const data = exampleDataset();
			data.listings = data.listings.filter((one) => one.provider !== "acme-plan");
			const { models } = await load({ claude: "on", owners, data });
			const large = models["acme-large"]!;
			expect(large.api).toBe("anthropic-messages");
			expect(large.maxTokens).toBe(64_000);
			// Pi's value for each level, for the levels providers.dev lists only (not max).
			// Every level Pi knows, explicitly: the listed ones with Pi's value, every other one unsupported.
			expect(large.thinkingLevelMap).toEqual({
				off: null,
				minimal: null,
				low: "l",
				medium: "m",
				high: "h",
				xhigh: null,
				max: null,
			});
			expect(large.compat).toEqual({ x: 1 });
			// acme-plan/acme-old has no output limit: it stays on the Codex format.
			expect(models["acme-old"]!.api).toBeUndefined();
		} finally {
			vi.doUnmock("@earendil-works/pi-ai/providers/all");
		}
	});

	it("the 1-hour cache Pi asks for with PI_CACHE_RETENTION=long is the lifetime the request carries (R5)", () => {
		expect(requestLifetime("anthropic-messages", { PI_CACHE_RETENTION: "long" })).toBe("1h");
		expect(requestLifetime("anthropic-messages", {})).toBeNull();
		expect(requestLifetime(undefined, { PI_CACHE_RETENTION: "long" })).toBeNull();
		const data = exampleDataset();
		const route = gatewayRoute("acme-large", [
			{ provider: "acme", kind: "oauth", priority: 0, answered: ["acme/acme-large"] },
		]);
		const at = "2027-01-10T06:00:00.000Z";
		expect(piCostOf(data, route, { input_tokens: 0, lifetime: "1h", service_tier: null, at }).cacheWrite).toBe(4);
		// From the dated change on, the price from then (R4).
		expect(
			piCostOf(data, route, { input_tokens: 0, lifetime: null, service_tier: null, at: "2027-02-01T00:00:00Z" })
				.input,
		).toBe(3);
	});
});

describe("registeredValues, the function providers.dev's check calls", () => {
	it("keeps to what Pi has a place for: a level Pi has none for is not offered, kinds of input other than text and image neither", () => {
		const data = exampleDataset();
		const row = data.listings
			.find((one) => one.provider === "acme")!
			.models.find((one: any) => one.id === "acme-large");
		row.reasoning.levels = ["none", "default", "low", "ultra"];
		row.input_modalities = ["text", "image", "audio"];
		const route = gatewayRoute("acme-large", [
			{ provider: "acme", kind: "apikey", priority: 0, answered: ["acme/acme-large"] },
		]);
		const values = registeredValues(data, route, {
			input_tokens: 0,
			lifetime: null,
			service_tier: null,
			at: "2027-01-10T06:00:00.000Z",
		});
		expect(values.reasoning_levels).toEqual(["none", "low"]);
		expect(values.input_kinds).toEqual(["text", "image"]);
	});

	it("the effort of the format the model is sent in: responses and messages each read their own item, else the entry's", () => {
		const data = exampleDataset();
		const summary = data.summaries.find((one) => one.ref === "acme/acme-large") as Record<string, unknown>;
		summary.effort = {
			updates: null,
			default: "high",
			default_from: null,
			apis: [{ api: "messages", updates: false, default: "medium", default_from: null }],
		};
		const route = gatewayRoute("acme-large", [
			{ provider: "acme", kind: "apikey", priority: 0, answered: ["acme/acme-large"] },
		]);
		const situation = { input_tokens: 0, lifetime: null, service_tier: null, at: "2027-01-10T06:00:00.000Z" };
		const of = (format: "responses" | "messages") => {
			const values = registeredValues(data, route, situation, format);
			return [values.effort_updates, values.default_effort];
		};
		expect(of("responses")).toEqual([null, "high"]);
		expect(of("messages")).toEqual([false, "medium"]);
	});

	it("the sizes at which a price changes are those the entries publish", () => {
		expect(priceSizes(exampleDataset(), ["acme/acme-fast", "acme/acme-large"])).toEqual([100_000, 200_000]);
		expect(priceSizes(exampleDataset(), [])).toEqual([]);
	});
});

describe("providers.dev's answers, kept a day, asked again with If-None-Match", () => {
	const path = (url: string) => url.replace("https://providers.dev/api/v1", "");
	it("asks by provider only (the provider in full, its listing) and never by model; from disk within a day; owner-only", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-data-"));
		const first = await load({ agentDir });
		expect(first.asked.map(path).sort()).toEqual(
			[
				"/meta",
				"/providers/acme?view=full",
				"/providers/acme-plan?view=full",
				"/listings/acme",
				"/listings/acme-plan",
			].sort(),
		);
		expect(readdirSync(join(agentDir, "tmp"))).toEqual(["providers-dev-data.json"]);
		// Written 0600, like the key file and the saved model list, whatever the umask.
		expect(statSync(join(agentDir, "tmp", "providers-dev-data.json")).mode & 0o777).toBe(0o600);
		const held = JSON.parse(readFileSync(join(agentDir, "tmp", "providers-dev-data.json"), "utf8"));
		expect(held.meta.data.dataset_version).toBe("example000000001");
		expect(held.meta.etag).toMatch(/^".+"$/);
		const second = await load({ agentDir });
		expect(second.asked).toEqual([]);
		expect(second.models["acme-large"]!.contextWindow).toBe(400_000);
	});

	it("a day later: every answer asked again with its ETag; a 304 keeps what is held", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-data-"));
		await load({ agentDir });
		vi.setSystemTime(new Date("2027-01-11T06:00:01.000Z"));
		const later = await load({ agentDir });
		expect(later.asked.length).toBeGreaterThan(0);
		expect(later.asked.every((url) => url.endsWith(" (If-None-Match)"))).toBe(true);
		expect(later.models["acme-large"]!.contextWindow).toBe(400_000);
		// Read again now: within the next day, nothing is asked.
		expect((await load({ agentDir })).asked).toEqual([]);
	});

	it("a changed answer replaces what is held; another dataset asks every answer again", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-data-"));
		await load({ agentDir });
		vi.setSystemTime(new Date("2027-01-11T06:00:01.000Z"));
		const data = exampleDataset();
		data.meta = { ...(data.meta as object), dataset_version: "example000000002" };
		data.summaries.find((one) => one.ref === "acme/acme-large")!.safe.input_window.value = 500_000;
		const changed = await load({ agentDir, data });
		expect(changed.models["acme-large"]!.contextWindow).toBe(500_000);
		const held = JSON.parse(readFileSync(join(agentDir, "tmp", "providers-dev-data.json"), "utf8"));
		expect(held.meta.data.dataset_version).toBe("example000000002");
	});

	// The review's replay: /meta moved from dataset A to B, and the provider's answer could not be read (the listing could).
	it("a partial outage mixes no datasets: the last complete set is used, and its dataset is said", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-outage-"));
		const a = exampleDataset();
		a.meta = { ...(a.meta as object), dataset_version: "A", generated_at: "2027-03-01T00:00:00.000Z" };
		const refs = ["acme/acme-small", "acme/acme-large"];
		const serve = (data: typeof a, failing: RegExp | null) =>
			vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
				const url = String(input);
				if (failing?.test(url)) throw new TypeError("fetch failed");
				return providersDevAnswer(data, url, [], 200, init)!;
			});
		serve(a, null);
		const before = await fetchDataset(agentDir, refs);
		expect(before.held).toEqual({ dataset: "A", generatedAt: "2027-03-01T00:00:00.000Z", latest: true });
		vi.setSystemTime(new Date("2027-03-04T00:00:00.000Z"));
		const b = exampleDataset();
		b.meta = { ...(b.meta as object), dataset_version: "B", generated_at: "2027-03-04T00:00:00.000Z" };
		b.summaries.find((one) => one.ref === "acme/acme-large")!.safe.input_window.value = 500_000;
		b.listings.find((one) => one.provider === "acme")!.models[0].max_output = 1;
		serve(b, /\/providers\//);
		const after = await fetchDataset(agentDir, refs);
		// Dataset A whole: its summaries and its listing, not B's listing beside A's summaries; and said as not the latest.
		expect(after.held).toEqual({ dataset: "A", generatedAt: "2027-03-01T00:00:00.000Z", latest: false });
		expect((after.meta as { dataset_version: string }).dataset_version).toBe("A");
		expect(after.summaries).toHaveLength(a.summaries.filter((one) => one.provider === "acme").length);
		expect(after.listings).toEqual(a.listings.filter((one) => one.provider === "acme"));
		// The read that brings B whole: B.
		serve(b, null);
		vi.setSystemTime(new Date("2027-03-05T00:00:00.000Z"));
		const whole = await fetchDataset(agentDir, refs);
		expect(whole.held).toEqual({ dataset: "B", generatedAt: "2027-03-04T00:00:00.000Z", latest: true });
	});

	it("providers.dev not answering: the copy on disk, however old; none held: unknown", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-data-"));
		await load({ agentDir });
		vi.setSystemTime(new Date("2027-03-01T00:00:00.000Z"));
		const { models } = await load({ agentDir, unreachable: true });
		expect(models["acme-large"]!.contextWindow).toBe(400_000);
		const empty = await load({ agentDir: mkdtempSync(join(tmpdir(), "pi-provimux-data-")), unreachable: true });
		expect(empty.models["acme-large"]!.contextWindow).toBe(0);
	});
});

describe("the effort switch and the default effort, as providers.dev publishes them (the summary's effort, API 1.28.0)", () => {
	type Effort = {
		updates: boolean | null;
		default: string | null;
		apis: Array<{ api: string; updates: boolean | null; default: string | null }>;
	};
	/** The dataset with a summary's `effort` set; undefined: removed, as in a copy from before 1.28.0. */
	const withEffort = (efforts: Record<string, Effort | undefined>, full?: Record<string, unknown>) => {
		const data = exampleDataset() as WorkedExamples["dataset"] & { full?: Record<string, unknown> };
		for (const [ref, effort] of Object.entries(efforts)) {
			const summary = data.summaries.find((one) => one.ref === ref) as Record<string, unknown>;
			if (effort === undefined) delete summary.effort;
			else summary.effort = { ...effort, default_from: null };
		}
		return full ? { ...data, full } : data;
	};
	const effort = (updates: boolean | null, value: string | null, apis: Effort["apis"] = []): Effort => ({
		updates,
		default: value,
		apis,
	});

	it("the entry's effort: Pi's switch and the effort of a request that names none", async () => {
		const loaded = await load({ data: withEffort({ "acme/acme-large": effort(true, "high") }) });
		const large = loaded.models["acme-large"]!;
		expect(large.compat).toEqual({ supportsMidConvoEffort: true });
		expect(large.reasoningDefault).toBe("high");
		expect(loaded.effortGaps?.map((gap) => gap.id)).not.toContain("acme-large");
	});

	it("the item of effort.apis for the model's format (responses) first, then the entry's own", async () => {
		const own = await load({
			data: withEffort({
				"acme/acme-large": effort(true, "high", [{ api: "responses", updates: false, default: "low" }]),
			}),
		});
		expect(own.models["acme-large"]!.compat).toEqual({ supportsMidConvoEffort: false });
		expect(own.models["acme-large"]!.reasoningDefault).toBe("low");
		// An item for another format (messages) is not the model's: the entry's own.
		const other = await load({
			data: withEffort({
				"acme/acme-large": effort(true, "high", [{ api: "messages", updates: false, default: "low" }]),
			}),
		});
		expect(other.models["acme-large"]!.compat).toEqual({ supportsMidConvoEffort: true });
		expect(other.models["acme-large"]!.reasoningDefault).toBe("high");
	});

	it("a coding plan no plan page speaks for: the full record's models.dev default (max) is not read, nothing is sent for it", async () => {
		// The plan's entry, with levels; 105.0.15 read capabilities.reasoning.default of the entry in full and
		// registered max. providers.dev publishes no default for it (effort null): none is registered.
		const full = {
			"acme-plan/acme-large": {
				id: "acme-large",
				capabilities: {
					effort_updates: true,
					reasoning: { supported: true, default: { type: "effort", value: "max" } },
				},
				api: {},
			},
		};
		const loaded = await load({
			data: withEffort({ "acme-plan/acme-large": effort(null, null) }, full),
			accounts: { ...ACCOUNTS, "acme-large": [account("oauth", ["acme-plan/acme-large"])] },
		});
		const large = loaded.models["acme-large"]!;
		expect(large.reasoning).toBe(true);
		expect(large).not.toHaveProperty("reasoningDefault");
		expect(large).not.toHaveProperty("compat");
		expect(loaded.effortGaps).toContainEqual({ id: "acme-large", switchUnknown: true, defaultUnknown: true });
	});

	it("a copy from before 1.28.0 (no effort): unknown, Pi's own behaviour, listed for the report with what is unknown", async () => {
		const loaded = await load({ data: withEffort({ "acme/acme-large": undefined }) });
		const large = loaded.models["acme-large"]!;
		expect(large).not.toHaveProperty("compat");
		expect(large).not.toHaveProperty("reasoningDefault");
		expect(loaded.effortGaps).toContainEqual({ id: "acme-large", switchUnknown: true, defaultUnknown: true });
	});

	it("one of the two unknown: the gap says which", async () => {
		const noDefault = await load({ data: withEffort({ "acme/acme-large": effort(true, null) }) });
		expect(noDefault.models["acme-large"]!.compat).toEqual({ supportsMidConvoEffort: true });
		expect(noDefault.models["acme-large"]).not.toHaveProperty("reasoningDefault");
		expect(noDefault.effortGaps).toContainEqual({ id: "acme-large", switchUnknown: false, defaultUnknown: true });
		const noSwitch = await load({ data: withEffort({ "acme/acme-large": effort(null, "medium") }) });
		expect(noSwitch.models["acme-large"]!.reasoningDefault).toBe("medium");
		expect(noSwitch.effortGaps).toContainEqual({ id: "acme-large", switchUnknown: true, defaultUnknown: false });
	});

	it("several entries (R8): the one they all state; unknown where two differ or one states none", async () => {
		// A login on acme-plan/acme-large, its API fallback on acme/acme-large: both list low to high.
		const pair = async (login: Effort, key: Effort) =>
			(
				await load({
					data: withEffort({ "acme-plan/acme-large": login, "acme/acme-large": key }),
					accounts: {
						...ACCOUNTS,
						"acme-large": [account("oauth", ["acme-plan/acme-large"]), account("apikey", ["acme/acme-large"])],
					},
				})
			).models["acme-large"]!;
		const same = await pair(effort(true, "high"), effort(true, "high"));
		const differ = await pair(effort(true, "high"), effort(false, "low"));
		const silent = await pair(effort(true, "high"), effort(null, null));
		expect([same.reasoning, differ.reasoning, silent.reasoning]).toEqual([true, true, true]);
		expect([same.compat?.supportsMidConvoEffort, same.reasoningDefault]).toEqual([true, "high"]);
		expect([differ.compat?.supportsMidConvoEffort, differ.reasoningDefault]).toEqual([undefined, undefined]);
		expect([silent.compat?.supportsMidConvoEffort, silent.reasoningDefault]).toEqual([undefined, undefined]);
	});
});

describe("Fast with an account whose support is unknown", () => {
	it("an unnamed fallback beside the entry that offers priority: no tier is sent, and the model says why", async () => {
		const { models } = await load({
			fast: true,
			accounts: { ...ACCOUNTS, "acme-fast": [account("oauth", ["acme/acme-fast"]), account("apikey", [])] },
		});
		const fast = models["acme-fast"]!;
		expect(fast.serviceTiers).toBeUndefined();
		expect(fast.serviceTiersUnknown).toBe(true);
		const controller = new FastModeController(true);
		controller.setServiceTiers(Object.values(models));
		expect(controller.getServiceTierFor("acme-fast")).toBeUndefined();
		expect(controller.isTierSupportUnknown("acme-fast")).toBe(true);
		// Every account named: the tier is sent, nothing unknown.
		const named = (await load({ fast: true })).models["acme-fast"]!;
		expect(named.serviceTiers).toEqual(["priority"]);
		expect(named.serviceTiersUnknown).toBeUndefined();
	});
});

describe("Claude's off, only where providers.dev lists none", () => {
	it("Pi offers off for the model, providers.dev lists no none: off is unsupported; listed: Pi's own off", async () => {
		const owners = { "acme-large": "anthropic" };
		vi.doMock("@earendil-works/pi-ai/providers/all", () => ({
			getBuiltinModels: () => [
				{ id: "acme-large", thinkingLevelMap: { off: "o", low: "l", medium: "m", high: "h" } },
			],
		}));
		try {
			const unlisted = (await load({ claude: "on", owners })).models["acme-large"]!;
			expect(unlisted.api).toBe("anthropic-messages");
			expect(unlisted.thinkingLevelMap?.off).toBeNull();
			const data = exampleDataset();
			for (const listing of data.listings)
				for (const row of listing.models) if (row.reasoning?.levels) row.reasoning.levels.unshift("none");
			const listed = (await load({ claude: "on", owners, data })).models["acme-large"]!;
			expect(listed.thinkingLevelMap?.off).toBe("o");
		} finally {
			vi.doUnmock("@earendil-works/pi-ai/providers/all");
		}
	});
});

describe("the last complete dataset is kept until a newer one is complete", () => {
	it("A complete, then B partial, then C partial: the values are still A's", async () => {
		const dir = mkdtempSync(join(tmpdir(), "provimux-partials-"));
		const refs = ["acme/acme-large"];
		const held = [];
		for (const [i, tag] of ["A", "B", "C"].entries()) {
			const data = exampleDataset();
			data.meta = { dataset_version: tag, generated_at: `2027-03-0${1 + i}T00:00:00Z` } as never;
			// After A, the provider's answer cannot be read; its listing and /meta can.
			vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
				const url = String(input);
				if (i > 0 && url.includes("/providers/")) throw new TypeError("fetch failed");
				return providersDevAnswer(data, url, [], 200, init)!;
			});
			const read = await fetchDataset(dir, refs, undefined, Date.UTC(2027, 2, 1) + i * 90_000_000);
			held.push([read.held, read.summaries.length]);
		}
		// A's summaries of the provider asked: as many as the examples' dataset has.
		const acme = exampleDataset().summaries.filter((one) => one.provider === "acme").length;
		expect(held[0]).toEqual([{ dataset: "A", generatedAt: "2027-03-01T00:00:00Z", latest: true }, acme]);
		expect(held[1]).toEqual([{ dataset: "A", generatedAt: "2027-03-01T00:00:00Z", latest: false }, acme]);
		expect(held[2]).toEqual([{ dataset: "A", generatedAt: "2027-03-01T00:00:00Z", latest: false }, acme]);
	});
});

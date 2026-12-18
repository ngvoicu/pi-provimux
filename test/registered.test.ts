// What pi-provimux registers in Pi for each of the gateway's models: every value from providers.dev, read by its
// rules, for the entries the gateway names in Protocol 3, and nothing else.
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FastModeController } from "../extensions/fast.ts";
import type { GatewayAccount } from "../extensions/gateway.ts";
import { CLIENT_PATH } from "../extensions/lifetimes.ts";
import { applyFastMode, loadMappedModels, type MappedModels, type PiProviderModel } from "../extensions/model-map.ts";
import { piCostOf, requestLifetime, tierPricePublished } from "../extensions/model-prices.ts";
import {
	combineRoute,
	priceSizeThresholds,
	type Reading,
	type ReadingJSON,
	ReadingsClient,
	type Ref,
} from "../extensions/readings/index.ts";
import { listChanges } from "../extensions/start-diff.ts";
import {
	catalogOf,
	exampleDataset,
	providersDevAnswer,
	type ReadingsDataset,
	readingOf,
	setRequest,
} from "./providers-dev-fixture.ts";
import { hasProtocol3Header, marker, served, servedRow } from "./provimux-fixture.ts";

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

/** An account spec for the gateway's Protocol-3 list. */
const account = (kind: "oauth" | "apikey", answered: string[], extra: Record<string, unknown> = {}) => ({
	provider: kind === "oauth" ? "acme" : "openai-compatible-acme",
	kind,
	priority: 0,
	answered,
	...extra,
});

function gatewayAccount(
	kind: "oauth" | "apikey",
	answered: Ref[],
	extra: { expected?: Ref | null; adds?: Record<string, string> | null } = {},
): GatewayAccount {
	return {
		provider: "acme",
		kind,
		priority: 0,
		host: null,
		forecast: {
			gateway_protocol: 3,
			account: marker(`acct-${kind}-${answered.join(",")}`),
			model: "acme-large",
			answered,
			expected: extra.expected ?? null,
			adds: extra.adds === undefined ? {} : extra.adds,
			billing_mode: null,
		},
	};
}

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

/** The models served by Claude-executor accounts alone: the routes that may go on Claude's Messages format. */
const CLAUDE_ACCOUNTS: Record<string, unknown[]> = {
	"acme-large": [{ ...account("oauth", ["acme/acme-large"]), provider: "claude" }],
	"acme-old": [{ ...account("oauth", ["acme-plan/acme-old"]), provider: "claude" }],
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
		data?: ReadingsDataset;
		/** providers.dev cannot be reached. */
		unreachable?: boolean;
		claude?: "off" | "on";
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
		if (hasProtocol3Header(init?.headers) || url.endsWith("/v1/models")) {
			// Plain CLIProxyAPI: its plain list, without gateway_protocol: 3.
			if (accounts === null) return Response.json({ data: CODEX_LIST.models.map((model) => ({ id: model.slug })) });
			return Response.json(
				served({
					data: CODEX_LIST.models.map((model) => ({
						id: model.slug,
						owned_by: "acme",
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

describe("an account's keeper_pin stays with the bridge", () => {
	it("is not kept on the registered model, so a gateway that starts stating it changes no model", async () => {
		const pinnedRows = Object.fromEntries(
			Object.entries(ACCOUNTS).map(([id, rows]) => [
				id,
				// Served as the plain list serves them (same seed, so the same markers), then given a keeper_pin.
				rows.map((row, index) => ({
					...servedRow(row, `${id}#${index}`, id),
					keeper_pin: index === 0 ? ["responses"] : [],
				})),
			]),
		);
		const plain = await load();
		const pinned = await load({ accounts: pinnedRows });
		const routes = Object.values(pinned.models).flatMap((model) => model.route ?? []);
		expect(routes.length).toBeGreaterThan(0);
		expect(routes.filter((row) => "keeperPin" in row)).toEqual([]);
		expect(listChanges(Object.values(plain.models), Object.values(pinned.models))).toEqual({
			added: [],
			removed: [],
			changed: [],
		});
	});
});

describe("every value from providers.dev, for the entry the gateway names", () => {
	it("one entry: its price, window, output limit, levels and kinds of input; never the gateway's", async () => {
		const { models } = await load();
		const large = models["acme-large"]!;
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
		// The reading's levels, and no other: the gateway's "minimal" is not offered.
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

	it("a login and its API fallback: the smallest limits, the dearest entry's whole price", async () => {
		const { models } = await load();
		const pair = models["acme-pair"]!;
		expect(pair.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
		});
		expect(pair.contextWindow).toBe(120_000);
		expect(pair.maxTokens).toBe(32_000);
		expect(pair.entries).toEqual(["acme-plan/acme-large", "acme/acme-small"]);
	});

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

	it("a subscription with no price to count it at: price 0; output limit unknown when omitted", async () => {
		const { models } = await load();
		const old = models["acme-old"]!;
		expect(old.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(old.contextWindow).toBe(100_000);
		expect(old.maxTokens).toBe(16_000);
		const data = exampleDataset();
		delete (readingOf(data, "acme-plan/acme-old") as { limits: { max_output?: unknown } }).limits.max_output;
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

	it("the entry the gateway expects for an account before any answer names one", async () => {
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
		expect(unknown).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 0 }],
		});
		// Non-Claude request with adds: null keeps cache_write unknown even when cache_hint is supplied.
		const route = [gatewayAccount("oauth", ["acme/acme-large"], { adds: null })];
		const est = combineRoute(catalogOf(exampleDataset()), route, {
			facts: {
				api: "responses",
				batch: false,
				input_tokens: 0,
				cache_hint: "1h",
				service_tier: "standard",
				at: "2027-01-10T06:00:00.000Z",
			},
			client: CLIENT_PATH,
		});
		expect(est.price[3]).toBeNull();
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

	it("an entry ref providers.dev has no reading for: unknown, and no other entry or name is tried", async () => {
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
		expect(ultra.cost).toEqual(standard.cost);
		expect(applyFastMode({ ...emptyList(), models: [standard] }, true).models[0]!.cost).toEqual(fast.cost);
		expect(applyFastMode({ ...emptyList(), models: [fast] }, false).models[0]!.cost).toEqual(standard.cost);
	});

	it("a tier the entry offers and publishes no price for: offered, counted 0, and marked price unknown", async () => {
		const data = exampleDataset();
		const rd = readingOf(data, "acme/acme-fast") as { service_tiers?: readonly string[] };
		rd.service_tiers = [...(rd.service_tiers ?? []), "ultrafast"];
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
	it("from the request facts providers.dev states, and only with an output limit: Pi always sends one there", async () => {
		const data = exampleDataset();
		const block = { thinking_types: { adaptive: true, enabled: false }, tools_strict: true };
		setRequest(readingOf(data, "acme/acme-large")!, "messages", block);
		setRequest(readingOf(data, "acme-plan/acme-old")!, "messages", block);
		delete (readingOf(data, "acme-plan/acme-old") as { limits: { max_output?: unknown } }).limits.max_output;
		const { models } = await load({ claude: "on", accounts: CLAUDE_ACCOUNTS, data });
		const large = models["acme-large"]!;
		expect(large.api).toBe("anthropic-messages");
		expect(large.maxTokens).toBe(64_000);
		// Adaptive thinking at the reading's levels; off unoffered, as `disabled` is not stated accepted.
		expect(large.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
		expect(large.compat).toMatchObject({ forceAdaptiveThinking: true, supportsStrictTools: true });
		expect(models["acme-old"]!.api).toBeUndefined();
	});

	it("the 1-hour cache Pi asks for with PI_CACHE_RETENTION=long is the lifetime the request carries", () => {
		expect(requestLifetime("anthropic-messages", { PI_CACHE_RETENTION: "long" })).toBe("1h");
		expect(requestLifetime("anthropic-messages", {})).toBeNull();
		expect(requestLifetime(undefined, { PI_CACHE_RETENTION: "long" })).toBeNull();
		const catalog = catalogOf(exampleDataset());
		const route = [gatewayAccount("oauth", ["acme/acme-large"])];
		const at = "2027-01-10T06:00:00.000Z";
		expect(
			piCostOf(catalog, route, {
				facts: { api: "messages", batch: false, input_tokens: 0, cache_hint: "1h", service_tier: "standard", at },
			}).cacheWrite,
		).toBe(4);
		// From the dated change on, the price from then.
		expect(
			piCostOf(catalog, route, {
				facts: {
					api: "responses",
					batch: false,
					input_tokens: 0,
					service_tier: "standard",
					at: "2027-02-01T00:00:00Z",
				},
			}).input,
		).toBe(3);
	});
});

describe("combineRoute & priceSizeThresholds", () => {
	it("reads the effort switch per API (responses vs messages), and the reading's one default effort", () => {
		const data = exampleDataset();
		const rd = readingOf(data, "acme/acme-large") as { effort_updates?: object; effort_default?: string };
		// Unknown on responses; messages left out: it takes no effort change.
		rd.effort_updates = { responses: null };
		rd.effort_default = "high";
		const catalog = catalogOf(data);
		const route = [gatewayAccount("apikey", ["acme/acme-large"])];
		const of = (api: "responses" | "messages") => {
			const est = combineRoute(catalog, route, {
				facts: { api, batch: false, input_tokens: 0, service_tier: "standard", at: "2027-01-10T06:00:00.000Z" },
				client: CLIENT_PATH,
			});
			return [est.effort_updates, est.effort_default];
		};
		expect(of("responses")).toEqual([null, "high"]);
		expect(of("messages")).toEqual([false, "high"]);
	});

	it("returns the size thresholds at which prices change", () => {
		const catalog = catalogOf(exampleDataset());
		const readings = (["acme/acme-fast", "acme/acme-large"] as Ref[])
			.map((ref) => catalog.lookup(ref))
			.filter((r): r is Reading => r !== undefined);
		expect(priceSizeThresholds(readings)).toEqual([100_000, 200_000]);
		expect(priceSizeThresholds([])).toEqual([]);
	});
});

describe("providers.dev answers, kept a day, asked again with If-None-Match", () => {
	const path = (url: string) => url.replace("https://providers.dev/api/v3", "");
	it("asks /meta and /readings/{provider} only (never by model); from disk within a day; owner-only 0600", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-data-"));
		const first = await load({ agentDir });
		expect(first.asked.map(path).sort()).toEqual(["/meta", "/readings/acme", "/readings/acme-plan"].sort());
		expect(readdirSync(join(agentDir, "tmp"))).toEqual(["providers-dev-readings.json"]);
		expect(statSync(join(agentDir, "tmp", "providers-dev-readings.json")).mode & 0o777).toBe(0o600);
		const held = JSON.parse(readFileSync(join(agentDir, "tmp", "providers-dev-readings.json"), "utf8"));
		expect(held.snapshot.dataset_version).toBe(exampleDataset().meta.dataset_version);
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
		expect((await load({ agentDir })).asked).toEqual([]);
	});

	it("a changed answer replaces what is held; another dataset asks every answer again", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-data-"));
		await load({ agentDir });
		vi.setSystemTime(new Date("2027-01-11T06:00:01.000Z"));
		const data = exampleDataset();
		data.meta = { ...data.meta, dataset_version: "example000000002", generated_at: "2027-01-11T00:00:00.000Z" };
		(
			readingOf(data, "acme/acme-large") as { limits: { input_window: { value: number } } }
		).limits.input_window.value = 500_000;
		const changed = await load({ agentDir, data });
		expect(changed.models["acme-large"]!.contextWindow).toBe(500_000);
		const held = JSON.parse(readFileSync(join(agentDir, "tmp", "providers-dev-readings.json"), "utf8"));
		expect(held.snapshot.dataset_version).toBe("example000000002");
	});

	it("a partial outage mixes no datasets: the last complete set is kept, marked latest: false", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-outage-"));
		const a = exampleDataset();
		a.meta = { ...a.meta, dataset_version: "A", generated_at: "2027-03-01T00:00:00.000Z" };
		const serve = (data: ReadingsDataset, failing: RegExp | null) =>
			vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
				const url = String(input);
				if (failing?.test(url)) throw new TypeError("fetch failed");
				return providersDevAnswer(data, url, [], 200, init)!;
			});
		serve(a, null);
		vi.setSystemTime(new Date("2027-03-01T00:00:00.000Z"));
		const client1 = new ReadingsClient({ agentDir });
		await client1.ensureProviders(["acme"]);
		expect(client1.getCatalog().snapshot).toEqual({
			contract_version: 3,
			dataset_version: "A",
			generated_at: "2027-03-01T00:00:00.000Z",
		});
		expect(client1.getCatalog().latest).toBe(true);

		vi.setSystemTime(new Date("2027-03-04T00:00:00.000Z"));
		const b = exampleDataset();
		b.meta = { ...b.meta, dataset_version: "B", generated_at: "2027-03-04T00:00:00.000Z" };
		(readingOf(b, "acme/acme-large") as { limits: { input_window: { value: number } } }).limits.input_window.value =
			500_000;
		serve(b, /\/readings\//);
		const client2 = new ReadingsClient({ agentDir });
		await client2.ensureProviders(["acme"]);
		expect(client2.getCatalog().snapshot?.dataset_version).toBe("A");
		expect(client2.getCatalog().latest).toBe(false);
		expect(client2.getCatalog().lookup("acme/acme-large")?.limits.input_window?.value).toBe(400_000);

		serve(b, null);
		vi.setSystemTime(new Date("2027-03-05T00:00:00.000Z"));
		const client3 = new ReadingsClient({ agentDir });
		await client3.ensureProviders(["acme"]);
		expect(client3.getCatalog().snapshot?.dataset_version).toBe("B");
		expect(client3.getCatalog().latest).toBe(true);
		expect(client3.getCatalog().lookup("acme/acme-large")?.limits.input_window?.value).toBe(500_000);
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

describe("the effort switch and the default effort, as providers.dev publishes them", () => {
	type Updates = boolean | null;
	/** The effort switch on every API unless `apis` names one's own, and the reading's default effort. */
	type Effort = {
		updates: Updates;
		default: string | null;
		apis?: Partial<Record<"responses" | "messages", Updates>>;
	};
	const withEffort = (efforts: Record<string, Effort>) => {
		const data = exampleDataset();
		for (const [ref, effort] of Object.entries(efforts)) {
			const rd = readingOf(data, ref) as { effort_updates?: Record<string, true | null>; effort_default?: string };
			const updates: Record<string, true | null> = {};
			for (const api of ["responses", "messages"] as const) {
				const value = effort.apis && api in effort.apis ? effort.apis[api] : effort.updates;
				if (value !== false && value !== undefined) updates[api] = value;
			}
			rd.effort_updates = updates;
			if (effort.default === null) delete rd.effort_default;
			else rd.effort_default = effort.default;
		}
		return data;
	};
	const effort = (updates: boolean | null, value: string | null, apis?: Effort["apis"]): Effort => ({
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

	it("uses the API's own effort switch for responses vs messages", async () => {
		const own = await load({ data: withEffort({ "acme/acme-large": effort(true, "low", { responses: false }) }) });
		expect(own.models["acme-large"]!.compat).toEqual({ supportsMidConvoEffort: false });
		expect(own.models["acme-large"]!.reasoningDefault).toBe("low");
		const other = await load({ data: withEffort({ "acme/acme-large": effort(true, "high", { messages: false }) }) });
		expect(other.models["acme-large"]!.compat).toEqual({ supportsMidConvoEffort: true });
		expect(other.models["acme-large"]!.reasoningDefault).toBe("high");
	});

	it("unknown effort leaves Pi's own behaviour untouched and reports the gap", async () => {
		const loaded = await load({
			data: withEffort({ "acme-plan/acme-large": effort(null, null) }),
			accounts: { ...ACCOUNTS, "acme-large": [account("oauth", ["acme-plan/acme-large"])] },
		});
		const large = loaded.models["acme-large"]!;
		expect(large.reasoning).toBe(true);
		expect(large).not.toHaveProperty("reasoningDefault");
		expect(large).not.toHaveProperty("compat");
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

	it("several entries: the one they all state; unknown where two differ or one states none", async () => {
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
		const named = (await load({ fast: true })).models["acme-fast"]!;
		expect(named.serviceTiers).toEqual(["priority"]);
		expect(named.serviceTiersUnknown).toBeUndefined();
	});
});

describe("Claude's off, only where providers.dev states thinking.type disabled accepted", () => {
	it("disabled accepted: Pi's own off (it sends thinking disabled); not stated: no off, whatever the levels list", async () => {
		const offOf = async (types: Record<string, boolean>, levels?: (listed: string[]) => string[]) => {
			const data = exampleDataset();
			const rd = readingOf(data, "acme/acme-large") as { effort_levels?: string[] };
			if (levels) rd.effort_levels = levels(rd.effort_levels ?? []);
			setRequest(rd as ReadingJSON, "messages", { thinking_types: types });
			const large = (await load({ claude: "on", accounts: CLAUDE_ACCOUNTS, data })).models["acme-large"]!;
			expect(large.api).toBe("anthropic-messages");
			return large.thinkingLevelMap;
		};
		const accepted = await offOf({ adaptive: true, disabled: true });
		expect(accepted).not.toHaveProperty("off");
		expect(await offOf({ adaptive: true, disabled: false }, (levels) => ["none", ...levels])).toMatchObject({
			off: null,
		});
		expect(await offOf({ adaptive: true })).toMatchObject({ off: null });
	});
});

describe("the last complete dataset is kept until a newer one is complete", () => {
	it("A complete, then B partial, then C partial: the values are still A's", async () => {
		const dir = mkdtempSync(join(tmpdir(), "provimux-partials-"));
		const held: Array<[string | undefined, boolean, boolean]> = [];
		for (const [i, tag] of ["A", "B", "C"].entries()) {
			const data = exampleDataset();
			data.meta = { ...data.meta, dataset_version: tag, generated_at: `2027-03-0${1 + i}T00:00:00Z` };
			vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
				const url = String(input);
				if (i > 0 && url.includes("/readings/")) throw new TypeError("fetch failed");
				return providersDevAnswer(data, url, [], 200, init)!;
			});
			const now = Date.UTC(2027, 2, 1) + i * 90_000_000;
			const client = new ReadingsClient({ agentDir: dir, now: () => now });
			await client.ensureProviders(["acme"]);
			const cat = client.getCatalog();
			held.push([cat.snapshot?.dataset_version, cat.latest, cat.hasProvider("acme")]);
		}
		expect(held).toEqual([
			["A", true, true],
			["A", false, true],
			["A", false, true],
		]);
	});
});

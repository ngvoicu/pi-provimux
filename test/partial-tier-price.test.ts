// A Fast or Ultra Fast tier whose price providers.dev publishes only in part (an input or output price missing beside
// a published one): Pi keeps every published price and shows 0 for the missing ones, and the footer, /fast or
// /ultrafast and /provimux-route say which price is missing, and that an answer using it has an unknown total. A stated
// 0 is a price, missing cache prices alone say nothing, and a tier with no price at all keeps its "price unknown".
// /provimux-refresh names a change of the missing prices in plain words. Offline, synthetic readings.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	RESTART_TO_USE,
	registerFastCommands,
	registerRefreshCommand,
	routePriceNote,
} from "../extensions/commands.ts";
import { saveConfigFile } from "../extensions/config.ts";
import { FastModeController, type FastPreference } from "../extensions/fast.ts";
import { FastFooterController } from "../extensions/fast-footer.ts";
import type { GatewayAccount } from "../extensions/gateway.ts";
import { loadMappedModels, type MappedModels, type PiProviderModel } from "../extensions/model-map.ts";
import { pricesAt } from "../extensions/model-prices.ts";
import { repriceAt, resolveSavedModels, saveModelsCache } from "../extensions/models-cache.ts";
import { PauseController } from "../extensions/pause.ts";
import type { ReadingsCatalog, Ref } from "../extensions/readings/index.ts";
import { changeLines, listChanges } from "../extensions/start-diff.ts";
import { catalogOf, exampleDataset, readingOf, withServiceTiers } from "./providers-dev-fixture.ts";
import { marker } from "./provimux-fixture.ts";
import { runRoute } from "./route-harness.ts";
import * as C from "./session-route-contract.ts";

const ID = "acme-tiers";
const REF = `acme/${ID}` as Ref;
const BASE = "http://127.0.0.1:18531";
const KEY = "sk-partial";
const BEFORE = "2027-01-11T23:59:59.999Z";
const AT = "2027-01-12T00:00:00.000Z";

type Rates = {
	input: number | null;
	output: number | null;
	cache_read: number | null;
	cache_write: Record<string, number | null>;
};
const rates = (input: number | null, output: number | null, read: number | null = null, write: number | null = null) =>
	({ input, output, cache_read: read, cache_write: { "*": write } }) satisfies Rates;
const FROM_AT = { batch: false, date_range: { from: "2027-01-12", until: null } };

/**
 * `acme/acme-tiers` offers standard, priority and ultrafast. From 2027-01-12 its standard and priority prices lose
 * their input and cache-read prices and keep their output (like a provider withdrawing part of a price); its
 * Ultra Fast price is `ultra` at every instant, or no row at all.
 */
function tiersCatalog(ultra: Rates | null | "none" = rates(12, 60, 1.2, 15)): ReadingsCatalog {
	const data = withServiceTiers(exampleDataset(), REF);
	const reading = readingOf(data, REF) as unknown as { pricing: { rates: { text: unknown[] } } };
	reading.pricing.rates.text = [
		{ when: { service_tier: "standard", ...FROM_AT }, value: rates(null, 15) },
		{ when: { service_tier: "standard", batch: false }, value: rates(3, 15, 0.15) },
		{ when: { service_tier: "priority", ...FROM_AT }, value: rates(null, 27) },
		{ when: { service_tier: "priority", batch: false }, value: rates(5.4, 27, 0.27) },
		...(ultra === "none"
			? []
			: [{ when: { service_tier: "ultrafast", batch: false }, value: ultra ?? rates(null, null) }]),
	];
	return catalogOf(data);
}

/** Before the day the priority input is a stated 0; from it, not published: Pi's numbers stay the same. */
function zeroThenMissingCatalog(): ReadingsCatalog {
	const data = withServiceTiers(exampleDataset(), REF);
	const reading = readingOf(data, REF) as unknown as { pricing: { rates: { text: unknown[] } } };
	reading.pricing.rates.text = [
		{ when: { service_tier: "standard", batch: false }, value: rates(3, 15, 0.15) },
		{ when: { service_tier: "priority", ...FROM_AT }, value: rates(null, 27) },
		{ when: { service_tier: "priority", batch: false }, value: rates(0, 27) },
		{ when: { service_tier: "ultrafast", batch: false }, value: rates(12, 60, 1.2, 15) },
	];
	return catalogOf(data);
}

const account: GatewayAccount = {
	provider: "acme",
	kind: "apikey",
	priority: 0,
	host: null,
	forecast: {
		gateway_protocol: 3,
		account: marker("acct-partial-tiers"),
		model: ID,
		answered: [REF],
		expected: null,
		adds: {},
		billing_mode: null,
	},
};

/** The gateway lists `acme-tiers` (and a model with one tier) and Pi maps it, at `at`, as a fresh list read does. */
async function mapAt(at: string, catalog: ReadingsCatalog, fastMode: FastPreference = false): Promise<MappedModels> {
	vi.setSystemTime(new Date(at));
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		if (url.includes("client_version")) return Response.json({ models: [{ slug: ID }] });
		throw new Error(`unexpected fetch: ${url}`);
	});
	return loadMappedModels(BASE, KEY, fastMode, undefined, undefined, "off", {
		readSources: async () => ({
			protocol: { supported: true, version: 3 },
			read: true,
			keeperPinSupported: true,
			owners: new Map(),
			accounts: new Map([[ID, [account]]]),
		}),
		catalog: async () => catalog,
	});
}
const only = (loaded: MappedModels): PiProviderModel => {
	expect(loaded.models.map((model) => model.id)).toEqual([ID]);
	return loaded.models[0]!;
};

const piModel = { id: ID, provider: "provimux" } as Model<Api>;

/** The controller, footer and speed commands as index.ts wires them, over `models`. */
function surfaces(models: PiProviderModel[], preference: FastPreference) {
	const fastMode = new FastModeController(preference);
	fastMode.setServiceTiers(models);
	const footer = new FastFooterController("provimux", fastMode, () => undefined, new PauseController(false));
	const shownModel = { id: ID, provider: "provimux", reasoning: false, contextWindow: 1_000_000 };
	const footerText = () => footer.renderWith((_w) => [shownModel.id], {}, shownModel, "off", false, 120)[0];
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const notify = vi.fn();
	const pi = {
		registerCommand: (name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
			commands.set(name, options);
		},
	} as unknown as ExtensionAPI;
	const agentDir = tempDir();
	registerFastCommands({ pi, agentDir, providerId: "provimux", fastMode });
	const ctx = { model: piModel, ui: { notify } } as unknown as ExtensionCommandContext;
	/** Types `/name` (turning the tier on from off) and gives what it said. */
	const type = async (name: "fast" | "ultrafast"): Promise<string> => {
		await commands.get(name)!.handler("", ctx);
		return String(notify.mock.lastCall?.[0]);
	};
	return { fastMode, footerText, type, routeNote: () => routePriceNote(fastMode, ID) };
}

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-partial-tier-"));
	dirs.push(dir);
	return dir;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FAST_ON = `Fast mode is on, saved for later starts: requests to ${ID} ask the server for its priority service tier, which can cost more.`;
const ULTRA_ON = `Ultra Fast mode is on, saved for later starts: requests to ${ID} ask the server for its Ultra Fast service tier, which can cost more.`;
const SHOWN_ONE = "Pi shows 0 for the missing price, and an answer that uses it has an unknown total.";
const SHOWN_BOTH = "Pi shows 0 for the missing prices, and an answer that uses one has an unknown total.";
const shownFor = (missing: string) => (missing.includes(" or ") ? SHOWN_BOTH : SHOWN_ONE);
const partialSentence = (missing: string) =>
	` providers.dev publishes no ${missing} price for that tier on ${ID}, only its other prices: ${shownFor(missing)}`;
const partialRouteNote = (tier: string, missing: string) =>
	`Price partly published: this conversation's requests ask for the ${tier} tier, and providers.dev publishes no ${missing} price for it on ${ID}, only its other prices. ${shownFor(missing)}`;

describe("the first mapping of a list, across the day a priority input price is withdrawn", () => {
	it("before: Fast fully priced, nothing said; from the day: the output still reaches Pi, and the missing input is said", async () => {
		const catalog = tiersCatalog();
		const before = only(await mapAt(BEFORE, catalog, true));
		expect(before.serviceTiers).toEqual(["priority", "ultrafast"]);
		expect(before.tierCosts?.priority).toEqual({ input: 5.4, output: 27, cacheRead: 0.27, cacheWrite: 0 });
		expect(before.cost).toEqual(before.tierCosts?.priority);
		expect(before).not.toHaveProperty("tierRatesUnknown");
		const early = surfaces([before], true);
		expect(early.footerText()).toBe(`${ID} • fast`);
		expect(early.routeNote()).toBeUndefined();

		const after = only(await mapAt(AT, catalog, true));
		// Every published price is kept (the known costs reach Pi); only the missing ones are 0.
		expect(after.tierCosts?.priority).toEqual({ input: 0, output: 27, cacheRead: 0, cacheWrite: 0 });
		expect(after.cost).toEqual({ input: 0, output: 27, cacheRead: 0, cacheWrite: 0 });
		expect(after.standardCost).toEqual({ input: 0, output: 15, cacheRead: 0, cacheWrite: 0 });
		expect(after.tierRatesUnknown).toEqual({ priority: ["input"] });
		const late = surfaces([after], true);
		expect(late.fastMode.isTierPriceUnknown(ID, "priority")).toBe(false);
		expect(late.fastMode.tierRatesUnknown(ID, "priority")).toEqual(["input"]);
		expect(late.fastMode.tierRatesUnknown(ID, "ultrafast")).toEqual([]);
		expect(late.footerText()).toBe(`${ID} • fast · input price missing`);
		expect(late.routeNote()).toBe(partialRouteNote("Fast", "input"));
		// The standard tier, sent with no speed preference, says nothing whatever its own price.
		const standard = surfaces([only(await mapAt(AT, catalog, false))], false);
		expect(standard.footerText()).toBe(ID);
		expect(standard.routeNote()).toBeUndefined();
	});

	it("/fast says which price is missing, that Pi shows it as 0 and an answer using it has an unknown total", async () => {
		const after = only(await mapAt(AT, tiersCatalog(), false));
		const { type, routeNote } = surfaces([after], false);
		const on = await type("fast");
		expect(on).toBe(
			"Fast mode is on, saved for later starts: requests to acme-tiers ask the server for its priority service tier, which can cost more. providers.dev publishes no input price for that tier on acme-tiers, only its other prices: Pi shows 0 for the missing price, and an answer that uses it has an unknown total. Type /fast again to turn it off.",
		);
		expect(routeNote()).toBe(
			"Price partly published: this conversation's requests ask for the Fast tier, and providers.dev publishes no input price for it on acme-tiers, only its other prices. Pi shows 0 for the missing price, and an answer that uses it has an unknown total.",
		);
		expect(on).not.toContain("price unknown");
		expect(on).not.toContain("publishes no price");
		expect(on).not.toContain("counted as 0");
		expect(on).not.toContain("counts only");
		expect(await type("fast")).toBe(
			"Fast mode is off, saved for later starts: requests no longer ask for a faster service tier.",
		);
	});
});

describe("each shape of a tier's price, on Ultra Fast", () => {
	type Shape = {
		label: string;
		ultra: Rates | null | "none";
		cost: Record<string, number> | null;
		missing: string[];
		footer: string;
		command: string;
		route: string | undefined;
	};
	const ALL_UNKNOWN_COMMAND = ` providers.dev publishes no price for that tier on ${ID}: price unknown, counted as 0.`;
	const ALL_UNKNOWN_ROUTE = `Price unknown: this conversation's requests ask for the Ultra Fast tier, and providers.dev publishes no price for it on ${ID}. Pi counts them at 0.`;
	const SHAPES: Shape[] = [
		{
			label: "no row for the tier",
			ultra: "none",
			cost: null,
			missing: [],
			footer: "Ultra Fast · price unknown",
			command: ALL_UNKNOWN_COMMAND,
			route: ALL_UNKNOWN_ROUTE,
		},
		{
			label: "a row with every price null",
			ultra: null,
			cost: null,
			missing: [],
			footer: "Ultra Fast · price unknown",
			command: ALL_UNKNOWN_COMMAND,
			route: ALL_UNKNOWN_ROUTE,
		},
		{
			label: "no output price (input stated)",
			ultra: rates(12, null),
			cost: { input: 12, output: 0, cacheRead: 0, cacheWrite: 0 },
			missing: ["output"],
			footer: "Ultra Fast · output price missing",
			command: partialSentence("output"),
			route: partialRouteNote("Ultra Fast", "output"),
		},
		{
			label: "cache prices only",
			ultra: rates(null, null, 1.2),
			cost: { input: 0, output: 0, cacheRead: 1.2, cacheWrite: 0 },
			missing: ["input", "output"],
			footer: "Ultra Fast · input and output prices missing",
			command: partialSentence("input or output"),
			route: partialRouteNote("Ultra Fast", "input or output"),
		},
		{
			label: "a stated 0 input beside an output",
			ultra: rates(0, 60),
			cost: { input: 0, output: 60, cacheRead: 0, cacheWrite: 0 },
			missing: [],
			footer: "Ultra Fast",
			command: "",
			route: undefined,
		},
		{
			label: "stated 0 input and output, cache unknown",
			ultra: rates(0, 0),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			missing: [],
			footer: "Ultra Fast",
			command: "",
			route: undefined,
		},
		{
			label: "input and output stated, cache prices missing",
			ultra: rates(12, 60),
			cost: { input: 12, output: 60, cacheRead: 0, cacheWrite: 0 },
			missing: [],
			footer: "Ultra Fast",
			command: "",
			route: undefined,
		},
		{
			label: "every price stated",
			ultra: rates(12, 60, 1.2, 15),
			cost: { input: 12, output: 60, cacheRead: 1.2, cacheWrite: 15 },
			missing: [],
			footer: "Ultra Fast",
			command: "",
			route: undefined,
		},
	];

	it.each(SHAPES)("$label", async ({ ultra, cost, missing, footer, command, route }) => {
		const catalog = tiersCatalog(ultra);
		const model = only(await mapAt(AT, catalog, "ultrafast"));
		expect(model.tierCosts?.ultrafast ?? null).toEqual(cost);
		expect(model.cost).toEqual(cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(model.tierRatesUnknown?.ultrafast ?? []).toEqual(missing);
		const on = surfaces([model], "ultrafast");
		expect(on.fastMode.isTierPriceUnknown(ID, "ultrafast")).toBe(cost === null);
		expect(on.fastMode.tierRatesUnknown(ID, "ultrafast")).toEqual(missing);
		expect(on.footerText()).toBe(`${ID} • ${footer}`);
		expect(on.routeNote()).toBe(route);
		const off = surfaces([model], false);
		expect(await off.type("ultrafast")).toBe(`${ULTRA_ON}${command} Type /ultrafast again to turn it off.`);
	});
});

describe("a saved list repriced across the day and back", () => {
	it("gains the missing price from the day, loses it again before it, through the saved file", async () => {
		const catalog = tiersCatalog(rates(12, null));
		const agentDir = tempDir();
		saveModelsCache(agentDir, await mapAt(BEFORE, catalog), Date.now(), KEY);
		const savedAt = (at: string) => {
			vi.setSystemTime(new Date(at));
			const saved = resolveSavedModels(agentDir, BASE, KEY, { fastMode: true, catalog })!;
			expect(saved).not.toBeNull();
			return only(saved);
		};

		const first = savedAt(BEFORE);
		expect(first.tierRatesUnknown).toEqual({ ultrafast: ["output"] });
		expect(first.cost).toEqual({ input: 5.4, output: 27, cacheRead: 0.27, cacheWrite: 0 });

		const later = savedAt(AT);
		expect(later.tierRatesUnknown).toEqual({ priority: ["input"], ultrafast: ["output"] });
		expect(later.cost).toEqual({ input: 0, output: 27, cacheRead: 0, cacheWrite: 0 });
		// That repriced list saved, and read again before the day: the withdrawn input's status does not stay behind.
		saveModelsCache(agentDir, { ...(await mapAt(BEFORE, catalog)), models: [later] }, Date.now(), KEY);
		const back = savedAt(BEFORE);
		expect(back.tierRatesUnknown).toEqual({ ultrafast: ["output"] });
		expect(back.cost).toEqual({ input: 5.4, output: 27, cacheRead: 0.27, cacheWrite: 0 });

		// One controller across those registrations: each set of models replaces the last one's status.
		const fastMode = new FastModeController(true);
		fastMode.setServiceTiers([later]);
		expect(fastMode.tierRatesUnknown(ID, "priority")).toEqual(["input"]);
		fastMode.setServiceTiers([back]);
		expect(fastMode.tierRatesUnknown(ID, "priority")).toEqual([]);
		expect(fastMode.tierRatesUnknown(ID, "ultrafast")).toEqual(["output"]);
		fastMode.setServiceTiers([]);
		expect(fastMode.tierRatesUnknown(ID, "ultrafast")).toEqual([]);
	});

	it("repriceAt drops the status once the price is whole again, and keeps a model with no tier as it was", async () => {
		const withdrawn = tiersCatalog(rates(12, 60, 1.2, 15));
		const mapped = only(await mapAt(AT, withdrawn, true));
		expect(mapped.tierRatesUnknown).toEqual({ priority: ["input"] });
		const list = { models: [mapped], fastMode: true } as unknown as MappedModels;
		const back = repriceAt(list, withdrawn, BEFORE).models[0]!;
		expect(back).not.toHaveProperty("tierRatesUnknown");
		expect(back.cost).toEqual({ input: 5.4, output: 27, cacheRead: 0.27, cacheWrite: 0 });
		const again = repriceAt({ ...list, models: [back] }, withdrawn, AT).models[0]!;
		expect(again.tierRatesUnknown).toEqual({ priority: ["input"] });
		expect(again.cost).toEqual(mapped.cost);
		// pricesAt is where the status comes from: the tuple before Pi's numbers, never Pi's 0.
		const priced = pricesAt(withdrawn, [account], undefined, ["priority", "ultrafast"], AT);
		expect(priced.tierRatesUnknown).toEqual({ priority: ["input"] });
		expect(pricesAt(withdrawn, [account], undefined, ["priority", "ultrafast"], BEFORE)).not.toHaveProperty(
			"tierRatesUnknown",
		);
	});
});

describe("an old saved registration", () => {
	it("Pi's 0 beside a published output, with no recorded status, is not read as a missing price", async () => {
		const catalog = tiersCatalog();
		const fresh = only(await mapAt(AT, catalog, true));
		const { tierRatesUnknown: _status, ...old } = fresh;
		expect(old.tierCosts?.priority).toEqual({ input: 0, output: 27, cacheRead: 0, cacheWrite: 0 });
		const agentDir = tempDir();
		saveModelsCache(agentDir, { ...(await mapAt(AT, catalog)), models: [old] }, Date.now(), KEY);

		// The entry not held now: the saved prices stay, and so does the absence of any status.
		const unheld = only(
			resolveSavedModels(agentDir, BASE, KEY, { fastMode: true, catalog: catalogOf(exampleDataset()) })!,
		);
		expect(unheld.cost).toEqual({ input: 0, output: 27, cacheRead: 0, cacheWrite: 0 });
		expect(unheld).not.toHaveProperty("tierRatesUnknown");
		const kept = surfaces([unheld], true);
		expect(kept.fastMode.tierRatesUnknown(ID, "priority")).toEqual([]);
		expect(kept.footerText()).toBe(`${ID} • fast`);
		expect(kept.routeNote()).toBeUndefined();

		// The entry held: repriced from the readings, so the status is the readings', not a guess from the 0.
		const held = only(resolveSavedModels(agentDir, BASE, KEY, { fastMode: true, catalog })!);
		expect(held.tierRatesUnknown).toEqual({ priority: ["input"] });
		expect(surfaces([held], true).footerText()).toBe(`${ID} • fast · input price missing`);
	});

	it("a saved status that is not a list of input and output is ignored, and a null tier keeps its own words", () => {
		const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const fastMode = new FastModeController(true);
		fastMode.setServiceTiers([
			{
				id: "odd",
				serviceTiers: ["priority", "ultrafast"],
				tierCosts: { priority: free, ultrafast: free },
				tierRatesUnknown: { priority: "input", ultrafast: ["cacheRead", "output", 3] },
			} as never,
			{
				id: "none",
				serviceTiers: ["ultrafast"],
				tierCosts: { ultrafast: null },
				tierRatesUnknown: { ultrafast: ["input"] },
			},
		]);
		expect(fastMode.tierRatesUnknown("odd", "priority")).toEqual([]);
		expect(fastMode.tierRatesUnknown("odd", "ultrafast")).toEqual(["output"]);
		expect(fastMode.isTierPriceUnknown("none", "ultrafast")).toBe(true);
		expect(fastMode.tierRatesUnknown("none", "ultrafast")).toEqual([]);
	});
});

describe("controls the missing price is not said on", () => {
	it("Fast fully priced beside an Ultra Fast missing its output: each tier says its own", async () => {
		const model = only(await mapAt(BEFORE, tiersCatalog(rates(12, null)), false));
		expect(model.tierRatesUnknown).toEqual({ ultrafast: ["output"] });
		const fast = surfaces([model], true);
		expect(fast.footerText()).toBe(`${ID} • fast`);
		expect(fast.routeNote()).toBeUndefined();
		const off = surfaces([model], false);
		expect(await off.type("fast")).toBe(`${FAST_ON} Type /fast again to turn it off.`);
		expect(await off.type("ultrafast")).toBe(
			`Ultra Fast mode is on, saved for later starts (in place of Fast mode): requests to ${ID} ask the server for its Ultra Fast service tier, which can cost more.${partialSentence("output")} Type /ultrafast again to turn it off.`,
		);
		expect(off.footerText()).toBe(`${ID} • Ultra Fast · output price missing`);
	});

	it("with no speed preference, on another provider's model, or on a tier the entry does not offer: nothing", async () => {
		const model = only(await mapAt(AT, tiersCatalog(), false));
		const none = surfaces([model], false);
		expect(none.footerText()).toBe(ID);
		expect(none.routeNote()).toBeUndefined();

		const fastMode = new FastModeController(true);
		fastMode.setServiceTiers([model]);
		const footer = new FastFooterController("provimux", fastMode, () => undefined, new PauseController(false));
		const other = { id: ID, provider: "elsewhere", reasoning: false, contextWindow: 1_000_000 };
		expect(footer.renderWith(() => [other.id], {}, other, "off", false, 120)).toEqual([ID]);

		// The model's entry offers no Ultra Fast: /ultrafast sends nothing to it and says why, as before.
		const { serviceTiers: _tiers, ...rest } = model;
		const fastOnly = { ...rest, serviceTiers: ["priority" as const] };
		const unsupported = surfaces([fastOnly], false);
		const said = await unsupported.type("ultrafast");
		expect(said).toContain(`the current model (${ID}) is not asked for the Ultra Fast tier`);
		expect(said).not.toContain("missing");
		expect(unsupported.routeNote()).toBeUndefined();
	});

	it("after an answer settles with a price unknown, the footer says so; a priced answer brings the missing price back", async () => {
		const model = only(await mapAt(AT, tiersCatalog(), true));
		const { fastMode, footerText } = surfaces([model], true);
		fastMode.setAnswerPriceUnknown(ID, true);
		expect(footerText()).toBe(`${ID} • fast · price unknown`);
		fastMode.setAnswerPriceUnknown(ID, false);
		expect(footerText()).toBe(`${ID} • fast · input price missing`);
	});

	it("after an answer with a price unknown, /fast, /ultrafast and /provimux-route still speak of the tier asked for", async () => {
		const model = only(await mapAt(AT, tiersCatalog(rates(null, null, 1.2)), false));
		const { fastMode, footerText, type, routeNote } = surfaces([model], false);
		fastMode.setAnswerPriceUnknown(ID, true);
		expect(footerText()).toBe(`${ID} • price unknown`);
		expect(await type("fast")).toBe(`${FAST_ON}${partialSentence("input")} Type /fast again to turn it off.`);
		expect(footerText()).toBe(`${ID} • fast · price unknown`);
		expect(routeNote()).toBe(partialRouteNote("Fast", "input"));
		expect(await type("ultrafast")).toBe(
			`Ultra Fast mode is on, saved for later starts (in place of Fast mode): requests to ${ID} ask the server for its Ultra Fast service tier, which can cost more. providers.dev publishes no input or output price for that tier on ${ID}, only its other prices: Pi shows 0 for the missing prices, and an answer that uses one has an unknown total. Type /ultrafast again to turn it off.`,
		);
		expect(footerText()).toBe(`${ID} • Ultra Fast · price unknown`);
		expect(routeNote()).toBe(
			`Price partly published: this conversation's requests ask for the Ultra Fast tier, and providers.dev publishes no input or output price for it on ${ID}, only its other prices. Pi shows 0 for the missing prices, and an answer that uses one has an unknown total.`,
		);
		fastMode.setAnswerPriceUnknown(ID, false);
		expect(footerText()).toBe(`${ID} • Ultra Fast · input and output prices missing`);
		expect(routeNote()).toBe(partialRouteNote("Ultra Fast", "input or output"));
	});
});

describe("/provimux-route", () => {
	it("appends the missing price to what it shows, and nothing where the tier is priced whole", async () => {
		const model = only(await mapAt(AT, tiersCatalog(), true));
		const fastMode = new FastModeController(true);
		fastMode.setServiceTiers([{ ...model, id: "gpt-main" }]);
		const answer = { ...C.FellBack, model: "gpt-main" };
		// A previous answer whose price was unknown changes nothing of what is said of the tier asked for.
		fastMode.setAnswerPriceUnknown("gpt-main", true);
		const run = await runRoute("", {
			format: "codex",
			show: [{ status: 200, body: answer }],
			priceNote: (id) => routePriceNote(fastMode, id),
		});
		const text = run.notes[0]?.[0] ?? "";
		expect(text.endsWith(`\n${partialRouteNote("Fast", "input").replaceAll(ID, "gpt-main")}`)).toBe(true);
		fastMode.setServiceTiers([{ ...only(await mapAt(BEFORE, tiersCatalog(), true)), id: "gpt-main" }]);
		const priced = await runRoute("", {
			format: "codex",
			show: [{ status: 200, body: answer }],
			priceNote: (id) => routePriceNote(fastMode, id),
		});
		expect(priced.notes[0]?.[0]).not.toContain("Price partly published");
		expect(priced.notes[0]?.[0]).toBe(text.slice(0, text.lastIndexOf("\n")));
	});
});

describe("/provimux-refresh and the late-read notice", () => {
	const lines = (before: PiProviderModel, after: PiProviderModel) => changeLines(listChanges([before], [after]));

	it("name a change of the missing prices in plain words, beside the prices that changed", async () => {
		const catalog = tiersCatalog();
		const before = only(await mapAt(BEFORE, catalog));
		const after = only(await mapAt(AT, catalog));
		const said = lines(before, after);
		expect(said).toEqual([
			'Changed: acme-tiers: price $3 in, $15 out, $0.15 cache read, $0 cache write per million → $0 in, $15 out, $0 cache read, $0 cache write per million; price without a service tier $3 in, $15 out, $0.15 cache read, $0 cache write per million → $0 in, $15 out, $0 cache read, $0 cache write per million; service-tier prices {"priority":{"cacheRead":0.27,"cacheWrite":0,"input":5.4,"output":27},"ultrafas… → {"priority":{"cacheRead":0,"cacheWrite":0,"input":0,"output":27},"ultrafast":{"…; service-tier prices missing none → Fast input.',
		]);
		expect(lines(after, before)).toEqual([
			expect.stringMatching(/; service-tier prices missing Fast input → none\.$/),
		]);
		expect(said.join("\n")).not.toContain("tierRatesUnknown");
	});

	it("still say it where a stated 0 becomes a missing price and Pi's numbers stay the same", async () => {
		const catalog = zeroThenMissingCatalog();
		const before = only(await mapAt(BEFORE, catalog));
		const after = only(await mapAt(AT, catalog));
		expect(after.tierCosts).toEqual(before.tierCosts);
		expect(after.cost).toEqual(before.cost);
		expect(before).not.toHaveProperty("tierRatesUnknown");
		expect(lines(before, after)).toEqual(["Changed: acme-tiers: service-tier prices missing none → Fast input."]);
		expect(lines(after, before)).toEqual(["Changed: acme-tiers: service-tier prices missing Fast input → none."]);
		const both = {
			...after,
			tierRatesUnknown: { priority: ["input" as const], ultrafast: ["input", "output"] as const },
		};
		expect(lines(after, both as unknown as PiProviderModel)).toEqual([
			"Changed: acme-tiers: service-tier prices missing Fast input → Fast input, Ultra Fast input and output.",
		]);

		// The command itself, as index.ts wires it: the list read against the models in use.
		const agentDir = tempDir();
		saveConfigFile(agentDir, { baseUrl: BASE, apiKey: KEY, apiKeyFor: BASE });
		const read = await mapAt(AT, catalog);
		let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
		const pi = {
			registerCommand: (_name: string, options: { handler: typeof handler }) => {
				handler = options.handler;
			},
		} as unknown as ExtensionAPI;
		registerRefreshCommand({
			pi,
			agentDir,
			onRefresh: async () => ({
				modelCount: read.models.length,
				modelsUrl: read.modelsUrl,
				effortGaps: [],
				changes: listChanges([before], read.models),
			}),
		});
		const notify = vi.fn();
		await handler!("", { ui: { notify } } as unknown as ExtensionCommandContext);
		expect(notify).toHaveBeenLastCalledWith(
			`Read 1 Provimux models from ${read.modelsUrl} and saved them for the next start. Against the models in use here:\nChanged: acme-tiers: service-tier prices missing none → Fast input.\n${RESTART_TO_USE}`,
			"info",
		);
	});
});

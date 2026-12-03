/**
 * Kinds of input and thinking levels item by item, as providers.dev's reader reads them (R8, API 1.27.2): where the
 * entries behind a gateway's model state different lists, a kind every entry states and a level every entry lists;
 * everything else as 105.0.14 registered it.
 * `item-by-item-main.json` is what 105.0.14 (c880502) registered for the fixture's shapes with Claude Messages on
 * Auto, per Fast mode.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMappedModels, MODEL_FORMATS, type PiProviderModel, VALUES_SOURCE } from "../extensions/lib.ts";
import { read } from "../extensions/reading.ts";
import { type GatewayAccount, type Route, registeredValues } from "../extensions/registered.ts";
import { settledCost } from "../extensions/settle.ts";
import {
	CLAUDE_SHAPES,
	HIGH_KEY,
	itemByItemDataset,
	LOW_LOGIN,
	NO_KINDS_KEY,
	OFF_HIGH_KEY,
	OFF_LOW_LOGIN,
	OPUS_KEY,
	OPUS_LOGIN,
	SHAPES,
	SHAPES_CODEX_LIST,
	TERRA_KEY,
	TERRA_LOGIN,
} from "./item-by-item-fixture.ts";
import { providersDevAnswer } from "./providers-dev-fixture.ts";
import { includeOf, provimuxList } from "./provimux-fixture.ts";

type Mode = "off" | "fast" | "ultrafast";
const MODES: Mode[] = ["off", "fast", "ultrafast"];

const MAIN: Record<Mode, { list: Record<string, unknown>; models: Record<string, PiProviderModel> }> = JSON.parse(
	readFileSync(new URL("./fixtures/item-by-item-main.json", import.meta.url), "utf8"),
);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2027-01-10T06:00:00.000Z"));
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const SITUATION = { input_tokens: 0, lifetime: null, service_tier: null, at: "2027-01-10T06:00:00.000Z" };
const LOW_TO_MAX = ["low", "medium", "high", "xhigh", "max"];

const account = (access: "login" | "key", ref: string | null, expected = false): GatewayAccount => ({
	access,
	answered: ref && !expected ? [ref] : [],
	expected: ref && expected ? ref : null,
	adds: {},
});
const route = (...accounts: GatewayAccount[]): Route => ({ kind: "provimux", model: "m", accounts });

describe("what is registered for several entries whose lists differ", () => {
	const data = itemByItemDataset();
	const values = (r: Route) => registeredValues(data, r, SITUATION);

	it("a login first and a key as fallback: the kinds both state, the levels both list; none only where both do", () => {
		const terra = route(account("login", TERRA_LOGIN), account("key", TERRA_KEY));
		// The reader reads them item by item (R8), and what is registered is what it gives, kept to what Pi has.
		expect(read(data, terra, SITUATION).input_kinds).toEqual(["text", "image"]);
		expect(read(data, terra, SITUATION).reasoning_levels).toEqual(LOW_TO_MAX);
		expect(values(terra).input_kinds).toEqual(["text", "image"]);
		expect(values(terra).reasoning_levels).toEqual(LOW_TO_MAX);
		// The same whichever account the list gives first, and when the gateway only expects the entries.
		expect(values(route(account("key", TERRA_KEY), account("login", TERRA_LOGIN))).reasoning_levels).toEqual(
			LOW_TO_MAX,
		);
		const expected = values(route(account("login", TERRA_LOGIN, true), account("key", TERRA_KEY, true)));
		expect([expected.input_kinds, expected.reasoning_levels]).toEqual([["text", "image"], LOW_TO_MAX]);
	});

	it("Claude logins and Anthropic keys: pdf, which Pi has no place for, no longer makes the kinds unknown", () => {
		const one = values(route(account("login", OPUS_LOGIN), account("key", OPUS_KEY)));
		expect(one.input_kinds).toEqual(["text", "image"]);
		expect(one.reasoning_levels).toEqual(LOW_TO_MAX);
		const four = values(
			route(
				account("login", OPUS_LOGIN),
				account("login", OPUS_LOGIN),
				account("key", OPUS_KEY),
				account("key", OPUS_KEY),
			),
		);
		expect([four.input_kinds, four.reasoning_levels]).toEqual([["text", "image"], LOW_TO_MAX]);
	});

	it("an entry that states no kinds: the kinds stay unknown (the levels both list are still offered)", () => {
		const shown = values(route(account("login", TERRA_LOGIN), account("key", NO_KINDS_KEY)));
		expect(shown.input_kinds).toBeNull();
		expect(shown.reasoning_levels).toEqual(LOW_TO_MAX);
	});

	it("no level in common: unknown; none the only level in common: none, thinking off only", () => {
		expect(values(route(account("login", LOW_LOGIN), account("key", HIGH_KEY))).reasoning_levels).toBeNull();
		expect(values(route(account("login", OFF_LOW_LOGIN), account("key", OFF_HIGH_KEY))).reasoning_levels).toEqual([
			"none",
		]);
	});

	it("an account that names no entry, first or as fallback: unknown, as the reader gives it", () => {
		for (const r of [
			route(account("login", null), account("key", TERRA_KEY)),
			route(account("login", TERRA_LOGIN), account("key", null)),
		]) {
			expect(values(r).input_kinds).toBeNull();
			expect(values(r).reasoning_levels).toBeNull();
			expect(read(data, r, SITUATION).input_kinds).toBeNull();
		}
	});

	it("one account: its entry's own lists, kept to what Pi has a place for, as before", () => {
		const key = values(route(account("key", TERRA_KEY)));
		expect(key.input_kinds).toEqual(["text", "image"]);
		expect(key.reasoning_levels).toEqual(["none", ...LOW_TO_MAX]);
		const login = values(route(account("login", TERRA_LOGIN)));
		expect([login.input_kinds, login.reasoning_levels]).toEqual([["text", "image"], LOW_TO_MAX]);
	});

	it("every other value is the reader's, as before", () => {
		const terra = route(account("login", TERRA_LOGIN), account("key", TERRA_KEY));
		const { input_kinds: _k, reasoning_levels: _l, ...rest } = read(data, terra, SITUATION);
		const { input_kinds: _rk, reasoning_levels: _rl, service_tiers, ...shown } = values(terra);
		const { lifetime_s: _s, long_retention: _r, ...readRest } = rest;
		// The effort too is the reader's (the summaries' effort, R8), for the Responses format.
		expect(shown).toEqual(readRest);
		expect([service_tiers, shown.effort_updates, shown.default_effort]).toEqual([
			["priority", "ultrafast"],
			true,
			"medium",
		]);
	});
});

/** The shapes as the gateway and providers.dev answer them, loaded with Claude Messages on Auto. */
async function load(mode: Mode) {
	const data = itemByItemDataset();
	vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
		const url = String(input);
		const answer = providersDevAnswer(data, url, [], 200, init);
		if (answer) return answer;
		if (url.includes("client_version")) return Response.json(SHAPES_CODEX_LIST);
		if (includeOf(url))
			return Response.json(
				provimuxList([
					...Object.entries(SHAPES).map(([id, accounts]) => ({ id, owned_by: "acme", accounts })),
					...Object.entries(CLAUDE_SHAPES).map(([id, accounts]) => ({ id, owned_by: "anthropic", accounts })),
				]),
			);
		throw new Error(`not answered: ${url}`);
	});
	const loaded = await loadMappedModels(
		"http://fixture.invalid",
		"k",
		mode === "off" ? false : mode === "fast" ? true : mode,
		mkdtempSync(join(tmpdir(), "pi-provimux-item-by-item-")),
		undefined,
		"auto",
	);
	const { models, providersDev: _held, ...list } = JSON.parse(JSON.stringify(loaded));
	return { list, models: Object.fromEntries(models.map((model: PiProviderModel) => [model.id, model])) };
}

/** The fields in which two registrations differ. */
const differing = (a: object, b: object) =>
	[...new Set([...Object.keys(a), ...Object.keys(b)])]
		.filter((field) => JSON.stringify((a as any)[field]) !== JSON.stringify((b as any)[field]))
		.sort();

/** The shapes whose registration changes, and the fields that change. */
const CHANGED: Record<string, string[]> = {
	// Images and levels; the effort switch and default effort the entries state, which Pi is given for a model with levels.
	"terra-shape": ["compat", "input", "reasoning", "reasoningDefault", "thinkingLevelMap"],
	"terra-expected": ["compat", "input", "reasoning", "reasoningDefault", "thinkingLevelMap"],
	"terra-key-first": ["compat", "input", "reasoning", "reasoningDefault", "thinkingLevelMap"],
	"opus-shape": ["input"],
	"no-kinds": ["reasoning", "thinkingLevelMap"],
	// Off the only level both list: no reasoning, as before, with Pi's map saying off (R8 states none there).
	"only-off-common": ["thinkingLevelMap"],
	"claude-opus-5-5": ["input"],
	"claude-sonnet-5-5": ["input"],
	"claude-haiku-5-5": ["input"],
	"claude-opus-4-8": ["input"],
};

describe("the registration against 105.0.14's, in each Fast mode", () => {
	it.each(MODES)("%s: only the kinds and the levels (and what Pi derives from levels) change", async (mode) => {
		const { list, models } = await load(mode);
		const main = MAIN[mode];
		expect(Object.keys(models)).toEqual(Object.keys(main.models));
		for (const [id, model] of Object.entries(models)) {
			expect([id, differing(model, main.models[id]!)]).toEqual([id, CHANGED[id] ?? []]);
		}
		// The list's fields as before but the models Pi's own behaviour is said for (no-kinds now has levels), now with
		// which of the two is unknown (effortGaps, in place of effortUnknown), and the mark of where the values come from.
		expect(differing(list, main.list)).toEqual(["effortGaps", "effortUnknown", "values"]);
		expect(main.list.effortUnknown).toEqual([
			"opus-shape",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-haiku-5-5",
			"claude-opus-4-8",
		]);
		expect(list.effortUnknown).toBeUndefined();
		expect(list.effortGaps).toEqual(
			["opus-shape", "no-kinds", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-8"].map(
				(id) => ({ id, switchUnknown: true, defaultUnknown: true }),
			),
		);
		// The compat change is the effort switch alone.
		const { supportsMidConvoEffort, ...compat } = models["terra-shape"]!.compat ?? {};
		expect([supportsMidConvoEffort, compat]).toEqual([true, {}]);
	});

	it("Terra's shape: images, low to max, thinking cannot be turned off", async () => {
		const { models } = await load("off");
		for (const id of ["terra-shape", "terra-expected", "terra-key-first"]) {
			expect(models[id]!.input).toEqual(["text", "image"]);
			expect(models[id]!.reasoning).toBe(true);
			expect(models[id]!.thinkingLevelMap).toEqual({
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: "max",
			});
			expect(MAIN.off.models[id]!.input).toEqual(["text"]);
			expect(MAIN.off.models[id]!.reasoning).toBe(false);
		}
	});
});

/** The dropped first-route branch's regressions, which must stay as 105.0.14 has them. */
describe("what the first-route branch broke stays as 105.0.14", () => {
	/** A model without the fields this change touches. */
	const untouched = (model: PiProviderModel) => {
		const { input: _i, reasoning: _r, thinkingLevelMap: _t, reasoningDefault: _d, ...rest } = model as any;
		return rest;
	};

	it.each(MODES)("%s: a smaller fallback keeps its window and output cap (850,000 / 50,000)", async (mode) => {
		const { models } = await load(mode);
		const model = models["claude-sonnet-5-5"]!;
		expect([model.contextWindow, model.maxTokens, model.api]).toEqual([850_000, 50_000, "anthropic-messages"]);
		expect(untouched(model)).toEqual(untouched(MAIN[mode].models["claude-sonnet-5-5"]!));
	});

	it.each(MODES)("%s: a fallback with no window published: the window stays unknown", async (mode) => {
		const { models } = await load(mode);
		const model = models["claude-haiku-5-5"]!;
		expect(model.contextWindow).toBe(MAIN[mode].models["claude-haiku-5-5"]!.contextWindow);
		expect(untouched(model)).toEqual(untouched(MAIN[mode].models["claude-haiku-5-5"]!));
	});

	it.each(MODES)("%s: a fallback with no output cap: format, Fast, prices and lifetime as before", async (mode) => {
		const { models } = await load(mode);
		const model = models["claude-opus-4-8"]!;
		const main = MAIN[mode].models["claude-opus-4-8"]!;
		// The Codex format, no output limit sent, Fast and Ultra Fast offered, no declared lifetime.
		expect([model.api, model.compat, model.serviceTiers, model.promptCache]).toEqual([
			undefined,
			{ supportsMaxOutputTokens: false },
			["priority", "ultrafast"],
			undefined,
		]);
		expect([model.cost, model.standardCost, model.tierCosts]).toEqual([main.cost, main.standardCost, main.tierCosts]);
		expect(untouched(model)).toEqual(untouched(main));
	});

	it("two logins and two keys: priced at the key's rate before an answer, and an answer settled at its entry's", async () => {
		const { models } = await load("off");
		const model = models["opus-shape"]!;
		expect([model.cost.input, model.cost.output]).toEqual([3, 15]);
		expect(model.cost).toEqual(MAIN.off.models["opus-shape"]!.cost);
		const data = itemByItemDataset();
		const usage = { input: 100_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
		const facts = { at: SITUATION.at, serviceTier: null, lifetime: null, adds: {} };
		expect(settledCost(data, OPUS_KEY, usage, facts)?.total).toBeCloseTo(0.3 + 1.5, 12);
		// The login's own entry, at its own published price.
		const login = read(data, route(account("login", OPUS_LOGIN)), SITUATION).price;
		expect(settledCost(data, OPUS_LOGIN, usage, facts)?.total).toBeCloseTo((login.input! + login.output!) / 10, 12);
	});

	it("the saved list's format mark is 105.0.14's; its values mark is 4, so a list saved before (with models.dev's default effort) is not used", async () => {
		const { list } = await load("off");
		expect(MODEL_FORMATS).toBe(MAIN.off.list.formats);
		expect(list.formats).toBe(MAIN.off.list.formats);
		expect([MAIN.off.list.values, VALUES_SOURCE, list.values]).toEqual([
			"providers.dev as published, 3",
			"providers.dev as published, 4",
			"providers.dev as published, 4",
		]);
	});
});

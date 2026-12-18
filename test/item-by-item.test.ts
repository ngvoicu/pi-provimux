/**
 * Kinds of input and thinking levels item by item, as providers.dev's readings reader reads them: where the
 * entries behind a gateway's model state different lists, a kind every entry states and a level every entry lists;
 * everything else stays conservatively compatible with 105.0.14.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedAttempt } from "../extensions/attempt-tracker.ts";
import { MODEL_FORMATS, VALUES_SOURCE } from "../extensions/config.ts";
import { CLIENT_PATH } from "../extensions/lifetimes.ts";
import { loadMappedModels, type PiProviderModel } from "../extensions/model-map.ts";
import { type AccountForecast, combineRoute, evaluateReading, type Ref } from "../extensions/readings/index.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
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
import { catalogOf, providersDevAnswer } from "./providers-dev-fixture.ts";
import { answeredAttempt, hasProtocol3Header, marker, provimuxList } from "./provimux-fixture.ts";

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

const AT = "2027-01-10T06:00:00.000Z";
const LOW_TO_MAX = ["low", "medium", "high", "xhigh", "max"];
const PI_KINDS = new Set(["text", "image"]);

const forecast = (seed: string, ref: string | null, expected = false): AccountForecast => ({
	gateway_protocol: 3,
	account: marker(seed),
	model: "m",
	answered: ref && !expected ? [ref as Ref] : [],
	expected: ref && expected ? (ref as Ref) : null,
	adds: {},
	billing_mode: null,
});

describe("what is registered for several entries whose lists differ", () => {
	const data = itemByItemDataset();
	const catalog = catalogOf(data);
	const combine = (...accounts: Array<AccountForecast | null>) =>
		combineRoute(
			catalog,
			accounts.map((forecast) => ({ forecast })),
			{
				facts: { at: AT, api: "responses", service_tier: "standard", batch: false, input_tokens: 0 },
				client: CLIENT_PATH,
			},
		);
	const piKinds = (kinds: readonly string[] | null) => {
		if (!kinds) return null;
		const kept = kinds.filter((k) => PI_KINDS.has(k));
		return kept.length > 0 ? kept : null;
	};

	it("a login first and a key as fallback: the kinds both state, the levels both list; none only where both do", () => {
		const terra = combine(forecast("l1", TERRA_LOGIN), forecast("k1", TERRA_KEY));
		expect(piKinds(terra.input_kinds)).toEqual(["text", "image"]);
		expect(terra.effort_levels).toEqual(LOW_TO_MAX);
		expect(combine(forecast("k1", TERRA_KEY), forecast("l1", TERRA_LOGIN)).effort_levels).toEqual(LOW_TO_MAX);
		const expected = combine(forecast("l2", TERRA_LOGIN, true), forecast("k2", TERRA_KEY, true));
		expect([piKinds(expected.input_kinds), expected.effort_levels]).toEqual([["text", "image"], LOW_TO_MAX]);
	});

	it("Claude logins and Anthropic keys: pdf, which Pi has no place for, no longer makes the kinds unknown", () => {
		const one = combine(forecast("l1", OPUS_LOGIN), forecast("k1", OPUS_KEY));
		expect(piKinds(one.input_kinds)).toEqual(["text", "image"]);
		expect(one.effort_levels).toEqual(LOW_TO_MAX);
		const four = combine(
			forecast("l1", OPUS_LOGIN),
			forecast("l2", OPUS_LOGIN),
			forecast("k1", OPUS_KEY),
			forecast("k2", OPUS_KEY),
		);
		expect([piKinds(four.input_kinds), four.effort_levels]).toEqual([["text", "image"], LOW_TO_MAX]);
	});

	it("an entry that states no kinds: the kinds stay unknown (the levels both list are still offered)", () => {
		const shown = combine(forecast("l1", TERRA_LOGIN), forecast("k1", NO_KINDS_KEY));
		expect(shown.input_kinds).toBeNull();
		expect(shown.effort_levels).toEqual(LOW_TO_MAX);
	});

	it("no level in common: unknown; none the only level in common: none, thinking off only", () => {
		expect(combine(forecast("l1", LOW_LOGIN), forecast("k1", HIGH_KEY)).effort_levels).toBeNull();
		expect(combine(forecast("l1", OFF_LOW_LOGIN), forecast("k1", OFF_HIGH_KEY)).effort_levels).toEqual(["none"]);
	});

	it("an account that names no entry (or has forecast: null), first or as fallback: unknown", () => {
		for (const res of [
			combine(forecast("l1", null), forecast("k1", TERRA_KEY)),
			combine(forecast("l1", TERRA_LOGIN), forecast("k1", null)),
			combine(null, forecast("k1", TERRA_KEY)),
		]) {
			expect(res.input_kinds).toBeNull();
			expect(res.effort_levels).toBeNull();
		}
	});

	it("one account: its entry's own lists, kept to what Pi has a place for", () => {
		const key = combine(forecast("k1", TERRA_KEY));
		expect(piKinds(key.input_kinds)).toEqual(["text", "image"]);
		expect(key.effort_levels).toEqual(["none", ...LOW_TO_MAX]);
		const login = combine(forecast("l1", TERRA_LOGIN));
		expect([piKinds(login.input_kinds), login.effort_levels]).toEqual([["text", "image"], LOW_TO_MAX]);
	});

	it("combines service tiers, effort updates, and default effort consistently", () => {
		const terra = combine(forecast("l1", TERRA_LOGIN), forecast("k1", TERRA_KEY));
		expect([terra.service_tiers, terra.effort_updates, terra.effort_default]).toEqual([
			["priority", "standard", "ultrafast"],
			true,
			"medium",
		]);
	});
});

/** The shapes as the gateway and providers.dev answer them, loaded with Claude Messages on Auto. */
async function load(mode: Mode, tied = false) {
	const data = itemByItemDataset();
	const rowsOf = (accounts: (typeof SHAPES)[string]) =>
		tied ? accounts.map((row) => ({ ...row, priority: 0 })) : accounts;
	vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
		const url = String(input);
		const answer = providersDevAnswer(data, url, [], 200, init);
		if (answer) return answer;
		if (url.includes("client_version")) return Response.json(SHAPES_CODEX_LIST);
		if (hasProtocol3Header(init?.headers))
			return Response.json(
				provimuxList([
					...Object.entries(SHAPES).map(([id, accounts]) => ({
						id,
						owned_by: "acme",
						accounts: rowsOf(accounts),
					})),
					...Object.entries(CLAUDE_SHAPES).map(([id, accounts]) => ({
						id,
						owned_by: "anthropic",
						accounts: rowsOf(accounts),
					})),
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
	const { models, catalog: _catalog, ...list } = JSON.parse(JSON.stringify(loaded));
	return { list, models: Object.fromEntries(models.map((model: PiProviderModel) => [model.id, model])) };
}

/** The fields in which two registrations differ, ignoring `route` and display `name` ("or" vs "fallback"). */
const differing = (a: object, b: object) =>
	[...new Set([...Object.keys(a), ...Object.keys(b)])]
		.filter((field) => field !== "route" && field !== "name")
		.filter(
			(field) =>
				JSON.stringify((a as Record<string, unknown>)[field]) !==
				JSON.stringify((b as Record<string, unknown>)[field]),
		)
		.sort();

/** The shapes whose registration changes from 105.0.14, and the fields that change. */
const CHANGED: Record<string, string[]> = {
	"terra-shape": ["compat", "input", "reasoning", "reasoningDefault", "thinkingLevelMap"],
	"terra-expected": ["compat", "input", "reasoning", "reasoningDefault", "thinkingLevelMap"],
	"terra-key-first": ["compat", "input", "reasoning", "reasoningDefault", "thinkingLevelMap"],
	"opus-shape": ["input"],
	"no-kinds": ["reasoning", "thinkingLevelMap"],
	"only-off-common": ["thinkingLevelMap"],
	// A Claude login tied with another executor's key: no format every account answers natively, so the Codex format.
	// (105.0.14 found the id in Pi's catalog and sent it on Messages whatever served it.)
	"claude-opus-5-5": ["api", "compat", "input", "serviceTiersUnknown"],
	"claude-sonnet-5-5": ["api", "compat", "input", "serviceTiersUnknown"],
	"claude-haiku-5-5": ["api", "compat", "input", "serviceTiersUnknown"],
	"claude-opus-4-8": ["input"],
};

describe("the registration against 105.0.14's when top-priority accounts tie, in each Fast mode", () => {
	it.each(MODES)("%s: only the kinds and the levels (and what Pi derives from levels) change", async (mode) => {
		const { list, models } = await load(mode, true);
		const main = MAIN[mode];
		expect(Object.keys(models)).toEqual(Object.keys(main.models));
		for (const [id, model] of Object.entries(models)) {
			expect([id, differing(model, main.models[id]!)]).toEqual([id, CHANGED[id] ?? []]);
		}
		expect(list.effortGaps).toEqual(
			["opus-shape", "no-kinds", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-8"].map(
				(id) => ({ id, switchUnknown: true, defaultUnknown: true }),
			),
		);
		expect(list.values).toBe(VALUES_SOURCE);
		expect(list.formats).toBe(MODEL_FORMATS);
		expect(list.protocol).toEqual({ supported: true, version: 3 });
		const { supportsMidConvoEffort, ...compat } = models["terra-shape"]!.compat ?? {};
		expect([supportsMidConvoEffort, compat]).toEqual([true, {}]);
	});

	it("Terra's shape (tied top priority): images, low to max, thinking cannot be turned off", async () => {
		const { models } = await load("off", true);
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

/** Tied highest-priority accounts stay strictly conservative; strictly lower-priority fallbacks do not poison primary registration. */
describe("tied top-priority routes stay conservative while lower-priority fallbacks stay out of primary forecast", () => {
	const untouched = (model: PiProviderModel) => {
		const {
			input: _i,
			reasoning: _r,
			thinkingLevelMap: _t,
			reasoningDefault: _d,
			route: _rt,
			name: _n,
			...rest
		} = model as unknown as Record<string, unknown>;
		return rest;
	};
	/** What stays as 105.0.14 registered it when only the format changed (a tied mixed route is now on Codex). */
	const formatFree = (model: PiProviderModel) => {
		const { api: _a, compat: _c, serviceTiersUnknown: _s, ...rest } = untouched(model);
		return rest;
	};

	it.each(MODES)("%s: a tied smaller account keeps its window and output cap (850,000 / 50,000)", async (mode) => {
		const { models } = await load(mode, true);
		const model = models["claude-sonnet-5-5"]!;
		expect([model.contextWindow, model.maxTokens, model.api]).toEqual([850_000, 50_000, undefined]);
		expect(formatFree(model)).toEqual(formatFree(MAIN[mode].models["claude-sonnet-5-5"]!));
	});

	it.each(MODES)("%s: a tied account with no window published: the window stays unknown", async (mode) => {
		const { models } = await load(mode, true);
		const model = models["claude-haiku-5-5"]!;
		expect(model.contextWindow).toBe(MAIN[mode].models["claude-haiku-5-5"]!.contextWindow);
		expect(formatFree(model)).toEqual(formatFree(MAIN[mode].models["claude-haiku-5-5"]!));
	});

	it.each(
		MODES,
	)("%s: a tied account with no output cap: format, Fast, prices and lifetime stay conservative", async (mode) => {
		const { models } = await load(mode, true);
		const model = models["claude-opus-4-8"]!;
		const main = MAIN[mode].models["claude-opus-4-8"]!;
		expect([model.api, model.compat, model.serviceTiers, model.promptCache]).toEqual([
			undefined,
			{ supportsMaxOutputTokens: false },
			["priority", "ultrafast"],
			undefined,
		]);
		expect([model.cost, model.standardCost, model.tierCosts]).toEqual([main.cost, main.standardCost, main.tierCosts]);
		expect(untouched(model)).toEqual(untouched(main));
	});

	it("two logins and two keys tied at top priority: priced at the key's rate before an answer, and an answer settled at its entry's", async () => {
		const { models } = await load("off", true);
		const model = models["opus-shape"]!;
		expect([model.cost.input, model.cost.output]).toEqual([3, 15]);
		expect(model.cost).toEqual(MAIN.off.models["opus-shape"]!.cost);
		const catalog = catalogOf(itemByItemDataset());
		const usage = { input: 100_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
		const makeAttempt = (entry: Ref): ConfirmedAttempt => ({
			version: 3,
			providerId: "provimux",
			modelId: "opus-shape",
			registeredApi: "anthropic-messages",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: AT,
			completedAt: AT,
			receipt: answeredAttempt({ entry, api: "messages" }),
			auth: null,
			sentBody: undefined,
			sentServiceTier: null,
			usage,
			stopReason: "stop",
		});
		expect(settleConfirmedAttempt(catalog, makeAttempt(OPUS_KEY as Ref))?.cost.total).toBeCloseTo(0.3 + 1.5, 12);
		const loginReading = catalog.lookup(OPUS_LOGIN as Ref)!;
		const [pIn, pOut] = evaluateReading(
			loginReading,
			{ at: AT, service_tier: "standard", batch: false, input_tokens: 100_000 },
			catalog.snapshot!.generated_at,
			CLIENT_PATH,
		).price;
		expect(settleConfirmedAttempt(catalog, makeAttempt(OPUS_LOGIN as Ref))?.cost.total).toBeCloseTo(
			(pIn! + pOut!) / 10,
			12,
		);
	});

	it("strictly lower-priority fallbacks stay in route and display name without poisoning the primary registration", async () => {
		const { models } = await load("off", false);
		expect([models["claude-sonnet-5-5"]!.contextWindow, models["claude-sonnet-5-5"]!.maxTokens]).toEqual([
			1_000_000, 128_000,
		]);
		expect(models["claude-sonnet-5-5"]!.route).toHaveLength(2);
		expect(models["claude-sonnet-5-5"]!.name).toContain("fallback");
		expect([models["claude-haiku-5-5"]!.contextWindow, models["claude-haiku-5-5"]!.maxTokens]).toEqual([
			32_000, 8_192,
		]);
		expect(models["claude-opus-4-8"]).toMatchObject({
			api: "anthropic-messages",
			promptCache: { short: 3600, long: 3600 },
		});
		expect([models["opus-shape"]!.cost.input, models["opus-shape"]!.cost.output]).toEqual([2, 10]);
		expect(models["opus-shape"]!.route).toHaveLength(4);
	});

	it("uses the readings v3 VALUES_SOURCE tag so lists saved from earlier readings are cleanly bypassed", async () => {
		const { list } = await load("off");
		expect(VALUES_SOURCE).toBe("providers.dev readings v3, 1");
		expect(list.values).toBe(VALUES_SOURCE);
		expect(list.formats).toBe(MODEL_FORMATS);
	});
});

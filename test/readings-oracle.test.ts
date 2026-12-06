import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type AccountForecast,
	type AnsweredAttempt,
	type ClaudeBlock,
	type ClaudeObservation,
	captureBlockTtls,
	combineRoute,
	compareCodePoints,
	createReadingsCatalog,
	evaluateReading,
	FACT_KEYS,
	forecastClaudeBlock,
	instantKey,
	isDay,
	isInstant,
	match,
	normalizeFacts,
	type One,
	observeCacheBody,
	observeClaudeAnswer,
	type ProviderReadings,
	parseAccountForecast,
	parseAnsweredAttempt,
	parseMeta,
	parseProviderReadingEnvelope,
	parseProviderReadings,
	parseWhen,
	piInput,
	priceSizeThresholds,
	type Reading,
	type Ref,
	settleClaudeWrite,
	splitRef,
} from "../extensions/readings/index.ts";

const EXPECTED_SHA256 = "1dd9f9abdd5982848c42a9da0c39e0ea74bf5631688770bef1063aafdfc4c4a1";
const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "examples.json");

type ExampleCase = {
	id: string;
	route: { provider: string; model: string };
	facts: Record<string, unknown>;
	expect: Record<string, unknown>;
	client?: string;
	body?: Record<string, unknown>;
	block?: Record<string, unknown>;
	snapshot?: One<ProviderReadings>;
	snapshot_case?: string;
	forecast?: AccountForecast;
	forecast_block?: ClaudeBlock;
	answer?: Pick<AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry">;
	observed_attempt?: Pick<AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry" | "api" | "write_tokens">;
	observation?: ClaudeObservation;
	total?: number | null;
};

type ExamplesFixture = {
	contract_version: 2;
	dataset_version: string;
	generated_at: string;
	directory: {
		providers: string[];
		pi_routes: { pi_provider: string; api_key: string[] | null; login: string[] | null }[];
	};
	providers: ProviderReadings[];
	cases: ExampleCase[];
};

const rawBytes = readFileSync(FIXTURE_PATH);
const rawSha256 = createHash("sha256").update(rawBytes).digest("hex");
const fixture = JSON.parse(rawBytes.toString("utf8")) as ExamplesFixture;

const rootMeta = parseMeta({
	contract_version: fixture.contract_version,
	dataset_version: fixture.dataset_version,
	generated_at: fixture.generated_at,
	directory: fixture.directory,
});
const parsedProviders = fixture.providers.map((p) => parseProviderReadings(p, p.provider));
const catalog = createReadingsCatalog(rootMeta, parsedProviders, true);
const byId = new Map(fixture.cases.map((c) => [c.id, c]));

const ALL_EXPECT_KEYS = new Set([
	"access",
	"billing",
	"block_ttls",
	"cache_read",
	"cache_write",
	"conditions",
	"input",
	"limits",
	"output",
	"output_kinds",
	"price",
	"recommended_api",
	"reference",
	"reference_ref",
	"registration",
	"rely_on_s",
	"retention_s",
	"settled_mode",
	"withheld",
	"write_tokens",
	"write_usd",
]);

const SETTLED_KEYS = new Set(["settled_mode", "billing", "block_ttls", "write_tokens", "write_usd"]);
const EVAL_KEYS = new Set([
	"access",
	"billing",
	"reference",
	"reference_ref",
	"price",
	"input",
	"output",
	"cache_read",
	"cache_write",
	"retention_s",
	"rely_on_s",
	"recommended_api",
	"registration",
	"limits",
	"output_kinds",
	"withheld",
	"conditions",
]);

function resolveCaseReading(vector: ExampleCase): { generatedAt: string; reading: Reading } {
	const { provider, model } = vector.route;
	const ref = `${provider}/${model}` as Ref;
	const altRaw = vector.snapshot ?? (vector.snapshot_case ? byId.get(vector.snapshot_case)?.snapshot : undefined);
	if (vector.snapshot_case && !altRaw) throw new Error(`Missing snapshot_case ${vector.snapshot_case}`);
	if (altRaw) {
		const env = parseProviderReadingEnvelope(altRaw, provider);
		const altMeta = parseMeta({
			...env.meta,
			directory: { providers: [env.data.provider], pi_routes: [] },
		});
		const altCatalog = createReadingsCatalog(altMeta, [env.data], true);
		const reading = altCatalog.lookup(ref);
		if (!reading) throw new Error(`Missing alternate reading ${ref}`);
		return { generatedAt: env.meta.generated_at, reading };
	}
	const reading = catalog.lookup(ref);
	if (!reading) throw new Error(`Missing fixture reading ${ref}`);
	return { generatedAt: fixture.generated_at, reading };
}

describe("v2 offline oracle conformance (examples.json)", () => {
	it("verifies raw fixture SHA-256, metadata, provider shards, cohorts, and exact 346-case / 585-field inventory", () => {
		expect(rawSha256).toBe(EXPECTED_SHA256);
		expect(rawBytes.byteLength).toBe(7_964_738);
		expect(rootMeta.contract_version).toBe(2);
		expect(parsedProviders.map((p) => p.provider)).toEqual(fixture.directory.providers);
		expect(parsedProviders).toHaveLength(45);
		expect(byId.size).toBe(346);
		expect(fixture.cases).toHaveLength(346);
		expect(fixture.cases.filter((c) => c.snapshot !== undefined)).toHaveLength(4);
		expect(fixture.cases.filter((c) => c.snapshot_case !== undefined)).toHaveLength(10);
		expect(fixture.cases.filter((c) => c.forecast !== undefined)).toHaveLength(8);
		expect(fixture.cases.filter((c) => c.observation !== undefined)).toHaveLength(6);
		expect(fixture.cases.filter((c) => c.id.startsWith("withheld-"))).toHaveLength(167);
		expect(fixture.cases.filter((c) => c.id.startsWith("included-"))).toHaveLength(45);

		const vercelHistogram = new Map<string, number>();
		let vercelCount = 0;
		const seenExpectKeys = new Set<string>();
		let totalExpectedFields = 0;
		for (const c of fixture.cases) {
			if (c.id.startsWith("vercel-matrix-")) {
				vercelCount++;
				const key = String(c.expect.retention_s);
				vercelHistogram.set(key, (vercelHistogram.get(key) ?? 0) + 1);
			}
			for (const k of Object.keys(c.expect)) {
				expect(ALL_EXPECT_KEYS.has(k)).toBe(true);
				seenExpectKeys.add(k);
				totalExpectedFields++;
			}
		}
		expect(vercelCount).toBe(36);
		expect(Object.fromEntries(vercelHistogram)).toEqual({ "3600": 1, "300": 28, null: 7 });
		expect(seenExpectKeys).toEqual(ALL_EXPECT_KEYS);
		expect(totalExpectedFields).toBe(585);
	});

	it("evaluates ALL 346 cases and asserts ALL 585 expected fields with zero skips", () => {
		let evaluatedCases = 0;
		let assertedFields = 0;
		for (const vector of fixture.cases) {
			const { reading, generatedAt } = resolveCaseReading(vector);
			const facts = normalizeFacts(vector.facts);
			for (const [name, value] of Object.entries(vector.facts)) {
				expect((FACT_KEYS as readonly string[]).includes(name), `${vector.id}: fact ${name}`).toBe(true);
				if (value !== null) expect(facts[name as keyof typeof facts], `${vector.id}: fact ${name}`).toEqual(value);
			}
			if (vector.forecast) {
				// Must decode unmodified, including opaque "claude-account" identifiers.
				const decodedForecast = parseAccountForecast(vector.forecast);
				expect(decodedForecast).toEqual(vector.forecast);
			}
			if (vector.body) {
				expect(facts, `${vector.id}: observeCacheBody`).toMatchObject(
					observeCacheBody(reading, facts, vector.body, vector.block),
				);
			}
			if (vector.observation && vector.observed_attempt && vector.answer) {
				const attempt = observeClaudeAnswer(vector.observed_attempt, vector.observation);
				expect(parseAnsweredAttempt(attempt)).toEqual(attempt);
				const settled = settleClaudeWrite(
					reading,
					facts,
					generatedAt,
					vector.answer,
					attempt,
					vector.total ?? null,
				);
				for (const [key, expected] of Object.entries(vector.expect)) {
					expect(SETTLED_KEYS.has(key), `${vector.id}: unsupported settled key ${key}`).toBe(true);
					expect(settled, `${vector.id}.${key}`).toMatchObject({ [key]: expected });
					assertedFields++;
				}
				evaluatedCases++;
				continue;
			}
			let unknownRewrite = false;
			if (vector.forecast && vector.forecast_block) {
				const fc = forecastClaudeBlock(vector.forecast, vector.forecast_block);
				unknownRewrite = fc.unknown_rewrite;
				if (!unknownRewrite) expect(fc.cache_hint, `${vector.id}: forecast cache_hint`).toBe(facts.cache_hint);
			}
			const res = evaluateReading(reading, facts, generatedAt, vector.client ?? null, unknownRewrite);
			const actual: Record<string, unknown> = {
				...res,
				input: res.price[0],
				output: res.price[1],
				cache_read: res.price[2],
				cache_write: res.price[3],
			};
			for (const [key, expected] of Object.entries(vector.expect)) {
				expect(EVAL_KEYS.has(key), `${vector.id}: unsupported eval key ${key}`).toBe(true);
				expect(actual, `${vector.id}.${key}`).toMatchObject({ [key]: expected });
				assertedFields++;
			}
			evaluatedCases++;
		}
		expect(evaluatedCases).toBe(346);
		expect(assertedFields).toBe(585);
	});

	it("preserves Astra UltraFast snapshot rebuild invariants and Claude wire-order marker capture", () => {
		for (const id of ["astra-boundary-rebuild", "astra-noon-rebuild"]) {
			const { reading } = resolveCaseReading(byId.get(id)!);
			const rows = reading.pricing.rates.text.filter(({ when }) => when.service_tier === "ultrafast");
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.every(({ when }) => !when.date_range && when.batch === false)).toBe(true);
			expect(JSON.stringify(reading)).not.toContain("2027-03-01");
		}
		const short = { cache_control: { type: "ephemeral" } };
		const hour = { cache_control: { type: "ephemeral", ttl: "1h" } };
		const unknown = { cache_control: { type: "ephemeral", ttl: "unknown" } };
		expect(
			captureBlockTtls({
				...short,
				tools: [hour, {}],
				system: [unknown],
				messages: [{ content: [hour, short] }],
			}),
		).toEqual(["5m", "1h", null, "1h", "5m"]);
		expect(captureBlockTtls(null)).toBeNull();
		expect(captureBlockTtls({})).toEqual([]);

		const vector = byId.get("claude-top-level-only-five")!;
		const { reading, generatedAt } = resolveCaseReading(vector);
		const attempt = observeClaudeAnswer(vector.observed_attempt!, {
			...vector.observation!,
			credential_attributed: false,
		});
		const settle = (patch: Partial<AnsweredAttempt>, total: number | null) =>
			settleClaudeWrite(reading, vector.facts, generatedAt, vector.answer!, { ...attempt, ...patch }, total);
		expect(settle({ write_tokens: { "5m": 0, "1h": 0 }, block_ttls: null }, null)).toMatchObject({
			settled_mode: null,
			write_usd: 0,
		});
		expect(settle({ write_tokens: { "5m": 0, "1h": null }, block_ttls: null }, null)).toMatchObject({
			settled_mode: null,
			write_usd: null,
		});
		expect(settle({ account: "different" }, 100_000).write_usd).toBeNull();
	});
});

describe("readings selector, Claude forecast, combineRoute, and strict validator edge cases", () => {
	it("preserves explicit preserved 5m TTL even when forecast.adds is null (300s / $10 write on Fable)", () => {
		const forecast: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "claude-account",
			model: "claude-fable-5-2",
			answered: [],
			expected: "claude-subscription/claude-fable-5-2",
			adds: null,
			billing_mode: "included",
		});
		const block: ClaudeBlock = { ttl: "5m", preserved: true, eligible: true, client_default: null };
		const fc = forecastClaudeBlock(forecast, block);
		expect(fc).toEqual({ cache_hint: "5m", unknown_rewrite: false });

		const fable = catalog.lookup("claude-subscription/claude-fable-5-2")!;
		const res = evaluateReading(
			fable,
			{
				at: "2026-12-05T12:00:00Z",
				api: "messages",
				service_tier: "standard",
				batch: false,
				input_tokens: 1000,
				cache_hint: fc.cache_hint,
				billing_mode: "included",
			},
			fixture.generated_at,
			null,
			fc.unknown_rewrite,
		);
		expect(res.retention_s).toBe(300);
		expect(res.price[3]).toBe(10);

		const combined = combineRoute(catalog, [{ forecast }], {
			facts: {
				at: "2026-12-05T12:00:00Z",
				api: "messages",
				service_tier: "standard",
				batch: false,
				input_tokens: 1000,
			},
			claudeBlock: block,
		});
		expect(combined.retention_s).toBe(300);
		expect(combined.price[3]).toBe(10);
		expect(combined.ambiguous).toBe(false);
	});

	it("keeps absent or unknown region as undefined (never coerced to global) on Vertex Fable", () => {
		const vertexFable = catalog.lookup("google-vertex/claude-fable-5-2@default")!;
		expect(normalizeFacts({ region: null, cache_hint: "1h" }).region).toBeUndefined();
		expect(normalizeFacts({ region: "", cache_hint: "1h" }).region).toBeUndefined();
		const base = { at: "2026-12-05T12:00:00Z", service_tier: "standard", batch: false, cache_hint: "1h" };
		expect(evaluateReading(vertexFable, { ...base, region: "global" }, fixture.generated_at).price).toEqual([
			8, 40, 0.2, 16,
		]);
		expect(evaluateReading(vertexFable, { ...base, region: "regional" }, fixture.generated_at).price).toEqual([
			8.8, 44, 0.22, 17.6,
		]);
		expect(evaluateReading(vertexFable, base, fixture.generated_at).price).toEqual([null, null, null, null]);
		expect(evaluateReading(vertexFable, { ...base, region: null }, fixture.generated_at).price).toEqual([
			null,
			null,
			null,
			null,
		]);
	});

	it("handles combineRoute with forecast: null, repeated refs with distinct adds/billing_mode, Unicode code-point ref ties, and unknown write first", () => {
		const fable = catalog.lookup("claude-subscription/claude-fable-5-2")!;
		const facts = {
			at: "2026-12-05T12:00:00Z",
			api: "messages",
			service_tier: "standard",
			batch: false,
			input_tokens: 1000,
		};

		// 1. forecast: null keeps route ambiguous and withholds price/limits/billing
		const withUndisclosed = combineRoute(
			catalog,
			[
				{
					forecast: parseAccountForecast({
						gateway_protocol: 3,
						account: "a.known",
						model: "claude-fable-5-2",
						answered: ["claude-subscription/claude-fable-5-2"],
						expected: null,
						adds: { "cache.retention": "1h" },
						billing_mode: "included",
					}),
				},
				{ forecast: null },
			],
			{ facts },
		);
		expect(withUndisclosed.ambiguous).toBe(true);
		expect(withUndisclosed.entries).toEqual(["claude-subscription/claude-fable-5-2"]);
		expect(withUndisclosed.price).toEqual([null, null, null, null]);
		expect(withUndisclosed.input_window).toBeNull();
		expect(withUndisclosed.billing).toBeNull();
		expect(withUndisclosed.retention_s).toBeNull();

		// 2. Repeated refs across two accounts with distinct adds & billing_mode
		const acc5m: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "acct-1",
			model: "claude-fable-5-2",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: { "cache.retention": "5m" },
			billing_mode: "included",
		});
		const acc1h: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "acct-2",
			model: "claude-fable-5-2",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: { "cache.retention": "1h" },
			billing_mode: "usage_credits",
		});
		const accUnkWrite: AccountForecast = parseAccountForecast({
			gateway_protocol: 3,
			account: "acct-3",
			model: "claude-fable-5-2",
			answered: ["claude-subscription/claude-fable-5-2"],
			expected: null,
			adds: null,
			billing_mode: "included",
		});
		const mixed5m1h = combineRoute(catalog, [{ forecast: acc5m }, { forecast: acc1h }], { facts });
		expect(mixed5m1h.ambiguous).toBe(true);
		expect(mixed5m1h.entries).toEqual(["claude-subscription/claude-fable-5-2"]);
		expect(mixed5m1h.billing).toBeNull(); // differing charge bases ("included" vs "per_use")
		expect(mixed5m1h.retention_s).toBe(300); // min(300, 3600)
		expect(mixed5m1h.price[3]).toBe(16); // higher write rate ($16 vs $10) wins on tied ref

		// Unknown cache_write ranks FIRST on tied ref (before $16)
		const withUnkWrite = combineRoute(catalog, [{ forecast: acc1h }, { forecast: accUnkWrite }], { facts });
		expect(withUnkWrite.price[0]).toBe(fable.pricing.rates.text[0]!.value!.input);
		expect(withUnkWrite.price[3]).toBeNull();
		expect(withUnkWrite.retention_s).toBeNull();

		// 3. True Unicode code-point comparison: U+E000 < U+10000 (opposite of UTF-16 <)
		expect("\u{10000}" < "\uE000").toBe(true); // UTF-16 is backwards
		expect(compareCodePoints("\uE000", "\u{10000}")).toBeLessThan(0);
		expect(compareCodePoints("\u{10000}", "\uE000")).toBeGreaterThan(0);

		const makeSynthReading = (model: string, writeRate: number, inputKinds: string[], effort: string[]): Reading => ({
			...fable,
			provider: "synth",
			model,
			access: "api",
			offers: [],
			pi: [],
			modalities: { input: inputKinds, output: ["text"] },
			apis: {
				messages: {
					effort_default: "high",
					effort_updates: true,
					effort_levels: effort,
					cache: {
						implicit: { supported: false, min_tokens: null, max_breakpoints: null, targets: null },
						explicit: { supported: true, min_tokens: null, max_breakpoints: null, targets: null },
					},
				},
			},
			cache: {
				support: "yes",
				short_profile: "p",
				long_profile: null,
				profiles: { p: { retention_s: 300, rely_on_s: 300, through: {} } },
				regimes: [{ when: {}, value: "p" }],
			},
			controls: {
				"cache.retention": { support: "unknown", default: [], options: null },
				service_tier: { support: "unknown", default: [], options: null },
			},
			pricing: {
				rates: {
					text: [{ when: {}, value: { input: 5, output: 20, cache_read: 0.5, cache_write: { p: writeRate } } }],
					other: [],
					withheld: [],
				},
				billing: [{ when: {}, value: "per_use" }],
				reference: null,
				stamp: { source: "provider-docs", date: "2026-12-05" },
				conditions: [],
			},
		});
		const modelBmp = "m-\uE000"; // U+E000 = 57344
		const modelAstral = "m-\u{10000}"; // U+10000 = 65536
		const synthMeta = parseMeta({
			contract_version: 2,
			dataset_version: "synth-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: { providers: ["synth"], pi_routes: [] },
		});
		const synthShard = parseProviderReadings({
			provider: "synth",
			listing: null,
			readings: [
				makeSynthReading(modelAstral, 99, ["image", "text", "pdf"], ["high", "medium"]),
				makeSynthReading(modelBmp, 7, ["text", "image"], ["medium", "low"]),
			],
		});
		const synthCat = createReadingsCatalog(synthMeta, [synthShard], true);
		const tieRes = combineRoute(
			synthCat,
			[
				{
					forecast: parseAccountForecast({
						gateway_protocol: 3,
						account: "acc-astral",
						model: "m",
						answered: [`synth/${modelAstral}` as Ref],
						expected: null,
						adds: {},
						billing_mode: null,
					}),
				},
				{
					forecast: parseAccountForecast({
						gateway_protocol: 3,
						account: "acc-bmp",
						model: "m",
						answered: [`synth/${modelBmp}` as Ref],
						expected: null,
						adds: {},
						billing_mode: null,
					}),
				},
			],
			{ facts: { at: "2026-12-05T12:00:00Z", api: "messages" } },
		);
		// U+E000 sorts BEFORE U+10000 in true Unicode code-point order, so modelBmp's card (write=7) wins over astral (write=99)!
		expect(tieRes.price).toEqual([5, 20, 0.5, 7]);
		expect(tieRes.billing).toBe("per_use");
		expect(tieRes.input_kinds).toEqual(["image", "text"]); // first-candidate order intersection
		expect(tieRes.effort_levels).toEqual(["medium"]);
		expect(piInput(["image/jpeg", "application/pdf", "TEXT/CSV", "image", "audio"])).toEqual(["image", "text"]);
		expect(piInput(["audio"])).toEqual(["text"]);
	});

	it("splits Ref strictly on first slash, distinguishes absent vs empty offers(), and collects priceSizeThresholds", () => {
		expect(splitRef("openrouter/anthropic/claude-fable-5-2")).toEqual({
			provider: "openrouter",
			model: "anthropic/claude-fable-5-2",
		});
		expect(splitRef("no-slash")).toBeNull();
		expect(splitRef("/leading")).toBeNull();
		expect(splitRef("trailing/")).toBeNull();

		const meta = parseMeta({
			contract_version: 2,
			dataset_version: "off-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: { providers: ["absent-listing", "empty-listing"], pi_routes: [] },
		});
		const shardAbsent = parseProviderReadings({ provider: "absent-listing", listing: null, readings: [] });
		const shardEmpty = parseProviderReadings({
			provider: "empty-listing",
			listing: { basis: "listed", listed_at: "2026-12-05" },
			readings: [],
		});
		const cat = createReadingsCatalog(meta, [shardAbsent, shardEmpty], true);
		expect(cat.offers("not-loaded")).toBeUndefined();
		expect(cat.offers("absent-listing")).toBeUndefined();
		expect(cat.offers("empty-listing")).toEqual([]);

		const astra = catalog.lookup("openai/gpt-6.2-astra")!;
		expect(priceSizeThresholds([astra])).toContain(272_000);
	});

	it("enforces strict runtime validation (exhaustive batch, precision instants, invalid dates/windows, dangling profiles)", () => {
		// Fractional instant precision comparison (no ms truncation)
		expect(instantKey("2026-12-05T00:00:00.000000001Z") > instantKey("2026-12-05T00:00:00Z")).toBe(true);
		expect(instantKey("2026-12-05T00:00:00.000Z") === instantKey("2026-12-05T00:00:00Z")).toBe(true);
		expect(isInstant("2026-12-05T00:00:00Z")).toBe(true);
		expect(isInstant("2026-12-05T00:00Z")).toBe(false); // missing seconds
		expect(isInstant("2026-12-05T00:00:00+00:00")).toBe(false); // non-Z offset
		expect(isDay("2026-02-29")).toBe(false);
		expect(isDay("2024-02-29")).toBe(true);

		// Unknown predicate key, bad utc_window, bad date_range
		expect(() => parseWhen({ unknown_key: "x" })).toThrow();
		expect(() => parseWhen({ utc_window: { days: [1, 1], start: 0, end: 60 } })).toThrow();
		expect(() => parseWhen({ utc_window: { days: [1], start: 60, end: 60 } })).toThrow();
		expect(() => parseWhen({ date_range: { from: null, until: null } })).toThrow();
		expect(() => parseWhen({ date_range: { from: "2026-12-05", until: "2026-12-05" } })).toThrow();
		expect(() => parseWhen({ context_tokens_gt: Number.MAX_SAFE_INTEGER + 1 })).toThrow();

		// Exhaustive batch partition, duplicate predicate, unconditional not last, dangling profile
		const baseShard = parsedProviders.find((p) => p.provider === "openai")!;
		const sample = baseShard.readings[0]!;
		expect(() =>
			parseProviderReadings({
				provider: "openai",
				listing: null,
				readings: [
					{
						...sample,
						offers: [],
						pricing: {
							...sample.pricing,
							billing: [
								{ when: { batch: true }, value: "per_use" },
								{ when: { batch: false }, value: "per_use" },
							],
						},
					},
				],
			}),
		).toThrow();
		expect(() =>
			parseProviderReadings({
				provider: "openai",
				listing: null,
				readings: [
					{
						...sample,
						offers: [],
						cache: { ...sample.cache, regimes: [{ when: {}, value: "missing-profile" }] },
					},
				],
			}),
		).toThrow();
		expect(match({ api: "responses" }, { api: "responses" })).toBe(true);
	});
});

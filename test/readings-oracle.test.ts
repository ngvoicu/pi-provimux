import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	type AccountForecast,
	type AnsweredAttempt,
	type ClaudeBlock,
	type ClaudeObservation,
	captureBlockTtls,
	combineRoute,
	compareCodePoints,
	createReadingsCatalog,
	decodeReading,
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
	parseDiskCache,
	parseMeta,
	parseProviderReadingEnvelope,
	parseProviderReadings,
	parseWhen,
	piInput,
	priceSizeThresholds,
	READINGS_CACHE_FORMAT,
	type Reading,
	type ReadingJSON,
	type Ref,
	settleClaudeWrite,
	splitRef,
	writeDiskCacheAtomic,
} from "../extensions/readings/index.ts";

const EXPECTED_SHA256 = "421077f1fc4548da8c169857d9f478fbdd79cdb429440316e15ad4b3774631c8";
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
	contract_version: 3;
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
/** A reading as the fixture holds it, before decoding. */
function rawReading(provider: string, model: string): ReadingJSON {
	const reading = fixture.providers.find((p) => p.provider === provider)?.readings.find((r) => r.model === model);
	if (!reading) throw new Error(`Missing fixture reading ${provider}/${model}`);
	return reading;
}

/**
 * A case's expected value as the reader holds it. The site states a registration's request facts as the block it
 * publishes; the reader keeps them decoded (`RequestFacts`), so the expected block is decoded by the reader itself.
 */
function asRead(vector: ExampleCase, key: string, expected: unknown): unknown {
	if (key !== "registration" || expected === null || typeof expected !== "object" || !("request" in expected)) {
		return expected;
	}
	const block = (expected as { request: unknown }).request;
	if (block === null) return expected;
	const api = String(vector.facts.api);
	const { provider, model } = vector.route;
	const base = rawReading(provider, model);
	const request = decodeReading(provider, { ...base, request: { [api]: block as Record<string, unknown> } }).request;
	return { ...expected, request: request?.[api] };
}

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
	"promotional",
	"settled_mode",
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
	"conditions",
	"promotional",
]);

function resolveCaseReading(vector: ExampleCase): { generatedAt: string; reading: Reading } {
	const { provider, model } = vector.route;
	const ref = `${provider}/${model}` as Ref;
	const altRaw = vector.snapshot ?? (vector.snapshot_case ? byId.get(vector.snapshot_case)?.snapshot : undefined);
	if (vector.snapshot_case && !altRaw) throw new Error(`Missing snapshot_case ${vector.snapshot_case}`);
	if (altRaw) {
		const env = parseProviderReadingEnvelope(altRaw, provider);
		const altMeta = parseMeta({ ...env.meta, directory: { providers: [env.data.provider], pi_routes: [] } });
		const altCatalog = createReadingsCatalog(altMeta, [env.data], true);
		const reading = altCatalog.lookup(ref);
		if (!reading) throw new Error(`Missing alternate reading ${ref}`);
		return { generatedAt: env.meta.generated_at, reading };
	}
	const reading = catalog.lookup(ref);
	if (!reading) throw new Error(`Missing fixture reading ${ref}`);
	return { generatedAt: fixture.generated_at, reading };
}

describe("v3 offline oracle conformance (examples.json)", () => {
	it("verifies raw fixture SHA-256, metadata, provider shards, cohorts, and exact 217-case / 546-field inventory", () => {
		expect(rawSha256).toBe(EXPECTED_SHA256);
		expect(rawBytes.byteLength).toBe(1_934_503);
		expect(rootMeta.contract_version).toBe(3);
		expect(rootMeta.dataset_version).toBe("ae57dc5cfefd7fa6");
		expect(parsedProviders.map((p) => p.provider)).toEqual(fixture.directory.providers);
		expect(parsedProviders).toHaveLength(40);
		expect(byId.size).toBe(217);
		expect(fixture.cases).toHaveLength(217);
		expect(fixture.cases.filter((c) => c.snapshot !== undefined)).toHaveLength(6);
		expect(fixture.cases.filter((c) => c.snapshot_case !== undefined)).toHaveLength(10);
		expect(fixture.cases.filter((c) => c.forecast !== undefined)).toHaveLength(8);
		expect(fixture.cases.filter((c) => c.observation !== undefined)).toHaveLength(6);
		expect(fixture.cases.filter((c) => c.id.startsWith("included-"))).toHaveLength(53);
		expect(fixture.cases.filter((c) => c.id.startsWith("google-ai-ultra-"))).toHaveLength(4);
		expect(fixture.cases.filter((c) => c.id.startsWith("gemini-2027-partial-"))).toHaveLength(10);
		expect(fixture.cases.filter((c) => c.id.startsWith("v3-request-"))).toHaveLength(5);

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
		expect(totalExpectedFields).toBe(546);
	});

	it("evaluates ALL 217 cases and asserts ALL 546 expected fields with zero skips", () => {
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
				expect(actual, `${vector.id}.${key}`).toMatchObject({ [key]: asRead(vector, key, expected) });
				assertedFields++;
			}
			evaluatedCases++;
		}
		expect(evaluatedCases).toBe(217);
		expect(assertedFields).toBe(546);
	});

	it("preserves Astra UltraFast snapshot rebuild invariants and Claude wire-order marker capture", () => {
		for (const id of ["astra-boundary-rebuild", "astra-noon-rebuild"]) {
			const { reading } = resolveCaseReading(byId.get(id)!);
			const rows = reading.price.text.filter(({ when }) => when.service_tier === "ultrafast");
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
		expect(withUnkWrite.price[0]).toBe(fable.price.text[0]!.value!.input);
		expect(withUnkWrite.price[3]).toBeNull();
		expect(withUnkWrite.retention_s).toBeNull();

		// 3. True Unicode code-point comparison: U+E000 < U+10000 (opposite of UTF-16 <)
		expect("\u{10000}" < "\uE000").toBe(true); // UTF-16 is backwards
		expect(compareCodePoints("\uE000", "\u{10000}")).toBeLessThan(0);
		expect(compareCodePoints("\u{10000}", "\uE000")).toBeGreaterThan(0);

		const makeSynthReading = (
			model: string,
			writeRate: number,
			inputKinds: string[],
			effort: string[],
		): ReadingJSON => ({
			model,
			name: model,
			access: "api",
			modalities: { input: inputKinds, output: ["text"] },
			effort_levels: effort,
			effort_default: "high",
			apis: ["messages"],
			effort_updates: { messages: true },
			price: {
				text: [{ when: {}, value: { input: 5, output: 20, cache_read: 0.5, cache_write: { p: writeRate } } }],
				source: "provider-docs",
				date: "2026-12-05",
				billing: [{ when: {}, value: "per_use" }],
			},
			cache: { support: "yes", short_profile: "p", profiles: { p: { retention_s: 300, rely_on_s: 300 } } },
		});
		const modelBmp = "m-\uE000"; // U+E000 = 57344
		const modelAstral = "m-\u{10000}"; // U+10000 = 65536
		const synthMeta = parseMeta({
			contract_version: 3,
			dataset_version: "synth-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: { providers: ["synth"], pi_routes: [] },
		});
		const synthShard = parseProviderReadings({
			provider: "synth",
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

	it("splits Ref strictly on first slash and collects priceSizeThresholds", () => {
		expect(splitRef("openrouter/anthropic/claude-fable-5-2")).toEqual({
			provider: "openrouter",
			model: "anthropic/claude-fable-5-2",
		});
		expect(splitRef("no-slash")).toBeNull();
		expect(splitRef("/leading")).toBeNull();
		expect(splitRef("trailing/")).toBeNull();
		const astra = catalog.lookup("openai/gpt-6.2-astra")!;
		expect(priceSizeThresholds([astra])).toContain(272_000);
	});

	it("enforces strict runtime validation (exhaustive batch, precision instants, invalid dates/windows, incoherent caches)", () => {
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

		const sample = rawReading("anthropic", "claude-opus-5-5");
		const shardOf = (reading: unknown) => ({ provider: "anthropic", readings: [reading] });
		expect(() => parseProviderReadings(shardOf(sample))).not.toThrow();
		const refused: Array<[string, unknown]> = [
			[
				"an exhaustive batch partition",
				{
					...sample,
					price: {
						...sample.price,
						billing: [
							{ when: { batch: true }, value: "per_use" },
							{ when: { batch: false }, value: "per_use" },
						],
					},
				},
			],
			[
				"a regime naming no profile",
				{ ...sample, cache: { ...sample.cache, regimes: [{ when: {}, value: "gone" }] } },
			],
			[
				"a retention option naming no profile",
				{ ...sample, cache: { ...sample.cache, retention: { options: [{ profile: "gone", settings: [] }] } } },
			],
			["a support: no cache stating more", { ...sample, cache: { support: "no", short_profile: "5m" } }],
			["a bare support: yes stating a profile", { ...sample, cache: { support: "yes", short_profile: "5m" } }],
			["an effort update for an API it is not on", { ...sample, effort_updates: { responses: true } }],
			["an API named twice", { ...sample, apis: ["messages", "messages"] }],
			["a v2 limit", { ...sample, limits: { input_window: 1_000_000 } }],
			["a v2 price", { ...sample, price: { ...sample.price, withheld: [] } }],
			["a card without cache_read", { ...sample, price: { text: [{ when: {}, value: { input: 1, output: 2 } }] } }],
		];
		for (const [label, reading] of refused) {
			expect(() => parseProviderReadings(shardOf(reading)), label).toThrow(/Invalid v3 ProviderReadings/);
		}
		expect(() => parseProviderReadings({ ...shardOf(sample), listing: null })).toThrow(/Invalid v3 ProviderReadings/);
		expect(() => parseProviderReadings({ provider: "anthropic", readings: [sample, sample] })).toThrow(
			/Duplicate model/,
		);
		expect(match({ api: "responses" }, { api: "responses" })).toBe(true);
	});
});

describe("v3 source validation and preservation", () => {
	function sample(source: string) {
		return {
			model: "sample",
			name: "Sample",
			limits: { input_window: { value: 8192, source }, max_output: { value: 512, source } },
			price: { source },
			cache: {
				support: "yes",
				short_profile: "short",
				profiles: { short: { source, rely_on_s: 300, through: { pi: { rely_on_s: 240 } } } },
			},
		};
	}

	it.each([
		"litellm",
		"future-x",
		"listing",
		" measured ",
	])("preserves %j verbatim through the catalog and disk cache", (source) => {
		const shard = parseProviderReadings({ provider: "openai", readings: [sample(source)] });
		const { contract_version, dataset_version, generated_at } = rootMeta;
		const snapshot = { contract_version, dataset_version, generated_at };
		const dir = mkdtempSync(join(tmpdir(), "pi-provimux-sources-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "cache.json");
		expect(
			writeDiskCacheAtomic(file, {
				format: READINGS_CACHE_FORMAT,
				checked_at: generated_at,
				snapshot,
				meta: { body: rootMeta, etag: null },
				providers: { openai: { body: { meta: snapshot, data: shard }, etag: null } },
			}),
		).toBe(true);
		const disk = parseDiskCache(JSON.parse(readFileSync(file, "utf8")));
		expect(disk).not.toBeNull();
		for (const data of [shard, disk!.providers.openai!.body.data]) {
			const reading = createReadingsCatalog(rootMeta, [data]).lookup("openai/sample")!;
			expect(reading.limits.input_window?.source).toBe(source);
			expect(reading.limits.max_output?.source).toBe(source);
			expect(reading.price.source).toBe(source);
			expect(reading.cache.profiles.short?.source).toBe(source);
			expect(evaluateReading(reading, {}, generated_at)).toMatchObject({
				rely_on_s: 300,
				rely_on_source: source === "litellm" ? "litellm" : null,
			});
			expect(evaluateReading(reading, {}, generated_at, "pi")).toMatchObject({
				rely_on_s: 240,
				rely_on_source: "measured",
			});
		}
	});

	it("rejects blank and non-string values on each source independently", () => {
		const reading = sample("measured");
		const parse = () => parseProviderReadings({ provider: "openai", readings: [reading] });
		expect(parse).not.toThrow();
		for (const [name, field] of Object.entries({
			...reading.limits,
			price: reading.price,
			short: reading.cache.profiles.short,
		})) {
			for (const source of ["", " ", "\t\n", null, 123, true, [], {}]) {
				Object.assign(field, { source });
				expect(parse, `${name}.source = ${JSON.stringify(source)}`).toThrow(/Invalid v3 ProviderReadings/);
			}
			field.source = "measured";
		}
	});
});

describe("v3 decoding of the pinned readings", () => {
	const rawRows = fixture.providers.flatMap((shard) =>
		shard.readings.map((reading) => ({ ref: `${shard.provider}/${reading.model}` as Ref, reading })),
	);
	const decoded = (ref: Ref): Reading => {
		const reading = catalog.lookup(ref);
		if (!reading) throw new Error(`Missing decoded reading ${ref}`);
		return reading;
	};
	const at = "2026-12-05T12:00:00Z";

	it("keeps an explicit retention.default: null as no stated default (never the short profile)", () => {
		const nullDefault = rawRows.filter(({ reading }) => reading.cache?.retention?.default === null);
		expect(nullDefault.map(({ ref }) => ref)).toEqual([
			"aimlapi/anthropic/claude-haiku-5.5",
			"aimlapi/anthropic/claude-opus-5.5",
			"aimlapi/anthropic/claude-sonnet-5.5",
			"alibaba/qwen4-35b-a3b",
			"alibaba/qwen4-max",
			"alibaba-cn/qwen4-max",
		]);
		for (const { ref, reading } of nullDefault) {
			const { cache } = decoded(ref);
			expect(cache.short_profile, ref).not.toBeNull();
			expect(cache.retention.support, ref).toBe("supported");
			expect(cache.retention.default, ref).toBeNull();
			expect(cache.retention.options, ref).toHaveLength(reading.cache!.retention!.options.length);
		}

		// Contrast: a retention control that leaves its default out defaults to the short profile.
		const omittedDefault = rawRows.filter(
			({ reading }) => reading.cache?.retention !== undefined && !Object.hasOwn(reading.cache.retention, "default"),
		);
		expect(omittedDefault).toHaveLength(74);
		for (const { ref } of omittedDefault) {
			const { cache } = decoded(ref);
			expect(cache.retention.default, ref).toBe(cache.short_profile);
			expect(cache.retention.default, ref).not.toBeNull();
		}
	});

	it('decodes cache: { support: "no" } as no cache: 0 s short and long profiles, no regime, retention unsupported', () => {
		const noCache = rawRows.filter(({ reading }) => reading.cache?.support === "no");
		expect(noCache).toHaveLength(54);
		for (const { ref, reading } of noCache) {
			expect(reading.cache, ref).toEqual({ support: "no" });
			const { cache } = decoded(ref);
			expect(cache.support, ref).toBe("no");
			expect(cache.profiles[cache.short_profile!], ref).toEqual({ rely_on_s: 0, retention_s: 0 });
			expect(cache.profiles[cache.long_profile!], ref).toEqual({ rely_on_s: 0, retention_s: 0 });
			expect(cache.regimes, ref).toEqual([]);
			expect(cache.retention, ref).toEqual({ support: "unsupported", default: null, options: [] });
			const evaluation = evaluateReading(decoded(ref), { at, cache_hint: "none" }, fixture.generated_at);
			expect(evaluation.retention_s, ref).toBeNull();
			expect(evaluation.rely_on_s, ref).toBeNull();
		}
	});

	it('decodes a bare cache: { support: "yes" } as one implicit cache that always applies', () => {
		const bareYes = rawRows.filter(
			({ reading }) => reading.cache?.support === "yes" && reading.cache.profiles === undefined,
		);
		expect(bareYes).toHaveLength(452);
		for (const { ref, reading } of bareYes) {
			expect(reading.cache, ref).toEqual({ support: "yes" });
			const { cache } = decoded(ref);
			expect(cache.support, ref).toBe("yes");
			expect(cache.short_profile, ref).toBe("implicit");
			expect(cache.long_profile, ref).toBeNull();
			expect(cache.profiles, ref).toEqual({ implicit: {} });
			expect(cache.regimes, ref).toEqual([{ when: {}, value: "implicit" }]);
			expect(cache.retention.support, ref).toBe("unknown");
		}
		const yesWithProfiles = rawRows.filter(
			({ reading }) => reading.cache?.support === "yes" && reading.cache.profiles !== undefined,
		);
		expect(yesWithProfiles.length).toBeGreaterThan(0);
		for (const { ref, reading } of yesWithProfiles) {
			expect(decoded(ref).cache.support, ref).toBe("yes");
			expect(decoded(ref).cache.profiles, ref).toEqual(reading.cache!.profiles);
		}
	});

	it("derives Pi lookups from meta.directory.pi_routes: model and variants, entries before listing-only rows, route order", () => {
		const opus = catalog.piLookup("anthropic", "api_key", "claude-opus-5-5");
		expect(opus.map((reading) => `${reading.provider}/${reading.model}`)).toEqual(["anthropic/claude-opus-5-5"]);
		const meta = parseMeta({
			contract_version: 3,
			dataset_version: "pi-1",
			generated_at: "2026-12-05T00:00:00Z",
			directory: {
				providers: ["first", "second"],
				pi_routes: [{ pi_provider: "pi", api_key: ["second", "first"], login: ["first"] }],
			},
		});
		const reading = (model: string, extra: Partial<ReadingJSON> = {}): ReadingJSON => ({
			model,
			name: model,
			...extra,
		});
		const first = parseProviderReadings({
			provider: "first",
			readings: [reading("m", { listing_only: true }), reading("fixed", { variants: ["fixed-low", "fixed-high"] })],
		});
		const second = parseProviderReadings({
			provider: "second",
			readings: [reading("m"), reading("only-listed", { listing_only: true }), reading("fixed-low")],
		});
		const cat = createReadingsCatalog(meta, [first, second]);
		const refs = (signIn: "api_key" | "login", id: string) =>
			cat.piLookup("pi", signIn, id).map((row) => `${row.provider}/${row.model}`);
		// An entry with the id hides a listing-only row with it on the same route.
		expect(refs("api_key", "m")).toEqual(["second/m"]);
		// Without an entry on the route, the listing-only row is reached.
		expect(refs("login", "m")).toEqual(["first/m"]);
		expect(refs("api_key", "only-listed")).toEqual(["second/only-listed"]);
		// A variant id reaches its reading, in the route's provider order.
		expect(refs("api_key", "fixed-low")).toEqual(["second/fixed-low", "first/fixed"]);
		expect(refs("api_key", "fixed-high")).toEqual(["first/fixed"]);
		expect(refs("login", "fixed-low")).toEqual(["first/fixed"]);
		expect(refs("api_key", "unknown")).toEqual([]);
		expect(cat.piLookup("other", "api_key", "m")).toEqual([]);
		// Only loaded shards are reached.
		expect(
			createReadingsCatalog(meta, [first])
				.piLookup("pi", "api_key", "m")
				.map((row) => row.provider),
		).toEqual(["first"]);
	});

	it("reads safe limits, their listing source, APIs, effort updates and service tiers as published", () => {
		const astra = decoded("openai/gpt-6.2-astra");
		const raw = rawReading("openai", "gpt-6.2-astra");
		expect(astra.apis[0]).toBe(raw.apis![0]);
		expect(astra.limits.input_window).toEqual(raw.limits?.input_window ?? null);
		expect(astra.service_tiers).toEqual(raw.service_tiers ?? null);
		const listed = decoded("google/gemini-2.5-flash");
		expect(listed.listing_only).toBe(true);
		expect(listed.limits.input_window?.source).toBe("listing");
		expect(listed.price.text).toEqual([]);
		expect(listed.price.reference).toBeNull();
		const ultra = decoded("google-ai-ultra/gemini-4-neon");
		expect(
			evaluateReading(ultra, { at, api: "interactions" }, fixture.generated_at).registration.effort_updates,
		).toBeNull();
		const opus = decoded("anthropic/claude-opus-5-5");
		const updatesOn = (api: string) =>
			evaluateReading(opus, { at, api }, fixture.generated_at).registration.effort_updates;
		expect(updatesOn("messages")).toBe(true);
		expect(updatesOn("chat-completions")).toBe(false);
		expect(updatesOn("responses")).toBeNull();
	});
});

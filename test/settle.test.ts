// Each answer's cost, settled from the entry that answered and the cache writes it reported (R8, R5): the review's
// cases. The answer of a login-plus-key name is in test/answered-overlap.test.ts, through a real Pi session.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nextChangeOf } from "../extensions/lib.ts";
import { fetchDataset, readHeldDataset } from "../extensions/providers-dev.ts";
import { settledCost } from "../extensions/settle.ts";
import { exampleDataset, providersDevAnswer, withEntry } from "./providers-dev-fixture.ts";

/** USD per million tokens, as price_at_publication gives a rate. */
const rate = (meter: string, amount: number, lifetime_s: number | null = null) => ({
	meter,
	lifetime_s,
	lifetime_value: null,
	amount,
	currency: "USD",
	unit: { name: "token", quantity: 1_000_000 },
});

/** claude-subscription/claude-fable-5-2 as published on 2026-12-01: $8 in, $40 out, $0.80 read, $10 (5m) and $16 (1h) to write. */
function fable() {
	const data = withEntry(exampleDataset(), "claude-subscription/claude-fable-5-2");
	const summary = data.summaries.find((one) => one.ref === "claude-subscription/claude-fable-5-2")!;
	summary.price_at_publication = {
		rates: [
			rate("text.input", 8),
			rate("text.output", 40),
			rate("text.cache_read", 0.8),
			rate("text.cache_write", 10, 300),
			rate("text.cache_write", 16, 3600),
		],
		next_change: null,
		tiers: [],
		service_tiers: [],
	};
	summary.safe.price.sources = [];
	return data;
}

const at = "2026-12-01T14:00:00.000Z";
const usage = (cacheWrite: number) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite });

describe("an answer's cache writes, at the lifetime the request asked for (R5)", () => {
	const entry = "claude-subscription/claude-fable-5-2";
	it("the review's case: a request stating the 1-hour ttl, Pi reporting no split (all 5 minutes): $0.016, the hour's price", () => {
		const facts = { at, serviceTier: null, lifetime: "1h", adds: {} };
		// Pi turns a missing split into "all 5 minutes" (cacheWrite1h 0): the split is never read.
		const reported = { ...usage(1000), cacheWrite1h: 0 } as Parameters<typeof settledCost>[2];
		expect(settledCost(fable(), entry, reported, facts)?.cacheWrite).toBeCloseTo(0.016, 12);
		expect(settledCost(fable(), entry, usage(1000), facts)?.cacheWrite).toBeCloseTo(0.016, 12);
	});

	it("no ttl stated: what the gateway adds, else the entry's default retention option", () => {
		const plain = { at, serviceTier: null, lifetime: null, adds: {} };
		// The control's default (5m) without the gateway's hour; the hour with it.
		expect(settledCost(fable(), entry, usage(1000), plain)?.cacheWrite).toBeCloseTo(0.01, 12);
		expect(
			settledCost(fable(), entry, usage(1000), { ...plain, adds: { "cache.retention": "1h" } })?.cacheWrite,
		).toBeCloseTo(0.016, 12);
	});
});

describe("an answer at the price of the entry that answered (R8)", () => {
	it("the named entry's own price, its tier by size, never the dearest candidate's; no summary: nothing settled", () => {
		const data = exampleDataset();
		const facts = { at: "2027-01-10T06:00:00.000Z", serviceTier: null, lifetime: null, adds: {} };
		// acme/acme-small: $0.50 in, $2 out.
		expect(
			settledCost(data, "acme/acme-small", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 }, facts)?.total,
		).toBeCloseTo((3 * 0.5 + 1 * 2) / 1e6, 12);
		// acme/acme-large above its 200,000-token tier: $4 in.
		expect(
			settledCost(data, "acme/acme-large", { input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0 }, facts)?.input,
		).toBeCloseTo((200_001 * 4) / 1e6, 9);
		expect(
			settledCost(data, "acme/acme-nothing", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 }, facts),
		).toBeUndefined();
	});

	it("a request that named a tier: that tier's published price; one with no published price counts 0", () => {
		const data = exampleDataset();
		const facts = { at: "2027-01-10T06:00:00.000Z", serviceTier: "priority", lifetime: null, adds: {} };
		expect(
			settledCost(data, "acme/acme-fast", { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 }, facts)?.total,
		).toBeCloseTo((3 * 4 + 1 * 20) / 1e6, 12);
		expect(
			settledCost(
				data,
				"acme/acme-fast",
				{ input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
				{ ...facts, serviceTier: "ultrafast" },
			)?.total,
		).toBe(0);
	});
});

describe("an introductory price (R4): Gemini 3.8 Flash, $0.75/$3.75 before list_from, the list price from it", () => {
	const ref = "google/gemini-3.8-flash";
	/** The worked examples' dataset, read as providers.dev answers it and held on disk, then read back with no request. */
	async function held() {
		const dir = mkdtempSync(join(tmpdir(), "provimux-introductory-"));
		const data = exampleDataset();
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) =>
			providersDevAnswer(data, String(input), [], 200, init),
		);
		try {
			await fetchDataset(dir, [ref], undefined, Date.UTC(2026, 11, 1, 12));
		} finally {
			vi.unstubAllGlobals();
		}
		return readHeldDataset(dir, [ref]);
	}
	const answer = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 0 };
	const facts = (at: string) => ({ at, serviceTier: null, lifetime: null, adds: {} });

	it("the held copy keeps pricing.introductory", async () => {
		const summary = (await held()).summaries.find((one: any) => one.ref === ref) as any;
		expect(summary.pricing.introductory).toEqual({
			list_from: "2027-01-01",
			until: "2026-12-31",
			price_in: 0.75,
			price_out: 3.75,
		});
	});

	it("an answer settled on 2026-12-01: $0.75 in, $3.75 out, its cache reads unknown (0); on 2027-01-01, $1.50/$7.50", async () => {
		const data = await held();
		const december = settledCost(data, ref, answer, facts("2026-12-01T12:00:00.000Z"))!;
		expect(december.input).toBeCloseTo((1000 * 0.75) / 1e6, 12);
		expect(december.output).toBeCloseTo((1000 * 3.75) / 1e6, 12);
		expect(december.cacheRead).toBe(0);
		expect(december.total).toBeCloseTo(0.0045, 12);
		const january = settledCost(data, ref, answer, facts("2027-01-01T00:00:00.000Z"))!;
		expect(january.input).toBeCloseTo((1000 * 1.5) / 1e6, 12);
		expect(january.output).toBeCloseTo((1000 * 7.5) / 1e6, 12);
		expect(january.cacheRead).toBeCloseTo((1000 * 0.15) / 1e6, 12);
	});

	it("the registered price changes at list_from, as at a dated change", async () => {
		expect(nextChangeOf(await held(), [ref], "2026-12-01T12:00:00.000Z")).toEqual({
			nextPriceChange: "2027-01-01T00:00:00Z",
		});
		expect(nextChangeOf(await held(), [ref], "2027-01-01T00:00:00.000Z")).toEqual({});
	});
});

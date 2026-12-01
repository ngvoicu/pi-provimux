// Each answer's cost, settled from the entry that answered and the cache writes it reported (R8, R5): the review's
// cases. The answer of a login-plus-key name is in test/answered-overlap.test.ts, through a real Pi session.
import { describe, expect, it } from "vitest";
import { settledCost } from "../extensions/settle.ts";
import { exampleDataset, withEntry } from "./providers-dev-fixture.ts";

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
const usage = (cacheWrite: number, cacheWrite1h?: number) => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite,
	...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
});

describe("an answer's cache writes, at the lifetime the answer reports (R5)", () => {
	it("the review's case: 1,000 writes reported as 5-minute writes cost $0.010, though the gateway adds the 1-hour cache", () => {
		const facts = { at, serviceTier: null, lifetime: null, adds: { "cache.retention": "1h" } };
		// Registered for the hour (what the gateway adds), Pi counted $0.016.
		expect(
			settledCost(fable(), "claude-subscription/claude-fable-5-2", usage(1000, 0), facts)?.cacheWrite,
		).toBeCloseTo(0.01, 12);
		expect(
			settledCost(fable(), "claude-subscription/claude-fable-5-2", usage(1000, 1000), facts)?.cacheWrite,
		).toBeCloseTo(0.016, 12);
		// A split: 400 for an hour, 600 for five minutes.
		expect(settledCost(fable(), "claude-subscription/claude-fable-5-2", usage(1000, 400), facts)?.total).toBeCloseTo(
			(600 * 10 + 400 * 16) / 1e6,
			12,
		);
	});

	it("no split reported: the lifetime the request carried, the gateway's where it adds one", () => {
		const entry = "claude-subscription/claude-fable-5-2";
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

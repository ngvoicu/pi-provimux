// Each answer's cost, settled from the confirmed Protocol-3 attempt and the v2 readings catalog.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedAttempt } from "../extensions/protocol3-transport.ts";
import { type ClaudeTtl, ReadingsClient, type Ref, type WriteTokens } from "../extensions/readings/index.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
import { catalogOf, exampleDataset, providersDevAnswer } from "./providers-dev-fixture.ts";
import { answeredAttempt, marker } from "./provimux-fixture.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

const at = "2026-12-10T14:00:00.000Z";
const usage = (cacheWrite: number) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite });

function makeAttempt(opts: {
	entry: Ref | null;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
	dispatchAt?: string;
	api?: string | null;
	billing_mode?: string | null;
	block_ttls?: readonly (ClaudeTtl | null)[] | null;
	write_tokens?: WriteTokens | null;
	sentServiceTier?: string | null;
	sentBody?: unknown;
}): ConfirmedAttempt {
	return {
		version: 3,
		providerId: "provimux",
		modelId: "test-model",
		registeredApi: opts.api === "messages" ? "anthropic-messages" : "openai-responses",
		operation: "ordinary",
		protocolNegotiated: true,
		dispatchAt: opts.dispatchAt ?? at,
		completedAt: opts.dispatchAt ?? at,
		receipt: answeredAttempt({
			account: marker("settle-account"),
			entry: opts.entry,
			api: opts.api ?? "messages",
			billing_mode: opts.billing_mode ?? null,
			block_ttls: opts.block_ttls ?? null,
			write_tokens: opts.write_tokens ?? null,
		}),
		auth: null,
		sentBody: opts.sentBody,
		sentServiceTier: opts.sentServiceTier ?? null,
		usage: opts.usage,
		stopReason: "stop",
	};
}

describe("an answer's Claude cache writes, settled from Protocol-3 block_ttls and write_tokens", () => {
	const entry = "claude-subscription/claude-fable-5-2" as Ref;
	const catalog = catalogOf(exampleDataset());

	it("settles a single 1h block at the 1h rate ($0.016 per 1k write tokens) regardless of Pi's split", () => {
		const attempt = makeAttempt({
			entry,
			usage: usage(1000),
			api: "messages",
			billing_mode: "usage_credits",
			block_ttls: ["1h"],
		});
		const settled = settleConfirmedAttempt(catalog, attempt)!;
		expect(settled.cost.cacheWrite).toBeCloseTo(0.016, 12);
		expect(settled.billing).toBe("per_use");
		expect(settled.priceUnknown).toBe(false);
	});

	it("settles explicit 5m vs 1h buckets and marks mixed unsplit writes unknown", () => {
		const fiveMin = settleConfirmedAttempt(
			catalog,
			makeAttempt({ entry, usage: usage(1000), api: "messages", block_ttls: ["5m"] }),
		)!;
		expect(fiveMin.cost.cacheWrite).toBeCloseTo(0.01, 12);
		expect(fiveMin.billing).toBeNull(); // null billing_mode is never backfilled!

		const mixedWithSplit = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry,
				usage: usage(1000),
				api: "messages",
				block_ttls: ["5m", "1h"],
				write_tokens: { "5m": 400, "1h": 600 },
			}),
		)!;
		expect(mixedWithSplit.cost.cacheWrite).toBeCloseTo((400 * 10 + 600 * 16) / 1e6, 12);
		expect(mixedWithSplit.priceUnknown).toBe(false);

		const mixedWithoutSplit = settleConfirmedAttempt(
			catalog,
			makeAttempt({ entry, usage: usage(1000), api: "messages", block_ttls: ["5m", "1h"] }),
		)!;
		expect(mixedWithoutSplit.writeUsd).toBeNull();
		expect(mixedWithoutSplit.priceUnknown).toBe(true);
	});
});

describe("an answer at the price of the entry that answered", () => {
	const catalog = catalogOf(exampleDataset());

	it("uses the named entry's own price and size tier; missing entry settles unknown", () => {
		// acme/acme-small: $0.50 in, $2 out.
		const small = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: "acme/acme-small",
				api: "responses",
				dispatchAt: "2027-01-10T06:00:00.000Z",
				usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(small.cost.total).toBeCloseTo((3 * 0.5 + 1 * 2) / 1e6, 12);
		expect(small.priceUnknown).toBe(false);

		// acme/acme-large above its 200,000-token tier: $4 in.
		const large = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: "acme/acme-large",
				api: "responses",
				dispatchAt: "2027-01-10T06:00:00.000Z",
				usage: { input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(large.cost.input).toBeCloseTo((200_001 * 4) / 1e6, 9);

		// Unheld entry -> unknown (0 cost, priceUnknown: true).
		const missing = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: "acme/acme-nothing",
				api: "responses",
				dispatchAt: "2027-01-10T06:00:00.000Z",
				usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(missing.priceUnknown).toBe(true);
		expect(missing.cost.total).toBe(0);
	});

	it("uses the requested service tier's published price; an unpublished tier settles unknown (0)", () => {
		const priority = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: "acme/acme-fast",
				api: "responses",
				dispatchAt: "2027-01-10T06:00:00.000Z",
				sentServiceTier: "priority",
				usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(priority.cost.total).toBeCloseTo((3 * 4 + 1 * 20) / 1e6, 12);
		expect(priority.priceUnknown).toBe(false);

		const ultra = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: "acme/acme-fast",
				api: "responses",
				dispatchAt: "2027-01-10T06:00:00.000Z",
				sentServiceTier: "ultrafast",
				usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
			}),
		)!;
		expect(ultra.cost.total).toBe(0);
		expect(ultra.priceUnknown).toBe(true);
	});
});

describe("an introductory date_range price: Gemini 3.8 Flash, $0.75/$3.75 before 2027-01-01, $1.50/$7.50 from it", () => {
	const ref = "google/gemini-3.8-flash" as Ref;

	async function heldCatalog() {
		const dir = mkdtempSync(join(tmpdir(), "provimux-introductory-"));
		const data = exampleDataset();
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) =>
			providersDevAnswer(data, String(input), [], 200, init),
		);
		const client = new ReadingsClient({ agentDir: dir, now: () => Date.UTC(2026, 11, 10, 12) });
		await client.ensureProviders(["google"]);
		vi.unstubAllGlobals();
		// Read back from disk offline with a fresh ReadingsClient.
		return new ReadingsClient({ agentDir: dir, offline: () => true }).getCatalog();
	}

	const answer = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 0 };

	it("settles on 2026-12-10 at $0.75/$3.75 (cache read unknown) and on 2027-01-01 at $1.50/$7.50/$0.15", async () => {
		const catalog = await heldCatalog();
		const december = settleConfirmedAttempt(
			catalog,
			makeAttempt({ entry: ref, api: "generateContent", dispatchAt: "2026-12-10T12:00:00.000Z", usage: answer }),
		)!;
		expect(december.cost.input).toBeCloseTo((1000 * 0.75) / 1e6, 12);
		expect(december.cost.output).toBeCloseTo((1000 * 3.75) / 1e6, 12);
		expect(december.cost.cacheRead).toBe(0);
		expect(december.cost.total).toBe(0);
		expect(december.totalUsd).toBe(0);
		expect(december.priceUnknown).toBe(true); // cacheRead > 0 had null rate

		const january = settleConfirmedAttempt(
			catalog,
			makeAttempt({ entry: ref, api: "generateContent", dispatchAt: "2027-01-01T00:00:00.000Z", usage: answer }),
		)!;
		expect(january.cost.input).toBeCloseTo((1000 * 1.5) / 1e6, 12);
		expect(january.cost.output).toBeCloseTo((1000 * 7.5) / 1e6, 12);
		expect(january.cost.cacheRead).toBeCloseTo((1000 * 0.15) / 1e6, 12);
		expect(january.priceUnknown).toBe(false);
	});
});

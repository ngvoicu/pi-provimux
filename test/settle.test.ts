// Each answer's cost, settled from the confirmed Protocol-3 attempt and the v2 readings catalog.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedAttempt } from "../extensions/attempt-tracker.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import type { ConfirmedTurnOutcomeEvent } from "../extensions/bridge-contract.ts";
import { PROVIDER_ID } from "../extensions/config.ts";
import { type GatewayAccount, GatewayState } from "../extensions/gateway.ts";
import { pricesAt, resolveBillingRegion } from "../extensions/model-prices.ts";
import {
	type ClaudeTtl,
	type Reading,
	ReadingsClient,
	type Ref,
	type WriteTokens,
} from "../extensions/readings/index.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { catalogOf, exampleDataset, makeReading, providersDevAnswer } from "./providers-dev-fixture.ts";
import { accountRow, answeredAttempt, marker } from "./provimux-fixture.ts";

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

describe("scoped billing region resolution", () => {
	const catalog = catalogOf(exampleDataset());
	const anthropicRef = "anthropic/claude-fable-5-2" as Ref;
	const openaiRef = "openai/gpt-6.2-astra" as Ref;
	const vertexRef = "google-vertex/claude-fable-5-2@default" as Ref;
	const subFableRef = "claude-subscription/claude-fable-5-2" as Ref;
	const anthropicRd = catalog.lookup(anthropicRef)!;
	const openaiRd = catalog.lookup(openaiRef)!;
	const vertexRd = catalog.lookup(vertexRef)!;
	const subFableRd = catalog.lookup(subFableRef)!;
	const sampleUsage = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 1000 };

	const keyAccount = (entry: Ref, provider: string): GatewayAccount =>
		accountRow({ provider, kind: "apikey", expected: entry }, entry, "m") as GatewayAccount;

	it("defaults region-guarded anthropic and openai readings to 'global' while keeping other and mixed providers undefined", () => {
		expect(resolveBillingRegion(catalog, [anthropicRd])).toBe("global");
		expect(resolveBillingRegion(catalog, [openaiRd])).toBe("global");
		expect(resolveBillingRegion(catalog, [anthropicRd, openaiRd])).toBe("global");
		expect(resolveBillingRegion(catalog, [subFableRd])).toBe("global");

		for (const ref of [
			vertexRef,
			"google/gemini-3.1-pro-preview" as Ref,
			"xai/grok-4.6" as Ref,
			"vercel/google/gemini-embedding-2" as Ref,
		]) {
			expect(resolveBillingRegion(catalog, [catalog.lookup(ref)!])).toBeUndefined();
		}
		for (const syntheticProvider of ["azure", "databricks", "mistral"]) {
			const synthetic: Reading = { ...vertexRd, provider: syntheticProvider };
			expect(resolveBillingRegion(catalog, [synthetic])).toBeUndefined();
		}
		expect(resolveBillingRegion(catalog, [anthropicRd, vertexRd])).toBeUndefined();
		expect(
			resolveBillingRegion(catalog, [anthropicRd, vertexRd], { sentBody: { inference_geo: "us" } }),
		).toBeUndefined();
	});

	it("applies explicit region precedence and fails closed on null, blank, or non-string values", () => {
		expect(
			resolveBillingRegion(catalog, [anthropicRd], { explicit: "  US ", sentBody: { inference_geo: "global" } }),
		).toBe("us");
		expect(
			resolveBillingRegion(catalog, [anthropicRd], { explicit: "GLOBAL", sentBody: { inference_geo: "us" } }),
		).toBe("global");
		for (const invalid of [null, "", "   ", 42, true]) {
			expect(
				resolveBillingRegion(catalog, [anthropicRd], { explicit: invalid, sentBody: { inference_geo: "us" } }),
			).toBeUndefined();
			expect(resolveBillingRegion(catalog, [openaiRd], { explicit: invalid })).toBeUndefined();
		}
	});

	it("reads sentBody.inference_geo strictly when guarded providers are exactly {'anthropic'}", () => {
		expect(resolveBillingRegion(catalog, [anthropicRd], { sentBody: { inference_geo: " US " } })).toBe("us");
		expect(resolveBillingRegion(catalog, [subFableRd], { sentBody: { inference_geo: "us" } })).toBe("us");
		expect(resolveBillingRegion(catalog, [anthropicRd], { sentBody: {} })).toBe("global");
		expect(resolveBillingRegion(catalog, [anthropicRd], { sentBody: { inference_geo: undefined } })).toBe("global");
		expect(resolveBillingRegion(catalog, [anthropicRd], { sentBody: { inference_geo: null } })).toBe("global");
		const inherited = Object.assign(Object.create({ inference_geo: "us" }), {});
		expect(resolveBillingRegion(catalog, [anthropicRd], { sentBody: inherited })).toBe("global");
		for (const invalid of ["", "   ", 123, false, {}]) {
			expect(resolveBillingRegion(catalog, [anthropicRd], { sentBody: { inference_geo: invalid } })).toBeUndefined();
		}

		expect(resolveBillingRegion(catalog, [openaiRd], { sentBody: { inference_geo: "regional" } })).toBe("global");
		expect(resolveBillingRegion(catalog, [openaiRd], { sentBody: { inference_geo: "" } })).toBe("global");
		expect(resolveBillingRegion(catalog, [vertexRd], { sentBody: { inference_geo: "global" } })).toBeUndefined();
		expect(resolveBillingRegion(catalog, [anthropicRd, openaiRd], { sentBody: { inference_geo: "us" } })).toBe(
			"global",
		);
	});

	it("prices anthropic and openai routes at global rates in pricesAt and fails closed for vertex and mixed routes", () => {
		const anth = pricesAt(catalog, [keyAccount(anthropicRef, "claude")], "anthropic-messages", [], at);
		expect(anth.standardCost).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 });

		const oai = pricesAt(catalog, [keyAccount(openaiRef, "codex")], "openai-responses", [], at);
		expect(oai.standardCost.input).toBe(8);
		expect(oai.standardCost.output).toBe(40);

		const vtx = pricesAt(catalog, [keyAccount(vertexRef, "vertex")], "anthropic-messages", [], at);
		expect(vtx.standardCost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

		const mixed = pricesAt(
			catalog,
			[keyAccount(anthropicRef, "claude"), keyAccount(vertexRef, "vertex")],
			"anthropic-messages",
			[],
			at,
		);
		expect(mixed.standardCost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("settles anthropic default/inference_geo/invalid, openai ignoring inference_geo, and vertex fail-closed", () => {
		const anthGlobal = settleConfirmedAttempt(
			catalog,
			makeAttempt({ entry: anthropicRef, api: "messages", block_ttls: ["1h"], usage: sampleUsage }),
		)!;
		expect(anthGlobal.priceUnknown).toBe(false);
		expect(anthGlobal.cost.input).toBeCloseTo((1000 * 8) / 1e6, 12);
		expect(anthGlobal.cost.output).toBeCloseTo((1000 * 40) / 1e6, 12);
		expect(anthGlobal.cost.cacheWrite).toBeCloseTo((1000 * 16) / 1e6, 12);

		const anthUs = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: anthropicRef,
				api: "messages",
				block_ttls: ["1h"],
				sentBody: { inference_geo: "us" },
				usage: sampleUsage,
			}),
		)!;
		expect(anthUs.priceUnknown).toBe(false);
		expect(anthUs.cost.input).toBeCloseTo((1000 * 8.8) / 1e6, 12);
		expect(anthUs.cost.output).toBeCloseTo((1000 * 44) / 1e6, 12);
		expect(anthUs.cost.cacheWrite).toBeCloseTo((1000 * 17.6) / 1e6, 12);

		const anthInvalidGeo = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: anthropicRef,
				api: "messages",
				block_ttls: ["1h"],
				sentBody: { inference_geo: "  " },
				usage: sampleUsage,
			}),
		)!;
		expect(anthInvalidGeo.priceUnknown).toBe(true);
		expect(anthInvalidGeo.cost.total).toBe(0);

		const anthExplicitNull = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: anthropicRef,
				api: "messages",
				block_ttls: ["1h"],
				sentBody: { inference_geo: "us" },
				usage: sampleUsage,
			}),
			{ region: null },
		)!;
		expect(anthExplicitNull.priceUnknown).toBe(true);
		expect(anthExplicitNull.cost.total).toBe(0);

		const oaiDefault = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: openaiRef,
				api: "responses",
				sentBody: { prompt_cache_options: { ttl: "12h" } },
				usage: sampleUsage,
			}),
		)!;
		expect(oaiDefault.priceUnknown).toBe(false);
		expect(oaiDefault.cost.input).toBeCloseTo((1000 * 8) / 1e6, 12);
		expect(oaiDefault.cost.cacheWrite).toBeCloseTo((1000 * 20) / 1e6, 12);

		const oaiIgnoresGeo = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: openaiRef,
				api: "responses",
				sentBody: { inference_geo: "regional", prompt_cache_options: { ttl: "12h" } },
				usage: sampleUsage,
			}),
		)!;
		expect(oaiIgnoresGeo.priceUnknown).toBe(false);
		expect(oaiIgnoresGeo.cost.input).toBeCloseTo((1000 * 8) / 1e6, 12);
		expect(oaiIgnoresGeo.cost.cacheWrite).toBeCloseTo((1000 * 20) / 1e6, 12);

		const vtxUnknown = settleConfirmedAttempt(
			catalog,
			makeAttempt({
				entry: vertexRef,
				api: "messages",
				block_ttls: ["1h"],
				sentBody: { inference_geo: "global" },
				usage: sampleUsage,
			}),
		)!;
		expect(vtxUnknown.priceUnknown).toBe(true);
		expect(vtxUnknown.cost.total).toBe(0);
	});

	it("emits resolved sentFacts.region on ProvimuxBridgeHost confirmed outcomes", () => {
		const gateway = new GatewayState();
		const dir = mkdtempSync(join(tmpdir(), "provimux-bridge-region-"));
		try {
			const host = new ProvimuxBridgeHost({
				pi: {} as any,
				agentDir: dir,
				gateway,
				readingsClient: { getCatalog: () => catalog } as ReadingsClient,
				lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => catalog }),
				hasStartRecord: () => true,
				isSessionStartSettled: () => true,
				getConnection: () => undefined,
				getModelById: () => undefined,
			});
			const events: ConfirmedTurnOutcomeEvent[] = [];
			host.bridge.onConfirmedTurnOutcome((event) => events.push(event));

			const emitFor = (entry: Ref, api: string, sentBody?: unknown) => {
				const attempt = makeAttempt({
					entry,
					api,
					block_ttls: api === "messages" ? ["1h"] : null,
					sentBody,
					usage: sampleUsage,
				});
				host.onTurnOutcome({ kind: "attributed", attempt, receipt: attempt.receipt! });
			};
			emitFor(anthropicRef, "messages", { inference_geo: "US" });
			emitFor(openaiRef, "responses", { inference_geo: "regional" });
			emitFor(vertexRef, "messages", { inference_geo: "global" });

			expect(events.map((event) => event.sentFacts.region)).toEqual(["us", "global", undefined]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("an entry whose price card is all null", () => {
	it("detects an empty cache_write at cacheWrite 0 and settles the price unknown at 0", () => {
		const ref = "meta/muse-null" as Ref;
		const reading = makeReading(ref, {
			pricing: {
				billing: [{ when: {}, value: "per_use" }],
				reference: null,
				stamp: { source: null, date: null },
				conditions: [],
				rates: {
					text: [{ when: {}, value: { input: null, output: null, cache_read: null, cache_write: {} } }],
					other: [],
					withheld: [],
				},
			},
		} as unknown as Partial<Reading>);
		const catalog = {
			snapshot: { contract_version: 2, dataset_version: "2026-12-01", generated_at: "2026-12-01T00:00:00Z" },
			latest: true,
			lookup: (r: string) => (r === ref ? reading : undefined),
		};
		const settled = settleConfirmedAttempt(catalog as never, {
			version: 3,
			providerId: PROVIDER_ID,
			modelId: "muse-null",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-02T00:00:00Z",
			completedAt: "2026-12-02T00:00:01Z",
			receipt: {
				gateway_protocol: 3,
				request_id: "req-1",
				attempt_id: "att-1",
				account: "acct-1",
				entry: ref,
				api: "responses",
				billing_mode: "per_use",
				block_ttls: null,
				write_tokens: null,
			},
			auth: null,
			sentBody: {},
			sentServiceTier: null,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		})!;
		expect(settled.priceUnknown).toBe(true);
		expect(settled.cost.total).toBe(0);
	});
});

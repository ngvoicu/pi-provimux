/**
 * providers.dev v2 test fixture backed by the canonical `test/fixtures/examples.json` snapshot
 * plus clean v2 synthetic worked-example providers (`acme`, `acme-plan`).
 *
 * Serves `https://providers.dev/api/v2/meta` and `https://providers.dev/api/v2/readings/{provider}`
 * with valid contract-2 envelopes, ETags, and 304 Not Modified responses.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	createReadingsCatalog,
	type Meta,
	type ProviderReadings,
	parseProviderReadings,
	type Reading,
	type ReadingsCatalog,
	type Ref,
	type Source,
} from "../extensions/readings/index.ts";

interface RawExamplesFile {
	contract_version: 2;
	dataset_version: string;
	generated_at: string;
	directory: Meta["directory"];
	providers: ProviderReadings[];
	cases: unknown[];
}

export interface V2Dataset {
	meta: Meta;
	providers: Map<string, ProviderReadings>;
}

const RAW_EXAMPLES: RawExamplesFile = JSON.parse(
	readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8"),
);

const EMPTY_CACHE_MODE = { supported: null, min_tokens: null, max_breakpoints: null, targets: null } as const;
const STAMP = { source: "providers.dev" as Source, date: "2026-12-04" };

/** Build a valid v2 `Reading` for synthetic worked-example models (`acme/*`, `acme-plan/*`). */
function makeSyntheticReading(opts: {
	provider: string;
	model: string;
	access: "api" | "subscription";
	billing: "per_use" | "included";
	reference?: { ref: `${string}/${string}`; rates: Reading["pricing"]["rates"] };
	inputWindow: number | null;
	inputWindowSource?: Source | null;
	maxOutput: number | null;
	maxOutputSource?: Source | null;
	levels: string[] | null;
	inputKinds: string[] | null;
	effortUpdates?: boolean | null;
	effortDefault?: string | null;
	rates: Reading["pricing"]["rates"]["text"];
	serviceTiers?: { support: "supported" | "unsupported" | "unknown"; values?: string[] };
	hasCache?: boolean;
}): Reading {
	const cacheProfiles: Reading["cache"]["profiles"] = opts.hasCache
		? {
				"5m": { retention_s: 300, rely_on_s: 300, through: {} },
				"1h": { retention_s: 3600, rely_on_s: 3600, through: {} },
			}
		: {};
	const cacheRegimes: Reading["cache"]["regimes"] = opts.hasCache
		? [
				{ when: { cache_hint: "1h" }, value: "1h" },
				{ when: { cache_hint: "5m" }, value: "5m" },
				{ when: { cache_hint: "none" }, value: "5m" },
				{ when: {}, value: "5m" },
			]
		: [];
	const serviceTierSupport = opts.serviceTiers?.support ?? "unsupported";
	const serviceTierOptions =
		serviceTierSupport === "supported"
			? (opts.serviceTiers?.values ?? []).map((value) => ({
					value,
					when: {},
					profile: null,
					settings: [{ location: "body" as const, scope: "request" as const, path: "/service_tier", value }],
				}))
			: serviceTierSupport === "unsupported"
				? []
				: null;
	const apiSpec = {
		effort_levels: opts.levels,
		effort_default: opts.effortDefault ?? null,
		effort_updates: opts.effortUpdates ?? null,
		cache: { implicit: EMPTY_CACHE_MODE, explicit: EMPTY_CACHE_MODE },
	};
	return {
		provider: opts.provider,
		model: opts.model,
		name: opts.model,
		canonical_id: null,
		entry: true,
		access: opts.access,
		recommended_api: "responses",
		apis: { responses: { ...apiSpec }, messages: { ...apiSpec } },
		modalities: { input: opts.inputKinds, output: ["text"] },
		limits: {
			context: opts.inputWindow,
			input_cap: null,
			input_window: opts.inputWindow,
			max_output: opts.maxOutput,
		},
		limit_notes: {
			input_window: {
				source: opts.inputWindowSource ?? (opts.inputWindow !== null ? "providers.dev" : null),
				date: "2026-12-04",
				at_least: false,
				reason: null,
			},
			max_output: {
				source: opts.maxOutputSource ?? (opts.maxOutput !== null ? "providers.dev" : null),
				date: "2026-12-04",
				at_least: false,
				reason: null,
			},
		},
		pricing: {
			stamp: STAMP,
			billing: [{ when: {}, value: opts.billing }],
			reference: opts.reference ? { status: "known", ref: opts.reference.ref, rates: opts.reference.rates } : null,
			rates: { text: opts.rates, other: [], withheld: [] },
			conditions: [],
		},
		cache: {
			support: opts.hasCache ? "yes" : "unknown",
			short_profile: opts.hasCache ? "5m" : null,
			long_profile: opts.hasCache ? "1h" : null,
			profiles: cacheProfiles,
			regimes: cacheRegimes,
		},
		controls: {
			"cache.retention": opts.hasCache
				? {
						support: "supported",
						default: [{ when: {}, value: "5m" }],
						options: [
							{
								value: "5m",
								when: {},
								profile: "5m",
								settings: [{ location: "body", scope: "request", path: "/cache_control/ttl", value: "5m" }],
							},
							{
								value: "1h",
								when: {},
								profile: "1h",
								settings: [{ location: "body", scope: "request", path: "/cache_control/ttl", value: "1h" }],
							},
						],
					}
				: { support: "unknown", default: [], options: null },
			service_tier: {
				support: serviceTierSupport,
				default: serviceTierSupport === "supported" ? [{ when: {}, value: "standard" }] : [],
				options: serviceTierOptions,
			},
		},
		offers: [
			{
				id: opts.model,
				position: 0,
				name: opts.model,
				aliases: [],
				variants: [],
				entry: { provider: opts.provider, model: opts.model },
				input_modalities: opts.inputKinds,
				output_modalities: ["text"],
				reasoning: opts.levels === null ? null : { supported: opts.levels.length > 0, levels: opts.levels },
			},
		],
		pi: [],
	};
}

function reindexOffers(shard: ProviderReadings): ProviderReadings {
	let pos = 0;
	return {
		...shard,
		readings: shard.readings.map((rd) => ({
			...rd,
			offers: rd.offers.map((o) => ({ ...o, position: pos++ })),
		})),
	};
}

function buildSyntheticProviders(): ProviderReadings[] {
	const largeRates: Reading["pricing"]["rates"]["text"] = [
		{
			when: {
				service_tier: "standard",
				context_tokens_gt: 200_000,
				date_range: { from: null, until: "2027-02-01" },
			},
			value: { input: 4, output: 15, cache_read: 0.2, cache_write: { "5m": 5, "1h": 8, "*": 5 } },
		},
		{
			when: { service_tier: "standard", date_range: { from: null, until: "2027-02-01" } },
			value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "5m": 2.5, "1h": 4, "*": 2.5 } },
		},
		{
			when: { service_tier: "standard", context_tokens_gt: 200_000 },
			value: { input: 6, output: 22.5, cache_read: 0.3, cache_write: { "5m": 7.5, "1h": 12, "*": 7.5 } },
		},
		{
			when: { service_tier: "standard" },
			value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "5m": 3.75, "1h": 6, "*": 3.75 } },
		},
	];
	const smallRates: Reading["pricing"]["rates"]["text"] = [
		{
			when: { service_tier: "standard" },
			value: { input: 0.5, output: 2, cache_read: 0.05, cache_write: { "*": 0.5 } },
		},
	];
	const fastRates: Reading["pricing"]["rates"]["text"] = [
		{
			when: { service_tier: "standard", context_tokens_gt: 100_000 },
			value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "*": 3.75 } },
		},
		{
			when: { service_tier: "standard" },
			value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } },
		},
		{
			when: { service_tier: "priority" },
			value: { input: 4, output: 20, cache_read: 0.4, cache_write: { "*": 5 } },
		},
	];

	const acmeLarge = makeSyntheticReading({
		provider: "acme",
		model: "acme-large",
		access: "api",
		billing: "per_use",
		inputWindow: 400_000,
		maxOutput: 64_000,
		levels: ["low", "medium", "high"],
		inputKinds: ["text", "image"],
		rates: largeRates,
		serviceTiers: { support: "unknown" },
		hasCache: true,
	});
	const acmeSmall = makeSyntheticReading({
		provider: "acme",
		model: "acme-small",
		access: "api",
		billing: "per_use",
		inputWindow: 120_000,
		inputWindowSource: "listing",
		maxOutput: 32_000,
		levels: ["low", "medium", "high"],
		inputKinds: ["text"],
		rates: smallRates,
		serviceTiers: { support: "unknown" },
		hasCache: false,
	});
	const acmeFast = makeSyntheticReading({
		provider: "acme",
		model: "acme-fast",
		access: "api",
		billing: "per_use",
		inputWindow: 400_000,
		maxOutput: 64_000,
		levels: ["low", "medium", "high"],
		inputKinds: ["text", "image"],
		rates: fastRates,
		serviceTiers: { support: "supported", values: ["standard", "priority"] },
		hasCache: true,
	});
	const acmePlanLarge = makeSyntheticReading({
		provider: "acme-plan",
		model: "acme-large",
		access: "subscription",
		billing: "included",
		reference: { ref: "acme/acme-large", rates: { text: largeRates, other: [], withheld: [] } },
		inputWindow: 400_000,
		maxOutput: 64_000,
		levels: ["low", "medium", "high"],
		inputKinds: ["text", "image"],
		rates: largeRates,
		serviceTiers: { support: "unknown" },
		hasCache: true,
	});
	const acmePlanOld = makeSyntheticReading({
		provider: "acme-plan",
		model: "acme-old",
		access: "subscription",
		billing: "included",
		inputWindow: 100_000,
		inputWindowSource: "listing",
		maxOutput: 16_000,
		maxOutputSource: "listing",
		levels: ["low", "medium", "high"],
		inputKinds: ["text"],
		rates: [],
		serviceTiers: { support: "unknown" },
		hasCache: false,
	});

	return [
		parseProviderReadings(
			reindexOffers({
				provider: "acme",
				listing: { basis: "live_api", listed_at: "2026-12-04" },
				readings: [acmeLarge, acmeSmall, acmeFast],
			}),
		),
		parseProviderReadings(
			reindexOffers({
				provider: "acme-plan",
				listing: { basis: "live_api", listed_at: "2026-12-04" },
				readings: [acmePlanLarge, acmePlanOld],
			}),
		),
	];
}

const BASE_SYNTHETIC = buildSyntheticProviders();

/** Fresh mutable copy of the v2 dataset (all `examples.json` providers + `acme` / `acme-plan`). */
export function exampleDataset(): V2Dataset {
	const providers = new Map<string, ProviderReadings>();
	for (const p of RAW_EXAMPLES.providers) providers.set(p.provider, structuredClone(p));
	for (const p of BASE_SYNTHETIC) providers.set(p.provider, structuredClone(p));
	const meta: Meta = {
		contract_version: 2,
		dataset_version: RAW_EXAMPLES.dataset_version,
		generated_at: RAW_EXAMPLES.generated_at,
		directory: {
			providers: [
				...new Set([...RAW_EXAMPLES.directory.providers, ...BASE_SYNTHETIC.map((p) => p.provider)]),
			].sort(),
			pi_routes: structuredClone(RAW_EXAMPLES.directory.pi_routes),
		},
	};
	return { meta, providers };
}

/** Build a `ReadingsCatalog` directly from a `V2Dataset`. */
export function catalogOf(data: V2Dataset, latest = true): ReadingsCatalog {
	return createReadingsCatalog(data.meta, data.providers.values(), latest);
}

/** Find a reading by `<provider>/<model>` ref. */
export function readingOf(data: V2Dataset, ref: string): Reading | undefined {
	const slash = ref.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	return data.providers.get(provider)?.readings.find((r) => r.model === model);
}

/** Copy an entry `from` under a new `<provider>/<model>` ref in `data`, replacing any existing entry at `ref`. */
export function withEntry(data: V2Dataset, ref: string, from = "acme/acme-large"): V2Dataset {
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	const source = readingOf(data, from);
	if (!source) throw new Error(`withEntry: unknown source ref ${from}`);
	const copy = structuredClone(source) as unknown as Record<string, unknown>;
	copy.provider = provider;
	copy.model = model;
	copy.name = model;
	copy.pi = [];
	const offers = Array.isArray(copy.offers) ? (copy.offers as Array<Record<string, unknown>>) : [];
	if (offers.length > 0) {
		copy.offers = offers.map((o, i) => (i === 0 ? { ...o, id: model, name: model, entry: { provider, model } } : o));
	}
	const existing = data.providers.get(provider);
	const nextShard = reindexOffers({
		provider,
		listing: existing?.listing ?? { basis: "live_api", listed_at: "2026-12-04" },
		readings: [...(existing?.readings.filter((r) => r.model !== model) ?? []), copy as unknown as Reading],
	});
	data.providers.set(provider, nextShard);
	if (!data.meta.directory.providers.includes(provider)) {
		data.meta = {
			...data.meta,
			directory: {
				...data.meta.directory,
				providers: [...data.meta.directory.providers, provider].sort(),
			},
		};
	}
	return data;
}

/** Add `ref` with standard ($2/$10/$0.20/$2.50), Fast `priority` ($4/$20/$0.40/$5), and Ultra Fast `ultrafast` ($12/$60/$1.20/$15). */
export function withServiceTiers(data: V2Dataset, ref: string): V2Dataset {
	withEntry(data, ref, "acme/acme-fast");
	const rd = readingOf(data, ref) as unknown as {
		pricing: { rates: { text: Reading["pricing"]["rates"]["text"] } };
		controls: { service_tier: Reading["controls"]["service_tier"] };
	};
	rd.controls.service_tier = {
		support: "supported",
		default: [{ when: {}, value: "standard" }],
		options: ["standard", "priority", "ultrafast"].map((value) => ({
			value,
			when: {},
			profile: null,
			settings: [{ location: "body" as const, scope: "request" as const, path: "/service_tier", value }],
		})),
	};
	rd.pricing.rates.text = [
		{
			when: { service_tier: "standard" },
			value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } },
		},
		{
			when: { service_tier: "priority" },
			value: { input: 4, output: 20, cache_read: 0.4, cache_write: { "*": 5 } },
		},
		{
			when: { service_tier: "ultrafast" },
			value: { input: 12, output: 60, cache_read: 1.2, cache_write: { "*": 15 } },
		},
	];
	return data;
}

const API_V2 = "https://providers.dev/api/v2";

/**
 * Serve `https://providers.dev/api/v2/meta` and `https://providers.dev/api/v2/readings/{provider}` from `data`,
 * with ETag and 304 Not Modified handling. Returns undefined for non-providers.dev URLs.
 */
export function providersDevAnswer(
	data: V2Dataset,
	url: string,
	asked?: string[],
	_unused = 200,
	init?: { headers?: unknown },
): Response | undefined {
	if (!url.startsWith(API_V2)) return undefined;
	const ifNoneMatch = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("if-none-match");
	asked?.push(ifNoneMatch ? `${url} (If-None-Match)` : url);
	const respond = (body: unknown, status = 200) => {
		const json = JSON.stringify(body);
		const etag = `"${createHash("sha256").update(json).digest("hex").slice(0, 16)}"`;
		if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
		return new Response(json, { status, headers: { "Content-Type": "application/json", ETag: etag } });
	};
	const { pathname } = new URL(url);
	const path = pathname.slice("/api/v2".length);
	if (path === "/meta") {
		return respond(data.meta);
	}
	const match = path.match(/^\/readings\/([^/]+)$/);
	if (match) {
		const provider = decodeURIComponent(match[1]!);
		const shard = data.providers.get(provider);
		if (!shard) return respond({ error: "not_found" }, 404);
		return respond({
			meta: {
				contract_version: 2,
				dataset_version: data.meta.dataset_version,
				generated_at: data.meta.generated_at,
			},
			data: reindexOffers(shard),
		});
	}
	return respond({ error: "not_found" }, 404);
}

/** A hand-built reading for `ref`: flat per-use text rates and one short cache profile, with top-level overrides. */
export function makeReading(ref: Ref, overrides: Partial<Reading> = {}): Reading {
	const [provider, ...rest] = ref.split("/");
	const model = rest.join("/");
	return {
		provider: provider!,
		model,
		name: model,
		canonical_id: ref,
		type: "chat",
		release_date: "2026-01-01",
		access: "api",
		family: "test",
		limits: { context: 200_000, input_window: 200_000, max_output: 16_000 },
		limit_notes: {
			context: { at_least: false },
			input_window: { at_least: false },
			max_output: { at_least: false },
		},
		modalities: { input: ["text"], output: ["text"] },
		recommended_api: "responses",
		apis: {
			responses: { effort_levels: null, effort_default: null, effort_updates: null },
		},
		offers: [],
		controls: {
			"cache.retention": { support: "unsupported", default: [], options: null },
			service_tier: { support: "unsupported", default: [], options: null },
		},
		cache: {
			short_profile: "short",
			long_profile: null,
			profiles: { short: { retention_s: 300, rely_on_s: 300, through: {} } },
			regimes: [{ when: {}, value: "short" }],
		},
		pricing: {
			billing: [{ when: {}, value: "per_use" }],
			reference: null,
			conditions: [],
			rates: {
				text: [{ when: {}, value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } } }],
				other: [],
				withheld: [],
			},
		},
		...overrides,
	} as unknown as Reading;
}

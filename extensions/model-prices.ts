/** Pi model prices from providers.dev readings: cost per service tier, billing region, and fast-mode cost. */
import { ANTHROPIC_MESSAGES_API, ZERO_COST } from "./config.ts";
import type { CoreRate, FastPreference, FastServiceTier } from "./fast.ts";
import { type GatewayAccount, namedEntriesOf } from "./gateway.ts";
import { type CacheCompat, CLIENT_PATH, piApiToReadingsApi } from "./lifetimes.ts";
import {
	type Card,
	type ClaudeBlock,
	combineRoute,
	isObj,
	priceSizeThresholds,
	type Reading,
	type ReadingsCatalog,
	referenceText,
	splitRef,
	type Table,
} from "./readings/index.ts";

export interface PiProviderCostTier {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	inputTokensAbove: number;
}

export interface PiProviderCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: PiProviderCostTier[];
}

/** The cost of each fast service tier; `null` when providers.dev publishes no price for that tier. */
export type TierCosts = Partial<Record<FastServiceTier, PiProviderCost | null>>;

export const tierPricePublished = (model: { tierCosts?: TierCosts }, tier: FastServiceTier): boolean =>
	model.tierCosts?.[tier] !== null;

/** The core prices providers.dev leaves out of each tier it publishes other prices for; a tier priced whole: absent. */
export type TierRatesUnknown = Partial<Record<FastServiceTier, CoreRate[]>>;

/**
 * The core prices (input, output) a providers.dev price tuple leaves `null` beside at least one stated price, read
 * before Pi turns `null` into 0: a stated 0 is a price, and a tuple with no price at all, or missing only cache
 * prices, gives none.
 */
export function coreRatesUnknown(
	price: readonly [number | null, number | null, number | null, number | null],
): CoreRate[] {
	if (price.every((rate) => rate === null)) return [];
	return [...(price[0] === null ? (["input"] as const) : []), ...(price[1] === null ? (["output"] as const) : [])];
}

export function serviceTierOf(preference: FastPreference | undefined): FastServiceTier | undefined {
	if (!preference) return undefined;
	return preference === "ultrafast" ? "ultrafast" : "priority";
}

/**
 * Whether these entries' cache writes cost plain input, on a request in the readings API `api`: no price of theirs
 * states a cache-write rate. A rate stated for some requests only leaves the others' unknown, and Messages reports
 * writes by lifetime, each at its own rate. pi-cache-keeper prices writes by the same rule.
 */
export function writesCostInput(readings: readonly Reading[], api: unknown): boolean {
	const statesWriteRate = (card: Card | null) => Object.values(card?.cache_write ?? {}).some((rate) => rate !== null);
	return api !== "messages" && !readings.some(({ price }) => price.text.some(({ value }) => statesWriteRate(value)));
}

/**
 * Pi cost from a providers.dev price tuple `[input, output, cacheRead, cacheWrite]`; an unpublished rate is 0, except
 * a cache write's where `writeAsInput` (`writesCostInput`) prices it at the input rate.
 */
export function piPrice(
	price: readonly [number | null, number | null, number | null, number | null],
	writeAsInput = false,
): Omit<PiProviderCost, "tiers"> {
	return {
		input: price[0] ?? 0,
		output: price[1] ?? 0,
		cacheRead: price[2] ?? 0,
		cacheWrite: (writeAsInput ? price[0] : price[3]) ?? 0,
	};
}

export const requestLifetime = (api: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null =>
	api === ANTHROPIC_MESSAGES_API && env.PI_CACHE_RETENTION === "long" ? "1h" : null;

export function claudeBlockForRequest(
	api: string | undefined,
	compat?: CacheCompat,
	env: NodeJS.ProcessEnv = process.env,
): ClaudeBlock | undefined {
	if (api !== ANTHROPIC_MESSAGES_API) return undefined;
	const longRetention = env.PI_CACHE_RETENTION === "long" && compat?.supportsLongCacheRetention !== false;
	const ttl = longRetention ? "1h" : null;
	return { ttl, preserved: true, eligible: true, client_default: null };
}

/** Pi cost for `options.facts`, with one tier for each input size above which the price changes. */
export function piCostOf(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	options: { facts: Record<string, unknown>; claudeBlock?: ClaudeBlock },
): PiProviderCost {
	const estimateFor = (facts: Record<string, unknown>) =>
		combineRoute(catalog, accounts, { facts, client: CLIENT_PATH, claudeBlock: options.claudeBlock });
	const estimate = estimateFor(options.facts);
	const readings = estimate.entries
		.map((ref) => catalog.lookup(ref))
		.filter((reading): reading is Reading => reading !== undefined);
	const writeAsInput = writesCostInput(readings, options.facts.api);
	const basePrice = piPrice(estimate.price, writeAsInput);
	const tiers: PiProviderCostTier[] = [];
	let priceBelow: Omit<PiProviderCost, "tiers"> = basePrice;
	for (const threshold of priceSizeThresholds(readings)) {
		const priceAbove = piPrice(estimateFor({ ...options.facts, input_tokens: threshold + 1 }).price, writeAsInput);
		if (JSON.stringify(priceAbove) === JSON.stringify(priceBelow)) continue;
		tiers.push({ ...priceAbove, inputTokensAbove: threshold });
		priceBelow = priceAbove;
	}
	return tiers.length > 0 ? { ...basePrice, tiers } : basePrice;
}

const DEFAULT_GLOBAL_REGION_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai"]);

const hasRegionGuard = (rows: Table<Card | null> | undefined): boolean =>
	rows?.some((row) => Object.hasOwn(row.when, "region") && row.when.region !== undefined) === true;

function regionGuardedProviders(catalog: ReadingsCatalog, readings: readonly Reading[]): Set<string> {
	const guarded = new Set<string>();
	for (const reading of readings) {
		if (hasRegionGuard(reading.price.text)) guarded.add(reading.provider);
		const reference = reading.price.reference;
		if (reference?.status === "known" && hasRegionGuard(referenceText(catalog, reference))) {
			guarded.add(splitRef(reference.ref)?.provider ?? reading.provider);
		}
	}
	return guarded;
}

/** A region name trimmed and lowercased; blank fails closed to `undefined`. */
function regionName(value: string): string | undefined {
	const trimmed = value.trim().toLowerCase();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolve the billing `region` fact for `readings` without blanket `"global"` coercion.
 * Order: explicit `region` (trimmed lowercase; `null`/blank/non-string fails closed to `undefined`) ->
 * `sentBody.inference_geo` only when region-guarded providers are strictly `{"anthropic"}`
 * (absent/`undefined`/`null` defers; blank/non-string fails closed) -> `"global"` only when at least one
 * reading (or known `price.reference`) guards text rates on `when.region` and every provider is
 * `"anthropic"` or `"openai"`.
 */
export function resolveBillingRegion(
	catalog: ReadingsCatalog,
	readings: readonly Reading[],
	options?: { explicit?: unknown; sentBody?: unknown },
): string | undefined {
	const explicit = options?.explicit;
	if (explicit !== undefined) {
		if (typeof explicit !== "string") return undefined;
		return regionName(explicit);
	}
	const guarded = regionGuardedProviders(catalog, readings);
	if (guarded.size === 0) return undefined;
	const anthropicOnly = guarded.size === 1 && guarded.has("anthropic");
	const sentBody = options?.sentBody;
	if (anthropicOnly && isObj(sentBody) && Object.hasOwn(sentBody, "inference_geo")) {
		const inferenceGeo = sentBody.inference_geo;
		if (inferenceGeo !== undefined && inferenceGeo !== null) {
			if (typeof inferenceGeo !== "string") return undefined;
			return regionName(inferenceGeo);
		}
	}
	const allDefaultToGlobal = [...guarded].every((provider) => DEFAULT_GLOBAL_REGION_PROVIDERS.has(provider));
	return allDefaultToGlobal ? "global" : undefined;
}

export function pricesAt(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	api: string | undefined,
	serviceTiers: readonly FastServiceTier[],
	at: string,
	compat?: CacheCompat,
	explicitRegion?: string | null,
): { standardCost: PiProviderCost; tierCosts: TierCosts; tierRatesUnknown?: TierRatesUnknown } {
	const readingApi = piApiToReadingsApi(api);
	const cacheHint = requestLifetime(api) ?? "none";
	const claudeBlock = claudeBlockForRequest(api, compat);
	const readings = namedEntriesOf(accounts)
		.map((ref) => catalog.lookup(ref))
		.filter((reading): reading is Reading => reading !== undefined);
	const region = resolveBillingRegion(catalog, readings, { explicit: explicitRegion });
	const factsFor = (serviceTier: string): Record<string, unknown> => ({
		...(readingApi ? { api: readingApi } : {}),
		batch: false,
		input_tokens: 0,
		service_tier: serviceTier,
		cache_hint: cacheHint,
		...(region !== undefined ? { region } : {}),
		at,
	});
	const tierCosts: TierCosts = {};
	const tierRatesUnknown: TierRatesUnknown = {};
	for (const tier of serviceTiers) {
		const facts = factsFor(tier);
		const tierPrice = combineRoute(catalog, accounts, { facts, client: CLIENT_PATH, claudeBlock }).price;
		const published = tierPrice.some((rate) => rate !== null);
		tierCosts[tier] = published ? piCostOf(catalog, accounts, { facts, claudeBlock }) : null;
		const missing = coreRatesUnknown(tierPrice);
		if (missing.length > 0) tierRatesUnknown[tier] = missing;
	}
	const standardCost = piCostOf(catalog, accounts, { facts: factsFor("standard"), claudeBlock });
	return { standardCost, tierCosts, ...(Object.keys(tierRatesUnknown).length > 0 ? { tierRatesUnknown } : {}) };
}

export function applyFastModeCost<
	T extends {
		fastMode?: FastPreference;
		models: Array<{
			cost: PiProviderCost;
			standardCost?: PiProviderCost;
			serviceTiers?: FastServiceTier[];
			tierCosts?: TierCosts;
		}>;
	},
>(loaded: T, fastMode: FastPreference): T {
	const fastTier = serviceTierOf(fastMode);
	return {
		...loaded,
		fastMode,
		models: loaded.models.map((model) => {
			if (!model.standardCost) return model;
			const sentTier = fastTier && model.serviceTiers?.includes(fastTier) ? fastTier : undefined;
			const cost = sentTier ? (model.tierCosts?.[sentTier] ?? { ...ZERO_COST }) : model.standardCost;
			return { ...model, cost };
		}),
	};
}

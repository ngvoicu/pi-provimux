/** Pi model prices from providers.dev readings: cost per service tier, billing region, and fast-mode cost. */
import { ANTHROPIC_MESSAGES_API, ZERO_COST } from "./config.ts";
import type { FastPreference, FastServiceTier } from "./fast.ts";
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

export const tierPricePublished = (
	model: { tierCosts?: Partial<Record<FastServiceTier, PiProviderCost | null>> },
	tier: FastServiceTier,
): boolean => model.tierCosts?.[tier] !== null;

export const serviceTierOf = (preference: FastPreference | undefined): FastServiceTier | undefined =>
	!preference ? undefined : preference === "ultrafast" ? "ultrafast" : "priority";

export function piPrice(
	price: readonly [number | null, number | null, number | null, number | null],
): Omit<PiProviderCost, "tiers"> {
	return { input: price[0] ?? 0, output: price[1] ?? 0, cacheRead: price[2] ?? 0, cacheWrite: price[3] ?? 0 };
}

export const requestLifetime = (api: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null =>
	api === ANTHROPIC_MESSAGES_API && env.PI_CACHE_RETENTION === "long" ? "1h" : null;

export function claudeBlockForRequest(
	api: string | undefined,
	compat?: CacheCompat,
	env: NodeJS.ProcessEnv = process.env,
): ClaudeBlock | undefined {
	if (api !== ANTHROPIC_MESSAGES_API) return undefined;
	const ttl = env.PI_CACHE_RETENTION === "long" && compat?.supportsLongCacheRetention !== false ? "1h" : null;
	return { ttl, preserved: true, eligible: true, client_default: null };
}

export function piCostOf(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	opts: { facts: Record<string, unknown>; claudeBlock?: ClaudeBlock },
): PiProviderCost {
	const est = combineRoute(catalog, accounts, {
		facts: opts.facts,
		client: CLIENT_PATH,
		claudeBlock: opts.claudeBlock,
	});
	const base = piPrice(est.price);
	const readings = est.entries.map((ref) => catalog.lookup(ref)).filter((r): r is Reading => r !== undefined);
	const tiers: PiProviderCostTier[] = [];
	let below: Omit<PiProviderCost, "tiers"> = base;
	for (const size of priceSizeThresholds(readings)) {
		const next = piPrice(
			combineRoute(catalog, accounts, {
				facts: { ...opts.facts, input_tokens: size + 1 },
				client: CLIENT_PATH,
				claudeBlock: opts.claudeBlock,
			}).price,
		);
		if (JSON.stringify(next) === JSON.stringify(below)) continue;
		tiers.push({ ...next, inputTokensAbove: size });
		below = next;
	}
	return tiers.length > 0 ? { ...base, tiers } : base;
}

const DEFAULT_GLOBAL_REGION_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai"]);

const hasRegionGuard = (rows: Table<Card | null> | undefined): boolean =>
	rows?.some((row) => Object.hasOwn(row.when, "region") && row.when.region !== undefined) === true;

function regionGuardedProviders(catalog: ReadingsCatalog, readings: readonly Reading[]): Set<string> {
	const guarded = new Set<string>();
	for (const reading of readings) {
		if (hasRegionGuard(reading.pricing.rates.text)) guarded.add(reading.provider);
		const ref = reading.pricing.reference;
		if (ref?.status === "known") {
			const refRates = ref.rates?.text ?? catalog.lookup(ref.ref)?.pricing.rates.text;
			if (hasRegionGuard(refRates)) guarded.add(splitRef(ref.ref)?.provider ?? reading.provider);
		}
	}
	return guarded;
}

/**
 * Resolve the billing `region` fact for `readings` without blanket `"global"` coercion.
 * Order: explicit `region` (trimmed lowercase; `null`/blank/non-string fails closed to `undefined`) ->
 * `sentBody.inference_geo` only when region-guarded providers are strictly `{"anthropic"}`
 * (absent/`undefined`/`null` defers; blank/non-string fails closed) -> `"global"` only when at least one
 * reading (or known `pricing.reference`) guards text rates on `when.region` and every provider is
 * `"anthropic"` or `"openai"`.
 */
export function resolveBillingRegion(
	catalog: ReadingsCatalog,
	readings: readonly Reading[],
	options?: { explicit?: unknown; sentBody?: unknown },
): string | undefined {
	if (options && options.explicit !== undefined) {
		if (typeof options.explicit !== "string") return undefined;
		const trimmed = options.explicit.trim().toLowerCase();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	const guarded = regionGuardedProviders(catalog, readings);
	if (guarded.size === 0) return undefined;
	if (
		guarded.size === 1 &&
		guarded.has("anthropic") &&
		isObj(options?.sentBody) &&
		Object.hasOwn(options.sentBody, "inference_geo")
	) {
		const raw = options.sentBody.inference_geo;
		if (raw !== undefined && raw !== null) {
			if (typeof raw !== "string") return undefined;
			const trimmed = raw.trim().toLowerCase();
			return trimmed.length > 0 ? trimmed : undefined;
		}
	}
	return [...guarded].every((provider) => DEFAULT_GLOBAL_REGION_PROVIDERS.has(provider)) ? "global" : undefined;
}

export function pricesAt(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	api: string | undefined,
	serviceTiers: readonly FastServiceTier[],
	at: string,
	compat?: CacheCompat,
	explicitRegion?: string | null,
): { standardCost: PiProviderCost; tierCosts: Partial<Record<FastServiceTier, PiProviderCost | null>> } {
	const readingApi = piApiToReadingsApi(api);
	const cacheHint = requestLifetime(api) ?? "none";
	const claudeBlock = claudeBlockForRequest(api, compat);
	const readings = namedEntriesOf(accounts)
		.map((ref) => catalog.lookup(ref))
		.filter((reading): reading is Reading => reading !== undefined);
	const region = resolveBillingRegion(catalog, readings, { explicit: explicitRegion });
	const makeFacts = (serviceTier: string): Record<string, unknown> => ({
		...(readingApi ? { api: readingApi } : {}),
		batch: false,
		input_tokens: 0,
		service_tier: serviceTier,
		cache_hint: cacheHint,
		...(region !== undefined ? { region } : {}),
		at,
	});
	const tierCosts: Partial<Record<FastServiceTier, PiProviderCost | null>> = {};
	for (const tier of serviceTiers) {
		const facts = makeFacts(tier);
		const priced = combineRoute(catalog, accounts, { facts, client: CLIENT_PATH, claudeBlock }).price;
		tierCosts[tier] = priced.some((v) => v !== null) ? piCostOf(catalog, accounts, { facts, claudeBlock }) : null;
	}
	return { standardCost: piCostOf(catalog, accounts, { facts: makeFacts("standard"), claudeBlock }), tierCosts };
}

export function applyFastModeCost<
	T extends {
		fastMode?: FastPreference;
		models: Array<{
			cost: PiProviderCost;
			standardCost?: PiProviderCost;
			serviceTiers?: FastServiceTier[];
			tierCosts?: Partial<Record<FastServiceTier, PiProviderCost | null>>;
		}>;
	},
>(loaded: T, fastMode: FastPreference): T {
	const tier = serviceTierOf(fastMode);
	return {
		...loaded,
		fastMode,
		models: loaded.models.map((model) => {
			if (!model.standardCost) return model;
			const sent = tier && model.serviceTiers?.includes(tier) ? tier : undefined;
			const cost = sent ? (model.tierCosts?.[sent] ?? { ...ZERO_COST }) : model.standardCost;
			return { ...model, cost };
		}),
	};
}

/**
 * The price each model is registered with in Pi. Every price comes from providers.dev, which imports models.dev's data
 * with its own corrections on top (list prices only, introductory prices folded, Devin's own prices). Nothing is read
 * from models.dev itself.
 *
 * - With a Provimux that names answers' entries, a model's price is that of the entries its first account answered as:
 *   one entry, its price; several under one name (Opus and Haiku), the dearest one's, so Pi never counts too little.
 *   An entry's price is the one Provimux's figures give for it, or else the one providers.dev's API gives for the same
 *   entry.
 * - Otherwise (plain CLIProxyAPI, an older Provimux, its figures off, or no entry yet) the model is looked up in
 *   providers.dev's API by its id, as the models.dev catalog was before.
 * - A subscription has no price per token (providers.dev: billing not_applicable): it is counted at the same model's API
 *   list price on providers.dev, its maker's API entry. A subscription with no such entry is 0.
 * - A price providers.dev gives as unknown (null) is 0 in Pi: Pi needs a number. Nothing fills it from elsewhere.
 * - The context window and the output limit are never taken from here: they stay the gateway's own list's.
 *
 * providers.dev's API: `/api.json`, the whole catalog keyed by provider and model in one gzip answer. Its
 * `providers_dev.safe.price` says whose price providers.dev publishes for an entry (`source`) and states it
 * (`sources`): the same statement Provimux's figures are read from. Fast mode's price is the standard price with
 * providers.dev's rules for the `priority` service tier applied (`providers_dev.pricing.rules`).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PiProviderCost, PiProviderCostTier } from "./lib.ts";
import { isPiOffline } from "./offline.ts";

/** providers.dev's whole catalog: provider id → its models, each with providers.dev's price. */
export const PROVIDERS_DEV_CATALOG_URL = "https://providers.dev/api.json";
export const PRICES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** The catalog is one large answer (about 1.5 MB compressed): it gets longer than the gateway's model list. */
export const PRICES_REQUEST_TIMEOUT_MS = 15_000;
/** The version of the disk copy's structure: a change makes an older copy unread, and the next start fetches again. */
export const PRICES_CACHE_SCHEMA = 2;

const ZERO = (): PiProviderCost => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

type CostField = "input" | "output" | "cacheRead" | "cacheWrite";
const COST_FIELDS: readonly CostField[] = ["input", "output", "cacheRead", "cacheWrite"];
const METER_FIELDS: Record<string, CostField> = {
	"text.input": "input",
	"text.output": "output",
	"text.cache_read": "cacheRead",
	"text.cache_write": "cacheWrite",
};

/** One of providers.dev's rules for the Fast service tier, as Pi applies it: to one field, or to every text field. */
export interface FastRule {
	field: CostField | "*";
	op: "multiply" | "set";
	amount: number;
}

/** What is kept of one entry: its price in Pi's terms, and its Fast rules where providers.dev states them in a way read. */
export interface PriceRecord {
	cost: PiProviderCost;
	/** Absent: no Fast rate is known (none stated, or stated in a way this reader does not read). */
	fast?: FastRule[];
	/**
	 * A subscription entry providers.dev gives no price per token (billing not_applicable), counted at the same model's
	 * API list price: the API entry (`<provider>/<model>`) whose price this is.
	 */
	twin?: string;
}

/** The entries by provider id and model id, as kept on disk. */
export type PriceRecords = Record<string, Record<string, PriceRecord>>;

interface Candidate {
	provider: string;
	model: string;
	record: PriceRecord;
}

/** The kept entries, by entry (`<provider>/<model>`) and by the model ids a gateway may list. */
export interface PriceCatalog {
	byEntry: Map<string, PriceRecord>;
	exact: Map<string, Candidate[]>;
	normalized: Map<string, Candidate[]>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A price as providers.dev gives it: a number of 0 or more. Anything else is unknown, which is 0 in Pi. */
const known = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const orZero = (value: unknown) => known(value) ?? 0;

/** The lowest lifetime's cache write price of a list of `{ lifetime_s, price }`; one with no lifetime comes first. */
function shortestWrite(items: unknown): number | undefined {
	if (!Array.isArray(items)) return undefined;
	const rates = items
		.filter(isRecord)
		.map((item) => ({
			lifetime: typeof item.lifetime_s === "number" ? item.lifetime_s : Number.NEGATIVE_INFINITY,
			price: known(item.price),
		}))
		.filter((item): item is { lifetime: number; price: number } => item.price !== undefined)
		.sort((a, b) => a.lifetime - b.lifetime);
	return rates[0]?.price;
}

/** The tiers of a price statement as Pi has them: every field known or 0, by size, one per size (the first given). */
function piTiers(tiers: unknown): PiProviderCostTier[] {
	const bySize = new Map<number, PiProviderCostTier>();
	for (const tier of Array.isArray(tiers) ? tiers : []) {
		if (!isRecord(tier)) continue;
		const above = tier.input_tokens_above;
		if (typeof above !== "number" || !Number.isSafeInteger(above) || above < 0 || bySize.has(above)) continue;
		bySize.set(above, {
			input: orZero(tier.input),
			output: orZero(tier.output),
			cacheRead: orZero(tier.cache_read),
			cacheWrite: orZero(tier.cache_write),
			inputTokensAbove: above,
		});
	}
	return [...bySize.values()].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
}

function withTiers(cost: PiProviderCost, tiers: PiProviderCostTier[]): PiProviderCost {
	return tiers.length > 0 ? { ...cost, tiers } : cost;
}

/**
 * An entry's price from Provimux's figures (contract 1, EntryPrice) as Pi registers it: input, output and cache read;
 * cache write at its shortest lifetime (Pi prices a 1-hour write at twice the input); the tiers as given. A price the
 * figures give as null is 0.
 */
export function figuresCost(price: unknown): PiProviderCost {
	if (!isRecord(price)) return ZERO();
	return withTiers(
		{
			input: orZero(price.input),
			output: orZero(price.output),
			cacheRead: orZero(price.cache_read),
			cacheWrite: shortestWrite(price.cache_write) ?? 0,
		},
		piTiers(price.tiers),
	);
}

/**
 * The price providers.dev publishes for an entry of its API (`providers_dev.safe.price`): the statement of the source
 * it names, in Pi's terms. Cache write: the price not keyed by lifetime, else the shortest lifetime's. Undefined where
 * providers.dev publishes no price for the entry (no source, or that source's statement withheld).
 */
export function catalogCost(entry: unknown): PiProviderCost | undefined {
	const ext = isRecord(entry) && isRecord(entry.providers_dev) ? entry.providers_dev : undefined;
	const safe = ext && isRecord(ext.safe) && isRecord(ext.safe.price) ? ext.safe.price : undefined;
	if (!safe || typeof safe.source !== "string" || !Array.isArray(safe.sources)) return undefined;
	const statement = safe.sources.find((item) => isRecord(item) && item.source === safe.source);
	if (!isRecord(statement) || statement.withheld === true) return undefined;
	return withTiers(
		{
			input: orZero(statement.input),
			output: orZero(statement.output),
			cacheRead: orZero(statement.cache_read),
			cacheWrite: known(statement.cache_write) ?? shortestWrite(statement.cache_write_lifetimes) ?? 0,
		},
		piTiers(statement.tiers),
	);
}

/** A condition that is the `priority` service tier alone. */
function isPriority(when: unknown): boolean {
	return (
		isRecord(when) &&
		when.kind === "predicate" &&
		when.field === "request.service_tier" &&
		when.op === "eq" &&
		when.value === "priority"
	);
}

/** Whether a condition names the service tier anywhere. */
const namesServiceTier = (when: unknown) => JSON.stringify(when ?? null).includes("request.service_tier");

/**
 * The Fast rules of an entry (`providers_dev.pricing.rules`): the rules whose condition is the `priority` service tier
 * alone, multiplying every text price (`*`, `text.*`) or one of them, or setting one (US dollars per million tokens).
 * Undefined where there is none, or where a rule for that tier is of another shape (with another condition beside it,
 * or of a unit not read): then no Fast rate is known.
 */
export function fastRules(entry: unknown): FastRule[] | undefined {
	const ext = isRecord(entry) && isRecord(entry.providers_dev) ? entry.providers_dev : undefined;
	const rules = ext && isRecord(ext.pricing) && Array.isArray(ext.pricing.rules) ? ext.pricing.rules : [];
	const out: FastRule[] = [];
	for (const rule of rules) {
		if (!isRecord(rule) || !namesServiceTier(rule.when)) continue;
		const mentionsPriority = JSON.stringify(rule.when).includes('"priority"');
		if (!mentionsPriority) continue;
		if (!isPriority(rule.when)) return undefined;
		const meter = typeof rule.meter === "string" ? rule.meter : "";
		const amount = known(rule.amount);
		if (amount === undefined) return undefined;
		if (rule.operation === "multiply") {
			if (meter === "*" || meter === "text.*") out.push({ field: "*", op: "multiply", amount });
			else if (METER_FIELDS[meter]) out.push({ field: METER_FIELDS[meter], op: "multiply", amount });
			else if (meter.startsWith("text.")) return undefined;
			// Another kind of content (audio, image): not a price Pi counts.
		} else if (rule.operation === "set") {
			const unit = isRecord(rule.unit) ? rule.unit : undefined;
			const perMillion =
				typeof rule.currency === "string" &&
				rule.currency.toUpperCase() === "USD" &&
				unit?.name === "token" &&
				unit.quantity === 1_000_000;
			if (METER_FIELDS[meter] && perMillion) out.push({ field: METER_FIELDS[meter], op: "set", amount });
			else if (meter.startsWith("text.") || meter === "*") return undefined;
		} else {
			return undefined;
		}
	}
	return out.length > 0 ? out : undefined;
}

/** A price with Fast rules applied, to the base price and every tier alike. */
export function applyFast(cost: PiProviderCost, rules: readonly FastRule[]): PiProviderCost {
	const apply = <T extends Omit<PiProviderCost, "tiers">>(prices: T): T => {
		const out = { ...prices };
		for (const rule of rules) {
			for (const field of rule.field === "*" ? COST_FIELDS : [rule.field]) {
				out[field] = rule.op === "multiply" ? out[field] * rule.amount : rule.amount;
			}
		}
		return out;
	};
	const { tiers, ...base } = cost;
	return withTiers(apply(base), (tiers ?? []).map(apply));
}

/** Each field's highest rate over the base price and every tier. */
function highest(cost: PiProviderCost): Record<CostField, number> {
	const out = { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite };
	for (const tier of cost.tiers ?? []) for (const field of COST_FIELDS) out[field] = Math.max(out[field], tier[field]);
	return out;
}

/**
 * The dearest of several entries' prices, whatever order they come in: by each field's highest rate over the base and
 * every tier, input first, then output, cache read, cache write; of a full tie, the first entry id in alphabetical order.
 */
export function dearest(priced: ReadonlyArray<{ entry: string; cost: PiProviderCost }>): PiProviderCost | undefined {
	const ranked = priced.map((item) => ({ ...item, top: highest(item.cost) }));
	ranked.sort((a, b) => {
		for (const field of COST_FIELDS) if (a.top[field] !== b.top[field]) return b.top[field] - a.top[field];
		return a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0;
	});
	return ranked[0]?.cost;
}

/** The entries of providers.dev's `/api.json` as kept: each one's price and Fast rules. */
export function recordsFromCatalog(catalog: unknown): PriceRecords {
	const records: PriceRecords = {};
	if (!isRecord(catalog)) return records;
	const references = new Map<string, string>();
	const rulesByEntry = new Map<string, FastRule[] | undefined>();
	const apiEntries = new Set<string>();
	const unpriced: Array<{ provider: string; model: string; canonical?: string }> = [];
	for (const [provider, providerValue] of Object.entries(catalog)) {
		const models = isRecord(providerValue) && isRecord(providerValue.models) ? providerValue.models : undefined;
		if (!models) continue;
		for (const [model, entry] of Object.entries(models)) {
			const ref = `${provider}/${model}`;
			const ext = isRecord(entry) && isRecord(entry.providers_dev) ? entry.providers_dev : undefined;
			const pricing = ext && isRecord(ext.pricing) ? ext.pricing : undefined;
			if (ext?.access === "api") apiEntries.add(ref);
			const cost = catalogCost(entry);
			if (!cost) {
				if (ext?.access === "subscription" && pricing?.billing === "not_applicable") {
					const canonical =
						isRecord(entry) && typeof entry.canonical_id === "string" ? entry.canonical_id : undefined;
					unpriced.push({ provider, model, ...(canonical ? { canonical } : {}) });
				}
				continue;
			}
			const fast = fastRules(entry);
			records[provider] ??= {};
			records[provider][model] = { cost, ...(fast ? { fast } : {}) };
			rulesByEntry.set(ref, fast);
			if (pricing?.billing === "reference" && typeof pricing.reference_ref === "string")
				references.set(ref, pricing.reference_ref);
		}
	}
	const recordOf = (ref: string) => {
		const slash = ref.indexOf("/");
		return slash > 0 ? records[ref.slice(0, slash)]?.[ref.slice(slash + 1)] : undefined;
	};
	// A subscription entry priced as an API entry (billing reference) takes that entry's Fast rules where it has none.
	for (const [ref, reference] of references) {
		const record = recordOf(ref);
		const rules = rulesByEntry.get(reference);
		if (record && !record.fast && rules) record.fast = rules;
	}
	// A subscription with no price per token: the same model's API list price, at its maker's API entry. That entry is
	// the one the entry's canonical model names, else the same model id at the provider that makes it. None: no record.
	for (const { provider, model, canonical } of unpriced) {
		const makers = preferredProvidersForModel(model);
		const candidates = uniqueStrings([
			canonical ?? "",
			...makers.flatMap((maker) => [`${maker}/${model}`, `${maker}/${stripModelNamespace(model)}`]),
		]);
		// Model ids keep their case in the data (MiniMax-M2.5): an API entry is matched with case ignored too.
		const byLowerCase = (ref: string) => [...apiEntries].find((api) => api.toLowerCase() === ref.toLowerCase());
		const twin = candidates
			.map((ref) => (apiEntries.has(ref) ? ref : byLowerCase(ref)))
			.find((ref): ref is string => ref !== undefined && recordOf(ref) !== undefined);
		const record = twin ? recordOf(twin) : undefined;
		if (!twin || !record) continue;
		records[provider] ??= {};
		records[provider][model] = { ...structuredClone(record), twin };
	}
	return records;
}

const MODEL_NAMESPACE_PREFIX =
	/^(openai|anthropic|google(?:-vertex)?|xai|deepseek|mistral|cohere|zhipuai|moonshotai|minimax|meta)[/:.]/i;

const MODEL_PROVIDER_PREFERENCES: Array<{ pattern: RegExp; providers: string[] }> = [
	{ pattern: /^(?:gpt-|o[134](?:-|$)|chatgpt-|codex-)/, providers: ["openai", "openai-codex", "opencode"] },
	{ pattern: /^claude-/, providers: ["anthropic"] },
	{ pattern: /^(?:gemini-|gemma-)/, providers: ["google", "google-vertex"] },
	{ pattern: /^grok-/, providers: ["xai"] },
	{ pattern: /^deepseek-/, providers: ["deepseek"] },
	{ pattern: /^mistral-/, providers: ["mistral"] },
	{ pattern: /^command-/, providers: ["cohere"] },
	{ pattern: /^glm-/, providers: ["zhipuai"] },
	{ pattern: /^(?:kimi-|moonshot-)/, providers: ["moonshotai"] },
	{ pattern: /^minimax-/, providers: ["minimax"] },
	{ pattern: /^llama-/, providers: ["meta"] },
	{ pattern: /^qwen/, providers: ["alibaba"] },
];

/** Explicit aliases for proxy-specific model ids whose billable base model is known. */
const MODEL_PRICE_ALIASES: Record<string, string[]> = {
	"gemini-pro-agent": ["gemini-3.1-pro-preview"],
	"gemini-3.1-pro-low": ["gemini-3.1-pro-preview"],
	"gemini-3.6-flash-high": ["gemini-3.6-flash"],
	"gemini-3-flash-agent": ["gemini-3.5-flash"],
	"grok-composer-2.5-fast": ["grok-4.3"],
	"grok-3-mini": ["xai/grok-3-mini"],
};

export function stripModelNamespace(modelId: string): string {
	return modelId.trim().toLowerCase().replace(MODEL_NAMESPACE_PREFIX, "");
}

export function normalizeModelKey(modelId: string): string {
	return stripModelNamespace(modelId).replace(/[^a-z0-9]/g, "");
}

export function uniqueStrings(values: string[]): string[] {
	return Array.from(new Set(values.filter((value) => value.length > 0)));
}

function preferredProvidersForModel(modelId: string): string[] {
	const normalizedId = stripModelNamespace(modelId);
	const namespace = modelId.trim().toLowerCase().match(MODEL_NAMESPACE_PREFIX)?.[1];
	const familyProviders =
		MODEL_PROVIDER_PREFERENCES.find(({ pattern }) => pattern.test(normalizedId))?.providers ?? [];
	return uniqueStrings([namespace ?? "", ...familyProviders]);
}

function addCandidate(index: Map<string, Candidate[]>, key: string, candidate: Candidate): void {
	if (!key) return;
	const candidates = index.get(key) ?? [];
	if (!candidates.some((item) => item.provider === candidate.provider && item.model === candidate.model)) {
		candidates.push(candidate);
		index.set(key, candidates);
	}
}

export function buildPriceCatalog(records: PriceRecords): PriceCatalog {
	const catalog: PriceCatalog = { byEntry: new Map(), exact: new Map(), normalized: new Map() };
	for (const [provider, models] of Object.entries(records)) {
		for (const [model, record] of Object.entries(models)) {
			catalog.byEntry.set(`${provider}/${model}`, record);
			const candidate = { provider, model, record };
			const rawId = model.trim().toLowerCase();
			for (const key of uniqueStrings([rawId, stripModelNamespace(rawId)]))
				addCandidate(catalog.exact, key, candidate);
			addCandidate(catalog.normalized, normalizeModelKey(rawId), candidate);
		}
	}
	return catalog;
}

const samePrices = (candidates: Candidate[]) =>
	new Set(candidates.map(({ record }) => JSON.stringify(record))).size === 1;

function selectCandidate(candidates: Candidate[], modelId: string): Candidate | undefined {
	if (candidates.length === 0) return undefined;
	for (const provider of preferredProvidersForModel(modelId)) {
		const match = candidates.find((candidate) => candidate.provider === provider);
		if (match) return match;
	}
	if (candidates.length === 1 || samePrices(candidates)) {
		return [...candidates].sort((a, b) => a.provider.localeCompare(b.provider))[0];
	}
	// Several providers at several prices, none of them the model's own: no price is picked.
	return undefined;
}

function findDirect(modelId: string, catalog: PriceCatalog): Candidate | undefined {
	const rawId = modelId.trim().toLowerCase();
	for (const key of uniqueStrings([rawId, stripModelNamespace(rawId)])) {
		const match = selectCandidate(catalog.exact.get(key) ?? [], modelId);
		if (match) return match;
	}
	return selectCandidate(catalog.normalized.get(normalizeModelKey(rawId)) ?? [], modelId);
}

/** The entry of providers.dev's API a model id is priced as, by its id: the same matching the models.dev catalog had. */
export function findModelPrice(modelId: string, catalog: PriceCatalog): PriceRecord | undefined {
	const rawId = modelId.trim().toLowerCase();
	for (const lookupId of uniqueStrings([rawId, ...(MODEL_PRICE_ALIASES[rawId] ?? [])])) {
		const match = findDirect(lookupId, catalog);
		if (match) return match.record;
	}
	return undefined;
}

const cloneCost = (cost: PiProviderCost): PiProviderCost => ({
	...cost,
	...(cost.tiers ? { tiers: cost.tiers.map((tier) => ({ ...tier })) } : {}),
});

/** A record's price, with its Fast rules applied for a model sent with the Fast tier (where it has any). */
export function recordCost(record: PriceRecord, fast: boolean): PiProviderCost {
	return cloneCost(fast && record.fast ? applyFast(record.cost, record.fast) : record.cost);
}

/** A model's price by its id; 0 throughout where providers.dev has no entry for it. */
export function matchModelPrice(modelId: string, catalog: PriceCatalog, fast = false): PiProviderCost {
	const record = findModelPrice(modelId, catalog);
	return record ? recordCost(record, fast) : ZERO();
}

interface PricesCacheFile {
	schema: number;
	timestamp: number;
	records: PriceRecords;
}

export function pricesCachePath(agentDir?: string): string {
	if (agentDir?.trim()) return join(agentDir, "tmp", "providers-dev-prices.json");
	return join(tmpdir(), "pi-provimux-providers-dev-prices.json");
}

function readPricesCache(path: string): PricesCacheFile | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed) || parsed.schema !== PRICES_CACHE_SCHEMA || !isRecord(parsed.records)) return null;
		if (typeof parsed.timestamp !== "number" || !Number.isFinite(parsed.timestamp)) return null;
		return parsed as unknown as PricesCacheFile;
	} catch {
		return null;
	}
}

function writePricesCache(path: string, records: PriceRecords): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		const payload: PricesCacheFile = { schema: PRICES_CACHE_SCHEMA, timestamp: Date.now(), records };
		writeFileSync(path, JSON.stringify(payload), "utf8");
	} catch {
		// A disk that cannot be written: the next start fetches again.
	}
}

/**
 * providers.dev's prices, kept on disk for 24 hours (`<agentDir>/tmp/providers-dev-prices.json`, only what Pi uses of
 * each entry). A fresh copy is used without a request; an older one is fetched again, and kept when that fails. With
 * neither, every price is 0. With Pi offline (PI_OFFLINE), only the copy on disk.
 */
export async function fetchPriceCatalog(
	agentDir?: string,
	forceRefresh = false,
	signal?: AbortSignal,
): Promise<PriceCatalog> {
	const path = pricesCachePath(agentDir);
	const cached = readPricesCache(path);
	if (!forceRefresh && cached && Date.now() - cached.timestamp < PRICES_CACHE_TTL_MS) {
		return buildPriceCatalog(cached.records);
	}
	// Pi is offline: providers.dev is not asked; the copy on disk, however old, or no prices.
	if (isPiOffline()) return buildPriceCatalog(cached?.records ?? {});
	const timeout = AbortSignal.timeout(PRICES_REQUEST_TIMEOUT_MS);
	try {
		const response = await fetch(PROVIDERS_DEV_CATALOG_URL, {
			headers: { Accept: "application/json" },
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (response.ok) {
			const records = recordsFromCatalog(await response.json());
			if (Object.keys(records).length > 0) {
				writePricesCache(path, records);
				return buildPriceCatalog(records);
			}
		}
	} catch {
		// Offline, too slow, or not JSON: the copy on disk, however old.
	}
	return buildPriceCatalog(cached?.records ?? {});
}

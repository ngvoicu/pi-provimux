/** Built-in Pi adapter format catalogs (Claude Messages / OpenAI Responses) and Codex `/v1/models` fetching. */
import { ANTHROPIC_MESSAGES_API, MODELS_REQUEST_TIMEOUT_MS, OPENAI_RESPONSES_API, ZERO_COST } from "./config.ts";
import type { FastPreference, FastServiceTier } from "./fast.ts";
import { accountEntries, type GatewayAccount, namedEntriesOf } from "./gateway.ts";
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

export type ThinkingLevelMap = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra", string | null>
>;

export interface PiProviderModelCompat {
	supportsMidConvoEffort?: boolean;
	[key: string]: unknown;
}

export interface CodexReasoningLevel {
	effort?: string;
	description?: string;
}

export interface CodexServiceTier {
	id?: string;
	name?: string;
	description?: string;
}

export interface CodexClientModel {
	slug?: string;
	id?: string;
	display_name?: string;
	name?: string;
	description?: string;
	context_window?: number;
	max_context_window?: number;
	max_tokens?: number;
	max_output_tokens?: number;
	max_completion_tokens?: number;
	input_modalities?: string[];
	supported_reasoning_levels?: CodexReasoningLevel[] | string[];
	supports_reasoning_effort_updates?: boolean;
	supports_decisions?: boolean;
	default_service_tier?: string | null;
	service_tiers?: Array<CodexServiceTier | string>;
	additional_speed_tiers?: string[];
	visibility?: string;
}

export interface CodexClientModelsResponse {
	models?: CodexClientModel[];
	data?: CodexClientModel[];
}

export interface ClaudeFormatEntry {
	api?: string;
	compat?: PiProviderModelCompat;
	thinkingLevelMap?: ThinkingLevelMap;
}

export interface ClaudeFormatCatalog {
	exact: Map<string, ClaudeFormatEntry>;
}

interface BuiltinFormatModel {
	id?: string;
	api?: string;
	compat?: Record<string, unknown>;
	thinkingLevelMap?: ThinkingLevelMap;
}

/** HTTP error from /v1/models (used to detect 401). */
export class ModelsHttpError extends Error {
	readonly status: number;
	readonly statusText: string;
	constructor(status: number, statusText: string, body: string) {
		super(`models request failed: ${status} ${statusText}${body ? ` body=${body.slice(0, 200)}` : ""}`);
		this.name = "ModelsHttpError";
		this.status = status;
		this.statusText = statusText;
	}
}

/** HTTP 200 from /v1/models without a model list: a wrong endpoint. */
export class NotAModelListError extends Error {
	constructor(url: string, detail: string) {
		super(
			`${url} answered, but not with a model list (${detail}): is this the address of a Provimux or CLIProxyAPI server?`,
		);
		this.name = "NotAModelListError";
	}
}

export const isUnauthorizedModelsError = (error: unknown): boolean =>
	error instanceof ModelsHttpError && error.status === 401;

/** Enable `x-session-affinity` headers on Claude-format models when registered. */
export function withSessionAffinity<T extends { compat?: PiProviderModelCompat }>(model: T): T {
	return { ...model, compat: { ...model.compat, sendSessionAffinityHeaders: true } };
}

function isModelRow(row: unknown): row is CodexClientModel {
	if (!row || typeof row !== "object" || Array.isArray(row)) return false;
	const { id, slug } = row as { id?: unknown; slug?: unknown };
	return [id, slug].some((value) => typeof value === "string" && value.trim() !== "");
}

export async function fetchCodexModels(
	modelsUrl: string,
	apiKey: string,
	timeoutMs = MODELS_REQUEST_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<CodexClientModel[]> {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const response = await fetch(modelsUrl, {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
		signal: requestSignal,
	});
	if (response.status !== 200) {
		throw new ModelsHttpError(response.status, response.statusText, await response.text().catch(() => ""));
	}
	const text = await response.text();
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		throw new NotAModelListError(modelsUrl, text.trim() ? "not JSON" : "an empty body");
	}
	const obj = (payload && typeof payload === "object" ? payload : {}) as CodexClientModelsResponse;
	const rows: unknown = Array.isArray(payload) ? payload : Array.isArray(obj.models) ? obj.models : obj.data;
	if (!Array.isArray(rows)) throw new NotAModelListError(modelsUrl, "JSON without a models or data list");
	if (!rows.every(isModelRow)) throw new NotAModelListError(modelsUrl, "a row without a model id");
	return rows;
}

function withoutPrices(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutPrices);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "cost")
			.map(([key, inner]) => [key, withoutPrices(inner)]),
	);
}

export function buildClaudeFormatCatalog(models: ReadonlyArray<BuiltinFormatModel>, api?: string): ClaudeFormatCatalog {
	const catalog: ClaudeFormatCatalog = { exact: new Map() };
	for (const model of models) {
		const id = model.id?.trim();
		if (!id || catalog.exact.has(id)) continue;
		catalog.exact.set(id, {
			...(api ? { api } : {}),
			...(model.compat ? { compat: withoutPrices(model.compat) as PiProviderModelCompat } : {}),
			...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
		});
	}
	return catalog;
}

export const findClaudeFormatEntry = (modelId: string, catalog: ClaudeFormatCatalog): ClaudeFormatEntry | undefined =>
	catalog.exact.get(modelId.trim());

async function loadBuiltinFormatCatalog(
	provider: string,
	api?: string,
	filter?: (m: BuiltinFormatModel) => boolean,
): Promise<ClaudeFormatCatalog> {
	try {
		const builtins = (await import("@earendil-works/pi-ai/providers/all")) as {
			getBuiltinModels: (p: string) => BuiltinFormatModel[];
		};
		const models = builtins.getBuiltinModels(provider) ?? [];
		return buildClaudeFormatCatalog(filter ? models.filter(filter) : models, api);
	} catch {
		return buildClaudeFormatCatalog([], api);
	}
}

export const loadBuiltinClaudeFormatCatalog = (): Promise<ClaudeFormatCatalog> => loadBuiltinFormatCatalog("anthropic");

export const loadBuiltinOpenAIFormatCatalog = (): Promise<ClaudeFormatCatalog> =>
	loadBuiltinFormatCatalog("openai", OPENAI_RESPONSES_API, (m) => m.api === OPENAI_RESPONSES_API);

const CLAUDE_FORMAT_PROVIDERS: ReadonlySet<string> = new Set(["claude-subscription", "anthropic"]);
const OPENAI_FORMAT_PROVIDERS: ReadonlySet<string> = new Set(["openai"]);

/** Unique upstream model id across `accounts` when every account names only refs in `allowedProviders`. */
export function uniqueExpectedModel(
	accounts: readonly GatewayAccount[] | undefined,
	allowedProviders: ReadonlySet<string>,
): string | undefined {
	if (!accounts || accounts.length === 0) return undefined;
	let resolved: string | undefined;
	for (const account of accounts) {
		const refs = accountEntries(account);
		if (refs.length === 0) return undefined;
		for (const ref of refs) {
			const parsed = splitRef(ref);
			const model = parsed?.model.trim();
			if (!parsed || !model || !allowedProviders.has(parsed.provider)) return undefined;
			if (resolved === undefined) resolved = model;
			else if (resolved !== model) return undefined;
		}
	}
	return resolved;
}

const servedByClaudeOnly = (accounts: readonly GatewayAccount[] | undefined): boolean =>
	(accounts?.length ?? 0) > 0 && accounts!.every((a) => a.provider.toLowerCase() === "claude");

export const servedByOpenAIKeysOnly = (accounts: readonly GatewayAccount[] | undefined): boolean =>
	(accounts?.length ?? 0) > 0 && accounts!.every((a) => a.provider === "codex" && a.kind === "apikey");

export function openaiFormatFor(
	modelId: string,
	accounts: readonly GatewayAccount[] | undefined,
	catalog: ClaudeFormatCatalog,
): ClaudeFormatEntry | undefined {
	if (!servedByOpenAIKeysOnly(accounts)) return undefined;
	const trimmed = modelId.trim();
	const exact = findClaudeFormatEntry(trimmed, catalog);
	const upstream = exact || trimmed.includes("/") ? undefined : uniqueExpectedModel(accounts, OPENAI_FORMAT_PROVIDERS);
	const entry = exact ?? (upstream ? findClaudeFormatEntry(upstream, catalog) : undefined);
	return entry ? { ...entry, api: OPENAI_RESPONSES_API } : undefined;
}

export function claudeFormatFor(
	modelId: string,
	owners: Map<string, string>,
	catalog: ClaudeFormatCatalog,
	accounts?: readonly GatewayAccount[],
): ClaudeFormatEntry | undefined {
	const trimmed = modelId.trim();
	const anthropicOwned = owners.get(modelId) === "anthropic";
	if (anthropicOwned) {
		const exact = findClaudeFormatEntry(trimmed, catalog);
		if (exact) return exact;
	}
	if (trimmed.includes("/") || (!anthropicOwned && !servedByClaudeOnly(accounts))) return undefined;
	const upstream = uniqueExpectedModel(accounts, CLAUDE_FORMAT_PROVIDERS);
	return upstream ? findClaudeFormatEntry(upstream, catalog) : undefined;
}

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

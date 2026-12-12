/** Pi model registration mapping over protocol-3 gateway accounts and providers.dev v2 `ReadingsCatalog`. */
import * as cfg from "./config.ts";
import type { CoreRate, FastPreference, FastServiceTier } from "./fast.ts";
import {
	accountEntries,
	fetchGatewaySources,
	type GatewayAccount,
	type GatewayProtocolStatus,
	type GatewaySources,
	namedEntriesOf,
	providersOfRefs,
	type SourcesReader,
	sourceLabel,
} from "./gateway.ts";
import { CLIENT_PATH, type DeclaredLifetimes, declaredLifetimes, forecastAccounts, orNone } from "./lifetimes.ts";
import * as fmt from "./model-formats.ts";
import {
	applyFastModeCost,
	claudeBlockForRequest,
	type PiProviderCost,
	piPrice,
	pricesAt,
	requestLifetime,
} from "./model-prices.ts";
import {
	combineRoute,
	createReadingsCatalog,
	piInput,
	type ReadingsCatalog,
	ReadingsClient,
	type RouteEstimate,
} from "./readings/index.ts";

export * from "./model-formats.ts";

export interface PiProviderModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: Array<"text" | "image">;
	cost: PiProviderCost;
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: fmt.ThinkingLevelMap;
	compat?: fmt.PiProviderModelCompat;
	api?: string;
	decisions?: true;
	stale?: boolean;
	lastSeenAt?: number;
	staleSince?: number;
	standardCost?: PiProviderCost;
	tierCosts?: Partial<Record<FastServiceTier, PiProviderCost | null>>;
	/** The core prices providers.dev leaves out of a tier it publishes other prices for (counted 0 in `tierCosts`). */
	tierRatesUnknown?: Partial<Record<FastServiceTier, CoreRate[]>>;
	serviceTiers?: FastServiceTier[];
	serviceTiersUnknown?: true;
	reasoningDefault?: string;
	entries?: string[];
	route?: GatewayAccount[];
	promptCache?: DeclaredLifetimes;
}

export interface EffortGap {
	id: string;
	switchUnknown: boolean;
	defaultUnknown: boolean;
}

export interface MappedModels {
	models: PiProviderModel[];
	fastModelIds: string[];
	inferenceBaseUrl: string;
	modelsUrl: string;
	fastMode?: FastPreference;
	claudeMessages?: cfg.ClaudeMessagesMode;
	listsCredentials?: boolean;
	protocol?: GatewayProtocolStatus;
	namesEntries?: boolean;
	effortGaps?: EffortGap[];
	providersDev?: { dataset: string | null; generatedAt: string | null; latest: boolean };
	values?: typeof cfg.VALUES_SOURCE;
	formats?: typeof cfg.MODEL_FORMATS;
}

export type ModelSources = GatewaySources;

export const applyFastMode = <T extends MappedModels>(loaded: T, fastMode: FastPreference): T =>
	applyFastModeCost(loaded, fastMode);

export function buildThinkingLevelMap(levels: readonly string[]): fmt.ThinkingLevelMap | undefined {
	if (levels.length === 0) return undefined;
	const listed = new Set(levels);
	const map: fmt.ThinkingLevelMap = { off: listed.has(cfg.OFF_LEVEL) ? cfg.OFF_LEVEL : null };
	for (const level of cfg.PI_LEVELS) map[level] = listed.has(level) ? level : null;
	return map;
}

function listedLevelsOf(map: fmt.ThinkingLevelMap | undefined, levels: readonly string[]): fmt.ThinkingLevelMap {
	const listed = new Set(levels);
	const kept: fmt.ThinkingLevelMap = map && Object.hasOwn(map, "off") ? { off: map.off ?? null } : {};
	if (!listed.has(cfg.OFF_LEVEL)) kept.off = null;
	for (const level of cfg.PI_LEVELS) {
		if (!listed.has(level)) kept[level] = null;
		else if (map?.[level] !== undefined) kept[level] = map[level];
	}
	return kept;
}

export const inputKindsOf = (kinds: readonly string[] | null): Array<"text" | "image"> => piInput(kinds);
export const codexModelId = (model: fmt.CodexClientModel): string => (model.slug ?? model.id ?? "").trim();
export const supportsFastServiceTier = (model: fmt.CodexClientModel): boolean =>
	model.supports_decisions !== true && Array.isArray(model.service_tiers) && model.service_tiers.length > 0;

export const UNKNOWN_VALUES: RouteEstimate = {
	entries: [],
	access: null,
	billing: null,
	reference: null,
	price: [null, null, null, null],
	input_window: null,
	max_output: null,
	retention_s: null,
	rely_on_s: null,
	hit_rate_inside: null,
	rely_on_checks: null,
	rely_on_source: null,
	effort_levels: null,
	effort_default: null,
	effort_updates: null,
	input_kinds: null,
	service_tiers: null,
	from_listing: [],
	ambiguous: false,
};

export const sentTiersOf = (values: Pick<RouteEstimate, "service_tiers">): FastServiceTier[] =>
	(["priority", "ultrafast"] as const).filter((tier) => values.service_tiers?.includes(tier));

/**
 * The providers.dev `reading.name` every entry of the primary (highest-priority) accounts agrees on,
 * compared case-insensitively. Undefined when an account names no entry, an entry is not held or
 * unnamed, or the entries name different models; lower-priority fallbacks never count.
 */
export function resolvedModelName(catalog: ReadingsCatalog, accounts: readonly GatewayAccount[]): string | undefined {
	const primary = forecastAccounts(accounts);
	if (primary.length === 0) return undefined;
	let agreed: string | undefined;
	for (const account of primary) {
		const refs = accountEntries(account);
		if (refs.length === 0) return undefined;
		for (const ref of refs) {
			const name = catalog.lookup(ref)?.name.trim();
			if (!name) return undefined;
			if (agreed === undefined) agreed = name;
			else if (agreed.toLowerCase() !== name.toLowerCase()) return undefined;
		}
	}
	return agreed;
}

/**
 * Map a gateway model descriptor + combined v2 `RouteEstimate` to a Pi registered model.
 * `resolvedName` (the agreed providers.dev name) replaces the gateway's name, except on decisions models.
 */
export function toPiModel(
	model: fmt.CodexClientModel,
	values: RouteEstimate = UNKNOWN_VALUES,
	cost: PiProviderCost = piPrice(values.price),
	claudeFormat?: fmt.ClaudeFormatEntry,
	source?: string,
	promptCache?: DeclaredLifetimes,
	resolvedName?: string,
): PiProviderModel | null {
	const id = codexModelId(model);
	if (!id) return null;
	const official = model.supports_decisions === true ? undefined : resolvedName?.trim();
	const baseName = (official || model.display_name || model.name || id).trim() || id;
	const name = source ? `${baseName} · ${source}` : baseName;
	if (model.supports_decisions === true) {
		const gatewayWindow = [model.context_window, model.max_context_window].find(
			(w) => typeof w === "number" && Number.isFinite(w) && w > 0,
		);
		const gatewayInput = Array.isArray(model.input_modalities) ? model.input_modalities : [];
		return {
			id,
			name,
			input: inputKindsOf(values.input_kinds ?? ["text", ...gatewayInput]),
			cost,
			contextWindow: values.input_window ?? gatewayWindow ?? cfg.UNKNOWN_WINDOW,
			maxTokens: cfg.UNKNOWN_OUTPUT,
			reasoning: false,
			decisions: true,
			entries: [...values.entries],
		};
	}
	if (String(model.visibility ?? "").toLowerCase() === "hide") return null;

	const levels = values.effort_levels ?? [];
	const hasReasoning = levels.some((level) => level !== cfg.OFF_LEVEL);
	const common = {
		id,
		name,
		input: inputKindsOf(values.input_kinds),
		cost,
		contextWindow: values.input_window ?? cfg.UNKNOWN_WINDOW,
		maxTokens: values.max_output ?? cfg.UNKNOWN_OUTPUT,
		...(hasReasoning && values.effort_default !== null ? { reasoningDefault: values.effort_default } : {}),
		entries: [...values.entries],
	};
	const declared = claudeFormat && promptCache ? orNone(promptCache) : undefined;
	const effortSwitch = (compat: fmt.PiProviderModelCompat | undefined): fmt.PiProviderModelCompat | undefined => {
		const { supportsMidConvoEffort: _pi, ...rest } = compat ?? {};
		const noLimit = values.max_output === null ? { ...rest, supportsMaxOutputTokens: false } : rest;
		const next =
			hasReasoning && values.effort_updates !== null
				? { ...noLimit, supportsMidConvoEffort: values.effort_updates }
				: noLimit;
		return Object.keys(next).length > 0 ? next : undefined;
	};
	if (claudeFormat) {
		const thinkingLevelMap = hasReasoning ? listedLevelsOf(claudeFormat.thinkingLevelMap, levels) : undefined;
		const compat = effortSwitch(claudeFormat.compat);
		return {
			...common,
			api: claudeFormat.api ?? cfg.ANTHROPIC_MESSAGES_API,
			reasoning: hasReasoning,
			...(thinkingLevelMap ? { thinkingLevelMap } : {}),
			...(compat ? { compat } : {}),
			...(declared ? { promptCache: { ...declared } } : {}),
		};
	}
	const compat = effortSwitch(undefined);
	return {
		...common,
		reasoning: hasReasoning,
		thinkingLevelMap: buildThinkingLevelMap(levels),
		...(compat ? { compat } : {}),
	};
}

/** Fetch gateway models + protocol-3 accounts and map them using providers.dev v2 readings. */
export async function loadMappedModels(
	baseUrlInput: string,
	apiKey: string,
	fastMode: FastPreference = false,
	agentDir?: string,
	signal?: AbortSignal,
	claudeMode: cfg.ClaudeMessagesMode = "off",
	list: {
		readSources?: SourcesReader;
		catalog?: (refs: string[]) => Promise<ReadingsCatalog | { catalog: ReadingsCatalog; latest?: boolean }>;
		readingsClient?: ReadingsClient;
		timeoutMs?: number;
		openaiCatalog?: fmt.ClaudeFormatCatalog;
	} = {},
): Promise<MappedModels> {
	const claudeWanted = claudeMode !== "off";
	const timeoutMs = list.timeoutMs ?? cfg.MODELS_REQUEST_TIMEOUT_MS;
	const endpoints = cfg.resolveEndpoints(baseUrlInput);
	const [remoteModels, sources, claudeCatalog, openaiCatalog] = await Promise.all([
		fmt.fetchCodexModels(endpoints.modelsUrl, apiKey, timeoutMs, signal),
		(list.readSources ?? fetchGatewaySources)(endpoints.plainModelsUrl, apiKey, timeoutMs, signal),
		claudeWanted ? fmt.loadBuiltinClaudeFormatCatalog() : Promise.resolve(undefined),
		list.openaiCatalog ?? fmt.loadBuiltinOpenAIFormatCatalog(),
	]);
	const refs = [...new Set(remoteModels.flatMap((m) => namedEntriesOf(sources.accounts.get(codexModelId(m)) ?? [])))];
	let catalog: ReadingsCatalog;
	let latest = true;
	if (list.catalog) {
		const loaded = await list.catalog(refs);
		catalog = "catalog" in loaded ? loaded.catalog : loaded;
		latest = "catalog" in loaded ? (loaded.latest ?? true) : true;
	} else if (refs.length === 0) {
		catalog = list.readingsClient?.getCatalog() ?? createReadingsCatalog(null, []);
		latest = catalog.latest;
	} else {
		// Tests only: every production caller passes the process's client (start.ts), which carries the Provimux fallback.
		const client = list.readingsClient ?? new ReadingsClient({ agentDir });
		await client.ensureProviders(providersOfRefs(refs), { signal });
		catalog = client.getCatalog();
		latest = catalog.latest;
	}
	const at = new Date().toISOString();
	const effortGaps: EffortGap[] = [];
	const models = remoteModels
		.map((model) => {
			const id = codexModelId(model);
			const accounts = sources.accounts.get(id) ?? [];
			const primary = forecastAccounts(accounts);
			const decisions = model.supports_decisions === true;
			const responses = combineRoute(catalog, primary, {
				facts: {
					api: "responses",
					batch: false,
					input_tokens: 0,
					service_tier: "standard",
					cache_hint: "none",
					at,
				},
				client: CLIENT_PATH,
			});
			const messagesFormat =
				!decisions && claudeWanted && claudeCatalog && responses.max_output !== null
					? fmt.claudeFormatFor(id, sources.owners, claudeCatalog, primary)
					: undefined;
			const claudeFormat = decisions
				? undefined
				: (messagesFormat ?? fmt.openaiFormatFor(id, primary, openaiCatalog));
			const api = claudeFormat ? (claudeFormat.api ?? cfg.ANTHROPIC_MESSAGES_API) : undefined;
			const values = messagesFormat
				? combineRoute(catalog, primary, {
						facts: {
							api: "messages",
							batch: false,
							input_tokens: 0,
							service_tier: "standard",
							cache_hint: requestLifetime(api) ?? "none",
							at,
						},
						client: CLIENT_PATH,
						claudeBlock: claudeBlockForRequest(api, messagesFormat.compat),
					})
				: responses;
			const serviceTiers = decisions || claudeFormat ? [] : sentTiersOf(values);
			const priced = pricesAt(catalog, primary, api, serviceTiers, at, claudeFormat?.compat);
			const promptCache = claudeFormat
				? declaredLifetimes(catalog, primary, { api, compat: claudeFormat.compat }, at)
				: undefined;
			const mapped = toPiModel(
				model,
				values,
				priced.standardCost,
				claudeFormat,
				sourceLabel(accounts),
				promptCache,
				resolvedModelName(catalog, primary),
			);
			if (!mapped) return null;
			if (mapped.reasoning && (values.effort_updates === null || values.effort_default === null)) {
				effortGaps.push({
					id: mapped.id,
					switchUnknown: values.effort_updates === null,
					defaultUnknown: values.effort_default === null,
				});
			}
			const kept: PiProviderModel = {
				...mapped,
				route: [...accounts],
				...(!decisions && !claudeFormat && values.entries.length > 0 && values.service_tiers === null
					? { serviceTiersUnknown: true as const }
					: {}),
			};
			if (serviceTiers.length === 0) return kept;
			const partial = priced.tierRatesUnknown ? { tierRatesUnknown: priced.tierRatesUnknown } : {};
			return { ...kept, standardCost: priced.standardCost, tierCosts: priced.tierCosts, ...partial, serviceTiers };
		})
		.filter((model): model is PiProviderModel => model !== null);
	const snap = catalog.snapshot;
	return applyFastMode(
		{
			models,
			fastModelIds: models.filter((m) => (m.serviceTiers?.length ?? 0) > 0).map((m) => m.id),
			inferenceBaseUrl: endpoints.inferenceBaseUrl,
			modelsUrl: endpoints.modelsUrl,
			fastMode,
			...(claudeWanted ? { claudeMessages: claudeMode } : {}),
			...(sources.read ? { listsCredentials: sources.accounts.size > 0 } : {}),
			protocol: sources.protocol,
			namesEntries: refs.length > 0,
			effortGaps,
			...(snap ? { providersDev: { dataset: snap.dataset_version, generatedAt: snap.generated_at, latest } } : {}),
			values: cfg.VALUES_SOURCE,
			formats: cfg.MODEL_FORMATS,
		},
		fastMode,
	);
}

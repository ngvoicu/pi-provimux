/** Pi model registration mapping over protocol-3 gateway accounts and providers.dev `ReadingsCatalog`. */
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
import {
	CLIENT_PATH,
	cacheSwitchesOf,
	type DeclaredLifetimes,
	declaredLifetimes,
	forecastAccounts,
	orNone,
} from "./lifetimes.ts";
import * as fmt from "./model-formats.ts";
import {
	applyFastModeCost,
	claudeBlockForRequest,
	type PiProviderCost,
	piPrice,
	pricesAt,
	requestLifetime,
} from "./model-prices.ts";
import { buildThinkingLevelMap, type PiSwitches, piSwitchesFor } from "./pi-switches.ts";
import { createGatewayReadingsClient, mirrorOf, requestFactsCheck } from "./readings/fallback.ts";
import {
	combineRoute,
	createReadingsCatalog,
	piInput,
	type ReadingsCatalog,
	type ReadingsClient,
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

/** A model whose accounts all answer a native format, registered on the Codex format: providers.dev states too little. */
export interface FormatGap {
	id: string;
	format: fmt.NativeFormat;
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
	formatGaps?: FormatGap[];
	providersDev?: { dataset: string | null; generatedAt: string | null; latest: boolean };
	values?: typeof cfg.VALUES_SOURCE;
	formats?: typeof cfg.MODEL_FORMATS;
}

export type ModelSources = GatewaySources;

export const applyFastMode = <T extends MappedModels>(loaded: T, fastMode: FastPreference): T =>
	applyFastModeCost(loaded, fastMode);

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
	request: null,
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
 * Map a gateway model descriptor + combined `RouteEstimate` to a Pi registered model: on a native format with
 * `switches` (`pi-switches.ts`), else on the Codex format. `resolvedName` (the agreed providers.dev name) replaces the
 * gateway's name, except on decisions models.
 */
export function toPiModel(
	model: fmt.CodexClientModel,
	values: RouteEstimate = UNKNOWN_VALUES,
	cost: PiProviderCost = piPrice(values.price),
	switches?: PiSwitches,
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
	const reasoning = switches?.reasoning ?? levels.some((level) => level !== cfg.OFF_LEVEL);
	const common = {
		id,
		name,
		input: inputKindsOf(values.input_kinds),
		cost,
		contextWindow: values.input_window ?? cfg.UNKNOWN_WINDOW,
		maxTokens: values.max_output ?? cfg.UNKNOWN_OUTPUT,
		reasoning,
		...(reasoning && values.effort_default !== null ? { reasoningDefault: values.effort_default } : {}),
		entries: [...values.entries],
	};
	if (switches) {
		const declared = promptCache ? orNone(promptCache) : undefined;
		return {
			...common,
			api: switches.api,
			...(switches.thinkingLevelMap ? { thinkingLevelMap: switches.thinkingLevelMap } : {}),
			compat: switches.compat,
			...(declared ? { promptCache: { ...declared } } : {}),
		};
	}
	const compat: fmt.PiProviderModelCompat = {
		...(values.max_output === null ? { supportsMaxOutputTokens: false } : {}),
		...(reasoning && values.effort_updates !== null ? { supportsMidConvoEffort: values.effort_updates } : {}),
		...(model.supports_openai_grammar_tools === true ? { supportsOpenAIGrammarTools: true } : {}),
	};
	return {
		...common,
		thinkingLevelMap: buildThinkingLevelMap(levels),
		...(Object.keys(compat).length > 0 ? { compat } : {}),
	};
}

/** Only named entries on a primary route that can actually use a native adapter need request facts. */
function requestDemand(models: readonly fmt.CodexClientModel[], sources: GatewaySources, claudeWanted: boolean) {
	const demand = new Map<string, "messages" | "responses">();
	for (const model of models) {
		if (model.supports_decisions === true || String(model.visibility ?? "").toLowerCase() === "hide") continue;
		const primary = forecastAccounts(sources.accounts.get(codexModelId(model)));
		const format = fmt.nativeFormatOf(primary);
		if (!format || (format === cfg.ANTHROPIC_MESSAGES_API && !claudeWanted)) continue;
		for (const provider of providersOfRefs(namedEntriesOf(primary))) {
			if (
				format === cfg.ANTHROPIC_MESSAGES_API &&
				(provider === "anthropic" || provider === "claude-subscription")
			) {
				demand.set(provider, "messages");
			}
			if (format === cfg.OPENAI_RESPONSES_API && provider === "openai") demand.set(provider, "responses");
		}
	}
	return demand;
}

/** Fetch gateway models + protocol-3 accounts and map them using the gateway's providers.dev readings. */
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
		/** Asks the gateway's readings again however fresh the held ones. */
		forceReadings?: boolean;
		shouldCommit?: () => boolean;
		timeoutMs?: number;
	} = {},
): Promise<MappedModels> {
	const claudeWanted = claudeMode !== "off";
	const timeoutMs = list.timeoutMs ?? cfg.MODELS_REQUEST_TIMEOUT_MS;
	const endpoints = cfg.resolveEndpoints(baseUrlInput);
	const [remoteModels, sources] = await Promise.all([
		fmt.fetchCodexModels(endpoints.modelsUrl, apiKey, timeoutMs, signal),
		(list.readSources ?? fetchGatewaySources)(endpoints.plainModelsUrl, apiKey, timeoutMs, signal),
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
		// Every production caller passes the process's client (start.ts); one of its own reads this gateway alone too.
		const mirror = sources.protocol.supported ? mirrorOf(baseUrlInput, apiKey) : null;
		const client = list.readingsClient ?? createGatewayReadingsClient({ agentDir, mirror: () => mirror });
		await client.ensureProviders(providersOfRefs(refs), {
			force: list.forceReadings,
			signal,
			shouldCommit: list.shouldCommit,
			revalidate: requestFactsCheck(client, mirror, requestDemand(remoteModels, sources, claudeWanted)),
		});
		catalog = client.getCatalog();
		latest = catalog.latest;
	}
	const at = new Date().toISOString();
	const effortGaps: EffortGap[] = [];
	const formatGaps: FormatGap[] = [];
	const factsFor = (api: string, cacheHint: string) => ({
		api,
		batch: false,
		input_tokens: 0,
		service_tier: "standard",
		cache_hint: cacheHint,
		at,
	});
	const models = remoteModels
		.map((model) => {
			const id = codexModelId(model);
			const accounts = sources.accounts.get(id) ?? [];
			const primary = forecastAccounts(accounts);
			const decisions = model.supports_decisions === true;
			const responses = combineRoute(catalog, primary, {
				facts: factsFor("responses", "none"),
				client: CLIENT_PATH,
			});
			// The format every primary account answers natively. Messages only when it is wanted and an output limit is
			// known, since Pi's Messages adapter always sends max_tokens.
			const native = decisions ? undefined : fmt.nativeFormatOf(primary);
			const format =
				native === cfg.ANTHROPIC_MESSAGES_API && !(claudeWanted && responses.max_output !== null)
					? undefined
					: native;
			// The cache switches come first, from the readings: the Messages route is combined with the TTL they allow.
			const cache = format ? cacheSwitchesOf(catalog, primary, format) : undefined;
			const nativeValues =
				format === cfg.ANTHROPIC_MESSAGES_API && cache
					? combineRoute(catalog, primary, {
							facts: factsFor("messages", requestLifetime(format) ?? "none"),
							client: CLIENT_PATH,
							claudeBlock: claudeBlockForRequest(format, { supportsLongCacheRetention: cache.long }),
						})
					: responses;
			const switches = format && cache ? piSwitchesFor(format, nativeValues, cache) : undefined;
			if (format && !switches) formatGaps.push({ id, format });
			// Without switches the model is on the Codex format, with every value the Codex format has.
			const values = switches ? nativeValues : responses;
			const api = switches?.api;
			const serviceTiers = decisions || switches ? [] : sentTiersOf(values);
			const priced = pricesAt(catalog, primary, api, serviceTiers, at, switches?.compat);
			const promptCache = switches
				? declaredLifetimes(catalog, primary, { api, compat: switches.compat }, at)
				: undefined;
			const mapped = toPiModel(
				model,
				values,
				priced.standardCost,
				switches,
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
				// Keeper reads an account's pin live through the bridge; a saved model never holds it, so a pin that
				// changes on the gateway changes no registered model.
				route: accounts.map(({ keeperPin: _keeperPin, ...account }) => account),
				...(!decisions && !switches && values.entries.length > 0 && values.service_tiers === null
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
			formatGaps,
			...(snap ? { providersDev: { dataset: snap.dataset_version, generatedAt: snap.generated_at, latest } } : {}),
			values: cfg.VALUES_SOURCE,
			formats: cfg.MODEL_FORMATS,
		},
		fastMode,
	);
}

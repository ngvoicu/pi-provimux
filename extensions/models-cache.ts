/**
 * Atomic 0600 disk cache for mapped gateway models (`provimux-models.json`), stale-model retention,
 * instant repricing against the held `ReadingsCatalog`, and offline warm-start tolerance.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ClaudeMessagesMode,
	claudeMessagesMode,
	keyFingerprint,
	MODEL_FORMATS,
	MODELS_CACHE_FILE_NAME,
	resolveEndpoints,
	VALUES_SOURCE,
	writePrivateFile,
} from "./config.ts";
import type { FastPreference } from "./fast.ts";
import { namedEntriesOf, type SourcesReader } from "./gateway.ts";
import { forecastAccounts } from "./lifetimes.ts";
import { applyFastMode, loadMappedModels, type MappedModels, type PiProviderModel } from "./model-map.ts";
import { pricesAt } from "./model-prices.ts";
import { type ReadingsCatalog, ReadingsClient } from "./readings/index.ts";

export interface ModelsCacheFile extends MappedModels {
	fetchedAt: number;
	/** Which key read this list (`keyFingerprint`): another key's saved list is not used. */
	keyId?: string;
}

export interface ResolvedModelsResult {
	loaded: MappedModels;
	fromCache: boolean;
}

export const DEFAULT_MODEL_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface MergeModelsResult {
	merged: MappedModels;
	retainedStaleModels: PiProviderModel[];
	droppedModelIds: string[];
}

/** Pi is offline and there is no saved model list for this address and key: nothing was asked. */
export class OfflineNoCacheError extends Error {
	constructor(baseUrlInput: string) {
		super(`Pi is offline (--offline or PI_OFFLINE), and there is no saved model list for ${baseUrlInput}`);
		this.name = "OfflineNoCacheError";
	}
}

/** Load the saved model list for `baseUrlInput` (and `apiKey` when supplied); null on mismatch or legacy format. */
export function loadModelsCache(agentDir: string, baseUrlInput: string, apiKey?: string): ModelsCacheFile | null {
	const cachePath = join(agentDir, MODELS_CACHE_FILE_NAME);
	try {
		const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<ModelsCacheFile>;
		const endpoints = resolveEndpoints(baseUrlInput);
		if (
			typeof parsed.fetchedAt !== "number" ||
			parsed.modelsUrl !== endpoints.modelsUrl ||
			parsed.inferenceBaseUrl !== endpoints.inferenceBaseUrl ||
			!Array.isArray(parsed.models) ||
			!Array.isArray(parsed.fastModelIds)
		) {
			return null;
		}
		const cache = parsed as ModelsCacheFile;
		if (apiKey !== undefined && cache.keyId !== keyFingerprint(apiKey)) return null;
		if (cache.values !== VALUES_SOURCE) return null;
		return cache;
	} catch {
		return null;
	}
}

export function saveModelsCache(agentDir: string, loaded: MappedModels, fetchedAt = Date.now(), apiKey?: string): void {
	const cachePath = join(agentDir, MODELS_CACHE_FILE_NAME);
	const keyId = apiKey === undefined ? {} : { keyId: keyFingerprint(apiKey) };
	writePrivateFile(cachePath, `${JSON.stringify({ ...loaded, fetchedAt, ...keyId }, null, 2)}\n`);
}

/**
 * Reprice a saved list at `at` from the held `ReadingsCatalog`; unheld entries keep saved prices (and any missing
 * tier prices saved with them, never inferred from a saved 0).
 */
export function repriceAt<T extends MappedModels>(loaded: T, catalog: ReadingsCatalog, at: string): T {
	const models = loaded.models.map((model) => {
		if (!Array.isArray(model.route) || model.route.length === 0) return model;
		const primary = forecastAccounts(model.route);
		const named = namedEntriesOf(primary);
		const held =
			named.length > 0 && catalog.snapshot !== null && named.every((ref) => catalog.lookup(ref) !== undefined);
		if (!held) return model;
		const priced = pricesAt(catalog, primary, model.api, model.serviceTiers ?? [], at, model.compat);
		const { tierRatesUnknown: _saved, ...rest } = model;
		const partial = priced.tierRatesUnknown ? { tierRatesUnknown: priced.tierRatesUnknown } : {};
		return {
			...rest,
			cost: priced.standardCost,
			...(model.standardCost ? { standardCost: priced.standardCost, tierCosts: priced.tierCosts, ...partial } : {}),
		};
	});
	const repriced = { ...loaded, models } as T;
	return loaded.fastMode === undefined ? repriced : applyFastMode(repriced, loaded.fastMode);
}

/** Merge newly fetched models with the existing disk cache to survive transient upstream pruning. */
export function mergeModelsWithExistingCache(
	existingCache: ModelsCacheFile | null,
	fresh: MappedModels,
	now = Date.now(),
	staleTtlMs = DEFAULT_MODEL_STALE_TTL_MS,
): MergeModelsResult {
	if (!existingCache || !Array.isArray(existingCache.models) || existingCache.models.length === 0) {
		return {
			merged: {
				...fresh,
				models: fresh.models.map((model) => ({ ...model, lastSeenAt: now, stale: false })),
			},
			retainedStaleModels: [],
			droppedModelIds: [],
		};
	}

	const freshModelMap = new Map<string, PiProviderModel>();
	const freshFastSet = new Set(fresh.fastModelIds);

	for (const model of fresh.models) {
		const updated: PiProviderModel = { ...model, lastSeenAt: now, stale: false };
		delete updated.staleSince;
		freshModelMap.set(model.id, updated);
	}

	const retainedStaleModels: PiProviderModel[] = [];
	const droppedModelIds: string[] = [];

	for (const prevModel of existingCache.models) {
		if (freshModelMap.has(prevModel.id)) continue;
		const lastSeen = prevModel.lastSeenAt ?? existingCache.fetchedAt ?? now;
		const staleSince = prevModel.stale !== true ? now : (prevModel.staleSince ?? lastSeen);
		if (now - staleSince < staleTtlMs) {
			retainedStaleModels.push({ ...prevModel, lastSeenAt: lastSeen, staleSince, stale: true });
			if (existingCache.fastModelIds?.includes(prevModel.id) && !freshFastSet.has(prevModel.id)) {
				freshFastSet.add(prevModel.id);
			}
		} else {
			droppedModelIds.push(prevModel.id);
		}
	}

	return {
		merged: {
			...fresh,
			models: [...freshModelMap.values(), ...retainedStaleModels],
			fastModelIds: Array.from(freshFastSet),
		},
		retainedStaleModels,
		droppedModelIds,
	};
}

function savedListMatches(cache: ModelsCacheFile, claudeMessages: ClaudeMessagesMode | undefined): boolean {
	return claudeMessagesMode(cache.claudeMessages) === (claudeMessages ?? "off") && cache.formats === MODEL_FORMATS;
}

function pricedSavedList(
	agentDir: string,
	cache: ModelsCacheFile,
	fastMode: FastPreference | undefined,
	catalog?: ReadingsCatalog,
): ModelsCacheFile {
	const held = catalog ?? new ReadingsClient({ agentDir, offline: () => true }).getCatalog();
	const repriced = repriceAt(cache, held, new Date().toISOString());
	return fastMode === undefined ? repriced : applyFastMode(repriced, fastMode);
}

/** Return the saved list for this address and key, repriced now with no network requests; else null. */
export function resolveSavedModels(
	agentDir: string,
	baseUrlInput: string,
	apiKey: string,
	options: {
		fastMode?: FastPreference;
		claudeMessages?: ClaudeMessagesMode;
		anyMode?: boolean;
		catalog?: ReadingsCatalog;
	} = {},
): ModelsCacheFile | null {
	const saved = loadModelsCache(agentDir, baseUrlInput, apiKey);
	if (!saved || !(options.anyMode || savedListMatches(saved, options.claudeMessages))) return null;
	return pricedSavedList(agentDir, saved, options.fastMode, options.catalog);
}

/** Load mapped models from matching cache, or fetch remotely and persist atomically (0600). */
export async function resolveMappedModels(
	agentDir: string,
	baseUrlInput: string,
	apiKey: string,
	options: {
		forceRefresh?: boolean;
		replaceCache?: boolean;
		fastMode?: FastPreference;
		claudeMessages?: ClaudeMessagesMode;
		signal?: AbortSignal;
		shouldCommit?: () => boolean;
		staleTtlMs?: number;
		readSources?: SourcesReader;
		catalog?: (refs: string[]) => Promise<ReadingsCatalog | { catalog: ReadingsCatalog; latest?: boolean }>;
		readingsClient?: ReadingsClient;
		/** Asks the gateway's readings again however fresh the held ones (`/login`, `/provimux-refresh`). */
		forceReadings?: boolean;
		offline?: boolean;
	} = {},
): Promise<ResolvedModelsResult> {
	const cacheMatches = (cache: ModelsCacheFile) => savedListMatches(cache, options.claudeMessages);
	const priced = (cache: ModelsCacheFile) =>
		pricedSavedList(agentDir, cache, options.fastMode, options.readingsClient?.getCatalog());

	const existingCache = loadModelsCache(agentDir, baseUrlInput, apiKey);
	if (options.offline) {
		if (existingCache) return { loaded: priced(existingCache), fromCache: true };
		throw new OfflineNoCacheError(baseUrlInput);
	}
	if (!options.forceRefresh && existingCache && cacheMatches(existingCache)) {
		return { loaded: priced(existingCache), fromCache: true };
	}

	const fresh = await loadMappedModels(
		baseUrlInput,
		apiKey,
		options.fastMode ?? false,
		agentDir,
		options.signal,
		options.claudeMessages ?? "off",
		{
			readSources: options.readSources,
			catalog: options.catalog,
			readingsClient: options.readingsClient,
			forceReadings: options.forceReadings,
			shouldCommit: options.shouldCommit,
		},
	);
	const { merged } = mergeModelsWithExistingCache(
		options.replaceCache ? null : existingCache,
		fresh,
		Date.now(),
		options.staleTtlMs,
	);
	const listsCredentials = fresh.listsCredentials ?? existingCache?.listsCredentials;
	delete merged.listsCredentials;
	if (listsCredentials !== undefined) merged.listsCredentials = listsCredentials;
	if (!options.signal?.aborted && (options.shouldCommit?.() ?? true)) {
		const { listsCredentials: _known, ...rest } = merged;
		saveModelsCache(agentDir, listsCredentials ? merged : rest, Date.now(), apiKey);
	}
	return { loaded: merged, fromCache: false };
}

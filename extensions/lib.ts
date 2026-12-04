/**
 * Pure helpers for CLIProxyAPI baseUrl normalization, model mapping, and config I/O.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { FastPreference, FastServiceTier } from "./fast.ts";
import type { SourcesReader } from "./gateway-list.ts";
import { type DeclaredLifetimes, declaredLifetimes, forecastRoute, orNone } from "./lifetimes.ts";
import { isPiOffline } from "./offline.ts";
import {
	type DataFile,
	dataCachePath,
	fetchDataset,
	type HeldDataset,
	type HeldInfo,
	heldDatasetOf,
	readHeldDataset,
} from "./providers-dev.ts";
import type { Dataset, Route, Situation } from "./reading.ts";
import {
	gatewayRoute,
	namedEntries,
	OFF_LEVEL,
	PI_LEVELS,
	priceSizes,
	type RegisteredValues,
	registeredValues,
} from "./registered.ts";
import { type Account, fetchListedRows, parseAccounts, sourceLabel } from "./sources.ts";

export { isPiOffline };

// Local shape matching pi ThinkingLevelMap; avoid hard runtime peer imports here.
export type ThinkingLevelMap = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra", string | null>
>;

// Local subset of pi model compat flags: OpenAIResponsesCompat for Codex-format models,
// AnthropicMessagesCompat (copied from pi's catalog) for Claude-format models.
export interface PiProviderModelCompat {
	supportsMidConvoEffort?: boolean;
	[key: string]: unknown;
}

/** pi API id used for Claude models when the Claude Messages format is enabled. */
export const ANTHROPIC_MESSAGES_API = "anthropic-messages";

/**
 * pi API id used for OpenAI models every account of which is an OpenAI API key (`codex`, `apikey`): Pi's own OpenAI
 * Responses adapter, over HTTP to the gateway's `/v1/responses`, one serialisation of the whole conversation each turn.
 */
export const OPENAI_RESPONSES_API = "openai-responses";

/**
 * What a saved model list records of which models get which request format (`MappedModels.formats`): a list saved
 * before API-key OpenAI models went to `openai-responses` is read again (offline, it is still used).
 */
export const MODEL_FORMATS = "openai-responses for API-key OpenAI models";

/**
 * A Claude-format model as registered: pi sends the session's id with each of its turns (`x-session-affinity`), so
 * the proxy binds the conversation by that id and `/provimux-route` can name it. Codex-format models already send
 * theirs (`session-id`). Applied where models are registered, so a model list read from the cache gets it too.
 */
export function withSessionAffinity<T extends { compat?: PiProviderModelCompat }>(model: T): T {
	return { ...model, compat: { ...model.compat, sendSessionAffinityHeaders: true } };
}

export const DEFAULT_PROVIDER_ID = "provimux";
export const DEFAULT_PROVIDER_NAME = "Provimux";
export const DEFAULT_BASE_URL = "http://127.0.0.1:8317";
export const CONFIG_FILE_NAME = "provimux.json";
export const MODELS_CACHE_FILE_NAME = "provimux-models.json";
export const AUTH_FILE_NAME = "auth.json";
export const CLIENT_VERSION = "pi";
export const MODELS_REQUEST_TIMEOUT_MS = 60_000;

/** Keep login credentials effectively permanent; reconfigure via /login. */
export const CREDENTIAL_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/** A price providers.dev does not give: 0 in Pi, which needs a number. */
export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

export interface ProvimuxConfigFile {
	baseUrl?: string;
	apiKey?: string;
	/** The address `apiKey` was saved for (by /login): the key is sent nowhere else. Absent: `baseUrl`'s. */
	apiKeyFor?: string;
	providerId?: string;
	providerName?: string;
	fast?: FastPreference;
	pause?: boolean;
	tps?: boolean;
	answered?: boolean;
	claudeMessages?: boolean | "auto";
}

/**
 * When Claude models use Anthropic's Messages format instead of the Codex Responses format.
 * - "auto" (default) and "on": when the gateway lists the model as Anthropic's, Pi's catalog has its exact id, and
 *   providers.dev gives its output limit (the Messages format always sends max_tokens, which must be a number);
 * - "off": never.
 */
export type ClaudeMessagesMode = "auto" | "on" | "off";

/** Reads a stored Claude Messages mode; anything else is "off". */
export function claudeMessagesMode(value: unknown): ClaudeMessagesMode {
	return value === "on" || value === "auto" ? value : "off";
}

export interface ResolvedIdentity {
	providerId: string;
	providerName: string;
}

export interface ResolvedConnection {
	baseUrlInput: string;
	apiKey: string;
	inferenceBaseUrl: string;
	modelsUrl: string;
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
	default_service_tier?: string | null;
	service_tiers?: Array<CodexServiceTier | string>;
	additional_speed_tiers?: string[];
	visibility?: string;
}

export interface CodexClientModelsResponse {
	models?: CodexClientModel[];
	data?: CodexClientModel[];
}

export interface PiProviderCostTier {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Apply this rate when total input-side usage is above this threshold. */
	inputTokensAbove: number;
}

export interface PiProviderCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tiers?: PiProviderCostTier[];
}

export interface PiProviderModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: Array<"text" | "image">;
	cost: PiProviderCost;
	/** 0: unknown, which is how Pi itself marks a window it does not know (see `UNKNOWN_WINDOW`). */
	contextWindow: number;
	/** 0: unknown (`UNKNOWN_OUTPUT`), with `compat.supportsMaxOutputTokens: false` so Pi sends none (see `toPiModel`). */
	maxTokens: number;
	thinkingLevelMap?: ThinkingLevelMap;
	compat?: PiProviderModelCompat;
	/**
	 * "anthropic-messages" for Claude models sent in Claude's own format, "openai-responses" for OpenAI models served
	 * only by OpenAI API keys (Pi's own adapter); unset = the Codex format.
	 */
	api?: string;
	stale?: boolean;
	lastSeenAt?: number;
	staleSince?: number;
	/**
	 * A model sent with a service tier when Fast or Ultra Fast is on: its price without a tier, and the price providers.dev
	 * publishes for a request that names each tier it offers (`applyFastMode`); null: the tier is offered and no price is
	 * published for it (counted 0, and said: "price unknown").
	 */
	standardCost?: PiProviderCost;
	tierCosts?: Partial<Record<FastServiceTier, PiProviderCost | null>>;
	/** The service tiers a request to the model may name: those of its entry's `service_tier` control that Pi sends. */
	serviceTiers?: FastServiceTier[];
	/** No tier is sent: an account that may answer the model has unknown support for it (`/fast` says so). */
	serviceTiersUnknown?: true;
	/** The effort of a request that names none, as providers.dev publishes it; absent: unknown (Pi's own behaviour). */
	reasoningDefault?: string;
	/** The providers.dev entries the model's values were read from; none: every value is unknown. */
	entries?: string[];
	/** The gateway's accounts for the model, as read: what its price is read for again at another instant (R4). */
	route?: Extract<Route, { kind: "provimux" }>;
	/**
	 * The lifetime, in seconds, of the cache a request of each of Pi's tiers writes: what Pi schedules its refreshes on
	 * (lifetimes.ts). providers.dev's for the cache lifetime the gateway adds on every account it tries first (D2, D3,
	 * S1); absent where it adds none, where unknown (D4), and on the Codex format (D1). After an answer, index.ts
	 * declares its account's.
	 */
	promptCache?: DeclaredLifetimes;
}

/**
 * The window Pi registers for a model whose window is unknown: 0, the value Pi itself reads as "not known"
 * (`getContextUsage` shows no usage, the check before a prompt compacts by no window, and `clampMaxTokensToContext`
 * leaves the output limit as it is). One check of Pi 1.7.0 misses it: after an answer, `_checkCompaction` compacts when
 * `tokens > window - reserve`, which a window of 0 always is. index.ts cancels that compaction for this provider's models
 * of an unknown window (`unknownWindowCompaction`).
 */
export const UNKNOWN_WINDOW = 0;

/**
 * The output limit Pi registers for a model whose output limit is unknown: 0, as Pi marks one itself (its virtual
 * models; `isRecoverableLength` and a virtual route's cap read a limit of 0 or less as none). Pi needs a number there:
 * `pi --list-models` prints every model's limit and fails on a model with none (Pi 1.6.0 and 1.7.0, `formatTokenCount`).
 * Pi would send it, though: `clampMaxTokensToContext` makes 0 at least 1 where the window is 0 too, and the Codex and
 * Responses adapters send `max_output_tokens: 16` for it. So such a model also gets `supportsMaxOutputTokens: false`,
 * Pi's own switch that both adapters read: no output limit is sent. A Claude-format model always sends one
 * (`max_tokens`), so no model of an unknown output limit is sent in that format (`mapCodexModelsToPi`).
 */
export const UNKNOWN_OUTPUT = 0;

/** Whether a tier's price is published for a model sent with it: false where the tier is offered and has no price. */
export function tierPricePublished(model: Pick<PiProviderModel, "tierCosts">, tier: FastServiceTier): boolean {
	return model.tierCosts?.[tier] !== null;
}

/** The service tier a Fast preference sends: Fast is `priority`, Ultra Fast `ultrafast`, off none. */
export function serviceTierOf(preference: FastPreference | undefined): FastServiceTier | undefined {
	if (!preference) return undefined;
	return preference === "ultrafast" ? "ultrafast" : "priority";
}

/**
 * Sets each model's price for the Fast or Ultra Fast mode (each sends its own service tier, priced as providers.dev
 * publishes that tier) or for neither: the one place that does it, for a list just read and for a saved one alike.
 */
export function applyFastMode<T extends MappedModels>(loaded: T, fastMode: FastPreference): T {
	const tier = serviceTierOf(fastMode);
	return {
		...loaded,
		fastMode,
		models: loaded.models.map((model) => {
			if (!model.standardCost) return model;
			// A tier the model's entry does not offer is not sent: the standard price. One offered with no price: 0.
			const sent = tier && model.serviceTiers?.includes(tier) ? tier : undefined;
			const cost = sent ? (model.tierCosts?.[sent] ?? { ...ZERO_COST }) : model.standardCost;
			return { ...model, cost };
		}),
	};
}

export interface MappedModels {
	models: PiProviderModel[];
	fastModelIds: string[];
	inferenceBaseUrl: string;
	modelsUrl: string;
	fastMode?: FastPreference;
	claudeMessages?: ClaudeMessagesMode;
	/**
	 * The gateway listed the credentials that serve its models (Provimux's contract 2, `?include=entries`): it names what
	 * answers. false: its list was read and listed none (a gateway that does not serve contract 2); absent: not known (the lookup failed, or the cache, which records only true).
	 */
	listsCredentials?: boolean;
	/** The gateway named a providers.dev entry for at least one model: false, every model's values are unknown (D3). */
	namesEntries?: boolean;
	/**
	 * Reasoning models whose effort switch or default effort providers.dev does not publish, with which of the two: Pi's
	 * own behaviour there. Shown on request (`/provimux-refresh`), never at start: nothing is wrong where it is unknown.
	 */
	effortGaps?: EffortGap[];
	/** Which providers.dev dataset the values are of, and whether it is the latest published (`held`). */
	providersDev?: HeldInfo;
	/** The first instant at which a price of these models changes (R4): they are priced again then. */
	nextPriceChange?: string;
	/**
	 * Where the models' values come from: providers.dev as published, read by its rules. A saved list without it is not
	 * used.
	 */
	values?: typeof VALUES_SOURCE;
	/** Which models get which request format (`MODEL_FORMATS`): a list without it is read again when online. */
	formats?: typeof MODEL_FORMATS;
}

/** A reasoning model whose mid-conversation effort switch or default effort providers.dev does not publish. */
export interface EffortGap {
	id: string;
	/** providers.dev states no mid-conversation effort switch (effort_updates) for the model's format. */
	switchUnknown: boolean;
	/** providers.dev states no default effort (default_effort) for the model's format. */
	defaultUnknown: boolean;
}

/**
 * What a saved model list records of where its values come from (`MappedModels.values`). Unchanged since 105.0.15, so
 * that 105.0.15 and later versions share the file both ways: the effort switch and the default effort a list saved by
 * 105.0.15 holds (read from an entry's full record, models.dev's default) are not taken from it, but worked out again
 * from providers.dev's answers held whenever a saved list is used (`withPublishedEffort`).
 */
export const VALUES_SOURCE = "providers.dev as published, 3";

export interface ModelsCacheFile extends MappedModels {
	fetchedAt: number;
	/** Which key read this list (`keyFingerprint`): another key's saved list is not used. */
	keyId?: string;
}

/** A short one-way fingerprint of a key, so a saved model list says which key read it without holding the key. */
export function keyFingerprint(apiKey: string): string {
	return createHash("sha256").update(`pi-provimux:${apiKey}`).digest("hex").slice(0, 16);
}

/** Whether two addresses name the same server endpoint (as normalized); an invalid one matches nothing. */
export function sameServer(a: string, b: string): boolean {
	try {
		return resolveEndpoints(a).modelsUrl === resolveEndpoints(b).modelsUrl;
	} catch {
		return false;
	}
}

/**
 * Writes a file only its owner can read (0600), whatever the umask: a temporary file created 0600 next to it, then
 * renamed over it, so no reader ever sees half a file or a wider mode. A directory it creates is 0700.
 */
export function writePrivateFile(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
		chmodSync(temp, 0o600);
		renameSync(temp, path);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// Never created, or already renamed.
		}
		throw error;
	}
}

/** Makes an existing file owner-only (0600) if group or others can read or write it. Nothing if it is missing. */
export function tightenFileMode(path: string): void {
	try {
		if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
	} catch {
		// Missing, or not ours to change: nothing to do here.
	}
}

/** provimux.json and the saved model list, owner-only: run at start, before anything reads them. */
export function tightenSavedFiles(agentDir: string): void {
	tightenFileMode(join(agentDir, CONFIG_FILE_NAME));
	tightenFileMode(join(agentDir, MODELS_CACHE_FILE_NAME));
	tightenFileMode(dataCachePath(agentDir));
}

export interface OAuthRefreshMeta {
	baseUrl: string;
}

export function firstNonEmpty(...values: Array<string | undefined | null>): string | undefined {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) {
			return value.trim();
		}
	}
	return undefined;
}

/**
 * Normalize user-provided base URL into inference + models endpoints.
 *
 * Preferred input: host:port (e.g. http://127.0.0.1:8317)
 * - /backend-api kept as-is for inference
 * - /v1 rewritten to /backend-api for inference
 * - models always at {root}/v1/models?client_version=pi
 */
export function resolveEndpoints(baseUrlInput: string): {
	inferenceBaseUrl: string;
	modelsUrl: string;
	rootOrigin: string;
	/** Base URL for Claude Messages requests (the client appends /v1/messages). */
	messagesBaseUrl: string;
	/** Base URL for OpenAI Responses requests (Pi's OpenAI adapter appends /responses): the gateway's /v1. */
	responsesBaseUrl: string;
	/** Plain OpenAI model list, which carries owned_by. */
	plainModelsUrl: string;
} {
	let raw = baseUrlInput.trim();
	if (!raw) {
		throw new Error("baseUrl is empty");
	}
	if (!/^https?:\/\//i.test(raw)) {
		raw = `http://${raw}`;
	}

	const url = new URL(raw);
	let path = url.pathname.replace(/\/+$/, "");

	if (path === "/v1") {
		path = "/backend-api";
	} else if (path.endsWith("/v1")) {
		path = `${path.slice(0, -"/v1".length)}/backend-api`;
	} else if (path === "" || path === "/") {
		path = "/backend-api";
	} else if (!path.endsWith("/backend-api")) {
		path = `${path}/backend-api`;
	}

	const rootPath = path.replace(/\/backend-api$/, "");
	const inferenceBaseUrl = `${url.origin}${path}/`;
	const modelsPath = `${rootPath}/v1/models`.replace(/\/{2,}/g, "/");
	const modelsUrl = `${url.origin}${modelsPath}?client_version=${encodeURIComponent(CLIENT_VERSION)}`;

	return {
		inferenceBaseUrl,
		modelsUrl,
		rootOrigin: url.origin,
		messagesBaseUrl: `${url.origin}${rootPath}`,
		responsesBaseUrl: `${url.origin}${rootPath}/v1`,
		plainModelsUrl: `${url.origin}${modelsPath}`,
	};
}

export function encodeRefreshMeta(baseUrl: string): string {
	const meta: OAuthRefreshMeta = { baseUrl };
	return JSON.stringify(meta);
}

export function decodeRefreshMeta(refresh: string | undefined): OAuthRefreshMeta | null {
	if (!refresh?.trim()) {
		return null;
	}
	try {
		const parsed = JSON.parse(refresh) as OAuthRefreshMeta;
		if (parsed && typeof parsed.baseUrl === "string" && parsed.baseUrl.trim()) {
			return { baseUrl: parsed.baseUrl.trim() };
		}
	} catch {
		// A refresh value that is not this extension's JSON is ignored.
	}
	return null;
}

export function loadConfigFile(agentDir: string): ProvimuxConfigFile {
	const configPath = join(agentDir, CONFIG_FILE_NAME);
	try {
		const raw = readFileSync(configPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`${CONFIG_FILE_NAME} must contain a JSON object`);
		}
		return parsed as ProvimuxConfigFile;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") {
			throw error;
		}
		return {};
	}
}

export const SETTINGS_FILE_NAME = "settings.json";

export interface ConfiguredDefaultModelSettings {
	defaultProvider?: string;
	defaultModel?: string;
}

export function loadConfiguredDefaultSettings(agentDir: string): ConfiguredDefaultModelSettings {
	const settingsPath = join(agentDir, SETTINGS_FILE_NAME);
	try {
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		return {
			defaultProvider:
				typeof parsed.defaultProvider === "string" && parsed.defaultProvider.trim()
					? parsed.defaultProvider.trim()
					: undefined,
			defaultModel:
				typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
					? parsed.defaultModel.trim()
					: undefined,
		};
	} catch {
		return {};
	}
}

export function isModelReferencedAsDefault(
	configured: ConfiguredDefaultModelSettings | string | undefined,
	modelId: string,
	providerId: string,
): boolean {
	if (!configured) return false;
	const settings: ConfiguredDefaultModelSettings =
		typeof configured === "string" ? { defaultModel: configured } : configured;

	if (!settings.defaultModel) return false;
	const trimmed = settings.defaultModel.trim();
	if (trimmed === `${providerId}/${modelId}` || trimmed === `${providerId}:${modelId}`) {
		return true;
	}
	if (trimmed === modelId) {
		return settings.defaultProvider === undefined || settings.defaultProvider === providerId;
	}
	return false;
}

/** Merge the config update and return the previous values for callers that need to roll back. */
export function saveConfigFile(agentDir: string, config: ProvimuxConfigFile): ProvimuxConfigFile {
	const configPath = join(agentDir, CONFIG_FILE_NAME);
	mkdirSync(dirname(configPath), { recursive: true });

	const existing = loadConfigFile(agentDir);
	const next: ProvimuxConfigFile = {
		...existing,
		...config,
	};
	// It may hold the client key: owner-only, written whole.
	writePrivateFile(configPath, `${JSON.stringify(next, null, 2)}\n`);
	return existing;
}

/**
 * The saved model list for this address. Given the key, a list another key read, or one that does not say, is not used.
 */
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
		// A list that does not say which key read it is never used; nor another key's.
		if (apiKey !== undefined && cache.keyId !== keyFingerprint(apiKey)) {
			return null;
		}
		// Values of another source (the gateway's windows, prices matched by name) are not shown, not even until a refresh.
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

export function loadAuthConnection(agentDir: string, providerId: string): { baseUrl?: string; apiKey?: string } | null {
	const entry = readStoredCredential(providerId, join(agentDir, AUTH_FILE_NAME));
	if (entry?.type === "oauth" && typeof entry.access === "string" && entry.access.trim()) {
		const meta = decodeRefreshMeta(typeof entry.refresh === "string" ? entry.refresh : undefined);
		return {
			apiKey: entry.access.trim(),
			baseUrl: meta?.baseUrl,
		};
	}

	if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key.trim()) {
		return { apiKey: entry.key.trim() };
	}
	return null;
}

export function resolveIdentity(agentDir: string): ResolvedIdentity {
	let file: ProvimuxConfigFile = {};
	try {
		file = loadConfigFile(agentDir);
	} catch {
		file = {};
	}

	return {
		providerId: firstNonEmpty(process.env.PROVIMUX_PROVIDER_ID, file.providerId, DEFAULT_PROVIDER_ID)!,
		providerName: firstNonEmpty(process.env.PROVIMUX_PROVIDER_NAME, file.providerName, DEFAULT_PROVIDER_NAME)!,
	};
}

export function parseBooleanSetting(value: string): boolean | undefined {
	switch (value.trim().toLowerCase()) {
		case "1":
		case "true":
		case "yes":
		case "on":
			return true;
		case "0":
		case "false":
		case "no":
		case "off":
			return false;
		default:
			return undefined;
	}
}

/** Resolve the speed preference from the boolean env override, then config, then false. */
export function resolveFastDefault(agentDir: string): FastPreference {
	const envValue = firstNonEmpty(process.env.PROVIMUX_FAST);
	if (envValue !== undefined) {
		const parsed = parseBooleanSetting(envValue);
		if (parsed === undefined) {
			throw new Error(`PROVIMUX_FAST must be one of: true, false, 1, 0, yes, no, on, off`);
		}
		return parsed;
	}

	const file = loadConfigFile(agentDir);
	if (file.fast === undefined) {
		return false;
	}
	if (typeof file.fast !== "boolean" && file.fast !== "ultrafast") {
		throw new Error(`${CONFIG_FILE_NAME} field "fast" must be a boolean or "ultrafast"`);
	}
	return file.fast;
}

/** Resolve the Claude Messages mode from env, then provimux.json, then "auto". */
export function resolveClaudeMessagesDefault(agentDir: string): ClaudeMessagesMode {
	const envValue = firstNonEmpty(process.env.PROVIMUX_CLAUDE_MESSAGES);
	if (envValue !== undefined) {
		if (envValue.trim().toLowerCase() === "auto") return "auto";
		const parsed = parseBooleanSetting(envValue);
		if (parsed === undefined) {
			throw new Error("PROVIMUX_CLAUDE_MESSAGES must be one of: auto, true, false, 1, 0, yes, no, on, off");
		}
		return parsed ? "on" : "off";
	}
	const file = loadConfigFile(agentDir);
	if (file.claudeMessages === undefined || file.claudeMessages === "auto") {
		return "auto";
	}
	if (typeof file.claudeMessages !== "boolean") {
		throw new Error(`${CONFIG_FILE_NAME} field "claudeMessages" must be true, false or "auto"`);
	}
	return file.claudeMessages ? "on" : "off";
}

/** Resolve whether the TUI elapsed/TPS helper runs, from provimux.json, defaulting to true. */
export function resolveTpsDefault(agentDir: string): boolean {
	const file = loadConfigFile(agentDir);
	if (file.tps === undefined) {
		return true;
	}
	if (typeof file.tps !== "boolean") {
		throw new Error(`${CONFIG_FILE_NAME} field "tps" must be a boolean`);
	}
	return file.tps;
}

/** Resolve whether the footer says which route answered, from provimux.json, defaulting to true. */
export function resolveAnsweredDefault(agentDir: string): boolean {
	const file = loadConfigFile(agentDir);
	if (file.answered === undefined) {
		return true;
	}
	if (typeof file.answered !== "boolean") {
		throw new Error(`${CONFIG_FILE_NAME} field "answered" must be a boolean`);
	}
	return file.answered;
}

/** Resolve the request pause preference from provimux.json, defaulting to false. */
export function resolvePauseDefault(agentDir: string): boolean {
	const file = loadConfigFile(agentDir);
	if (file.pause === undefined) {
		return false;
	}
	if (typeof file.pause !== "boolean") {
		throw new Error(`${CONFIG_FILE_NAME} field "pause" must be a boolean`);
	}
	return file.pause;
}

export interface ConnectionStatus {
	connection: ResolvedConnection | null;
	/** The address in use. */
	baseUrlInput: string;
	/** A saved key exists, but for this other address: it is not sent to the one in use. */
	keyHeldFor?: string;
	/** A saved key with no `apiKeyFor` (written by hand): sent nowhere until /login binds it. */
	unboundKey?: boolean;
	/** The address in use is not one Pi can read (its error). */
	invalidAddress?: string;
}

/**
 * Resolve connection settings. The address: env > provimux.json > auth.json (/login) > the default. The key:
 * PROVIMUX_API_KEY (given for this run, with whatever address it has); else provimux.json's `apiKey`, only when its
 * `apiKeyFor` (written by /login) names the address in use. No address is inferred for a saved key: one without
 * `apiKeyFor` is `unboundKey`, one for another address `keyHeldFor`; neither is sent anywhere.
 */
export function resolveConnectionStatus(agentDir: string, providerId: string): ConnectionStatus {
	let file: ProvimuxConfigFile = {};
	try {
		file = loadConfigFile(agentDir);
	} catch {
		file = {};
	}

	let auth: { baseUrl?: string; apiKey?: string } | null = null;
	try {
		auth = loadAuthConnection(agentDir, providerId);
	} catch {
		auth = null;
	}

	const baseUrlInput = firstNonEmpty(process.env.PROVIMUX_BASE_URL, file.baseUrl, auth?.baseUrl, DEFAULT_BASE_URL)!;
	let endpoints: ReturnType<typeof resolveEndpoints>;
	try {
		endpoints = resolveEndpoints(baseUrlInput);
	} catch (error) {
		return {
			connection: null,
			baseUrlInput,
			invalidAddress: error instanceof Error ? error.message : String(error),
		};
	}

	const savedKey = firstNonEmpty(file.apiKey);
	const boundTo = firstNonEmpty(file.apiKeyFor);
	const apiKey =
		firstNonEmpty(process.env.PROVIMUX_API_KEY) ??
		(savedKey && boundTo && sameServer(boundTo, baseUrlInput) ? savedKey : undefined);
	if (!apiKey) {
		if (savedKey && boundTo) return { connection: null, baseUrlInput, keyHeldFor: boundTo };
		const unbound = savedKey !== undefined || firstNonEmpty(auth?.apiKey) !== undefined;
		return { connection: null, baseUrlInput, ...(unbound ? { unboundKey: true } : {}) };
	}

	return {
		connection: {
			baseUrlInput,
			apiKey,
			inferenceBaseUrl: endpoints.inferenceBaseUrl,
			modelsUrl: endpoints.modelsUrl,
		},
		baseUrlInput,
	};
}

/** The connection to use, or null with no key for the address in use (see `resolveConnectionStatus`). */
export function resolveConnection(agentDir: string, providerId: string): ResolvedConnection | null {
	return resolveConnectionStatus(agentDir, providerId).connection;
}

/** Why there is no connection, in a sentence that ends with what to do. */
export function describeMissingConnection(status: ConnectionStatus, providerName: string, providerId: string): string {
	const login = `/login ${providerName} (or /login ${providerId})`;
	if (status.invalidAddress) {
		return `The ${providerName} address "${status.baseUrlInput}" is not one Pi can use (${status.invalidAddress}). Fix PROVIMUX_BASE_URL or ${CONFIG_FILE_NAME}, or type ${login} and enter the address as host:port.`;
	}
	if (status.unboundKey) {
		return `Your saved key is not bound to a gateway: run /login once to bind it (type ${login}). Until then the saved key is sent nowhere, and no models are loaded.`;
	}
	if (status.keyHeldFor) {
		return `The ${providerName} address is now ${status.baseUrlInput}, and the saved key was given for ${status.keyHeldFor}, so Pi sends it nowhere else. Type ${login} and enter this server's key, or set PROVIMUX_API_KEY.`;
	}
	return `${providerName} has no key set up (no login, no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY). Type ${login} and enter your server's address and key.`;
}

/**
 * Pi's thinking level map for the levels providers.dev lists for a model (its listing's `reasoning.levels`): each of
 * Pi's levels the list has is sent by its own name, `none` is Pi's off, and a level the list lacks is not offered.
 * Undefined where no level is listed.
 */
export function buildThinkingLevelMap(levels: readonly string[]): ThinkingLevelMap | undefined {
	if (levels.length === 0) return undefined;
	const listed = new Set(levels);
	const map: ThinkingLevelMap = { off: listed.has(OFF_LEVEL) ? OFF_LEVEL : null };
	for (const level of PI_LEVELS) map[level] = listed.has(level) ? level : null;
	return map;
}

/**
 * Pi's own map of a Claude-format model (the value Pi sends for each level, from Pi's catalog), offering only the levels
 * providers.dev lists for the model: a level the list lacks is not offered.
 */
function listedLevelsOf(map: ThinkingLevelMap | undefined, levels: readonly string[]): ThinkingLevelMap {
	const listed = new Set(levels);
	// Off as Pi's catalog has it; every level Pi knows set explicitly: Pi offers a level whose key is missing (minimal
	// to high), so a level providers.dev does not list is null, not left out.
	const kept: ThinkingLevelMap = map && Object.hasOwn(map, "off") ? { off: map.off ?? null } : {};
	// Off only where providers.dev lists `none` for the entry: otherwise explicitly unsupported.
	if (!listed.has(OFF_LEVEL)) kept.off = null;
	for (const level of PI_LEVELS) {
		if (!listed.has(level)) kept[level] = null;
		// Listed: Pi's own value for it, where its catalog has one (xhigh and max are offered only with one).
		else if (map?.[level] !== undefined) kept[level] = map[level];
	}
	return kept;
}

/** A copy of Pi's adapter switches without any price: `allowedFallbackModels[].cost` and every other `cost`. */
function withoutPrices(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutPrices);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "cost")
			.map(([key, inner]) => [key, withoutPrices(inner)]),
	);
}

/** Pi's kinds of input for the kinds providers.dev lists; none listed: text only. */
export function inputKindsOf(kinds: readonly string[] | null): Array<"text" | "image"> {
	const input = (kinds ?? []).filter((kind): kind is "text" | "image" => kind === "text" || kind === "image");
	return input.length > 0 ? [...new Set(input)] : ["text"];
}

export function codexModelId(model: CodexClientModel): string {
	return (model.slug ?? model.id ?? "").trim();
}

export function supportsFastServiceTier(model: CodexClientModel): boolean {
	return Array.isArray(model.service_tiers) && model.service_tiers.length > 0;
}

/** Nothing is known of a model: providers.dev's values for a route that names no entry. */
export const UNKNOWN_VALUES: RegisteredValues = {
	entries: [],
	access: null,
	billing: null,
	price_from: null,
	price: { input: null, output: null, cache_read: null, cache_write: null },
	window: null,
	max_output: null,
	reasoning_levels: null,
	input_kinds: null,
	from_listing: [],
	service_tiers: null,
	effort_updates: null,
	default_effort: null,
};

/** The tiers Pi sends (`/fast`, `/ultrafast`) among those a model's entry offers. */
export function sentTiersOf(values: RegisteredValues): FastServiceTier[] {
	return (["priority", "ultrafast"] as const).filter((tier) => values.service_tiers?.includes(tier));
}

/** A price as Pi holds it: providers.dev's, with 0 where it gives none. */
export function piPrice(price: RegisteredValues["price"]): Omit<PiProviderCost, "tiers"> {
	return {
		input: price.input ?? 0,
		output: price.output ?? 0,
		cacheRead: price.cache_read ?? 0,
		cacheWrite: price.cache_write ?? 0,
	};
}

/**
 * The model as registered in Pi: its id, name and request format from the gateway (what it serves and how), every value
 * from providers.dev (`values`, `cost`), 0 where it gives none, and Pi's own adapter switches for a Claude-format model.
 */
export function toPiModel(
	model: CodexClientModel,
	/** providers.dev's values for the model (registered.ts); without them every value is unknown. */
	values: RegisteredValues = UNKNOWN_VALUES,
	/** Its price in Pi's terms (`piCostOf`): without it, the values' base price. */
	cost: PiProviderCost = piPrice(values.price),
	claudeFormat?: ClaudeFormatEntry,
	/** Where the model comes from ("Anthropic sub, fallback api"), added to its name. */
	source?: string,
	/** The lifetimes Pi schedules its refreshes on (`declaredLifetimes`); none: Pi sends no refresh. */
	promptCache?: DeclaredLifetimes,
): PiProviderModel | null {
	const id = codexModelId(model);
	if (!id) {
		return null;
	}
	const baseName = (model.display_name ?? model.name ?? id).trim() || id;
	const name = source ? `${baseName} · ${source}` : baseName;
	if (String(model.visibility ?? "").toLowerCase() === "hide") {
		return null;
	}

	const levels = values.reasoning_levels ?? [];
	const hasReasoning = levels.some((level) => level !== OFF_LEVEL);
	const common = {
		id,
		name,
		input: inputKindsOf(values.input_kinds),
		cost,
		// Unknown: Pi's own "not known" (UNKNOWN_WINDOW).
		contextWindow: values.window ?? UNKNOWN_WINDOW,
		// Unknown: Pi's own 0 (UNKNOWN_OUTPUT), and none sent (`withoutOutputLimit` below).
		maxTokens: values.max_output ?? UNKNOWN_OUTPUT,
		...(hasReasoning && values.default_effort !== null ? { reasoningDefault: values.default_effort } : {}),
		entries: [...values.entries],
	};
	// Only on Pi's own adapters (D1): a Codex-format model declares nothing.
	const declared = claudeFormat && promptCache ? orNone(promptCache) : undefined;
	// providers.dev's effort_updates for the model's format; unknown: Pi's own behaviour (no switch).
	// An unknown output limit: Pi's switch that sends no `max_output_tokens` (UNKNOWN_OUTPUT).
	const effortSwitch = (compat: PiProviderModelCompat | undefined): PiProviderModelCompat | undefined => {
		const { supportsMidConvoEffort: _pi, ...rest } = compat ?? {};
		const withoutOutputLimit = values.max_output === null ? { ...rest, supportsMaxOutputTokens: false } : rest;
		const next =
			hasReasoning && values.effort_updates !== null
				? { ...withoutOutputLimit, supportsMidConvoEffort: values.effort_updates }
				: withoutOutputLimit;
		return Object.keys(next).length > 0 ? next : undefined;
	};

	if (claudeFormat) {
		const thinkingLevelMap = hasReasoning ? listedLevelsOf(claudeFormat.thinkingLevelMap, levels) : undefined;
		const compat = effortSwitch(claudeFormat.compat);
		return {
			...common,
			api: claudeFormat.api ?? ANTHROPIC_MESSAGES_API,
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

/** HTTP 200 from /v1/models with no model list in it (not JSON, or JSON of another shape): a wrong endpoint. */
export class NotAModelListError extends Error {
	constructor(url: string, detail: string) {
		super(
			`${url} answered, but not with a model list (${detail}): is this the address of a Provimux or CLIProxyAPI server?`,
		);
		this.name = "NotAModelListError";
	}
}

export function isUnauthorizedModelsError(error: unknown): boolean {
	return error instanceof ModelsHttpError && error.status === 401;
}

/** A model-list row: an object with a non-empty string `id` (or `slug`, the Codex list's name for it). */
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
		headers: {
			Authorization: `Bearer ${apiKey}`,
			Accept: "application/json",
		},
		signal: requestSignal,
	});

	// Only HTTP 200 with a model list is a model list: any other status means the address or the key failed.
	if (response.status !== 200) {
		const body = await response.text().catch(() => "");
		throw new ModelsHttpError(response.status, response.statusText, body);
	}

	// An empty list is a list; a page that is not JSON, or JSON without a list, is a wrong endpoint.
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
	// A list counts only if every row names its model (an empty list does).
	if (!rows.every(isModelRow)) throw new NotAModelListError(modelsUrl, "a row without a model id");
	return rows;
}

export interface ResolvedModelsResult {
	loaded: MappedModels;
	fromCache: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

// ---------------------------------------------------------------------------
// Claude Messages format (opt-in)
//
// CPA accepts Claude's own format at /v1/messages. Sending Claude models in that
// format lets pi use Anthropic features the Codex format can't express, such as
// the 1-hour cache tier (PI_CACHE_RETENTION=long → cache_control ttl "1h"), which
// CPA passes through untouched. A model uses it when CPA lists it as owned by
// Anthropic, pi's built-in catalog has its exact id (its compat flags and the
// value sent for each thinking level are copied; which levels it has is
// providers.dev's), and providers.dev gives its output limit; anything else
// stays on the Codex format.
// ---------------------------------------------------------------------------

export interface ClaudeFormatEntry {
	/** The pi API the model is sent with: absent, "anthropic-messages"; "openai-responses" for Pi's OpenAI catalog. */
	api?: string;
	compat?: PiProviderModelCompat;
	/** The value Pi sends for each of its levels; which levels a model has is providers.dev's (its listing). */
	thinkingLevelMap?: ThinkingLevelMap;
}

interface BuiltinAnthropicModel {
	id?: string;
	compat?: Record<string, unknown>;
	thinkingLevelMap?: ThinkingLevelMap;
}

/** Pi's adapter switches for its Anthropic models, by exact id. */
export interface ClaudeFormatCatalog {
	exact: Map<string, ClaudeFormatEntry>;
}

export function buildClaudeFormatCatalog(
	models: ReadonlyArray<BuiltinAnthropicModel>,
	/** The pi API of the catalog's models: absent, Claude's Messages format. */
	api?: string,
): ClaudeFormatCatalog {
	const catalog: ClaudeFormatCatalog = { exact: new Map() };
	for (const model of models) {
		const id = model.id?.trim();
		if (!id || catalog.exact.has(id)) continue;
		catalog.exact.set(id, {
			...(api ? { api } : {}),
			// Pi's switches, never its prices (a fallback model's cost is Pi's, not providers.dev's).
			...(model.compat ? { compat: withoutPrices(model.compat) as PiProviderModelCompat } : {}),
			...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
		});
	}
	return catalog;
}

/** Pi's switches for a model with exactly this id; none for any other spelling. */
export function findClaudeFormatEntry(modelId: string, catalog: ClaudeFormatCatalog): ClaudeFormatEntry | undefined {
	return catalog.exact.get(modelId.trim());
}

/** pi's built-in Anthropic models via the pi-ai peer; empty if they cannot be loaded. */
export async function loadBuiltinClaudeFormatCatalog(): Promise<ClaudeFormatCatalog> {
	try {
		const builtins = (await import("@earendil-works/pi-ai/providers/all")) as {
			getBuiltinModels: (provider: string) => BuiltinAnthropicModel[];
		};
		return buildClaudeFormatCatalog(builtins.getBuiltinModels("anthropic") ?? []);
	} catch {
		return buildClaudeFormatCatalog([]);
	}
}

// ---------------------------------------------------------------------------
// OpenAI Responses format (API-key OpenAI models)
//
// An OpenAI model every account of which is an OpenAI API key is sent with Pi's own `openai-responses` adapter to the
// gateway's /v1/responses, as Pi sends it to OpenAI directly: the whole conversation in one serialisation every turn
// (the Codex format's WebSocket sends only new items, and re-sends everything in another serialisation after a
// reconnect, which OpenAI's cache does not match), and a route pi-cache-keeper keeps warm. A ChatGPT login, a model
// with any other account, and a model Pi's OpenAI catalog lacks by its exact id stay on the Codex format.
// ---------------------------------------------------------------------------

/** Whether every account that serves a model is an OpenAI API key (`codex`, `apikey`); none listed: no. */
export function servedByOpenAIKeysOnly(accounts: readonly Account[] | undefined): boolean {
	return (
		(accounts?.length ?? 0) > 0 &&
		accounts!.every((account) => account.provider === "codex" && account.kind === "apikey")
	);
}

/** Pi's switches for a model served only by OpenAI API keys whose exact id Pi's OpenAI catalog has; else none. */
export function openaiFormatFor(
	modelId: string,
	accounts: readonly Account[] | undefined,
	catalog: ClaudeFormatCatalog,
): ClaudeFormatEntry | undefined {
	if (!servedByOpenAIKeysOnly(accounts)) return undefined;
	const entry = findClaudeFormatEntry(modelId, catalog);
	return entry ? { ...entry, api: OPENAI_RESPONSES_API } : undefined;
}

/** pi's built-in OpenAI models via the pi-ai peer, as `openai-responses` entries; empty if they cannot be loaded. */
export async function loadBuiltinOpenAIFormatCatalog(): Promise<ClaudeFormatCatalog> {
	try {
		const builtins = (await import("@earendil-works/pi-ai/providers/all")) as {
			getBuiltinModels: (provider: string) => Array<BuiltinAnthropicModel & { api?: string }>;
		};
		const models = (builtins.getBuiltinModels("openai") ?? []).filter((model) => model.api === OPENAI_RESPONSES_API);
		return buildClaudeFormatCatalog(models, OPENAI_RESPONSES_API);
	} catch {
		return buildClaudeFormatCatalog([], OPENAI_RESPONSES_API);
	}
}

export interface ModelSources {
	/** Model id → owned_by. */
	owners: Map<string, string>;
	/** Model id → the accounts that serve it, in the order the gateway tries them; absent when it does not list them. */
	accounts: Map<string, Account[]>;
	/** The list was read (HTTP 200 with a list): only then does it say whether CPA lists credentials. */
	read?: boolean;
	/** An account row carries `answered`: a Provimux that names each answer's entry. */
	answers?: boolean;
}

/**
 * The gateway's plain OpenAI model list with the accounts that serve each model (`?include=entries`, Provimux's contract
 * 2): for each, the entries its answers named. A gateway that does not serve contract 2 (an older Provimux, a plain
 * CLIProxyAPI): owners only, no account and no entry. Empty on any failure.
 */
export async function fetchModelSources(
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs = MODELS_REQUEST_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<ModelSources> {
	const sources: ModelSources = { owners: new Map(), accounts: new Map() };
	try {
		const listed = await fetchListedRows(plainModelsUrl, apiKey, timeoutMs, signal);
		if (!listed.read) return sources;
		for (const item of listed.rows) {
			const record = asRecord(item);
			const id = typeof record?.id === "string" ? record.id.trim() : "";
			if (!id) continue;
			const ownedBy = typeof record?.owned_by === "string" ? record.owned_by.trim().toLowerCase() : "";
			if (ownedBy) sources.owners.set(id, ownedBy);
			const accounts = parseAccounts(record?.accounts);
			if (accounts.length > 0) sources.accounts.set(id, accounts);
			// A row that says what its answers were (`answered`): from a Provimux that names answers' entries.
			if (Array.isArray(record?.accounts) && record.accounts.some((row) => Array.isArray(asRecord(row)?.answered)))
				sources.answers = true;
		}
		sources.read = true;
	} catch {
		// Without the list every model stays on the Codex format, names no entry, and no name says where it comes from.
	}
	return sources;
}

/** Pi's switches for a model the gateway lists as Anthropic's and Pi's catalog has by its exact id; else none. */
export function claudeFormatFor(
	modelId: string,
	owners: Map<string, string>,
	catalog: ClaudeFormatCatalog,
): ClaudeFormatEntry | undefined {
	if (owners.get(modelId) !== "anthropic") return undefined;
	return findClaudeFormatEntry(modelId, catalog);
}

/**
 * The cache lifetime Pi's request carries, as a value of providers.dev's `cache.retention` control: Pi asks a
 * Claude-format model for the 1-hour cache with PI_CACHE_RETENTION=long (`cache_control.ttl` "1h"), and asks for none
 * otherwise. Its Codex-format requests carry none.
 */
export function requestLifetime(api: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
	return api === ANTHROPIC_MESSAGES_API && env.PI_CACHE_RETENTION === "long" ? "1h" : null;
}

/**
 * A route's price in Pi's terms for a request like `situation`: providers.dev's price below every size it publishes,
 * and a tier at each size where it changes (Pi's cost: the rates of the largest size a request is above).
 */
export function piCostOf(data: Dataset, route: Route, situation: Situation): PiProviderCost {
	const values = registeredValues(data, route, situation);
	const base = piPrice(values.price);
	const tiers: PiProviderCostTier[] = [];
	let below: Omit<PiProviderCost, "tiers"> = base;
	for (const size of priceSizes(data, values.entries)) {
		const price = piPrice(registeredValues(data, route, { ...situation, input_tokens: size + 1 }).price);
		if (JSON.stringify(price) === JSON.stringify(below)) continue;
		tiers.push({ ...price, inputTokensAbove: size });
		below = price;
	}
	return tiers.length > 0 ? { ...base, tiers } : base;
}

/**
 * The gateway's models, each with providers.dev's values for the entries the gateway names for it (registered.ts).
 * The gateway says which models it serves, their ids, names and request formats, and which entries answered; every
 * value comes from providers.dev, read by its rules, and is 0 in Pi where providers.dev gives none.
 */
export async function loadMappedModels(
	baseUrlInput: string,
	apiKey: string,
	fastMode: FastPreference = false,
	agentDir?: string,
	signal?: AbortSignal,
	claudeMode: ClaudeMessagesMode = "off",
	/** How the list is read (a shared reader); providers.dev's answers where the caller holds them. */
	list: {
		readSources?: SourcesReader;
		dataset?: (refs: string[]) => Promise<Dataset>;
		timeoutMs?: number;
		/** Pi's OpenAI catalog (`loadBuiltinOpenAIFormatCatalog`): given, for a test. */
		openaiCatalog?: ClaudeFormatCatalog;
	} = {},
): Promise<MappedModels> {
	const claudeWanted = claudeMode !== "off";
	const timeoutMs = list.timeoutMs ?? MODELS_REQUEST_TIMEOUT_MS;
	const endpoints = resolveEndpoints(baseUrlInput);
	// One request serves both: the owners decide the Claude format, the accounts name the entries and the route's words.
	const [remoteModels, sources, claudeCatalog, openaiCatalog] = await Promise.all([
		fetchCodexModels(endpoints.modelsUrl, apiKey, timeoutMs, signal),
		(list.readSources ?? fetchModelSources)(endpoints.plainModelsUrl, apiKey, timeoutMs, signal),
		claudeWanted ? loadBuiltinClaudeFormatCatalog() : Promise.resolve(undefined),
		list.openaiCatalog ?? loadBuiltinOpenAIFormatCatalog(),
	]);
	const routes = new Map(
		remoteModels.map((model) => {
			const id = codexModelId(model);
			return [id, gatewayRoute(id, sources.accounts.get(id) ?? [])] as const;
		}),
	);
	const refs = [...new Set([...routes.values()].flatMap(namedEntries))];
	const data =
		refs.length === 0
			? { meta: null, summaries: [], listings: [], pi_providers: [] }
			: await (list.dataset ?? ((named: string[]) => fetchDataset(agentDir, named, signal)))(refs);
	const at = new Date().toISOString();
	/** Reasoning models whose effort switch or default effort providers.dev does not publish: Pi's own behaviour. */
	const effortGaps: EffortGap[] = [];
	const models = remoteModels
		.map((model) => {
			const id = codexModelId(model);
			const route = routes.get(id) ?? gatewayRoute(id, []);
			const plain = (api: string | undefined, service_tier: string | null): Situation => ({
				input_tokens: 0,
				lifetime: requestLifetime(api),
				service_tier,
				at,
			});
			const responses = registeredValues(data, route, plain(undefined, null), "responses");
			// The Messages format always sends an output limit: only for a model providers.dev gives one for.
			const messagesFormat =
				claudeWanted && claudeCatalog && responses.max_output !== null
					? claudeFormatFor(id, sources.owners, claudeCatalog)
					: undefined;
			// Served only by OpenAI API keys, and in Pi's OpenAI catalog: Pi's own adapter, as Pi sends it to OpenAI.
			const claudeFormat = messagesFormat ?? openaiFormatFor(id, sources.accounts.get(id), openaiCatalog);
			const api = claudeFormat ? (claudeFormat.api ?? ANTHROPIC_MESSAGES_API) : undefined;
			const values = messagesFormat ? registeredValues(data, route, plain(api, null), "messages") : responses;
			// A tier only where one is sent (Claude-format models go to /v1/messages without one, and Pi's own OpenAI
			// adapter is not given one), and only one the entry's service_tier control offers.
			const serviceTiers = claudeFormat ? [] : sentTiersOf(values);
			const priced = pricesAt(data, route, api, serviceTiers, at);
			const source = sourceLabel(sources.accounts.get(id) ?? []);
			// What Pi schedules its refreshes on, before any answer: the accounts the gateway tries first (D3).
			const promptCache = claudeFormat
				? declaredLifetimes(
						data,
						forecastRoute(id, sources.accounts.get(id)),
						{ api, compat: claudeFormat.compat },
						at,
					)
				: undefined;
			const mapped = toPiModel(model, values, priced.standardCost, claudeFormat, source, promptCache);
			if (!mapped) return null;
			if (mapped.reasoning && (values.effort_updates === null || values.default_effort === null))
				effortGaps.push({
					id: mapped.id,
					switchUnknown: values.effort_updates === null,
					defaultUnknown: values.default_effort === null,
				});
			// The route is kept with the model: a saved list is priced again at the instant it is used (R4).
			const kept: PiProviderModel = {
				...mapped,
				route,
				...(!claudeFormat && values.entries.length > 0 && values.service_tiers === null
					? { serviceTiersUnknown: true as const }
					: {}),
			};
			if (serviceTiers.length === 0) return kept;
			return { ...kept, standardCost: priced.standardCost, tierCosts: priced.tierCosts, serviceTiers };
		})
		.filter((model): model is PiProviderModel => model !== null);
	// The models a Fast or Ultra Fast tier may be sent with: those whose entry offers one.
	const fastModelIds = models.filter((model) => (model.serviceTiers?.length ?? 0) > 0).map((model) => model.id);

	// Empty catalog is valid: credentials passed (HTTP 200), just no usable models yet.
	const mappedModels: MappedModels = {
		models,
		fastModelIds,
		inferenceBaseUrl: endpoints.inferenceBaseUrl,
		modelsUrl: endpoints.modelsUrl,
		fastMode,
		...(claudeWanted ? { claudeMessages: claudeMode } : {}),
		// Said only by a list that was read: a failed lookup says nothing either way.
		...(sources.read ? { listsCredentials: sources.accounts.size > 0 } : {}),
		namesEntries: refs.length > 0,
		effortGaps,
		...("held" in data ? { providersDev: (data as HeldDataset).held } : {}),
		...nextChangeOf(data, refs, at),
		values: VALUES_SOURCE,
		formats: MODEL_FORMATS,
	};
	return applyFastMode(mappedModels, fastMode);
}

/**
 * A route's price at an instant (R4): without a tier, and for each tier sent, the price providers.dev publishes for a
 * request that names it; a tier offered with no published price: null ("price unknown").
 */
export function pricesAt(
	data: Dataset,
	route: Route,
	api: string | undefined,
	serviceTiers: readonly FastServiceTier[],
	at: string,
): { standardCost: PiProviderCost; tierCosts: Partial<Record<FastServiceTier, PiProviderCost | null>> } {
	const plain = (service_tier: string | null): Situation => ({
		input_tokens: 0,
		lifetime: requestLifetime(api),
		service_tier,
		at,
	});
	const tierCosts: Partial<Record<FastServiceTier, PiProviderCost | null>> = {};
	for (const tier of serviceTiers) {
		const priced = registeredValues(data, route, plain(tier)).price;
		const published = [priced.input, priced.output, priced.cache_read, priced.cache_write].some((v) => v !== null);
		tierCosts[tier] = published ? piCostOf(data, route, plain(tier)) : null;
	}
	return { standardCost: piCostOf(data, route, plain(null)), tierCosts };
}

/**
 * The first instant after `at` at which a price of these entries changes (R4): the base price's, a tier's, or the end
 * of an introductory price (its `list_from`).
 */
export function nextChangeOf(data: Dataset, refs: readonly string[], at: string): { nextPriceChange?: string } {
	const wanted = new Set(refs);
	const now = Date.parse(at);
	let next: string | undefined;
	const consider = (change: unknown) => {
		const when = typeof change === "object" && change !== null ? (change as { at?: unknown }).at : undefined;
		if (typeof when !== "string" || !(Date.parse(when) > now)) return;
		if (next === undefined || Date.parse(when) < Date.parse(next)) next = when;
	};
	for (const summary of data.summaries as Array<Record<string, any>>) {
		if (!wanted.has(summary?.ref)) continue;
		const pap = summary.price_at_publication;
		consider(pap?.next_change);
		for (const tier of pap?.service_tiers ?? []) consider(tier?.next_change);
		// An introductory price ends at list_from: the list price applies from then (R4).
		const listFrom = summary.pricing?.introductory?.list_from;
		if (typeof listFrom === "string") consider({ at: `${listFrom}T00:00:00Z` });
	}
	return next ? { nextPriceChange: next } : {};
}

/**
 * The effort switch and the default effort of a model, worked out from providers.dev's answers held (the summary's
 * `effort`, for the format the model is sent in), never taken from the model as saved: a list saved by 105.0.15 holds
 * the full record's default (models.dev's). For a model with levels, `reasoningDefault` and
 * `compat.supportsMidConvoEffort` are set where providers.dev states them and removed where it does not; a model
 * without levels carries neither. Nothing else of the model changes.
 */
function withPublishedEffortOf(
	model: PiProviderModel,
	data: Dataset,
	at: string,
): { model: PiProviderModel; gap?: EffortGap } {
	const { reasoningDefault: _saved, ...rest } = model;
	const { supportsMidConvoEffort: _switch, ...compat } = model.compat ?? {};
	const format = model.api === ANTHROPIC_MESSAGES_API ? "messages" : "responses";
	const values = model.route
		? registeredValues(data, model.route, { input_tokens: 0, lifetime: null, service_tier: null, at }, format)
		: UNKNOWN_VALUES;
	const reasoning = model.reasoning === true;
	const nextCompat = {
		...compat,
		...(reasoning && values.effort_updates !== null ? { supportsMidConvoEffort: values.effort_updates } : {}),
	};
	const { compat: _compat, ...withoutCompat } = rest;
	const next: PiProviderModel = {
		...withoutCompat,
		...(reasoning && values.default_effort !== null ? { reasoningDefault: values.default_effort } : {}),
		...(Object.keys(nextCompat).length > 0 ? { compat: nextCompat } : {}),
	};
	const gap =
		reasoning && (values.effort_updates === null || values.default_effort === null)
			? {
					id: model.id,
					switchUnknown: values.effort_updates === null,
					defaultUnknown: values.default_effort === null,
				}
			: undefined;
	return gap ? { model: next, gap } : { model: next };
}

/**
 * A saved list's effort switch and default effort, worked out again from providers.dev's answers held
 * (`withPublishedEffortOf`), with the models whose either is unknown (`effortGaps`). `only` limits it to some models
 * (the stale ones a fresh list keeps); then the list's `effortGaps` are left as they are.
 */
export function withPublishedEffort<T extends MappedModels>(
	loaded: T,
	data: Dataset,
	at: string,
	only?: (model: PiProviderModel) => boolean,
): T {
	const gaps: EffortGap[] = [];
	const models = loaded.models.map((model) => {
		if (only && !only(model)) return model;
		const { model: next, gap } = withPublishedEffortOf(model, data, at);
		if (gap) gaps.push(gap);
		return next;
	});
	if (only) return { ...loaded, models };
	// What 105.0.15 saved for its start notice is not read.
	const { effortUnknown: _old, ...rest } = loaded as T & { effortUnknown?: unknown };
	return { ...(rest as T), models, effortGaps: gaps };
}

/**
 * A list priced again at an instant from providers.dev's answers held: each model whose route is kept, at the price in
 * effect then (R4), the next change instant with it. A model whose entries the answers do not hold keeps its price.
 */
export function repriceAt<T extends MappedModels>(loaded: T, data: Dataset, at: string): T {
	const refs = new Set<string>();
	const models = loaded.models.map((model) => {
		if (!model.route) return model;
		const named = namedEntries(model.route);
		for (const ref of named) refs.add(ref);
		const held =
			named.length > 0 && named.every((ref) => data.summaries.some((one) => (one as { ref?: unknown }).ref === ref));
		if (!held) return model;
		const priced = pricesAt(data, model.route, model.api, model.serviceTiers ?? [], at);
		return {
			...model,
			cost: priced.standardCost,
			...(model.standardCost ? { standardCost: priced.standardCost, tierCosts: priced.tierCosts } : {}),
		};
	});
	const { nextPriceChange: _before, ...rest } = loaded;
	const repriced = { ...rest, models, ...nextChangeOf(data, [...refs], at) } as T;
	return loaded.fastMode === undefined ? repriced : applyFastMode(repriced, loaded.fastMode);
}

export const DEFAULT_MODEL_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface MergeModelsResult {
	merged: MappedModels;
	retainedStaleModels: PiProviderModel[];
	droppedModelIds: string[];
}

/**
 * Merge newly fetched models with the existing disk cache to prevent transient
 * upstream pruning (such as HTTP 503 / 429 capacity blips) from wiping out valid models.
 */
export function mergeModelsWithExistingCache(
	existingCache: ModelsCacheFile | null,
	fresh: MappedModels,
	now = Date.now(),
	staleTtlMs = DEFAULT_MODEL_STALE_TTL_MS,
): MergeModelsResult {
	if (!existingCache || !Array.isArray(existingCache.models) || existingCache.models.length === 0) {
		const modelsWithTimestamp = fresh.models.map((model) => ({
			...model,
			lastSeenAt: now,
			stale: false,
		}));
		return {
			merged: {
				...fresh,
				models: modelsWithTimestamp,
			},
			retainedStaleModels: [],
			droppedModelIds: [],
		};
	}

	const freshModelMap = new Map<string, PiProviderModel>();
	const freshFastSet = new Set(fresh.fastModelIds);

	for (const model of fresh.models) {
		const updated: PiProviderModel = {
			...model,
			lastSeenAt: now,
			stale: false,
		};
		delete updated.staleSince;
		freshModelMap.set(model.id, updated);
	}

	const retainedStaleModels: PiProviderModel[] = [];
	const droppedModelIds: string[] = [];

	for (const prevModel of existingCache.models) {
		if (freshModelMap.has(prevModel.id)) {
			continue;
		}
		const lastSeen = prevModel.lastSeenAt ?? existingCache.fetchedAt ?? now;
		const isFirstMissing = prevModel.stale !== true;
		const staleSince = isFirstMissing ? now : (prevModel.staleSince ?? lastSeen);

		// Retain models from the moment they first go missing until they have been
		// missing across the full stale retention window.
		if (now - staleSince < staleTtlMs) {
			const retained: PiProviderModel = {
				...prevModel,
				lastSeenAt: lastSeen,
				staleSince,
				stale: true,
			};
			retainedStaleModels.push(retained);
			if (existingCache.fastModelIds?.includes(prevModel.id) && !freshFastSet.has(prevModel.id)) {
				freshFastSet.add(prevModel.id);
			}
		} else {
			droppedModelIds.push(prevModel.id);
		}
	}

	const mergedModels = [...freshModelMap.values(), ...retainedStaleModels];

	return {
		merged: {
			...fresh,
			models: mergedModels,
			fastModelIds: Array.from(freshFastSet),
		},
		retainedStaleModels,
		droppedModelIds,
	};
}

/** Pi is offline and there is no saved model list for this address and key: nothing was asked. */
export class OfflineNoCacheError extends Error {
	constructor(baseUrlInput: string) {
		super(`Pi is offline (--offline or PI_OFFLINE), and there is no saved model list for ${baseUrlInput}`);
		this.name = "OfflineNoCacheError";
	}
}

/** A saved list holds each model's price with and without each service tier: any Fast mode reads it. */
function savedListMatches(cache: ModelsCacheFile, claudeMessages: ClaudeMessagesMode | undefined): boolean {
	return claudeMessagesMode(cache.claudeMessages) === (claudeMessages ?? "off") && cache.formats === MODEL_FORMATS;
}

/** A saved list is priced at the instant it is used, from providers.dev's answers held (R4), for the mode in use. */
function pricedSavedList(
	agentDir: string,
	cache: ModelsCacheFile,
	fastMode: FastPreference | undefined,
	snapshot?: DataFile,
): ModelsCacheFile {
	const routed = cache.models.flatMap((model) => (model.route ? namedEntries(model.route) : []));
	const now = new Date().toISOString();
	const held = snapshot ? heldDatasetOf(snapshot, routed) : readHeldDataset(agentDir, routed);
	// The effort is never the saved one (a list of 105.0.15 holds models.dev's default): from the answers held.
	const repriced = withPublishedEffort(routed.length > 0 ? repriceAt(cache, held, now) : cache, held, now);
	return fastMode === undefined ? repriced : applyFastMode(repriced, fastMode);
}

/**
 * The saved list for this address and key, priced now for the mode in use, with no request; null where none is saved,
 * or (unless `anyMode`, as offline) the one saved is of another Claude Messages mode or another set of formats.
 */
export function resolveSavedModels(
	agentDir: string,
	baseUrlInput: string,
	apiKey: string,
	options: {
		fastMode?: FastPreference;
		claudeMessages?: ClaudeMessagesMode;
		anyMode?: boolean;
		snapshot?: DataFile;
	} = {},
): ModelsCacheFile | null {
	const saved = loadModelsCache(agentDir, baseUrlInput, apiKey);
	if (!saved || !(options.anyMode || savedListMatches(saved, options.claudeMessages))) return null;
	return pricedSavedList(agentDir, saved, options.fastMode, options.snapshot);
}

/**
 * Load mapped models from the matching cache, or fetch remotely and update the cache. Only a list saved for this
 * address and key is read. A forced refresh bypasses the cache read but still retains models missing from the fresh
 * catalog. replaceCache writes the fetched catalog as-is (no merge with the saved list). offline: the saved list
 * (whatever its modes) and nothing sent; with none, OfflineNoCacheError.
 */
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
		/** How the list is read: a reader shared with the rest of the extension. */
		readSources?: SourcesReader;
		dataset?: (refs: string[]) => Promise<Dataset>;
		/** Pi is offline: the saved list only, nothing sent. */
		offline?: boolean;
	} = {},
): Promise<ResolvedModelsResult> {
	const cacheMatches = (cache: ModelsCacheFile) => savedListMatches(cache, options.claudeMessages);
	const priced = (cache: ModelsCacheFile) => pricedSavedList(agentDir, cache, options.fastMode);

	const existingCache = loadModelsCache(agentDir, baseUrlInput, apiKey);
	if (options.offline) {
		// The saved list, priced for the mode in use as a list just read is.
		if (existingCache) return { loaded: priced(existingCache), fromCache: true };
		throw new OfflineNoCacheError(baseUrlInput);
	}
	if (!options.forceRefresh) {
		if (existingCache && cacheMatches(existingCache)) {
			return { loaded: priced(existingCache), fromCache: true };
		}
	}

	const fresh = await loadMappedModels(
		baseUrlInput,
		apiKey,
		options.fastMode ?? false,
		agentDir,
		options.signal,
		options.claudeMessages ?? "off",
		{ readSources: options.readSources, dataset: options.dataset },
	);
	const { merged: kept } = mergeModelsWithExistingCache(
		options.replaceCache ? null : existingCache,
		fresh,
		Date.now(),
		options.staleTtlMs,
	);
	// A model kept from the saved list while the server does not list it: its effort from the answers held, as any
	// saved list's (a list of 105.0.15 holds models.dev's default); the fresh models' are already providers.dev's.
	const stale = kept.models.filter((model) => model.stale);
	const merged =
		stale.length > 0
			? withPublishedEffort(
					kept,
					readHeldDataset(
						agentDir,
						stale.flatMap((model) => (model.route ? namedEntries(model.route) : [])),
					),
					new Date().toISOString(),
					(model) => model.stale === true,
				)
			: kept;
	// Only a credential lookup that answered changes what is known; a failed one keeps what the cache knew.
	const listsCredentials = fresh.listsCredentials ?? existingCache?.listsCredentials;
	delete merged.listsCredentials;
	if (listsCredentials !== undefined) merged.listsCredentials = listsCredentials;
	if (!options.signal?.aborted && (options.shouldCommit?.() ?? true)) {
		// On disk only a list that names credentials is recorded; none listed reads as not known, as before.
		const { listsCredentials: _known, ...rest } = merged;
		saveModelsCache(agentDir, listsCredentials ? merged : rest, Date.now(), apiKey);
	}
	return { loaded: merged, fromCache: false };
}

/**
 * Where a model's requests go, by its format: Claude's Messages format to the gateway's root (the client appends
 * /v1/messages), Pi's OpenAI Responses adapter to its /v1, the Codex format to its /backend-api.
 */
export function baseUrlFor(api: string | undefined, endpoints: ReturnType<typeof resolveEndpoints>): string {
	if (api === ANTHROPIC_MESSAGES_API) return endpoints.messagesBaseUrl;
	if (api === OPENAI_RESPONSES_API) return endpoints.responsesBaseUrl;
	return endpoints.inferenceBaseUrl;
}

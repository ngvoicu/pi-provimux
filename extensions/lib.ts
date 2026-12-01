/**
 * Pure helpers for CLIProxyAPI baseUrl normalization, model mapping, and config I/O.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { FastPreference } from "./fast.ts";
import { firstAccountEntries, type GatewayFigures, parseFigures, type SourcesReader } from "./figures.ts";
import { isPiOffline } from "./offline.ts";
import {
	dearest,
	fetchPriceCatalog,
	figuresCost,
	matchModelPrice,
	normalizeModelKey,
	type PriceCatalog,
	recordCost,
	stripModelNamespace,
} from "./prices.ts";
import { type Account, parseAccounts, sourceLabel } from "./sources.ts";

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

export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
export const DEFAULT_MAX_TOKENS = 16384;
export const DEFAULT_CONTEXT_WINDOW = 128000;

const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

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
 * - "auto" (default): when CLIProxyAPI lists the model as Anthropic's, pi's catalog knows it, and CLIProxyAPI
 *   reports its output limit (the Messages format always sends max_tokens, so without a reported limit replies
 *   would be capped at pi's 16,384 default);
 * - "on": whenever CLIProxyAPI lists the model as Anthropic's and pi's catalog knows it;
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
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: ThinkingLevelMap;
	compat?: PiProviderModelCompat;
	/** Set to "anthropic-messages" for Claude models sent in Claude's own format; unset = the Codex format. */
	api?: string;
	stale?: boolean;
	lastSeenAt?: number;
	staleSince?: number;
	/** A model sent with a service tier when Fast or Ultra Fast is on: its price without and with it (`applyFastMode`). */
	standardCost?: PiProviderCost;
	fastCost?: PiProviderCost;
}

/**
 * Sets each model's price for the Fast or Ultra Fast mode (both send a service tier priced by providers.dev's
 * `priority` rules) or for neither: the one place that does it, for a list just read and for a saved one alike.
 */
export function applyFastMode<T extends MappedModels>(loaded: T, fastMode: boolean): T {
	return {
		...loaded,
		fastMode,
		models: loaded.models.map((model) =>
			model.standardCost ? { ...model, cost: (fastMode && model.fastCost) || model.standardCost } : model,
		),
	};
}

export interface MappedModels {
	models: PiProviderModel[];
	fastModelIds: string[];
	inferenceBaseUrl: string;
	modelsUrl: string;
	fastMode?: boolean;
	claudeMessages?: ClaudeMessagesMode;
	/**
	 * The proxy listed the credentials that serve its models (`?include=accounts`): it names what answers. false: its
	 * list was read and listed none; absent: not known (the lookup failed, or the cache, which records only true).
	 */
	listsCredentials?: boolean;
	/** The proxy's list gave prices and cache lifetimes per providers.dev entry (`figures`): asked for at once next time. */
	listsFigures?: boolean;
	/**
	 * Where the models' prices come from: "providers.dev". A cache without it (105.0.10 or older) holds models.dev's
	 * prices, which are not used: its models are read with no price until providers.dev's prices load.
	 */
	prices?: typeof PRICES_SOURCE;
}

/** The price source a model cache records (`MappedModels.prices`). */
export const PRICES_SOURCE = "providers.dev";

export interface ModelsCacheFile extends MappedModels {
	fetchedAt: number;
	/** Which key read this list (`keyFingerprint`): another key's saved list is not used. Absent in 105.0.11 or older. */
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
 * The saved model list for this address. Given the key, a list another key read is not used (a list from 105.0.11 or
 * older, which does not say, still is).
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
		// A list that does not say which key read it (105.0.11 or older) is never used; nor another key's.
		if (apiKey !== undefined && cache.keyId !== keyFingerprint(apiKey)) {
			return null;
		}
		// Prices of another source (models.dev, before providers.dev's) are not shown, not even until the refresh.
		if (cache.prices !== PRICES_SOURCE) {
			return {
				...cache,
				prices: PRICES_SOURCE,
				models: cache.models.map((model) => ({ ...model, cost: { ...ZERO_COST } })),
			};
		}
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
	/** A saved key with no `apiKeyFor` (saved by 105.0.11 or older, or by hand): sent nowhere until /login binds it. */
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
		return `pi-provimux 105.0.12: run /login once to bind your key to its gateway (type ${login}). Until then the saved key is sent nowhere, and no models are loaded.`;
	}
	if (status.keyHeldFor) {
		return `The ${providerName} address is now ${status.baseUrlInput}, and the saved key was given for ${status.keyHeldFor}, so Pi sends it nowhere else. Type ${login} and enter this server's key, or set PROVIMUX_API_KEY.`;
	}
	return `${providerName} has no key set up (no login, no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY). Type ${login} and enter your server's address and key.`;
}

export function extractReasoningEfforts(model: CodexClientModel): string[] {
	const raw = model.supported_reasoning_levels ?? [];
	const efforts: string[] = [];
	for (const entry of raw) {
		const effort = typeof entry === "string" ? entry : typeof entry?.effort === "string" ? entry.effort : "";
		const normalized = effort.trim().toLowerCase();
		if (!normalized) continue;
		if (!efforts.includes(normalized)) {
			efforts.push(normalized);
		}
	}
	return efforts;
}

export function buildThinkingLevelMap(efforts: string[]): ThinkingLevelMap | undefined {
	if (efforts.length === 0) {
		return undefined;
	}

	const supported = new Set(efforts);
	const map: ThinkingLevelMap = {};

	for (const level of PI_THINKING_LEVELS) {
		if (level === "off") {
			map.off = supported.has("none") ? "none" : null;
			continue;
		}
		map[level] = supported.has(level) ? level : null;
	}

	return map;
}

export function buildInputModalities(model: CodexClientModel): Array<"text" | "image"> {
	const raw = model.input_modalities ?? [];
	const input: Array<"text" | "image"> = [];
	for (const modality of raw) {
		const value = String(modality).trim().toLowerCase();
		if ((value === "text" || value === "image") && !input.includes(value)) {
			input.push(value);
		}
	}
	if (!input.includes("text")) {
		input.unshift("text");
	}
	return input;
}

export function codexModelId(model: CodexClientModel): string {
	return (model.slug ?? model.id ?? "").trim();
}

export function supportsFastServiceTier(model: CodexClientModel): boolean {
	return Array.isArray(model.service_tiers) && model.service_tiers.length > 0;
}

export function supportsReasoningEffortUpdates(model: CodexClientModel): boolean {
	return model.supports_reasoning_effort_updates === true;
}

export function toPiModel(
	model: CodexClientModel,
	/** providers.dev's prices; without them every price is 0. */
	prices?: PriceCatalog,
	fastMode = false,
	claudeFormat?: ClaudeFormatEntry,
	/** Where the model comes from ("Anthropic sub, fallback api"), added to its name. */
	source?: string,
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

	const efforts = extractReasoningEfforts(model);
	const hasReasoning = efforts.some((effort) => effort !== "none");
	const contextWindow =
		(typeof model.context_window === "number" && model.context_window > 0 ? model.context_window : undefined) ??
		(typeof model.max_context_window === "number" && model.max_context_window > 0
			? model.max_context_window
			: undefined) ??
		DEFAULT_CONTEXT_WINDOW;

	// The Fast price only where a speed tier is sent: Claude-format models go to /v1/messages without one.
	const cost = prices
		? matchModelPrice(id, prices, fastMode && !claudeFormat && supportsFastServiceTier(model))
		: { ...ZERO_COST };

	const maxTokens = reportedMaxTokens(model) ?? DEFAULT_MAX_TOKENS;

	if (claudeFormat) {
		return {
			id,
			name,
			api: ANTHROPIC_MESSAGES_API,
			reasoning: claudeFormat.reasoning,
			input: buildInputModalities(model),
			cost,
			contextWindow,
			maxTokens,
			...(claudeFormat.thinkingLevelMap ? { thinkingLevelMap: { ...claudeFormat.thinkingLevelMap } } : {}),
			...(claudeFormat.compat ? { compat: { ...claudeFormat.compat } } : {}),
		};
	}

	return {
		id,
		name,
		reasoning: hasReasoning,
		input: buildInputModalities(model),
		cost,
		contextWindow,
		maxTokens,
		thinkingLevelMap: buildThinkingLevelMap(efforts),
		...(hasReasoning && supportsReasoningEffortUpdates(model) ? { compat: { supportsMidConvoEffort: true } } : {}),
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
// Anthropic and pi's built-in catalog knows the model (its compat flags and
// thinking levels are copied); anything else stays on the Codex format.
// ---------------------------------------------------------------------------

export interface ClaudeFormatEntry {
	reasoning: boolean;
	compat?: PiProviderModelCompat;
	thinkingLevelMap?: ThinkingLevelMap;
}

interface BuiltinAnthropicModel {
	id?: string;
	reasoning?: boolean;
	compat?: Record<string, unknown>;
	thinkingLevelMap?: ThinkingLevelMap;
}

export interface ClaudeFormatCatalog {
	exact: Map<string, ClaudeFormatEntry>;
	normalized: Map<string, ClaudeFormatEntry>;
}

export function buildClaudeFormatCatalog(models: ReadonlyArray<BuiltinAnthropicModel>): ClaudeFormatCatalog {
	const catalog: ClaudeFormatCatalog = { exact: new Map(), normalized: new Map() };
	for (const model of models) {
		const id = model.id?.trim().toLowerCase();
		if (!id) continue;
		const entry: ClaudeFormatEntry = {
			reasoning: model.reasoning === true,
			...(model.compat ? { compat: { ...model.compat } } : {}),
			...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
		};
		if (!catalog.exact.has(id)) catalog.exact.set(id, entry);
		const key = normalizeModelKey(id);
		if (key && !catalog.normalized.has(key)) catalog.normalized.set(key, entry);
	}
	return catalog;
}

export function findClaudeFormatEntry(modelId: string, catalog: ClaudeFormatCatalog): ClaudeFormatEntry | undefined {
	const rawId = modelId.trim().toLowerCase();
	return (
		catalog.exact.get(rawId) ??
		catalog.exact.get(stripModelNamespace(rawId)) ??
		catalog.normalized.get(normalizeModelKey(rawId))
	);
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

export interface ModelSources {
	/** Model id → owned_by. */
	owners: Map<string, string>;
	/** Model id → the credentials that serve it; absent when CPA does not list them. */
	accounts: Map<string, Account[]>;
	/** The list was read (HTTP 200 with a list): only then does it say whether CPA lists credentials. */
	read?: boolean;
	/** Provimux's prices and cache lifetimes per providers.dev entry, where its list gave them. */
	figures?: GatewayFigures;
	/** An account row carries `answered`: a Provimux that names each answer's entry. */
	answers?: boolean;
	/** Model id → the entries its first account's recorded answers named, newest first. */
	firstEntries?: Map<string, string[]>;
}

/**
 * CPA's plain OpenAI model list with the credentials that serve each model (`?include=accounts`). A CPA that does
 * not know the parameter answers the plain list: owners only. Empty on any failure.
 *
 * `figures`: asks `?include=accounts,figures` (a Provimux known to give figures; one that does not reads it as
 * `accounts`). Asked without, a list whose accounts say what their answers were is from a Provimux that gives figures:
 * it is asked once more, with them.
 */
export async function fetchModelSources(
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs = MODELS_REQUEST_TIMEOUT_MS,
	signal?: AbortSignal,
	figures = false,
): Promise<ModelSources> {
	const sources = await readModelSources(plainModelsUrl, apiKey, timeoutMs, signal, figures);
	if (figures || !sources.answers || signal?.aborted) return sources;
	const withFigures = await readModelSources(plainModelsUrl, apiKey, timeoutMs, signal, true);
	return withFigures.read ? withFigures : sources;
}

async function readModelSources(
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	figures: boolean,
): Promise<ModelSources> {
	const sources: ModelSources = { owners: new Map(), accounts: new Map() };
	try {
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const response = await fetch(`${plainModelsUrl}?include=accounts${figures ? ",figures" : ""}`, {
			headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
			signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
		});
		if (!response.ok) return sources;
		const body: unknown = await response.json();
		const data = asRecord(body)?.data;
		if (!Array.isArray(data)) return sources;
		for (const item of Array.isArray(data) ? data : []) {
			const record = asRecord(item);
			const id = typeof record?.id === "string" ? record.id.trim() : "";
			if (!id) continue;
			const ownedBy = typeof record?.owned_by === "string" ? record.owned_by.trim().toLowerCase() : "";
			if (ownedBy) sources.owners.set(id, ownedBy);
			const accounts = parseAccounts(record?.accounts);
			if (accounts.length > 0) sources.accounts.set(id, accounts);
			// A row that says what its answers were (`answered`): from a Provimux that gives figures.
			if (Array.isArray(record?.accounts) && record.accounts.some((row) => Array.isArray(asRecord(row)?.answered)))
				sources.answers = true;
			const entries = firstAccountEntries(record?.accounts);
			if (entries.length > 0) {
				sources.firstEntries ??= new Map();
				sources.firstEntries.set(id, entries);
			}
		}
		const held = parseFigures(asRecord(body)?.figures);
		if (held) sources.figures = held;
		sources.read = true;
	} catch {
		// Without the list every model stays on the Codex format, and no name says where a model comes from.
	}
	return sources;
}

/** The Claude-format entry for a model, or undefined when it stays on the Codex format. */
export function claudeFormatFor(
	modelId: string,
	owners: Map<string, string>,
	catalog: ClaudeFormatCatalog,
): ClaudeFormatEntry | undefined {
	if (owners.get(modelId) !== "anthropic") return undefined;
	return findClaudeFormatEntry(modelId, catalog);
}

/** The output limit CLIProxyAPI reports for a model, if any. */
export function reportedMaxTokens(model: CodexClientModel): number | undefined {
	for (const value of [model.max_tokens, model.max_output_tokens, model.max_completion_tokens]) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	}
	return undefined;
}

/**
 * A named entry's price as providers.dev gives it: Provimux's figures for it where they hold it, else providers.dev's
 * API for the same entry (a subscription with no price per token: its API twin's, prices.ts), else 0. Never the price
 * of the name the model is shown by. A model sent with the Fast tier: with providers.dev's rules for
 * that tier, where it states them.
 */
function entryCost(
	entry: string,
	figures: GatewayFigures | undefined,
	prices: PriceCatalog,
	fastTier: boolean,
): PiProviderCost {
	const record = prices.byEntry.get(entry);
	if (figures && Object.hasOwn(figures.entries, entry)) {
		const held = figures.entries[entry] as { price?: { billing?: unknown } };
		// A subscription with no price per token (the figures give none): its API twin's price, from providers.dev's API.
		if (record?.twin && held.price?.billing === "unknown") return recordCost(record, fastTier);
		return recordCost({ cost: figuresCost(held.price), ...(record?.fast ? { fast: record.fast } : {}) }, fastTier);
	}
	return record ? recordCost(record, fastTier) : { ...ZERO_COST };
}

export async function loadMappedModels(
	baseUrlInput: string,
	apiKey: string,
	timeoutOrFastMode: number | boolean = MODELS_REQUEST_TIMEOUT_MS,
	agentDir?: string,
	signal?: AbortSignal,
	claudeMode: ClaudeMessagesMode = "off",
	/** How the list is read (a shared reader), and whether to ask for figures at once. */
	list: { readSources?: SourcesReader; figures?: boolean } = {},
): Promise<MappedModels> {
	const claudeWanted = claudeMode !== "off";
	const pricingEnabled = typeof timeoutOrFastMode === "boolean";
	const effectiveFastMode = typeof timeoutOrFastMode === "boolean" ? timeoutOrFastMode : false;
	const timeoutMs = typeof timeoutOrFastMode === "number" ? timeoutOrFastMode : MODELS_REQUEST_TIMEOUT_MS;
	const endpoints = resolveEndpoints(baseUrlInput);
	// One request serves both: the owners decide the Claude format, the credentials say where a model comes from.
	const [remoteModels, prices, sources, claudeCatalog] = await Promise.all([
		fetchCodexModels(endpoints.modelsUrl, apiKey, timeoutMs, signal),
		pricingEnabled ? fetchPriceCatalog(agentDir, false, signal) : Promise.resolve(undefined),
		(list.readSources ?? fetchModelSources)(
			endpoints.plainModelsUrl,
			apiKey,
			timeoutMs,
			signal,
			list.figures === true,
		),
		claudeWanted ? loadBuiltinClaudeFormatCatalog() : Promise.resolve(undefined),
	]);
	const owners = claudeWanted ? sources.owners : undefined;
	const claudeFormatIds = new Set<string>();
	const models = remoteModels
		.map((model) => {
			const claudeFormat =
				owners && claudeCatalog && (claudeMode === "on" || reportedMaxTokens(model) !== undefined)
					? claudeFormatFor(codexModelId(model), owners, claudeCatalog)
					: undefined;
			const source = sourceLabel(sources.accounts.get(codexModelId(model)) ?? []);
			const mapped = toPiModel(model, prices, false, claudeFormat, source);
			if (mapped && claudeFormat) claudeFormatIds.add(mapped.id);
			if (!mapped || !prices) return mapped;
			// The entries the first account answered as: their price, the dearest of several. With the gateway's figures
			// off, what it answered is not used: the model is priced by the name it is shown by.
			const priceAt = (fastTier: boolean): PiProviderCost => {
				const named = matchModelPrice(mapped.id, prices, fastTier);
				if (sources.figures?.state === "off") return named;
				const priced = (sources.firstEntries?.get(mapped.id) ?? []).map((entry) => ({
					entry,
					cost: entryCost(entry, sources.figures, prices, fastTier),
				}));
				return dearest(priced) ?? named;
			};
			const standardCost = priceAt(false);
			// The Fast price only where a speed tier is sent: Claude-format models go to /v1/messages without one.
			const tiered = !claudeFormat && supportsFastServiceTier(model);
			return { ...mapped, cost: standardCost, ...(tiered ? { standardCost, fastCost: priceAt(true) } : {}) };
		})
		.filter((model): model is PiProviderModel => model !== null);
	// Fast mode is a Codex-format service tier; Claude-format models don't use it.
	const fastModelIds = Array.from(
		new Set(
			remoteModels
				.filter(supportsFastServiceTier)
				.map(codexModelId)
				.filter((modelId) => modelId.length > 0 && !claudeFormatIds.has(modelId)),
		),
	);

	// Empty catalog is valid: credentials passed (HTTP 200), just no usable models yet.
	const mappedModels: MappedModels = {
		models,
		fastModelIds,
		inferenceBaseUrl: endpoints.inferenceBaseUrl,
		modelsUrl: endpoints.modelsUrl,
		...(pricingEnabled ? { fastMode: effectiveFastMode } : {}),
		...(claudeWanted ? { claudeMessages: claudeMode } : {}),
		// Said only by a list that was read: a failed lookup says nothing either way.
		...(sources.read ? { listsCredentials: sources.accounts.size > 0 } : {}),
		...(sources.figures ? { listsFigures: true } : {}),
		prices: PRICES_SOURCE,
	};
	return pricingEnabled ? applyFastMode(mappedModels, effectiveFastMode) : mappedModels;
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
		fastMode?: boolean;
		claudeMessages?: ClaudeMessagesMode;
		signal?: AbortSignal;
		shouldCommit?: () => boolean;
		staleTtlMs?: number;
		/** How the list is read: a reader shared with the rest of the extension. */
		readSources?: SourcesReader;
		/** Pi is offline: the saved list only, nothing sent. */
		offline?: boolean;
	} = {},
): Promise<ResolvedModelsResult> {
	const cacheMatchesFastMode = (cache: ModelsCacheFile): boolean =>
		(options.fastMode === undefined || (cache.fastMode ?? false) === options.fastMode) &&
		claudeMessagesMode(cache.claudeMessages) === (options.claudeMessages ?? "off");

	const existingCache = loadModelsCache(agentDir, baseUrlInput, apiKey);
	if (options.offline) {
		// The saved list, priced for the mode in use as a list just read is.
		if (existingCache) {
			const loaded = options.fastMode === undefined ? existingCache : applyFastMode(existingCache, options.fastMode);
			return { loaded, fromCache: true };
		}
		throw new OfflineNoCacheError(baseUrlInput);
	}
	if (!options.forceRefresh) {
		if (existingCache && cacheMatchesFastMode(existingCache)) {
			return { loaded: existingCache, fromCache: true };
		}
	}

	const fresh = await loadMappedModels(
		baseUrlInput,
		apiKey,
		options.fastMode,
		agentDir,
		options.signal,
		options.claudeMessages ?? "off",
		{ readSources: options.readSources, figures: existingCache?.listsFigures === true },
	);
	const { merged } = mergeModelsWithExistingCache(
		options.replaceCache ? null : existingCache,
		fresh,
		Date.now(),
		options.staleTtlMs,
	);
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

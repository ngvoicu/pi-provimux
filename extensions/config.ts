/**
 * Configuration, fixed `provimux`/`Provimux` identity, offline detection, endpoint normalization, and private file I/O.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FastPreference } from "./fast.ts";
import type { KeeperPinFormat } from "./gateway.ts";
import { readingsCachePath } from "./readings/cache.ts";

export const OFF_LEVEL = "none";
export const PI_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** pi API id used for Claude models when the Claude Messages format is enabled. */
export const ANTHROPIC_MESSAGES_API = "anthropic-messages";
/** pi API id used for OpenAI models served only by OpenAI API keys (`codex`, `apikey`). */
export const OPENAI_RESPONSES_API = "openai-responses";
/** Saved model-list format marker; a list saved without it is re-read when online. */
export const MODEL_FORMATS = "native formats from providers.dev request facts, 3";
/** Saved model-list values-source marker (`MappedModels.values`). */
export const VALUES_SOURCE = "providers.dev readings v3, 1";

export const PROVIDER_ID = "provimux";
export const PROVIDER_NAME = "Provimux";
export const DEFAULT_BASE_URL = "http://127.0.0.1:8317";
export const CONFIG_FILE_NAME = "provimux.json";
export const MODELS_CACHE_FILE_NAME = "provimux-models.json";
export const SETTINGS_FILE_NAME = "settings.json";
export const CLIENT_VERSION = "pi";
export const MODELS_REQUEST_TIMEOUT_MS = 60_000;
/** Keep login credentials effectively permanent; reconfigure via /login. */
export const CREDENTIAL_TTL_MS = 100 * 365 * 24 * 60 * 60 * 1000;
/** A price providers.dev does not give: 0 in Pi, which needs a number. */
export const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
/** The window Pi registers for a model whose window is unknown: 0. */
export const UNKNOWN_WINDOW = 0;
/** The output limit Pi registers for a model whose output limit is unknown: 0. */
export const UNKNOWN_OUTPUT = 0;

export const RENAME_NOTICE =
	"The provider rename option was removed. Models now register under provimux. If your gateway login is saved under the old name, run /login Provimux and remove the old entry from auth.json yourself if needed.";

/**
 * Pi is offline (`pi --offline`, which sets PI_OFFLINE=1, or PI_OFFLINE set to 1, true or yes):
 * the extension sends nothing of its own at start or in the background.
 */
export function isPiOffline(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.PI_OFFLINE?.trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}

export interface ProvimuxConfigFile {
	baseUrl?: string;
	apiKey?: string;
	/** The address `apiKey` was saved for by /login. The key is used only when this matches the gateway address. */
	apiKeyFor?: string;
	fast?: FastPreference;
	pause?: boolean;
	tps?: boolean;
	answered?: boolean;
	claudeMessages?: boolean | "auto";
}

/** When Claude models use Anthropic's Messages format instead of the Codex Responses format. */
export type ClaudeMessagesMode = "auto" | "on" | "off";

/** Reads a stored Claude Messages mode; anything else is "off". */
export function claudeMessagesMode(value: unknown): ClaudeMessagesMode {
	return value === "on" || value === "auto" ? value : "off";
}

export interface ResolvedConnection {
	baseUrlInput: string;
	apiKey: string;
	inferenceBaseUrl: string;
	modelsUrl: string;
}

export interface ResolvedEndpoints {
	inferenceBaseUrl: string;
	modelsUrl: string;
	rootOrigin: string;
	/** Base URL for Claude Messages requests (the client appends /v1/messages). */
	messagesBaseUrl: string;
	/** Base URL for OpenAI Responses requests (Pi's OpenAI adapter appends /responses): the gateway's /v1. */
	responsesBaseUrl: string;
	/** Plain OpenAI model list, which carries owned_by. */
	plainModelsUrl: string;
}

export interface OAuthRefreshMeta {
	baseUrl: string;
}

export interface ConfiguredDefaultModelSettings {
	defaultProvider?: string;
	defaultModel?: string;
}

export interface ConnectionStatus {
	connection: ResolvedConnection | null;
	baseUrlInput: string;
	/** A saved key exists, but for this other address: it is not sent to the one in use. */
	keyHeldFor?: string;
	/** A saved key with no `apiKeyFor` (written by hand): sent nowhere until /login binds it. */
	unboundKey?: boolean;
	/** The address in use is not one Pi can read (its error). */
	invalidAddress?: string;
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

/** Writes a file only its owner can read (0600) atomically via a sibling temp file; parent dir is 0700. */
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
		// Missing, or not ours to change.
	}
}

/** Tighten provimux.json, the saved model list, and the readings cache to 0600 at start. */
export function tightenSavedFiles(agentDir: string): void {
	tightenFileMode(join(agentDir, CONFIG_FILE_NAME));
	tightenFileMode(join(agentDir, MODELS_CACHE_FILE_NAME));
	tightenFileMode(readingsCachePath(agentDir));
}

export function firstNonEmpty(...values: Array<string | undefined | null>): string | undefined {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/**
 * Normalize user-provided base URL into inference + models endpoints:
 * - /backend-api kept as-is for inference
 * - /v1 rewritten to /backend-api for inference
 * - models always at {root}/v1/models?client_version=pi
 */
export function resolveEndpoints(baseUrlInput: string): ResolvedEndpoints {
	let raw = baseUrlInput.trim();
	if (!raw) throw new Error("baseUrl is empty");
	if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;

	const url = new URL(raw);
	let path = url.pathname.replace(/\/+$/, "");

	if (path === "/v1") path = "/backend-api";
	else if (path.endsWith("/v1")) path = `${path.slice(0, -"/v1".length)}/backend-api`;
	else if (path === "" || path === "/") path = "/backend-api";
	else if (!path.endsWith("/backend-api")) path = `${path}/backend-api`;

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

/** The gateway path of the guarded Keeper endpoint for each format a keeper pin can guard. */
export const KEEPER_PIN_PATHS = {
	messages: "/v1/provimux/keeper/messages",
	responses: "/v1/provimux/keeper/responses",
} as const satisfies Record<KeeperPinFormat, string>;

/** Full guarded Keeper endpoint URL of one format for resolved gateway endpoints. */
export function keeperUrlFor(endpoints: Pick<ResolvedEndpoints, "messagesBaseUrl">, format: KeeperPinFormat): string {
	return `${endpoints.messagesBaseUrl}${KEEPER_PIN_PATHS[format]}`;
}

/** Target base URL for a registered model by its Pi adapter API id. */
export function baseUrlFor(api: string | undefined, endpoints: ResolvedEndpoints): string {
	if (api === ANTHROPIC_MESSAGES_API) return endpoints.messagesBaseUrl;
	if (api === OPENAI_RESPONSES_API) return endpoints.responsesBaseUrl;
	return endpoints.inferenceBaseUrl;
}

export function encodeRefreshMeta(baseUrl: string): string {
	const meta: OAuthRefreshMeta = { baseUrl };
	return JSON.stringify(meta);
}

export function loadConfigFile(agentDir: string): ProvimuxConfigFile {
	const configPath = join(agentDir, CONFIG_FILE_NAME);
	try {
		const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(`${CONFIG_FILE_NAME} must contain a JSON object`);
		}
		return parsed as ProvimuxConfigFile;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") throw error;
		return {};
	}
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
	if (trimmed === `${providerId}/${modelId}` || trimmed === `${providerId}:${modelId}`) return true;
	if (trimmed === modelId) return settings.defaultProvider === undefined || settings.defaultProvider === providerId;
	return false;
}

/** Merge the config update and return the previous values for callers that need to roll back. */
export function saveConfigFile(agentDir: string, config: ProvimuxConfigFile): ProvimuxConfigFile {
	const configPath = join(agentDir, CONFIG_FILE_NAME);
	mkdirSync(dirname(configPath), { recursive: true });
	const existing = loadConfigFile(agentDir);
	writePrivateFile(configPath, `${JSON.stringify({ ...existing, ...config }, null, 2)}\n`);
	return existing;
}

/** Check removed provider-rename settings solely for the startup warning (v105.0.19). */
export function hasLegacyProviderRename(agentDir: string): boolean {
	let file: { providerId?: string; providerName?: string } = {};
	try {
		file = loadConfigFile(agentDir) as typeof file;
	} catch {
		// An unreadable config does not hide a legacy environment variable.
	}
	const isCustom = (value: string | undefined, fixed: string): boolean => {
		const setting = firstNonEmpty(value);
		return setting !== undefined && setting !== fixed;
	};
	return (
		isCustom(process.env.PROVIMUX_PROVIDER_ID, PROVIDER_ID) ||
		isCustom(process.env.PROVIMUX_PROVIDER_NAME, PROVIDER_NAME) ||
		isCustom(file.providerId, PROVIDER_ID) ||
		isCustom(file.providerName, PROVIDER_NAME)
	);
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
			throw new Error("PROVIMUX_FAST must be one of: true, false, 1, 0, yes, no, on, off");
		}
		return parsed;
	}
	const file = loadConfigFile(agentDir);
	if (file.fast === undefined) return false;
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
	if (file.claudeMessages === undefined || file.claudeMessages === "auto") return "auto";
	if (typeof file.claudeMessages !== "boolean") {
		throw new Error(`${CONFIG_FILE_NAME} field "claudeMessages" must be true, false or "auto"`);
	}
	return file.claudeMessages ? "on" : "off";
}

function resolveBooleanConfig(agentDir: string, field: "tps" | "answered" | "pause", defaultValue: boolean): boolean {
	const value = loadConfigFile(agentDir)[field];
	if (value === undefined) return defaultValue;
	if (typeof value !== "boolean") throw new Error(`${CONFIG_FILE_NAME} field "${field}" must be a boolean`);
	return value;
}

/** Resolve whether the TUI elapsed/TPS helper runs, from provimux.json, defaulting to true. */
export const resolveTpsDefault = (agentDir: string): boolean => resolveBooleanConfig(agentDir, "tps", true);
/** Resolve whether the footer says which route answered, from provimux.json, defaulting to true. */
export const resolveAnsweredDefault = (agentDir: string): boolean => resolveBooleanConfig(agentDir, "answered", true);
/** Resolve the request pause preference from provimux.json, defaulting to false. */
export const resolvePauseDefault = (agentDir: string): boolean => resolveBooleanConfig(agentDir, "pause", false);

/** Resolve gateway connection settings (env > bound provimux.json key). */
export function resolveConnectionStatus(agentDir: string): ConnectionStatus {
	let file: ProvimuxConfigFile = {};
	try {
		file = loadConfigFile(agentDir);
	} catch {
		file = {};
	}
	const baseUrlInput = firstNonEmpty(process.env.PROVIMUX_BASE_URL, file.baseUrl, DEFAULT_BASE_URL)!;
	let endpoints: ResolvedEndpoints;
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
		const unbound = savedKey !== undefined;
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

/** Why there is no connection, in a sentence that ends with what to do. */
export function describeMissingConnection(status: ConnectionStatus): string {
	const login = `/login ${PROVIDER_NAME} (or /login ${PROVIDER_ID})`;
	if (status.invalidAddress) {
		return `The ${PROVIDER_NAME} address "${status.baseUrlInput}" is not one Pi can use (${status.invalidAddress}). Fix PROVIMUX_BASE_URL or ${CONFIG_FILE_NAME}, or type ${login} and enter the address as host:port.`;
	}
	if (status.unboundKey) {
		return `Your saved key is not bound to a gateway: run /login once to bind it (type ${login}). Until then the saved key is sent nowhere, and no models are loaded.`;
	}
	if (status.keyHeldFor) {
		return `The ${PROVIDER_NAME} address is now ${status.baseUrlInput}, and the saved key was given for ${status.keyHeldFor}, so Pi sends it nowhere else. Type ${login} and enter this server's key, or set PROVIMUX_API_KEY.`;
	}
	return `${PROVIDER_NAME} has no key set up (no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY). Type ${login} and enter your server's address and key.`;
}

/**
 * OAuth login prompts and Pi provider registration for `provimux`.
 *
 * Keeps `oauth.modifyModels` omitted so a second `/login` never rewrites live in-memory model URLs,
 * pins `oauth.getApiKey()` and the Codemode `openai-decisions` classifier to the startup (or `--api-key`
 * rebound) record for this canonical `agentDir`, and attaches `model[runtime.modelBindingKey]` to every
 * registered chat model.
 */
import type { OAuthCredentials, OAuthLoginCallbacks, ProviderClassifier } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { PROVIMUX_CODEX_API, type ProvimuxCodexStreamSimple } from "./codex-stream.ts";
import { RESTART_TO_USE } from "./commands.ts";
import {
	ANTHROPIC_MESSAGES_API,
	CONFIG_FILE_NAME,
	CREDENTIAL_TTL_MS,
	DEFAULT_BASE_URL,
	encodeRefreshMeta,
	firstNonEmpty,
	loadConfigFile,
	OPENAI_RESPONSES_API,
	PROVIDER_ID,
	PROVIDER_NAME,
	resolveClaudeMessagesDefault,
	resolveEndpoints,
	saveConfigFile,
} from "./config.ts";
import type { FastModeController } from "./fast.ts";
import { type EffortGap, type FormatGap, type PiProviderModel, withSessionAffinity } from "./model-map.ts";
import { attachModelBinding, type ModelBinding } from "./runtime.ts";
import {
	type ListChanges,
	type ListReadCoordinator,
	type ProcessStart,
	readCatalog,
	type StartConnection,
	startRecord,
} from "./start.ts";

export { createInstanceTransport, setupCodexTransport, setupNativeApiWraps } from "./instance-transport.ts";

export class ConfigPersistenceError extends Error {
	constructor(cause: unknown) {
		const message = cause instanceof Error ? cause.message : String(cause);
		super(`Failed to save ${CONFIG_FILE_NAME}: ${message}`, { cause });
		this.name = "ConfigPersistenceError";
	}
}

export interface RefreshResult {
	modelCount: number;
	modelsUrl: string;
	changes?: ListChanges;
	effortGaps?: EffortGap[];
	formatGaps?: FormatGap[];
	registered?: boolean;
}

export type ConnectionLoader = (
	connection: { baseUrlInput: string; apiKey: string },
	options: { login?: boolean },
) => Promise<RefreshResult | undefined>;

export function buildOAuthCredentials(baseUrlInput: string, apiKey: string): OAuthCredentials {
	return {
		refresh: encodeRefreshMeta(baseUrlInput),
		access: apiKey,
		expires: Date.now() + CREDENTIAL_TTL_MS,
	};
}

export function resolveDefaultBaseUrl(agentDir: string, warn?: (message: string) => void): string {
	let fileBaseUrl: string | undefined;
	try {
		fileBaseUrl = loadConfigFile(agentDir).baseUrl;
	} catch (error) {
		const readError = error as NodeJS.ErrnoException;
		if (readError.code !== "ENOENT") {
			warn?.(`failed to read ${CONFIG_FILE_NAME}: ${readError.message}`);
		}
	}
	return firstNonEmpty(process.env.PROVIMUX_BASE_URL, fileBaseUrl, DEFAULT_BASE_URL)!;
}

async function promptConnection(
	callbacks: OAuthLoginCallbacks,
	defaultBaseUrl: string,
): Promise<{ baseUrlInput: string; apiKey: string }> {
	callbacks.onProgress?.(
		`Set up ${PROVIDER_NAME}: enter the address of your Provimux or CLIProxyAPI server, then its client key. Give the address as host:port, for example http://127.0.0.1:8317.`,
	);
	let promptDefault = defaultBaseUrl;
	let baseUrlInput: string;
	while (true) {
		const baseUrlRaw = await callbacks.onPrompt({
			message: `${PROVIDER_NAME} server URL (Enter keeps ${promptDefault}):`,
			placeholder: promptDefault,
			allowEmpty: true,
		});
		const candidate = firstNonEmpty(baseUrlRaw, promptDefault)!;
		try {
			resolveEndpoints(candidate);
			baseUrlInput = candidate;
			break;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			callbacks.onProgress?.(
				`"${candidate}" is not an address Pi can use (${message}). Enter it as host:port, for example http://127.0.0.1:8317.`,
			);
			if (candidate === promptDefault) promptDefault = DEFAULT_BASE_URL;
		}
	}

	const apiKey = (
		await callbacks.onPrompt({
			message: `${PROVIDER_NAME} client key (the API key your server accepts from Pi):`,
			placeholder: "sk-...",
			allowEmpty: false,
		})
	).trim();
	if (!apiKey) {
		throw new Error("The key can't be empty. Run /login again and enter the client key your server accepts.");
	}
	return { baseUrlInput, apiKey };
}

export function createOAuthHandlers(options: {
	agentDir: string;
	instanceScope?: string;
	defaultBaseUrl: string;
	load: ConnectionLoader;
	onInfo: (message: string) => void;
	onWarn: (message: string) => void;
}) {
	const { agentDir, instanceScope, defaultBaseUrl, load, onInfo, onWarn } = options;
	return {
		name: PROVIDER_NAME,
		async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
			let promptDefaultBaseUrl = resolveDefaultBaseUrl(agentDir, onWarn) || defaultBaseUrl;
			while (true) {
				const { baseUrlInput, apiKey } = await promptConnection(callbacks, promptDefaultBaseUrl);
				callbacks.onProgress?.("Checking the address and the key: asking the server for its model list...");
				try {
					const result = await load({ baseUrlInput, apiKey }, { login: true });
					if (!result) throw new Error("Model refresh was superseded by a newer request.");
					onInfo(
						result.registered
							? `login ok: registered ${result.modelCount} models from ${result.modelsUrl}`
							: `login ok: saved ${result.modelCount} models from ${result.modelsUrl} for the next start`,
					);
					callbacks.onProgress?.(
						result.registered
							? `Logged in: ${result.modelCount} ${PROVIDER_NAME} models read from ${result.modelsUrl}, saved with the address and the key, and in /model now.`
							: `Logged in: ${result.modelCount} ${PROVIDER_NAME} models read from ${result.modelsUrl} and saved, with the address and the key. ${RESTART_TO_USE}`,
					);
					return buildOAuthCredentials(baseUrlInput, apiKey);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					onWarn(`login validation failed: ${message}`);
					if (error instanceof ConfigPersistenceError) {
						callbacks.onProgress?.(message);
						throw error;
					}
					callbacks.onProgress?.(
						`Could not log in with this address and key: ${message}\nEnter the address and the key again.`,
					);
					promptDefaultBaseUrl = baseUrlInput || promptDefaultBaseUrl;
				}
			}
		},
		async refreshToken(): Promise<OAuthCredentials> {
			throw new Error(`This ${PROVIDER_NAME} login expired. Run /login ${PROVIDER_NAME} to sign in again.`);
		},
		getApiKey(): string {
			return startRecord(agentDir, instanceScope)?.connection?.apiKey ?? "";
		},
	};
}

/**
 * Pi's OpenAI Decisions adapter, loaded on the first classification and never at registration. Pi's extension loader
 * (`loader.js`, or `virtual-modules.js` in Pi's bundled build) resolves only five pi-ai entry points (its root, compat,
 * models, oauth and all-providers modules), and only the all-providers module reaches this adapter: from it the OpenAI
 * provider's classifier is read, never a model.
 */
let decisionsAdapter: Promise<ProviderClassifier> | undefined;
const isOpenAI = (provider: { id: string }): boolean => provider.id === "openai";
function decisionsClassifier(): Promise<ProviderClassifier> {
	decisionsAdapter ??= (async () => {
		const openai = (await import("@earendil-works/pi-ai/providers/all")).builtinProviders().find(isOpenAI);
		if (!openai?.classify) throw new Error("Pi's OpenAI provider offers no Decisions classifier");
		return { classify: openai.classify };
	})();
	return decisionsAdapter;
}

export function registerProvider(
	pi: ExtensionAPI,
	options: {
		baseUrlInput: string;
		apiKey?: string;
		models?: PiProviderModel[];
		defaultBaseUrl: string;
		agentDir: string;
		instanceScope?: string;
		streamSimple: ProvimuxCodexStreamSimple;
		load: ConnectionLoader;
		modelBinding: ModelBinding;
		onInfo: (message: string) => void;
		onWarn: (message: string) => void;
	},
): void {
	const {
		baseUrlInput,
		apiKey,
		models,
		defaultBaseUrl,
		agentDir,
		instanceScope,
		streamSimple,
		load,
		modelBinding,
		onInfo,
		onWarn,
	} = options;
	const endpoints = resolveEndpoints(baseUrlInput);
	const oauth = createOAuthHandlers({ agentDir, instanceScope, defaultBaseUrl, load, onInfo, onWarn });
	const pinnedApiKey = () => startRecord(agentDir, instanceScope)?.connection?.apiKey;
	const classify: ProviderClassifier["classify"] | undefined = models?.some((model) => model.decisions === true)
		? async (model, context, callOptions) => {
				const pinnedKey = pinnedApiKey();
				const classifyOptions = pinnedKey === undefined ? callOptions : { ...callOptions, apiKey: pinnedKey };
				return (await decisionsClassifier()).classify(model, context, classifyOptions);
			}
		: undefined;

	const modelsForPi = models?.flatMap<ProviderModelConfig>((model) => {
		if (model.decisions === true) {
			if (!classify) return [];
			return [
				{
					type: "classifier",
					api: "openai-decisions",
					id: model.id,
					name: model.name,
					baseUrl: new URL(".", endpoints.modelsUrl).href,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
				},
			];
		}
		if (model.api === ANTHROPIC_MESSAGES_API) {
			return [
				attachModelBinding({ ...withSessionAffinity(model), baseUrl: endpoints.messagesBaseUrl }, modelBinding),
			];
		}
		if (model.api === OPENAI_RESPONSES_API) {
			return [attachModelBinding({ ...model, baseUrl: endpoints.responsesBaseUrl }, modelBinding)];
		}
		return [attachModelBinding({ ...model }, modelBinding)];
	});

	pi.unregisterProvider(PROVIDER_ID);
	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl: endpoints.inferenceBaseUrl,
		api: PROVIMUX_CODEX_API,
		streamSimple,
		oauth,
		...(apiKey ? { apiKey } : {}),
		...(models?.length ? { models: modelsForPi } : {}),
		...(classify ? { classifiers: { "openai-decisions": { classify } } } : {}),
	});
}

/** Read and persist a fresh catalog for `/login` or `/provimux-refresh`, aborting superseded reads. */
export async function readAndSaveList(options: {
	agentDir: string;
	startState: ProcessStart;
	listReads: ListReadCoordinator;
	fastMode: FastModeController;
	connection: StartConnection;
	login?: boolean;
}) {
	const read = options.listReads.begin();
	const isCurrent = () => options.listReads.isCurrent(read.generation);
	const result = await readCatalog(options.agentDir, options.connection, options.startState, {
		fastMode: options.fastMode.getPreference(),
		claudeMessages: resolveClaudeMessagesDefault(options.agentDir),
		signal: read.signal,
		shouldCommit: isCurrent,
		forceReadings: true,
	});
	if (!isCurrent()) return undefined;
	options.startState.saves++;
	if (options.login) {
		try {
			saveConfigFile(options.agentDir, {
				baseUrl: options.connection.baseUrlInput,
				apiKey: options.connection.apiKey,
				apiKeyFor: options.connection.baseUrlInput,
			});
		} catch (error) {
			throw new ConfigPersistenceError(error);
		}
	}
	return result;
}

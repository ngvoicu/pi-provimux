/**
 * OAuth login prompts and Pi provider registration for `provimux`.
 *
 * Keeps `oauth.modifyModels` omitted so a second `/login` never rewrites live in-memory model URLs,
 * pins `oauth.getApiKey()` and the Codemode `openai-decisions` classifier to the startup (or `--api-key`
 * rebound) record for this canonical `agentDir`, and attaches `model[runtime.modelBindingKey]` to every
 * registered chat model.
 */
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ProactiveCompactionController } from "./auto-compact.ts";
import {
	loadProvimuxCodexStreams,
	PROVIMUX_CODEX_API,
	type ProvimuxCodexStreamSimple,
	wrapStreamForServiceTier,
} from "./codex-stream.ts";
import { RESTART_TO_USE } from "./commands.ts";
import {
	ANTHROPIC_MESSAGES_API,
	CONFIG_FILE_NAME,
	CREDENTIAL_TTL_MS,
	DEFAULT_BASE_URL,
	encodeRefreshMeta,
	firstNonEmpty,
	keeperMessagesUrlFor,
	loadConfigFile,
	OPENAI_RESPONSES_API,
	PROVIDER_ID,
	PROVIDER_NAME,
	resolveClaudeMessagesDefault,
	resolveEndpoints,
	saveConfigFile,
} from "./config.ts";
import type { FastModeController } from "./fast.ts";
import type { GatewayState } from "./gateway.ts";
import { type EffortGap, type PiProviderModel, withSessionAffinity } from "./model-map.ts";
import {
	type KeeperAttemptOutcome,
	type KeeperFetchMode,
	type SentAttemptHandle,
	type StreamTransportConfig,
	type TurnOutcomeEvent,
	wrapStreamWithProtocol3,
} from "./protocol3-transport.ts";
import {
	attachModelBinding,
	ensureNativeApiWrap,
	type ModelBinding,
	registerCompatEntry,
	registerNativeApiWrap,
} from "./runtime.ts";
import * as start from "./start.ts";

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
	changes?: start.ListChanges;
	effortGaps?: EffortGap[];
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

export function resolveDefaultBaseUrl(agentDir: string, warn?: (msg: string) => void): string {
	let fileBaseUrl: string | undefined;
	try {
		fileBaseUrl = loadConfigFile(agentDir).baseUrl;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") {
			warn?.(`failed to read ${CONFIG_FILE_NAME}: ${err.message}`);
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
	onInfo: (msg: string) => void;
	onWarn: (msg: string) => void;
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
			return start.startRecord(agentDir, instanceScope)?.connection?.apiKey ?? "";
		},
	};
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
		onInfo: (msg: string) => void;
		onWarn: (msg: string) => void;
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
	const requestKey = () => start.startRecord(agentDir, instanceScope)?.connection?.apiKey;
	const builtinClassify = models?.some((model) => model.decisions === true)
		? builtinProviders().find((provider) => provider.id === "openai")?.classify
		: undefined;
	const classify: typeof builtinClassify =
		builtinClassify &&
		((model, context, callOptions) => {
			const key = requestKey();
			return builtinClassify(model, context, key === undefined ? callOptions : { ...callOptions, apiKey: key });
		});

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

/** Load patched Codex streams, register compat dispatch on `runtime.compat`, and wrap Pi's native HTTP APIs. */
export async function setupCodexTransport(options: {
	pi: ExtensionAPI;
	instanceId: string;
	agentDir: string;
	startState: start.ProcessStart;
	fastMode: FastModeController;
	proactiveCompaction: ProactiveCompactionController;
	codexTransport: StreamTransportConfig;
	onWarn: (msg: string) => void;
}): Promise<{ streamSimple: ProvimuxCodexStreamSimple; closeWebSockets?: (sessionId?: string) => void }> {
	const { pi, instanceId, agentDir, startState, fastMode, proactiveCompaction, codexTransport, onWarn } = options;
	let loadError: string | undefined;
	const fallback: ProvimuxCodexStreamSimple = () => {
		throw new Error(
			`Codex protocol stream is unavailable for provider: ${PROVIDER_ID} (api: ${PROVIMUX_CODEX_API})${loadError ? `: ${loadError}` : ""}`,
		);
	};
	try {
		const streams = await loadProvimuxCodexStreams([PROVIDER_ID], {
			instanceId,
			agentDir,
			resolveServiceTier: (m) => (m.provider === PROVIDER_ID ? fastMode.getServiceTierFor(m.id) : undefined),
		});
		proactiveCompaction.setCloseWebSocketSessions(streams.closeOpenAICodexWebSocketSessions);
		const wrapped = wrapStreamWithProtocol3(
			proactiveCompaction.wrapStreamSimple(streams.streamSimple),
			codexTransport,
		);
		const streamSimple: ProvimuxCodexStreamSimple = (model, context, callOpts) => {
			const pinned = start.withStartConnection(model, callOpts, startState.record?.connection);
			return wrapped(pinned.model, context, pinned.options);
		};
		pi.on("session_shutdown", () => {
			try {
				streams.closeOpenAICodexWebSocketSessions();
			} catch (error) {
				onWarn(
					`failed to close Codex WebSocket sessions on shutdown: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		});
		try {
			const { registerApiProvider, unregisterApiProviders } = await import("@earendil-works/pi-ai/compat");
			const compatTransport: StreamTransportConfig = { ...codexTransport, getApiKey: undefined };
			pi.on(
				"session_shutdown",
				registerCompatEntry({
					entry: {
						instanceId,
						agentDir,
						providerId: PROVIDER_ID,
						rawStream: wrapStreamWithProtocol3(streams.rawStream, compatTransport),
						rawStreamSimple: wrapStreamWithProtocol3(streams.rawStreamSimple, compatTransport),
					},
					wrapServiceTier: (fn) =>
						wrapStreamForServiceTier(fn, (_m, opts) => {
							const explicit = opts as { serviceTier?: string; fast?: boolean } | undefined;
							if (explicit?.serviceTier === "ultrafast" || explicit?.serviceTier === "priority")
								return explicit.serviceTier;
							return explicit?.fast === true ? "priority" : undefined;
						}),
					registerApiProvider,
					unregisterApiProviders,
				}),
			);
		} catch (error) {
			onWarn(`failed to register compat API provider: ${error instanceof Error ? error.message : String(error)}`);
		}
		return { streamSimple, closeWebSockets: streams.closeOpenAICodexWebSocketSessions };
	} catch (error) {
		loadError = error instanceof Error ? error.message : String(error);
		onWarn(`failed to load patched codex protocol: ${loadError}`);
		return { streamSimple: fallback };
	}
}

/** Build instance-scoped protocol-3 transports, dispatch subscription, and `ModelBinding`. */
export function createInstanceTransport(options: {
	agentDir: string;
	instanceId: string;
	instanceScope?: string;
	startState: start.ProcessStart;
	gateway: GatewayState;
	getKeeperFetchMode: (fn: typeof fetch) => KeeperFetchMode | undefined;
	getKeeperFetchOutcome?: (fn: typeof fetch) => ((event: KeeperAttemptOutcome) => void) | undefined;
	onOutcome: (event: TurnOutcomeEvent) => void;
}) {
	const dispatches = new Set<(h: SentAttemptHandle) => void>();
	const subscribeDispatches = (listener: (h: SentAttemptHandle) => void) => {
		dispatches.add(listener);
		return () => dispatches.delete(listener);
	};
	const make = (isCodex: boolean): StreamTransportConfig => ({
		providerId: PROVIDER_ID,
		isProtocol3: () => options.gateway.isProtocol3(),
		getApiKey: () => options.startState.record?.connection?.apiKey,
		getKeeperFetchMode: options.getKeeperFetchMode,
		...(options.getKeeperFetchOutcome ? { getKeeperFetchOutcome: options.getKeeperFetchOutcome } : {}),
		isCodex,
		onDispatch: (h) => {
			for (const listener of dispatches) {
				try {
					listener(h);
				} catch {}
			}
		},
		onOutcome: options.onOutcome,
	});
	const modelBinding: ModelBinding = {
		agentDir: options.agentDir,
		instanceId: options.instanceId,
		instanceScope: options.instanceScope,
		providerId: PROVIDER_ID,
		getConnection: () => options.startState.record?.connection,
		protocol3Enabled: () => options.gateway.isProtocol3(),
		isKeeperFetch: options.getKeeperFetchMode,
		keeperMessagesUrl: () => {
			const base = options.startState.record?.connection?.baseUrlInput;
			if (!base) return undefined;
			try {
				return keeperMessagesUrlFor(resolveEndpoints(base));
			} catch {
				return undefined;
			}
		},
		transport: make(false),
	};
	return { codexTransport: make(true), modelBinding, subscribeDispatches };
}

/** Read and persist a fresh catalog for `/login` or `/provimux-refresh`, aborting superseded reads. */
export async function readAndSaveList(options: {
	agentDir: string;
	startState: start.ProcessStart;
	listReads: start.ListReadCoordinator;
	fastMode: FastModeController;
	connection: start.StartConnection;
	login?: boolean;
}) {
	const read = options.listReads.begin();
	const isCurrent = () => options.listReads.isCurrent(read.generation);
	const result = await start.readCatalog(options.agentDir, options.connection, options.startState.readingsClient, {
		fastMode: options.fastMode.getPreference(),
		claudeMessages: resolveClaudeMessagesDefault(options.agentDir),
		signal: read.signal,
		shouldCommit: isCurrent,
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

export async function setupNativeApiWraps(options: {
	pi: ExtensionAPI;
	instanceId: string;
	agentDir: string;
	instanceScope?: string;
	modelBinding: ModelBinding;
	onWarn: (msg: string) => void;
}): Promise<void> {
	try {
		const { getApiProvider } = await import("@earendil-works/pi-ai/compat");
		const apis = [ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API] as const;
		let disposed = false;
		const rewrap = () => {
			if (disposed) return;
			for (const api of apis) ensureNativeApiWrap(api, getApiProvider);
		};
		const releases = apis.map((api) =>
			registerNativeApiWrap({
				api,
				getApiProvider,
				instanceId: options.instanceId,
				agentDir: options.agentDir,
				instanceScope: options.instanceScope,
				binding: options.modelBinding,
				wrapStream: (orig, b) => wrapStreamWithProtocol3(orig, b.transport),
			}),
		);
		options.pi.on("turn_start", rewrap);
		options.pi.on("session_before_compact", () => {
			rewrap();
			return undefined;
		});
		options.pi.on("cache_warming_decision", () => {
			rewrap();
			return undefined;
		});
		options.pi.on("session_shutdown", () => {
			disposed = true;
			for (const release of releases) release();
		});
	} catch (error) {
		options.onWarn(
			`what answered Claude Messages and OpenAI Responses requests is not told: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Provimux dynamic model provider for pi (works with a Provimux or a plain CLIProxyAPI server).
 *
 * Supports login-style setup via `/login`:
 * 1. The account login handles the gateway URL and key together. Pi matches the
 *    provider ID and display name without regard to case.
 * 2. Preferred shortcuts: `/login Provimux` or `/login provimux`.
 * 3. Setup prompts for baseUrl + apiKey.
 * 4. Final login step validates credentials via /v1/models?client_version=pi
 *    (HTTP 200 = success even if the catalog is empty; otherwise re-prompt).
 * 5. On success, the settings and list are saved. Models register immediately if none were registered at startup.
 * 6. `/fast` and `/ultrafast` globally control catalog-driven service tier injection.
 *
 * Uses a patched openai-codex-responses implementation that does not require
 * extracting chatgpt_account_id from the API key (plain CPA keys work).
 *
 * Non-interactive setup still works via env vars or ~/.pi/agent/provimux.json.
 */

import { randomUUID } from "node:crypto";
import type { OAuthCredentials, OAuthLoginCallbacks, SimpleStreamOptions, StreamFunction } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { registerAnsweredFooter } from "./answered-footer.ts";
import { ProactiveCompactionController } from "./auto-compact.ts";
import {
	loadProvimuxCodexStreams,
	PROVIMUX_CODEX_API,
	type ProvimuxCodexStreamSimple,
	wrapStreamForServiceTier,
} from "./codex-stream.ts";
import { effortGapsReport } from "./effort-notes.ts";
import { FastModeController, type FastPreference } from "./fast.ts";
import { FastFooterController } from "./fast-footer.ts";
import {
	emptyGatewaySources,
	fetchGatewaySources,
	type GatewaySources,
	GatewayState,
	hasCliApiKeyFlag,
	namedEntriesOf,
	providersOfRefs,
	rebindPendingSources,
} from "./gateway.ts";
import {
	ANTHROPIC_MESSAGES_API,
	type ClaudeMessagesMode,
	CONFIG_FILE_NAME,
	CREDENTIAL_TTL_MS,
	DEFAULT_BASE_URL,
	describeMissingConnection,
	type EffortGap,
	encodeRefreshMeta,
	firstNonEmpty,
	hasLegacyProviderRename,
	isModelReferencedAsDefault,
	isPiOffline,
	isUnauthorizedModelsError,
	loadConfigFile,
	loadConfiguredDefaultSettings,
	type MappedModels,
	OfflineNoCacheError,
	OPENAI_RESPONSES_API,
	type PiProviderModel,
	PROVIDER_ID,
	PROVIDER_NAME,
	type ResolvedConnection,
	resolveAnsweredDefault,
	resolveClaudeMessagesDefault,
	resolveConnectionStatus,
	resolveEndpoints,
	resolveFastDefault,
	resolveMappedModels,
	resolvePauseDefault,
	resolveSavedModels,
	resolveTpsDefault,
	saveConfigFile,
	tightenSavedFiles,
	UNKNOWN_WINDOW,
	withSessionAffinity,
} from "./lib.ts";
import type { PauseController } from "./pause.ts";
import { pauseController, readPauseSetting, waitForPauseToEnd } from "./pause.ts";
import { registerPauseFooter } from "./pause-footer.ts";
import {
	modelTransportBindingOf,
	type SentAttemptHandle,
	type StreamTransportConfig,
	type TurnOutcomeEvent,
	withModelTransportBinding,
	wrapStreamWithProtocol3,
} from "./protocol3-transport.ts";
import { createReadingsCatalog, type ReadingsCatalog, ReadingsClient } from "./readings/index.ts";
import { registerTransientNetworkErrorRetry } from "./retry.ts";
import { registerRouteCommand } from "./route.ts";
import { answeringAdds, registerAnswerSettlement } from "./settle.ts";
import {
	changeLines,
	type ListChanges,
	listChanges,
	type ProcessStart,
	processStart,
	type StartConnection,
	type StartRecord,
	setStartRecord,
	startRecord,
	withStartConnection,
} from "./start.ts";
import { type ListRead, registerThinkingLevelGuard } from "./thinking-levels.ts";
import registerTpsStatus from "./tps.ts";
import { routesOfSources, UpstreamsAnnouncer, wrapNativeApiProvider } from "./upstreams.ts";
import { CacheLifetimes, registerWarmGuard } from "./warm-guard.ts";

class ConfigPersistenceError extends Error {
	constructor(cause: unknown) {
		const message = cause instanceof Error ? cause.message : String(cause);
		super(`Failed to save ${CONFIG_FILE_NAME}: ${message}`, { cause });
		this.name = "ConfigPersistenceError";
	}
}

interface RefreshResult {
	modelCount: number;
	modelsUrl: string;
	/** What the list read changes against the models in use (`/provimux-refresh`'s report). */
	changes?: ListChanges;
	/** Reasoning models whose effort switch or default effort providers.dev does not publish (the report's lines). */
	effortGaps?: EffortGap[];
	/** A login's list was registered: the running Pi had no Provimux model (start.ts). */
	registered?: boolean;
}

/** How long a one-shot run refused at its first prompt waits for the start's list read to finish and be saved. */
export const START_READ_WAIT_MS = 5_000;
/**
 * How long the start waits for the server's list (and providers.dev's values) when a saved list could serve instead:
 * past it, the saved list is registered, and the list read, when it comes, is saved for the next start.
 */
export const START_LIST_WAIT_MS = 3_000;

/** One list read at a time: a newer one (a refresh, a login) aborts the one before, whose list is then not saved. */
class ListReadCoordinator {
	private generation = 0;
	private activeController: AbortController | undefined;
	private stopped = false;

	begin(): { generation: number; signal: AbortSignal } {
		this.activeController?.abort();
		const controller = new AbortController();
		this.activeController = controller;
		this.generation += 1;
		return { generation: this.generation, signal: controller.signal };
	}

	isCurrent(generation: number): boolean {
		return !this.stopped && this.generation === generation;
	}

	stop(): void {
		this.stopped = true;
		this.activeController?.abort();
		this.activeController = undefined;
		this.generation += 1;
	}
}

function logWarn(message: string): void {
	console.warn(`[pi-provimux] ${message}`);
}

function logInfo(message: string): void {
	console.info(`[pi-provimux] ${message}`);
}

const COMPAT_COORDINATOR_KEY = Symbol.for("pi-provimux.compat-coordinator");
export const COMPAT_SOURCE_ID = "pi-provimux-global";

interface CompatRegistrationEntry {
	instanceId: string;
	transport: StreamTransportConfig;
	rawStream: ProvimuxCodexStreamSimple;
	rawStreamSimple: ProvimuxCodexStreamSimple;
}

interface CompatCoordinator {
	stack: CompatRegistrationEntry[];
}

function getCompatCoordinator(): CompatCoordinator {
	const globalState = globalThis as unknown as { [COMPAT_COORDINATOR_KEY]?: CompatCoordinator };
	if (!globalState[COMPAT_COORDINATOR_KEY]) {
		globalState[COMPAT_COORDINATOR_KEY] = { stack: [] };
	}
	return globalState[COMPAT_COORDINATOR_KEY]!;
}

export function resetCompatCoordinator(): void {
	const coordinator = getCompatCoordinator();
	coordinator.stack = [];
}

function buildOAuthCredentials(baseUrlInput: string, apiKey: string): OAuthCredentials {
	return {
		refresh: encodeRefreshMeta(baseUrlInput),
		access: apiKey,
		expires: Date.now() + CREDENTIAL_TTL_MS,
	};
}

function resolveDefaultBaseUrl(agentDir: string): string {
	let fileBaseUrl: string | undefined;
	try {
		fileBaseUrl = loadConfigFile(agentDir).baseUrl;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") {
			logWarn(`failed to read ${CONFIG_FILE_NAME}: ${err.message}`);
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

	// An address Pi cannot read is asked again, before the key: as for a server that does not answer.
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
			// Enter must not keep an address that cannot work.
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

/**
 * Reads and saves the list of a connection for /login, and registers it only where the running Pi has no Provimux model
 * (start.ts).
 */
type ConnectionLoader = (
	connection: { baseUrlInput: string; apiKey: string },
	options: { login?: boolean },
) => Promise<RefreshResult | undefined>;

function createOAuthHandlers(options: { agentDir: string; defaultBaseUrl: string; load: ConnectionLoader }) {
	const { agentDir, defaultBaseUrl, load } = options;

	return {
		name: PROVIDER_NAME,

		async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
			let promptDefaultBaseUrl = resolveDefaultBaseUrl(agentDir) || defaultBaseUrl;

			// Final login step: validate by calling /v1/models.
			// HTTP 200 (even with an empty catalog) means success; otherwise re-prompt.
			while (true) {
				const { baseUrlInput, apiKey } = await promptConnection(callbacks, promptDefaultBaseUrl);

				callbacks.onProgress?.("Checking the address and the key: asking the server for its model list...");
				try {
					// A login's list replaces the saved one: nothing of another key's or another address's list is kept.
					const result = await load({ baseUrlInput, apiKey }, { login: true });
					if (!result) throw new Error("Model refresh was superseded by a newer request.");

					logInfo(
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
					logWarn(`login validation failed: ${message}`);
					if (error instanceof ConfigPersistenceError) {
						callbacks.onProgress?.(message);
						throw error;
					}
					callbacks.onProgress?.(
						`Could not log in with this address and key: ${message}\nEnter the address and the key again.`,
					);
					// Keep last baseUrl as the next default so retyping is easier.
					promptDefaultBaseUrl = baseUrlInput || promptDefaultBaseUrl;
				}
			}
		},

		async refreshToken(): Promise<OAuthCredentials> {
			throw new Error(`This ${PROVIDER_NAME} login expired. Run /login ${PROVIDER_NAME} to sign in again.`);
		},

		getApiKey(): string {
			return startRecord(agentDir)?.connection?.apiKey ?? "";
		},
	};
}

/**
 * A stream of this provider's models, each request sent with the start's address and key together (start.ts), whatever
 * the model object and the credentials Pi passes say now.
 */
function startConnectionStream(
	stream: ProvimuxCodexStreamSimple,
	getConnection: () => StartConnection | undefined,
): ProvimuxCodexStreamSimple {
	return (model, context, options) => {
		const pinned = withStartConnection(model, options, getConnection());
		return stream(pinned.model, context, pinned.options);
	};
}

/** The models last registered: an answer's settlement reads its model's format from here. */
let registeredModels = new Map<string, PiProviderModel>();

function registerProvider(
	pi: ExtensionAPI,
	options: {
		baseUrlInput: string;
		apiKey?: string;
		models?: PiProviderModel[];
		defaultBaseUrl: string;
		agentDir: string;
		streamSimple: ProvimuxCodexStreamSimple;
		load: ConnectionLoader;
		nativeTransport: StreamTransportConfig;
	},
): void {
	const { baseUrlInput, apiKey, models, defaultBaseUrl, agentDir, streamSimple, load, nativeTransport } = options;

	const endpoints = resolveEndpoints(baseUrlInput);
	if (models) registeredModels = new Map(models.map((model) => [model.id, model]));
	const oauth = createOAuthHandlers({ agentDir, defaultBaseUrl, load });
	const requestKey = () => startRecord(agentDir)?.connection?.apiKey;
	const builtinClassify = models?.some((model) => model.decisions === true)
		? builtinProviders().find((provider) => provider.id === "openai")?.classify
		: undefined;
	const classify: typeof builtinClassify =
		builtinClassify &&
		((model, context, options) => {
			// Use the chat adapters' startup key, including any --api-key Pi applied after registration.
			const key = requestKey();
			return builtinClassify(model, context, key === undefined ? options : { ...options, apiKey: key });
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
				withModelTransportBinding(
					{ ...withSessionAffinity(model), baseUrl: endpoints.messagesBaseUrl },
					nativeTransport,
				),
			];
		}
		if (model.api === OPENAI_RESPONSES_API) {
			return [withModelTransportBinding({ ...model, baseUrl: endpoints.responsesBaseUrl }, nativeTransport)];
		}
		return [model];
	});

	// Replace any previous registration so an earlier ambient apiKey does not linger
	// via registerProvider merge semantics and reintroduce the auth-type selector.
	pi.unregisterProvider(PROVIDER_ID);

	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl: endpoints.inferenceBaseUrl,
		api: PROVIMUX_CODEX_API,
		streamSimple,
		// The account login handles both the gateway URL and the key.
		oauth,
		...(apiKey ? { apiKey } : {}),
		...(models?.length ? { models: modelsForPi } : {}),
		...(classify ? { classifiers: { "openai-decisions": { classify } } } : {}),
	});
}

/**
 * Pi marks a window it does not know as 0 (UNKNOWN_WINDOW), and most of Pi reads it so. Pi 1.7.0's check after an
 * answer does not: `_checkCompaction` compacts when `tokens > window - reserve`, which with a window of 0 holds after
 * every answer of a session long enough to compact. That compaction (reason "threshold") is cancelled for this
 * provider's models of an unknown window; one Pi asks for after a context overflow, and `/compact`, go ahead.
 */
export function registerUnknownWindowGuard(pi: ExtensionAPI, providerId: string): void {
	pi.on("session_before_compact", (event, ctx) => {
		const model = ctx.model;
		if (event.reason !== "threshold" || model?.provider !== providerId) return undefined;
		return model.contextWindow === UNKNOWN_WINDOW ? { cancel: true } : undefined;
	});
}

export function registerPauseCommands(options: {
	pi: ExtensionAPI;
	agentDir: string;
	pauseMode: PauseController;
}): void {
	const { pi, agentDir, pauseMode } = options;

	const setPause = async (
		enabled: boolean,
		commandName: string,
		args: string,
		ctx: ExtensionContext,
	): Promise<void> => {
		if (args.trim()) {
			ctx.ui.notify(
				`/${commandName} takes no arguments, so it did not run. Type /${commandName} on its own.`,
				"error",
			);
			return;
		}

		// As saved now: another Pi window may have paused or continued since this one last looked.
		const wasPaused = readPauseSetting(agentDir, pauseMode.isEnabled());
		try {
			saveConfigFile(agentDir, { pause: enabled });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(
				`Could not save the pause in ${CONFIG_FILE_NAME}: ${message}. This window's pause stays as it was.`,
				"error",
			);
			return;
		}

		pauseMode.setEnabled(enabled);
		const text = enabled
			? wasPaused
				? "Requests were already paused. Type /continue to let them go."
				: "Requests are paused: each new request Pi sends to a model waits until you type /continue, in every Pi window with pi-provimux that shares this agent folder, also after a restart. An answer already streaming is not stopped."
			: wasPaused
				? "Requests continue: each window holding a request checks about every 0.2 seconds and then lets it go."
				: "Requests were not paused.";
		ctx.ui.notify(text, "info");
	};

	pi.registerCommand("pause", {
		description:
			"Hold each new model request Pi sends, in every Pi window with pi-provimux that shares this agent folder, until you type /continue",
		handler: async (args, ctx) => setPause(true, "pause", args, ctx),
	});

	pi.registerCommand("continue", {
		description: "Let the requests held by /pause go out again",
		handler: async (args, ctx) => setPause(false, "continue", args, ctx),
	});
}

export function registerPauseGuard(options: { pi: ExtensionAPI; agentDir: string; pauseMode: PauseController }): void {
	const { pi, agentDir, pauseMode } = options;
	pi.on("before_provider_request", async () => {
		await waitForPauseToEnd(agentDir, pauseMode);
	});
}

/**
 * `/fast` and `/ultrafast`: the tier each request asks for switches at once, and the choice is saved for later starts.
 * Nothing is registered again (start.ts): the models keep the prices registered at the start, and each answer that names
 * its entry is counted at the tier its request sent (settle.ts).
 */
export function registerFastCommands(options: {
	pi: ExtensionAPI;
	agentDir: string;
	providerId: string;
	fastMode: FastModeController;
	onStatusChange?: (ctx: ExtensionContext) => void;
}): void {
	const { pi, agentDir, providerId, fastMode, onStatusChange } = options;

	const createCommand = (
		name: string,
		label: string,
		selected: Exclude<FastPreference, false>,
		description: string,
		otherLabel: string,
	) => ({
		description,
		handler: async (args: string, ctx: ExtensionContext) => {
			if (args.trim()) {
				ctx.ui.notify(
					`/${name} takes no arguments, so it did not run. Type /${name} on its own to turn ${label} mode on or off.`,
					"error",
				);
				return;
			}

			const previousPreference = fastMode.getPreference();
			const preference = previousPreference === selected ? false : selected;
			try {
				saveConfigFile(agentDir, { fast: preference });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`Could not save ${label} mode in ${CONFIG_FILE_NAME}: ${message}. ${label} mode stays as it was in this window.`,
					"error",
				);
				return;
			}
			fastMode.setPreference(preference);
			onStatusChange?.(ctx);

			const currentModel = ctx.model;
			const sent =
				currentModel !== undefined && currentModel.provider === providerId
					? fastMode.serviceTierUnder(currentModel.id, preference)
					: undefined;
			const tier = selected === "ultrafast" ? "Ultra Fast" : "priority";
			const unpriced =
				sent !== undefined && currentModel !== undefined && fastMode.isTierPriceUnknown(currentModel.id, sent)
					? ` providers.dev publishes no price for that tier on ${currentModel.id}: price unknown, counted as 0.`
					: "";
			const instead =
				previousPreference !== false && preference !== false ? ` (in place of ${otherLabel} mode)` : "";
			if (preference === false) {
				ctx.ui.notify(
					`${label} mode is off, saved for later starts: requests no longer ask for a faster service tier.`,
					"info",
				);
			} else if (sent !== undefined && currentModel) {
				ctx.ui.notify(
					`${label} mode is on, saved for later starts${instead}: requests to ${currentModel.id} ask the server for its ${tier} service tier, which can cost more.${unpriced} Type /${name} again to turn it off.`,
					"info",
				);
			} else {
				const current = !currentModel
					? "no model is selected"
					: currentModel.provider !== providerId
						? `the current model (${currentModel.id}) is not a Provimux model, so its requests stay as they are`
						: fastMode.isTierSupportUnknown(currentModel.id)
							? `${label} is unavailable for the current model (${currentModel.id}): an account the server may answer it from names no providers.dev entry (or the entries it names disagree), so whether that account supports the ${tier} tier is unknown, and the tier is not sent`
							: `the current model (${currentModel.id}) is not asked for the ${tier} tier (its providers.dev entry does not offer it, or it is sent in Claude's own format or with Pi's OpenAI Responses adapter), so its requests stay as they are`;
				ctx.ui.notify(
					`${label} mode is on, saved for later starts${instead}, but ${current}. It applies to the Provimux models whose providers.dev entry offers that service tier, except those sent in Claude's own format or with Pi's OpenAI Responses adapter. Type /${name} again to turn it off.`,
					"warning",
				);
			}
		},
	});
	pi.registerCommand(
		"fast",
		createCommand(
			"fast",
			"Fast",
			true,
			"Turn Fast mode on or off, saved for later starts: asks for the server's priority service tier on Provimux models whose entry lists a service tier, which can cost more",
			"Ultra Fast",
		),
	);
	pi.registerCommand(
		"ultrafast",
		createCommand(
			"ultrafast",
			"Ultra Fast",
			"ultrafast",
			"Turn Ultra Fast mode on or off, saved for later starts: asks for the server's Ultra Fast service tier on Provimux models whose entry lists a service tier, which can cost more",
			"Fast",
		),
	);
}

/** The refresh command. */
export const REFRESH_COMMAND = "provimux-refresh";
/** How a report of a list saved for the next start ends: a running Pi never registers it (start.ts). */
export const RESTART_TO_USE = "Restart Pi to use them: this window keeps the models and the values it started with.";

export function registerRefreshCommand(options: {
	pi: ExtensionAPI;
	agentDir: string;
	/** Reads the list for the connection and saves it, registering nothing; undefined when a newer read superseded it. */
	onRefresh: (connection: ResolvedConnection) => Promise<RefreshResult | undefined>;
}): void {
	const { pi, agentDir, onRefresh } = options;

	const refreshHandler =
		(name: string) =>
		async (args: string, ctx: ExtensionContext): Promise<void> => {
			if (args.trim()) {
				ctx.ui.notify(`/${name} takes no arguments, so it did not run. Type /${name} on its own.`, "error");
				return;
			}

			const status = resolveConnectionStatus(agentDir);
			if (!status.connection) {
				ctx.ui.notify(
					status.invalidAddress || status.keyHeldFor || status.unboundKey
						? `${describeMissingConnection(status)} Until then there is no model list to read.`
						: `${PROVIDER_NAME} has no key set up (no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY), so there is no model list to read. Type /login ${PROVIDER_NAME} (or /login ${PROVIDER_ID}) and enter your server's address and key.`,
					"error",
				);
				return;
			}

			try {
				const result = await onRefresh(status.connection);
				if (!result) return;

				const effort = effortGapsReport(result.effortGaps);
				const lines = result.changes ? changeLines(result.changes) : [];
				const read = `Read ${result.modelCount} ${PROVIDER_NAME} models from ${result.modelsUrl} and saved them for the next start.`;
				const text =
					lines.length === 0
						? `${read} They are the models in use here, with the same values.${effort ? `\n${effort}` : ""}`
						: `${read} Against the models in use here:\n${lines.join("\n")}${effort ? `\n${effort}` : ""}\n${RESTART_TO_USE}`;
				ctx.ui.notify(text, "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`Could not read the ${PROVIDER_NAME} models: ${message}. Nothing was saved, and the models in use are unchanged. Check that the server is running, or type /login ${PROVIDER_NAME} to change its address or key.`,
					"error",
				);
			}
		};

	pi.registerCommand(REFRESH_COMMAND, {
		description:
			"Read the model list from your Provimux server now, with every value from providers.dev, save it for the next start, and say what changed against the models in use",
		handler: refreshHandler(REFRESH_COMMAND),
	});
}

export { PROVIMUX_CODEX_API } from "./codex-stream.ts";
export { baseUrlFor, resolveEndpoints, toPiModel } from "./lib.ts";

/** What the start says of the list it registered: once, in the log, before the session's screen. */
function sayLoaded(loaded: MappedModels): void {
	if (
		loaded.protocol &&
		!loaded.protocol.supported &&
		loaded.protocol.reason === "http_406" &&
		loaded.models.length > 0
	) {
		logWarn(
			`the ${PROVIDER_NAME} server refused protocol 3 (HTTP 406, e.g. Home mode or unsupported gateway): prices, windows, output limits, and answer attribution stay unknown (0).`,
		);
	} else if (
		loaded.protocol &&
		!loaded.protocol.supported &&
		loaded.protocol.reason === "not_protocol_3" &&
		loaded.models.length > 0
	) {
		logWarn(
			`the ${PROVIDER_NAME} server does not speak Provimux protocol 3 (older Provimux or plain CLIProxyAPI): prices, windows, output limits, and answer attribution stay unknown (0) until upgraded.`,
		);
	} else if (loaded.namesEntries === false && loaded.models.length > 0) {
		logWarn(
			`the ${PROVIDER_NAME} server names no providers.dev entry for its models (no answer recorded yet): their prices, windows and output limits are unknown (0) until a restart after an answer names its entry.`,
		);
	}
	const providersDev = loaded.providersDev;
	if (providersDev && !providersDev.latest && providersDev.dataset) {
		logWarn(
			`providers.dev: the values are of dataset ${providersDev.dataset} of ${providersDev.generatedAt ?? "an unknown date"}: a later one is published and could not be read whole, so nothing of it is mixed in. It is read again at the next start.`,
		);
	}
}

interface CatalogRead {
	loaded: MappedModels;
	sources?: GatewaySources;
	catalog: ReadingsCatalog;
	readingsClient: ReadingsClient;
}

async function readCatalog(
	agentDir: string,
	connection: StartConnection,
	readingsClient: ReadingsClient,
	options: {
		fastMode: FastPreference;
		claudeMessages: ClaudeMessagesMode;
		signal: AbortSignal;
		shouldCommit: () => boolean;
	},
): Promise<CatalogRead> {
	let sources: GatewaySources | undefined;
	const { loaded } = await resolveMappedModels(agentDir, connection.baseUrlInput, connection.apiKey, {
		...options,
		forceRefresh: true,
		replaceCache: true,
		readingsClient,
		readSources: async (url, apiKey, timeoutMs, signal) => {
			const listed = await fetchGatewaySources(url, apiKey, timeoutMs, signal);
			sources = listed;
			return listed;
		},
	});
	return { loaded, sources, catalog: readingsClient.getCatalog(), readingsClient };
}

function recordOf(
	{ loaded, sources, catalog, readingsClient }: CatalogRead,
	connection: StartConnection,
	options: { holdForRebind?: boolean; offline?: boolean } = {},
): StartRecord {
	const hold = options.holdForRebind === true;
	const effectiveSources = hold
		? rebindPendingSources(sources?.owners)
		: (sources ?? (options.offline ? emptyGatewaySources("offline_no_protocol_3") : undefined));
	return {
		models: loaded.models,
		sources: effectiveSources,
		...(hold && sources ? { startupSources: sources } : {}),
		catalog,
		readingsClient,
		connection,
		initialApiKey: connection.apiKey,
		listsCredentials: hold ? false : loaded.listsCredentials,
		protocol: effectiveSources?.protocol ?? loaded.protocol,
		keeperPinSupported: hold ? false : (effectiveSources?.keeperPinSupported ?? false),
	};
}

/** Finish a late read in the process even if the extension copy that started it has been reloaded. */
function finishLateRead(state: ProcessStart, record: StartRecord, late: CatalogRead): void {
	const models = record.models ?? [];
	const keyRebound = record.initialApiKey !== undefined && record.connection?.apiKey !== record.initialApiKey;
	if (!keyRebound && !models.some((model) => (model.route?.length ?? 0) > 0) && late.sources?.read) {
		if (record.protocol && !record.protocol.supported && record.protocol.reason === "rebind_pending") {
			record.startupSources = late.sources;
		} else {
			record.sources = late.sources;
			record.protocol = late.sources.protocol;
			record.keeperPinSupported = late.sources.keeperPinSupported;
		}
	}
	if (record.catalog.snapshot === null && late.catalog.snapshot !== null) {
		record.catalog = late.catalog;
	}

	const lines = changeLines(listChanges(models, late.loaded.models));
	if (lines.length > 0) {
		state.notice = `The ${PROVIDER_NAME} server's model list came after the start, so this window uses the list saved before. The list read is saved for the next start; against the models in use here:\n${lines.join("\n")}\n${RESTART_TO_USE}`;
	}
	for (const listener of state.listeners) listener();
}

async function loadStart(
	agentDir: string,
	state: ProcessStart,
	fastMode: FastPreference,
	offline: boolean,
): Promise<StartRecord> {
	const readingsClient = new ReadingsClient({ agentDir, offline: () => offline, onWarning: logWarn });
	const initialCatalog = readingsClient.getCatalog();
	let record: StartRecord = {
		catalog: initialCatalog,
		readingsClient,
		protocol: { supported: false, reason: offline ? "offline_no_protocol_3" : "not_configured" },
		keeperPinSupported: false,
	};
	const holdForRebind = hasCliApiKeyFlag();
	try {
		const status = resolveConnectionStatus(agentDir);
		if (!status.connection) {
			if (status.invalidAddress || status.keyHeldFor || status.unboundKey) {
				logWarn(describeMissingConnection(status));
			} else {
				logInfo(
					`not configured yet. Use /login ${PROVIDER_NAME} or /login ${PROVIDER_ID}. ` +
						`Menu path: /login → Sign in with an account → ${PROVIDER_NAME}. ` +
						`Or set ${CONFIG_FILE_NAME} / PROVIMUX_API_KEY.`,
				);
			}
			return record;
		}

		const connection = status.connection;
		const claudeMessages = resolveClaudeMessagesDefault(agentDir);
		const saved = resolveSavedModels(agentDir, connection.baseUrlInput, connection.apiKey, {
			fastMode,
			claudeMessages,
			anyMode: offline,
			catalog: initialCatalog,
		});
		const keep = (read: CatalogRead) => {
			sayLoaded(read.loaded);
			return recordOf(read, connection, { holdForRebind, offline });
		};
		if (offline) {
			if (!saved) throw new OfflineNoCacheError(connection.baseUrlInput);
			record = keep({ loaded: saved, catalog: initialCatalog, readingsClient });
			return record;
		}

		const controller = new AbortController();
		const begunAt = state.saves;
		const shouldCommit = () => state.saves === begunAt && !controller.signal.aborted;
		const fresh = readCatalog(agentDir, connection, readingsClient, {
			fastMode,
			claudeMessages,
			signal: controller.signal,
			shouldCommit,
		});
		if (!saved) {
			record = keep(await fresh);
			return record;
		}

		let timer: NodeJS.Timeout | undefined;
		const outcome = await Promise.race([
			fresh.then(
				(read) => ({ read }),
				() => null,
			),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), START_LIST_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		record = keep(outcome?.read ?? { loaded: saved, catalog: initialCatalog, readingsClient });
		if (outcome === undefined) {
			const fallback = record;
			state.pending = {
				abort: () => controller.abort(),
				promise: fresh.then(
					(late) => {
						if (!shouldCommit() || state.record !== fallback) return false;
						finishLateRead(state, fallback, late);
						return true;
					},
					() => false,
				),
			};
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof OfflineNoCacheError) {
			logWarn(
				`${message}: no ${PROVIDER_NAME} models are registered, and nothing was sent. Start Pi without --offline, or type /provimux-refresh to save the server's list, then restart Pi.`,
			);
		} else if (isUnauthorizedModelsError(error)) {
			logWarn(`models request unauthorized (${message}). Use /login ${PROVIDER_NAME} to reconfigure.`);
		} else {
			logWarn(
				`failed to load models (${message}). When the server answers, restart Pi; or use /login ${PROVIDER_NAME}, or check ${CONFIG_FILE_NAME} / PROVIMUX_* env vars.`,
			);
		}
	} finally {
		setStartRecord(state, record);
	}
	return record;
}

const RENAME_NOTICE =
	"The provider rename option was removed. Models now register under provimux. If your gateway login is saved under the old name, run /login Provimux and remove the old entry from auth.json yourself if needed.";

export default async function (pi: ExtensionAPI): Promise<void> {
	const agentDir = getAgentDir();
	// provimux.json can hold the client key: owner-only, also when an older version wrote it 0644.
	tightenSavedFiles(agentDir);
	/**
	 * This process's start (start.ts), shared by every copy of the extension it loads: an earlier session's, the copy
	 * before `/reload`, another SDK session's.
	 */
	const startState = processStart(agentDir, (start) => {
		if (hasLegacyProviderRename(agentDir)) {
			logWarn(RENAME_NOTICE);
			start.renameNoticePending = true;
		}
	});
	// An address Pi cannot read (PROVIMUX_BASE_URL, provimux.json) must not stop the extension: /login still works.
	let defaultBaseUrl = resolveDefaultBaseUrl(agentDir);
	try {
		resolveEndpoints(defaultBaseUrl);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(
			`the address "${defaultBaseUrl}" is not one Pi can use (${message}); registering with ${DEFAULT_BASE_URL} until /login ${PROVIDER_NAME} sets one.`,
		);
		defaultBaseUrl = DEFAULT_BASE_URL;
	}
	// Pi started offline: nothing is sent at start or in the background (the saved list only).
	const offline = isPiOffline();

	// The elapsed/TPS footer ships inside this entry point so pi lists the package once.
	let tpsEnabled = true;
	try {
		tpsEnabled = resolveTpsDefault(agentDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`invalid TPS configuration (${message}); using tps=true`);
	}
	if (tpsEnabled) registerTpsStatus(pi);

	let pauseEnabled = false;
	try {
		pauseEnabled = resolvePauseDefault(agentDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`invalid pause configuration (${message}); using pause=false`);
	}
	pauseController.setEnabled(pauseEnabled);
	// The pause in the footer: shown exactly while this window's guard holds requests (what the orange label reads).
	registerPauseFooter(pi, pauseController);
	registerPauseCommands({ pi, agentDir, pauseMode: pauseController });
	registerPauseGuard({ pi, agentDir, pauseMode: pauseController });

	const proactiveCompaction = new ProactiveCompactionController(agentDir, PROVIDER_ID);
	proactiveCompaction.register(pi);

	// The tier each request asks for: the saved choice, switched at once by /fast and /ultrafast. The prices registered
	// stay those of the start's mode (start.ts).
	let fastPreference: FastPreference = false;
	try {
		fastPreference = resolveFastDefault(agentDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`invalid Fast configuration (${message}); using fast=false`);
	}
	// Claim the process's startup read before the first await, so another SDK session shares the first caller's read.
	if (!startState.record && !startState.starting)
		startState.starting = loadStart(agentDir, startState, fastPreference, offline);
	const fastMode = new FastModeController(fastPreference);
	const listReads = new ListReadCoordinator();
	const instanceId = `${PROVIDER_ID}-${randomUUID()}`;
	const gateway = new GatewayState();
	const dispatchListeners = new Set<(handle: SentAttemptHandle) => void>();
	const outcomeListeners = new Set<(event: TurnOutcomeEvent) => void>();
	const subscribeDispatches = (listener: (handle: SentAttemptHandle) => void) => {
		dispatchListeners.add(listener);
		return () => dispatchListeners.delete(listener);
	};
	const emitDispatch = (handle: SentAttemptHandle) => {
		for (const listener of dispatchListeners) {
			try {
				listener(handle);
			} catch {
				// Observer never stops a request.
			}
		}
	};
	const emitOutcome = (event: TurnOutcomeEvent) => {
		for (const listener of outcomeListeners) {
			try {
				listener(event);
			} catch {
				// Listener never stops stream settlement.
			}
		}
	};
	const makeTransportConfig = (isCodex: boolean): StreamTransportConfig => ({
		providerId: PROVIDER_ID,
		isProtocol3: () => gateway.isProtocol3(),
		getApiKey: () => startState.record?.connection?.apiKey,
		isCodex,
		onDispatch: emitDispatch,
		onOutcome: emitOutcome,
	});
	const codexTransport = makeTransportConfig(true);
	// Compat calls carry the caller's own apiKey and must never be overwritten by another session's startup key.
	const codexCompatTransport: StreamTransportConfig = { ...codexTransport, getApiKey: undefined };
	const nativeTransport = makeTransportConfig(false);

	/** The patched Codex module's instance-scoped socket closer. */
	let closeCodexWebSockets: ((sessionId?: string) => void) | undefined;
	let streamLoadError: string | undefined;
	let streamSimple: ProvimuxCodexStreamSimple = () => {
		const suffix = streamLoadError ? `: ${streamLoadError}` : "";
		throw new Error(
			`Codex protocol stream is unavailable for provider: ${PROVIDER_ID} (api: ${PROVIMUX_CODEX_API})${suffix}`,
		);
	};
	try {
		const streams = await loadProvimuxCodexStreams([PROVIDER_ID], {
			instanceId,
			agentDir,
			resolveServiceTier: (model) =>
				model.provider === PROVIDER_ID ? fastMode.getServiceTierFor(model.id) : undefined,
		});
		proactiveCompaction.setCloseWebSocketSessions(streams.closeOpenAICodexWebSocketSessions);
		closeCodexWebSockets = streams.closeOpenAICodexWebSocketSessions;
		streamSimple = startConnectionStream(
			wrapStreamWithProtocol3(proactiveCompaction.wrapStreamSimple(streams.streamSimple), codexTransport),
			() => startState.record?.connection,
		);

		pi.on("session_shutdown", () => {
			try {
				streams.closeOpenAICodexWebSocketSessions();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logWarn(`failed to close Codex WebSocket sessions on shutdown: ${message}`);
			}
		});

		try {
			const { registerApiProvider, unregisterApiProviders } = await import("@earendil-works/pi-ai/compat");

			const coordinator = getCompatCoordinator();
			const entry: CompatRegistrationEntry = {
				instanceId,
				transport: codexCompatTransport,
				rawStream: wrapStreamWithProtocol3(streams.rawStream, codexCompatTransport),
				rawStreamSimple: wrapStreamWithProtocol3(streams.rawStreamSimple, codexCompatTransport),
			};

			coordinator.stack.push(entry);

			// Compat calls use only per-request options, never the foreground speed preference.
			const createCompatDispatch = (method: "stream" | "streamSimple") =>
				wrapStreamForServiceTier(
					(model, context, options) => {
						const bound = modelTransportBindingOf(model);
						const active =
							model.provider === PROVIDER_ID
								? ((bound && coordinator.stack.find((item) => item.transport === bound)) ??
									coordinator.stack.at(-1))
								: undefined;
						if (!active) {
							throw new Error(
								`No active provider ${method} handler registered for provider: ${model.provider} (api: ${PROVIMUX_CODEX_API})`,
							);
						}
						return active[method === "stream" ? "rawStream" : "rawStreamSimple"](model, context, options);
					},
					(_model, options) => {
						const explicit = options as { serviceTier?: string; fast?: boolean } | undefined;
						const tier = explicit?.serviceTier;
						if (tier === "ultrafast" || tier === "priority") return tier;
						return explicit?.fast === true ? "priority" : undefined;
					},
				);

			unregisterApiProviders(COMPAT_SOURCE_ID);
			registerApiProvider(
				{
					api: PROVIMUX_CODEX_API,
					stream: createCompatDispatch("stream") as StreamFunction<typeof PROVIMUX_CODEX_API>,
					streamSimple: createCompatDispatch("streamSimple") as StreamFunction<
						typeof PROVIMUX_CODEX_API,
						SimpleStreamOptions
					>,
				},
				COMPAT_SOURCE_ID,
			);

			pi.on("session_shutdown", () => {
				const index = coordinator.stack.findIndex((item) => item.instanceId === instanceId);
				if (index !== -1) {
					coordinator.stack.splice(index, 1);
				}
				if (coordinator.stack.length === 0) {
					unregisterApiProviders(COMPAT_SOURCE_ID);
				}
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logWarn(`failed to register compat API provider: ${message}`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		streamLoadError = message;
		logWarn(`failed to load patched codex protocol: ${message}`);
	}

	const fastFooter = new FastFooterController(PROVIDER_ID, fastMode, () =>
		proactiveCompaction.getCompactionSettings(),
	);
	registerFastCommands({
		pi,
		agentDir,
		providerId: PROVIDER_ID,
		fastMode,
		onStatusChange: (ctx) => fastFooter.refresh(ctx),
	});
	fastFooter.register(pi);

	const emptyCatalog = createReadingsCatalog(null, []);
	const currentCatalog = (): ReadingsCatalog => startState.record?.catalog ?? emptyCatalog;
	let listsCredentials = false;

	const loginLoad: ConnectionLoader = async (connection, options) => {
		const read = await readList(connection, { login: options.login });
		if (!read) return undefined;
		const registerNow = !startState.record?.models?.length;
		if (registerNow) {
			const record = recordOf(read, connection);
			setStartRecord(startState, record);
			registerStart(record);
		}
		return {
			modelCount: read.loaded.models.length,
			modelsUrl: read.loaded.modelsUrl,
			effortGaps: read.loaded.effortGaps ?? [],
			registered: registerNow,
		};
	};
	const providerOptions = {
		defaultBaseUrl,
		agentDir,
		streamSimple,
		load: loginLoad,
		nativeTransport,
	};

	// Always register oauth so the provider is visible in /login immediately after install.
	registerProvider(pi, {
		...providerOptions,
		baseUrlInput: startState.record?.connection?.baseUrlInput ?? defaultBaseUrl,
	});
	registerTransientNetworkErrorRetry(pi, PROVIDER_ID);
	const settleStartRead = async (): Promise<ListRead> => {
		const startRead = startState.pending?.promise;
		if (!startRead) return undefined;
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), START_READ_WAIT_MS);
		});
		try {
			return (await Promise.race([startRead, late])) ? "saved" : "unsaved";
		} finally {
			clearTimeout(timer);
		}
	};
	registerThinkingLevelGuard(pi, PROVIDER_ID, undefined, undefined, undefined, () => settleStartRead());
	registerUnknownWindowGuard(pi, PROVIDER_ID);
	registerAnswerSettlement(pi, {
		providerId: PROVIDER_ID,
		catalog: currentCatalog,
		adds: (modelId, account) => answeringAdds(gateway.sources()?.accounts.get(modelId), account),
		onSettled: (modelId, priceUnknown) => fastMode.setAnswerPriceUnknown(modelId, priceUnknown),
	});
	const lifetimes = new CacheLifetimes({
		rows: (modelId) => gateway.sources()?.accounts.get(modelId),
		catalog: currentCatalog,
	});
	registerWarmGuard(pi, {
		providerId: PROVIDER_ID,
		lifetimes,
		registered: (modelId) => registeredModels.get(modelId),
		subscribeDispatches,
	});
	const upstreams = new UpstreamsAnnouncer(
		pi,
		PROVIDER_ID,
		() => (offline ? null : (startState.record?.connection ?? null)),
		async () => {
			const sources = gateway.sources();
			return sources.protocol.supported
				? routesOfSources(sources)
				: { owners: Object.create(null), accounts: Object.create(null) };
		},
		gateway,
	);
	upstreams.register();
	const onOutcome = (event: TurnOutcomeEvent) => upstreams.onTurnOutcome(event);
	outcomeListeners.add(onOutcome);
	pi.on("session_shutdown", () => {
		outcomeListeners.delete(onOutcome);
	});

	let answeredEnabled = true;
	try {
		answeredEnabled = resolveAnsweredDefault(agentDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`invalid answered configuration (${message}); using answered=true`);
	}
	if (answeredEnabled) registerAnsweredFooter(pi, PROVIDER_ID, () => listsCredentials || upstreams.namesAnswers());

	try {
		const { getApiProvider } = await import("@earendil-works/pi-ai/compat");
		for (const api of [ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API]) {
			const release = wrapNativeApiProvider(PROVIDER_ID, getApiProvider, api, nativeTransport);
			pi.on("session_shutdown", () => release());
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`what answered Claude Messages and OpenAI Responses requests is not told: ${message}`);
	}

	let activeContext: ExtensionContext | undefined;
	let latestStaleModelIds: string[] = [];
	let notifiedStaleModelId: string | undefined;

	const checkAndNotifyStaleModel = (ctx: ExtensionContext): void => {
		try {
			const currentModel = ctx.model;
			const configured = loadConfiguredDefaultSettings(agentDir);
			const affectedStaleId = latestStaleModelIds.find(
				(staleId) =>
					(currentModel && currentModel.provider === PROVIDER_ID && currentModel.id === staleId) ||
					isModelReferencedAsDefault(configured, staleId, PROVIDER_ID),
			);

			if (affectedStaleId) {
				if (notifiedStaleModelId !== affectedStaleId) {
					notifiedStaleModelId = affectedStaleId;
					ctx.ui.notify(
						`Model '${affectedStaleId}' was missing from the ${PROVIDER_NAME} server's list when its list was last read; Pi keeps it from the saved list for a while.`,
						"warning",
					);
				}
			} else {
				notifiedStaleModelId = undefined;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("is stale after session replacement or reload")) {
				activeContext = undefined;
				return;
			}
			throw error;
		}
	};
	const sayLate = (ctx: ExtensionContext): void => {
		if (!startState.notice) return;
		try {
			ctx.ui.notify(startState.notice, "info");
			startState.notice = undefined;
		} catch {
			// A replacement session can still show the notice.
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.hasUI && startState.renameNoticePending) {
			ctx.ui.notify(RENAME_NOTICE, "warning");
			startState.renameNoticePending = false;
		}
		const record = startState.record;
		const connection = record?.connection;
		const registry = ctx.modelRegistry;
		if (record && connection && registry?.getProviderAuthStatus) {
			// Pi applies --api-key after loading extensions. Capture the runtime key once on first session_start
			// and rebind/invalidate startup forecasts fail-closed before the first turn.
			startState.requestKeyReady ??= (async () => {
				const notifyAll = () => {
					for (const listener of startState.listeners) listener();
				};
				const releaseHeldStartup = () => {
					if (record.protocol?.supported !== false || record.protocol.reason !== "rebind_pending") return;
					const released =
						record.startupSources ?? emptyGatewaySources(offline ? "offline_no_protocol_3" : "unreachable");
					record.sources = released;
					record.startupSources = undefined;
					record.protocol = released.protocol;
					record.keeperPinSupported = released.keeperPinSupported;
					record.listsCredentials = released.accounts.size > 0;
					notifyAll();
				};
				const status = registry.getProviderAuthStatus(PROVIDER_ID);
				const allModels = typeof registry.getAll === "function" ? registry.getAll() : [];
				const model =
					ctx.model?.provider === PROVIDER_ID
						? ctx.model
						: allModels.find((candidate) => candidate.provider === PROVIDER_ID);
				let runtimeKey: string | undefined;
				if (status.source === "runtime" && model) {
					const auth = await registry.getApiKeyAndHeaders(model);
					if (auth.ok && auth.apiKey) runtimeKey = auth.apiKey;
				}
				const initialKey = record.initialApiKey ?? connection.apiKey;
				if (!runtimeKey || runtimeKey === initialKey) {
					releaseHeldStartup();
					return;
				}
				// Synchronously clear initialKey-scoped forecasts into rebind_pending so no consumer reads stale answered[].
				connection.apiKey = runtimeKey;
				const owners = record.sources?.owners ?? record.startupSources?.owners;
				const pending = rebindPendingSources(owners);
				record.sources = pending;
				record.startupSources = undefined;
				record.protocol = pending.protocol;
				record.keeperPinSupported = false;
				record.listsCredentials = false;
				notifyAll();

				if (offline) {
					const failClosed = emptyGatewaySources("offline_key_changed", { owners });
					record.sources = failClosed;
					record.protocol = failClosed.protocol;
					record.keeperPinSupported = false;
					notifyAll();
					return;
				}

				const endpoints = resolveEndpoints(connection.baseUrlInput);
				const rebound = await fetchGatewaySources(endpoints.plainModelsUrl, runtimeKey, START_LIST_WAIT_MS);
				if (rebound.protocol.supported) {
					const refs = [...new Set([...rebound.accounts.values()].flatMap(namedEntriesOf))];
					if (refs.length > 0) {
						try {
							await record.readingsClient.ensureProviders(providersOfRefs(refs));
						} catch {
							// Keep existing catalog; unheld entries settle conservatively as unknown.
						}
					}
					record.catalog = record.readingsClient.getCatalog();
					record.sources = rebound;
					record.protocol = rebound.protocol;
					record.keeperPinSupported = rebound.keeperPinSupported;
					record.listsCredentials = rebound.accounts.size > 0;
				} else {
					record.sources = rebound;
					record.protocol = rebound.protocol;
					record.keeperPinSupported = false;
					record.listsCredentials = false;
				}
				notifyAll();
			})();
			await startState.requestKeyReady;
		}
		activeContext = ctx;
		checkAndNotifyStaleModel(ctx);
		sayLate(ctx);
	});
	const onLate = (): void => {
		const sources = startState.record?.sources;
		if (sources && sources !== gateway.sources()) gateway.set(sources);
		if (startState.record?.listsCredentials !== undefined) listsCredentials = startState.record.listsCredentials;
		if (activeContext) sayLate(activeContext);
	};
	pi.on("session_shutdown", (event) => {
		activeContext = undefined;
		notifiedStaleModelId = undefined;
		listReads.stop();
		startState.listeners.delete(onLate);
		if (event?.reason === "quit" && startState.listeners.size === 0) startState.pending?.abort();
	});

	const readList = async (
		connection: { baseUrlInput: string; apiKey: string },
		options: { login?: boolean } = {},
	): Promise<CatalogRead | undefined> => {
		const read = listReads.begin();
		const isCurrent = () => listReads.isCurrent(read.generation);
		const client =
			startState.record?.readingsClient ??
			new ReadingsClient({ agentDir, offline: () => offline, onWarning: logWarn });
		const catalog = await readCatalog(agentDir, connection, client, {
			fastMode: fastMode.getPreference(),
			claudeMessages: resolveClaudeMessagesDefault(agentDir),
			signal: read.signal,
			shouldCommit: isCurrent,
		});
		if (!isCurrent()) return undefined;
		startState.saves++;
		if (options.login) {
			try {
				saveConfigFile(agentDir, {
					baseUrl: connection.baseUrlInput,
					apiKey: connection.apiKey,
					apiKeyFor: connection.baseUrlInput,
				});
			} catch (error) {
				throw new ConfigPersistenceError(error);
			}
		}
		return catalog;
	};

	const registerStart = (record: StartRecord): void => {
		startState.listeners.add(onLate);
		gateway.set(record.sources);
		fastMode.setServiceTiers(record.models ?? []);
		listsCredentials = record.listsCredentials ?? false;
		latestStaleModelIds = (record.models ?? []).filter((model) => model.stale).map((model) => model.id);
		if (record.models && record.models.length > 0) {
			registerProvider(pi, {
				...providerOptions,
				baseUrlInput: record.connection?.baseUrlInput ?? defaultBaseUrl,
				apiKey: record.connection?.apiKey,
				models: record.models,
			});
		}
	};

	registerRefreshCommand({
		pi,
		agentDir,
		onRefresh: async (currentConnection) => {
			const read = await readList(currentConnection);
			if (!read) return undefined;
			return {
				modelCount: read.loaded.models.length,
				modelsUrl: read.loaded.modelsUrl,
				effortGaps: read.loaded.effortGaps ?? [],
				changes: listChanges(startState.record?.models ?? [], read.loaded.models),
			};
		},
	});

	// Where this conversation is bound on the server, and moving it back to its first route (Provimux only).
	registerRouteCommand({
		pi,
		providerId: PROVIDER_ID,
		providerName: PROVIDER_NAME,
		startConnection: () => startState.record?.connection,
		closeWebSocketSessions: (sessionId) => closeCodexWebSockets?.(sessionId),
		priceNote: (modelId) => {
			const tier = fastMode.getServiceTierFor(modelId);
			if (!tier || !fastMode.isTierPriceUnknown(modelId, tier)) return undefined;
			const label = tier === "ultrafast" ? "Ultra Fast" : "Fast";
			return `Price unknown: this conversation's requests ask for the ${label} tier, and providers.dev publishes no price for it on ${modelId}. Pi counts them at 0.`;
		},
	});

	registerStart(startState.record ?? (await startState.starting!));
}

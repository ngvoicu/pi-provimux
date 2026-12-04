/**
 * Provimux dynamic model provider for pi (works with a Provimux or a plain CLIProxyAPI server).
 *
 * Supports login-style setup via `/login`:
 * 1. Provider is registered as OAuth-only so `/login Provimux` / `/login provimux`
 *    skip the API-key vs account selector and go straight to multi-field prompts
 *    (pi only supports multi-field prompts on the account/OAuth path). pi matches the
 *    reference against the id and the display name ignoring case.
 * 2. Preferred shortcuts: `/login Provimux` or `/login provimux`.
 * 3. Setup prompts for baseUrl + apiKey.
 * 4. Final login step validates credentials via /v1/models?client_version=pi
 *    (HTTP 200 = success even if the catalog is empty; otherwise re-prompt).
 * 5. On success, models/credentials are saved and registered immediately.
 * 6. `/fast` and `/ultrafast` globally control catalog-driven service tier injection.
 *
 * Uses a patched openai-codex-responses implementation that does not require
 * extracting chatgpt_account_id from the API key (plain CPA keys work).
 *
 * Non-interactive setup still works via env vars or ~/.pi/agent/provimux.json.
 */

import type {
	Api,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	SimpleStreamOptions,
	StreamFunction,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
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
import { GatewayList, type ListedSources } from "./gateway-list.ts";
import {
	ANTHROPIC_MESSAGES_API,
	baseUrlFor,
	type ClaudeMessagesMode,
	CONFIG_FILE_NAME,
	CREDENTIAL_TTL_MS,
	DEFAULT_BASE_URL,
	decodeRefreshMeta,
	describeMissingConnection,
	type EffortGap,
	encodeRefreshMeta,
	fetchModelSources,
	firstNonEmpty,
	isModelReferencedAsDefault,
	isPiOffline,
	isUnauthorizedModelsError,
	loadAuthConnection,
	loadConfigFile,
	loadConfiguredDefaultSettings,
	type MappedModels,
	OfflineNoCacheError,
	OPENAI_RESPONSES_API,
	type PiProviderModel,
	resolveAnsweredDefault,
	resolveClaudeMessagesDefault,
	type resolveConnection,
	resolveConnectionStatus,
	resolveEndpoints,
	resolveFastDefault,
	resolveIdentity,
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
import { type DataFile, fetchDataset, heldDatasetOf, readHeldAnswers } from "./providers-dev.ts";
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
import { answeredClaudeMessages, answeredStream, routesOfSources, UpstreamsAnnouncer } from "./upstreams.ts";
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
	providerId: string;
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

function findActiveCompatEntry(
	stack: CompatRegistrationEntry[],
	providerId: string,
): CompatRegistrationEntry | undefined {
	for (let i = stack.length - 1; i >= 0; i--) {
		if (stack[i].providerId === providerId) {
			return stack[i];
		}
	}
	return undefined;
}

function hasLoginCredential(agentDir: string, providerId: string): boolean {
	try {
		return Boolean(loadAuthConnection(agentDir, providerId)?.apiKey);
	} catch {
		return false;
	}
}

function buildOAuthCredentials(baseUrlInput: string, apiKey: string): OAuthCredentials {
	return {
		refresh: encodeRefreshMeta(baseUrlInput),
		access: apiKey,
		expires: Date.now() + CREDENTIAL_TTL_MS,
	};
}

function resolveDefaultBaseUrl(agentDir: string, providerId: string): string {
	let fileBaseUrl: string | undefined;
	try {
		fileBaseUrl = loadConfigFile(agentDir).baseUrl;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") {
			logWarn(`failed to read ${CONFIG_FILE_NAME}: ${err.message}`);
		}
	}

	let authBaseUrl: string | undefined;
	try {
		authBaseUrl = loadAuthConnection(agentDir, providerId)?.baseUrl;
	} catch (error) {
		const err = error as Error;
		logWarn(`failed to read auth.json: ${err.message}`);
	}

	return firstNonEmpty(process.env.PROVIMUX_BASE_URL, fileBaseUrl, authBaseUrl, DEFAULT_BASE_URL)!;
}

async function promptConnection(
	callbacks: OAuthLoginCallbacks,
	defaults: { baseUrl: string; providerName: string },
): Promise<{ baseUrlInput: string; apiKey: string }> {
	callbacks.onProgress?.(
		`Set up ${defaults.providerName}: enter the address of your Provimux or CLIProxyAPI server, then its client key. Give the address as host:port, for example http://127.0.0.1:8317.`,
	);

	// An address Pi cannot read is asked again, before the key: as for a server that does not answer.
	let promptDefault = defaults.baseUrl;
	let baseUrlInput: string;
	while (true) {
		const baseUrlRaw = await callbacks.onPrompt({
			message: `${defaults.providerName} server URL (Enter keeps ${promptDefault}):`,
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
			message: `${defaults.providerName} client key (the API key your server accepts from Pi):`,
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

function createOAuthHandlers(options: {
	agentDir: string;
	providerId: string;
	providerName: string;
	defaultBaseUrl: string;
	load: ConnectionLoader;
}) {
	const { agentDir, providerId, providerName, defaultBaseUrl, load } = options;

	return {
		name: providerName,

		async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
			let promptDefaultBaseUrl = resolveDefaultBaseUrl(agentDir, providerId) || defaultBaseUrl;

			// Final login step: validate by calling /v1/models.
			// HTTP 200 (even with an empty catalog) means success; otherwise re-prompt.
			while (true) {
				const { baseUrlInput, apiKey } = await promptConnection(callbacks, {
					baseUrl: promptDefaultBaseUrl,
					providerName,
				});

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
							? `Logged in: ${result.modelCount} ${providerName} models read from ${result.modelsUrl}, saved with the address and the key, and in /model now.`
							: `Logged in: ${result.modelCount} ${providerName} models read from ${result.modelsUrl} and saved, with the address and the key. ${RESTART_TO_USE}`,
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

		async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
			// API keys do not expire; keep the stored payload as-is.
			return {
				...credentials,
				expires: Date.now() + CREDENTIAL_TTL_MS,
			};
		},

		getApiKey(credentials: OAuthCredentials): string {
			const record = startRecord(agentDir);
			const connection = record?.identity.providerId === providerId ? record.connection : undefined;
			return connection?.apiKey ?? credentials.access;
		},

		modifyModels(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[] {
			// The address and key used by this agent folder wait for a restart after a later login.
			const record = startRecord(agentDir);
			const connection = record?.identity.providerId === providerId ? record.connection : undefined;
			const baseUrl = connection?.baseUrlInput ?? decodeRefreshMeta(credentials.refresh)?.baseUrl;
			if (!baseUrl) {
				return models;
			}
			try {
				const endpoints = resolveEndpoints(baseUrl);
				return models.map((model) =>
					model.provider === providerId ? { ...model, baseUrl: baseUrlFor(model.api, endpoints) } : model,
				);
			} catch {
				return models;
			}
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

/** The models last registered, by provider id: an answer's settlement reads its model's format from here. */
const registeredModels = new Map<string, Map<string, PiProviderModel>>();

function registerProvider(
	pi: ExtensionAPI,
	options: {
		providerId: string;
		providerName: string;
		baseUrlInput: string;
		apiKey?: string;
		models?: PiProviderModel[];
		defaultBaseUrl: string;
		agentDir: string;
		streamSimple: ProvimuxCodexStreamSimple;
		load: ConnectionLoader;
	},
): void {
	const { providerId, providerName, baseUrlInput, apiKey, models, defaultBaseUrl, agentDir, streamSimple, load } =
		options;

	const endpoints = resolveEndpoints(baseUrlInput);
	if (models) registeredModels.set(providerId, new Map(models.map((model) => [model.id, model])));
	const oauth = createOAuthHandlers({ agentDir, providerId, providerName, defaultBaseUrl, load });

	// Replace any previous registration so an earlier ambient apiKey does not linger
	// via registerProvider merge semantics and reintroduce the auth-type selector.
	pi.unregisterProvider(providerId);

	pi.registerProvider(providerId, {
		name: providerName,
		baseUrl: endpoints.inferenceBaseUrl,
		api: PROVIMUX_CODEX_API,
		streamSimple,
		// OAuth-only keeps `/login <provider>` on the multi-field account path.
		// Pass apiKey only for ambient request auth when no /login credential exists
		// (config file / env). Never pass both for /login flows.
		oauth,
		...(apiKey ? { apiKey } : {}),
		...(models && models.length > 0
			? {
					// An extension's model is taken as given (extensionModelFromDefinition): an unknown window and output
					// limit stay 0 (UNKNOWN_WINDOW, UNKNOWN_OUTPUT), never Pi's 128K and 16K defaults for models.json.
					models: models.map((model) =>
						model.api === ANTHROPIC_MESSAGES_API
							? { ...withSessionAffinity(model), baseUrl: endpoints.messagesBaseUrl }
							: model.api === OPENAI_RESPONSES_API
								? { ...model, baseUrl: endpoints.responsesBaseUrl }
								: model,
					),
				}
			: {}),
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
	providerId: string;
	providerName: string;
	/** Reads the list for the connection and saves it, registering nothing; undefined when a newer read superseded it. */
	onRefresh: (connection: NonNullable<ReturnType<typeof resolveConnection>>) => Promise<RefreshResult | undefined>;
}): void {
	const { pi, agentDir, providerId, providerName, onRefresh } = options;

	const refreshHandler =
		(name: string) =>
		async (args: string, ctx: ExtensionContext): Promise<void> => {
			if (args.trim()) {
				ctx.ui.notify(`/${name} takes no arguments, so it did not run. Type /${name} on its own.`, "error");
				return;
			}

			const status = resolveConnectionStatus(agentDir, providerId);
			if (!status.connection) {
				ctx.ui.notify(
					status.invalidAddress || status.keyHeldFor || status.unboundKey
						? `${describeMissingConnection(status, providerName, providerId)} Until then there is no model list to read.`
						: `${providerName} has no key set up (no login, no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY), so there is no model list to read. Type /login ${providerName} (or /login ${providerId}) and enter your server's address and key.`,
					"error",
				);
				return;
			}

			try {
				const result = await onRefresh(status.connection);
				if (!result) return;

				const effort = effortGapsReport(result.effortGaps);
				const lines = result.changes ? changeLines(result.changes) : [];
				const read = `Read ${result.modelCount} ${providerName} models from ${result.modelsUrl} and saved them for the next start.`;
				const text =
					lines.length === 0
						? `${read} They are the models in use here, with the same values.${effort ? `\n${effort}` : ""}`
						: `${read} Against the models in use here:\n${lines.join("\n")}${effort ? `\n${effort}` : ""}\n${RESTART_TO_USE}`;
				ctx.ui.notify(text, "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`Could not read the ${providerName} models: ${message}. Nothing was saved, and the models in use are unchanged. Check that the server is running, or type /login ${providerName} to change its address or key.`,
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
function sayLoaded(loaded: MappedModels, providerName: string): void {
	if (loaded.namesEntries === false && loaded.models.length > 0) {
		logWarn(
			`the ${providerName} server names no providers.dev entry for its models (it does not serve Provimux's contract 2: Provimux before pmx.4, or plain CLIProxyAPI; or no answer recorded yet): their prices, windows and output limits are unknown (0) until a restart after an answer names its entry.`,
		);
	}
	const providersDev = loaded.providersDev;
	if (providersDev && !providersDev.latest && providersDev.dataset) {
		logWarn(
			`providers.dev: the values are of dataset ${providersDev.dataset} of ${providersDev.generatedAt ?? "an unknown date"}: a later one is published and could not be read whole, so nothing of it is mixed in. It is read again at the next start.`,
		);
	}
	// An effort switch or a default effort providers.dev does not publish is not said here: Pi behaves there as it
	// always did, so it is no fault. /provimux-refresh's report lists them, one line per model (effort-notes.ts).
}

interface CatalogRead {
	loaded: MappedModels;
	sources?: ListedSources;
	held: DataFile;
}

async function readCatalog(
	agentDir: string,
	connection: StartConnection,
	options: {
		fastMode: FastPreference;
		claudeMessages: ClaudeMessagesMode;
		signal: AbortSignal;
		shouldCommit: () => boolean;
	},
): Promise<CatalogRead> {
	let held = readHeldAnswers(agentDir);
	let sources: ListedSources | undefined;
	const { loaded } = await resolveMappedModels(agentDir, connection.baseUrlInput, connection.apiKey, {
		...options,
		forceRefresh: true,
		// The read replaces the saved list so a model the server dropped is gone at the next start.
		replaceCache: true,
		readSources: async (url, apiKey, timeoutMs, signal) => {
			const listed = await fetchModelSources(url, apiKey, timeoutMs, signal);
			if (listed.read) sources = listed;
			return listed;
		},
		dataset: (refs) =>
			fetchDataset(agentDir, refs, options.signal, Date.now(), {
				shouldCommit: options.shouldCommit,
				onSnapshot: (file) => {
					held = file;
				},
			}),
	});
	return { loaded, sources, held };
}

function recordOf(
	identity: StartRecord["identity"],
	{ loaded, sources, held }: CatalogRead,
	connection: StartConnection,
	hasStoredLogin: boolean,
): StartRecord {
	return {
		identity,
		models: loaded.models,
		sources,
		held,
		connection,
		hasStoredLogin,
		listsCredentials: loaded.listsCredentials,
	};
}

/** Finish a late read in the process even if the extension copy that started it has been reloaded. */
function finishLateRead(state: ProcessStart, record: StartRecord, late: CatalogRead): void {
	const models = record.models ?? [];
	// A single saved account or route disallows filling any route from a later list. The saved model metadata is kept
	// as registered, with no live account list for settlement, cache refreshes or the event bus.
	if (!models.some((model) => (model.route?.accounts.length ?? 0) > 0) && late.sources?.read)
		record.sources = late.sources;
	// Take the read's entire providers.dev snapshot only if we started without any provider data.
	if (Object.keys(record.held.answers).length === 0 && Object.keys(late.held.answers).length > 0)
		record.held = late.held;

	const lines = changeLines(listChanges(models, late.loaded.models));
	if (lines.length > 0) {
		state.notice = `The ${record.identity.providerName} server's model list came after the start, so this window uses the list saved before. The list read is saved for the next start; against the models in use here:\n${lines.join("\n")}\n${RESTART_TO_USE}`;
	}
	for (const listener of state.listeners) listener();
}

async function loadStart(
	agentDir: string,
	state: ProcessStart,
	fastMode: FastPreference,
	offline: boolean,
): Promise<StartRecord> {
	const identity = state.identity;
	const snapshot = readHeldAnswers(agentDir);
	let record: StartRecord = { identity, held: snapshot };
	try {
		const status = resolveConnectionStatus(agentDir, identity.providerId);
		if (!status.connection) {
			if (status.invalidAddress || status.keyHeldFor || status.unboundKey) {
				logWarn(describeMissingConnection(status, identity.providerName, identity.providerId));
			} else {
				logInfo(
					`not configured yet. Use /login ${identity.providerName} or /login ${identity.providerId}. ` +
						`Menu path: /login → Sign in with an account → ${identity.providerName}. ` +
						`Or set ${CONFIG_FILE_NAME} / PROVIMUX_API_KEY.`,
				);
			}
			return record;
		}

		const connection = status.connection;
		const hasStoredLogin = hasLoginCredential(agentDir, identity.providerId);
		const claudeMessages = resolveClaudeMessagesDefault(agentDir);
		const saved = resolveSavedModels(agentDir, connection.baseUrlInput, connection.apiKey, {
			fastMode,
			claudeMessages,
			anyMode: offline,
			snapshot,
		});
		const keep = (read: CatalogRead) => {
			sayLoaded(read.loaded, identity.providerName);
			return recordOf(identity, read, connection, hasStoredLogin);
		};
		if (offline) {
			if (!saved) throw new OfflineNoCacheError(connection.baseUrlInput);
			record = keep({ loaded: saved, held: snapshot });
			return record;
		}

		const controller = new AbortController();
		const begunAt = state.saves;
		const shouldCommit = () => state.saves === begunAt && !controller.signal.aborted;
		const fresh = readCatalog(agentDir, connection, {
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
		record = keep(outcome?.read ?? { loaded: saved, held: snapshot });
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
				`${message}: no ${identity.providerName} models are registered, and nothing was sent. Start Pi without --offline, or type /provimux-refresh to save the server's list, then restart Pi.`,
			);
		} else if (isUnauthorizedModelsError(error)) {
			logWarn(`models request unauthorized (${message}). Use /login ${identity.providerName} to reconfigure.`);
		} else {
			logWarn(
				`failed to load models (${message}). When the server answers, restart Pi; or use /login ${identity.providerName}, or check ${CONFIG_FILE_NAME} / PROVIMUX_* env vars.`,
			);
		}
	} finally {
		setStartRecord(state, record);
	}
	return record;
}

export default async function (pi: ExtensionAPI): Promise<void> {
	const agentDir = getAgentDir();
	// provimux.json can hold the client key: owner-only, also when an older version wrote it 0644.
	tightenSavedFiles(agentDir);
	/**
	 * This process's start (start.ts), shared by every copy of the extension it loads: an earlier session's, the copy
	 * before `/reload`, another SDK session's. The provider id and name are the start's, whatever provimux.json says since.
	 */
	const startState = processStart(agentDir, () => resolveIdentity(agentDir));
	const identity = startState.identity;
	// An address Pi cannot read (PROVIMUX_BASE_URL, provimux.json) must not stop the extension: /login still works.
	let defaultBaseUrl = resolveDefaultBaseUrl(agentDir, identity.providerId);
	try {
		resolveEndpoints(defaultBaseUrl);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(
			`the address "${defaultBaseUrl}" is not one Pi can use (${message}); registering with ${DEFAULT_BASE_URL} until /login ${identity.providerName} sets one.`,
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

	const proactiveCompaction = new ProactiveCompactionController(agentDir, identity.providerId);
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

	/** The patched Codex module's socket closer, once it loaded: /provimux-route closes a released conversation's socket. */
	let closeCodexWebSockets: ((sessionId?: string) => void) | undefined;
	let streamLoadError: string | undefined;
	let streamSimple: ProvimuxCodexStreamSimple = () => {
		const suffix = streamLoadError ? `: ${streamLoadError}` : "";
		throw new Error(
			`Codex protocol stream is unavailable for provider: ${identity.providerId} (api: ${PROVIMUX_CODEX_API})${suffix}`,
		);
	};
	try {
		// pi checks this list against the model being called, and only this provider's models use this stream.
		const streams = await loadProvimuxCodexStreams([identity.providerId], {
			resolveServiceTier: (model) =>
				model.provider === identity.providerId ? fastMode.getServiceTierFor(model.id) : undefined,
		});
		proactiveCompaction.setCloseWebSocketSessions(streams.closeOpenAICodexWebSocketSessions);
		closeCodexWebSockets = streams.closeOpenAICodexWebSocketSessions;
		// Each request keeps what its answer says (which credential answered) to itself: requests overlap.
		streamSimple = startConnectionStream(
			answeredStream(proactiveCompaction.wrapStreamSimple(streams.streamSimple)),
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
			const instanceId = `${identity.providerId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

			const entry: CompatRegistrationEntry = {
				instanceId,
				providerId: identity.providerId,
				rawStream: answeredStream(streams.rawStream),
				rawStreamSimple: answeredStream(streams.rawStreamSimple),
			};

			coordinator.stack.push(entry);

			// Compat calls use only per-request options, never the foreground speed preference.
			const createCompatDispatch = (method: "stream" | "streamSimple") =>
				wrapStreamForServiceTier(
					(model, context, options) => {
						const active = findActiveCompatEntry(coordinator.stack, model.provider);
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

	const fastFooter = new FastFooterController(identity.providerId, fastMode, () =>
		proactiveCompaction.getCompactionSettings(),
	);
	registerFastCommands({
		pi,
		agentDir,
		providerId: identity.providerId,
		fastMode,
		onStatusChange: (ctx) => fastFooter.refresh(ctx),
	});
	fastFooter.register(pi);

	const heldDataset = (refs: Iterable<string>) => heldDatasetOf(startState.record!.held, refs);
	let listsCredentials = false;

	/**
	 * Reads the list for /login: the address, the key and the list are saved. Where the running Pi has no Provimux model
	 * (a first login, or a start that found none), the list is registered now and is this process's start from then on:
	 * Pi holds no copy of a model that was never registered. Otherwise it is for the next start (start.ts).
	 */
	const loginLoad: ConnectionLoader = async (connection, options) => {
		const read = await readList(connection, { login: options.login });
		if (!read) return undefined;
		const registerNow = !startState.record?.models?.length;
		if (registerNow) {
			const record = recordOf(startState.identity, read, connection, true);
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
		providerId: identity.providerId,
		providerName: identity.providerName,
		defaultBaseUrl,
		agentDir,
		streamSimple,
		load: loginLoad,
	};

	// Always register oauth so the provider is visible in /login immediately after install.
	registerProvider(pi, {
		...providerOptions,
		baseUrlInput: startState.record?.connection?.baseUrlInput ?? defaultBaseUrl,
	});
	registerTransientNetworkErrorRetry(pi, identity.providerId);
	/** Waits for the start's read, a few seconds at most: whether its list was saved (read, and not superseded). */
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
	// `pi -p --thinking low` on a model without low is refused, not moved silently; nor is the first prompt sent at
	// another level because Pi set it against the list saved before. A refused run lets the start's list read finish
	// and be saved first, a few seconds at most, so the next run starts from it.
	registerThinkingLevelGuard(pi, identity.providerId, undefined, undefined, undefined, () => settleStartRead());
	// A model whose window is unknown is compacted by no window, as Pi means it to be.
	registerUnknownWindowGuard(pi, identity.providerId);
	// Each answer that names its entry is counted at that entry's price, its cache writes at the lifetime written.
	registerAnswerSettlement(pi, {
		providerId: identity.providerId,
		// Only what was held at the start: an answer never waits on providers.dev, nor reads what came since.
		dataset: (entry) => heldDataset([entry]),
		// null where the start's list does not know what the gateway adds there, or has no row for the account that
		// answered: neither the lifetime written nor its price is known.
		adds: (modelId, account) => answeringAdds(gateway.sources()?.accounts.get(modelId), account),
		onSettled: (modelId, priceUnknown) => fastMode.setAnswerPriceUnknown(modelId, priceUnknown),
	});
	// Which providers.dev entries each model is, as the start's list says, for other extensions.
	const gateway = new GatewayList(fetchModelSources, () => null);
	// The cache lifetime Pi schedules its refreshes on: each model declares its forecast, as registered at the start
	// (lifetimes.ts), and the guard stops a refresh where the answer's lifetime is unknown or not what Pi scheduled on
	// (warm-guard.ts).
	const lifetimes = new CacheLifetimes({
		rows: (modelId) => gateway.sources()?.accounts.get(modelId),
		dataset: (entries) => heldDataset(entries),
	});
	// Before the routes' announcer: its handler takes each answer's statement off the stream event once read.
	registerWarmGuard(pi, {
		providerId: identity.providerId,
		lifetimes,
		registered: (modelId) => registeredModels.get(identity.providerId)?.get(modelId),
	});
	const upstreams = new UpstreamsAnnouncer(
		pi,
		identity.providerId,
		// Offline: the routes are not told to other extensions.
		() => (offline ? null : (startState.record?.connection ?? null)),
		// The routes of the start's list, with no request. Where the start read no list (the saved one served), no model
		// has a route: other extensions then know none, rather than keep routes another Pi told them before.
		async () => {
			const sources = gateway.sources();
			return sources?.read
				? routesOfSources(sources)
				: { owners: Object.create(null), accounts: Object.create(null) };
		},
		gateway,
	);
	upstreams.register();
	// The footer says which route answered each of the session's turns: on by default, `"answered": false` turns it off.
	let answeredEnabled = true;
	try {
		answeredEnabled = resolveAnsweredDefault(agentDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`invalid answered configuration (${message}); using answered=true`);
	}
	if (answeredEnabled)
		registerAnsweredFooter(pi, identity.providerId, () => listsCredentials || upstreams.namesAnswers());
	// The Claude Messages and OpenAI Responses models are sent by pi-ai's own implementations: their requests get their
	// own callbacks there, one wrap for each API.
	try {
		const { getApiProvider } = await import("@earendil-works/pi-ai/compat");
		for (const api of [ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API]) {
			const release = answeredClaudeMessages(identity.providerId, getApiProvider, api);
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
					(currentModel && currentModel.provider === identity.providerId && currentModel.id === staleId) ||
					isModelReferencedAsDefault(configured, staleId, identity.providerId),
			);

			if (affectedStaleId) {
				if (notifiedStaleModelId !== affectedStaleId) {
					notifiedStaleModelId = affectedStaleId;
					ctx.ui.notify(
						`Model '${affectedStaleId}' was missing from the ${identity.providerName} server's list when its list was last read; Pi keeps it from the saved list for a while.`,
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
		const connection = startState.record?.connection;
		const registry = ctx.modelRegistry;
		if (connection && registry?.getProviderAuthStatus) {
			// Pi applies --api-key after loading extensions. Capture the selected provider's runtime key before its
			// first turn, and keep it through reloads and later logins.
			startState.requestKeyReady ??= (async () => {
				const status = registry.getProviderAuthStatus(identity.providerId);
				const model = ctx.model;
				if (status.source !== "runtime" || model?.provider !== identity.providerId) return;
				const auth = await registry.getApiKeyAndHeaders(model);
				if (auth.ok && auth.apiKey) connection.apiKey = auth.apiKey;
			})();
			await startState.requestKeyReady;
		}
		activeContext = ctx;
		checkAndNotifyStaleModel(ctx);
		sayLate(ctx);
	});
	const onLate = (): void => {
		const sources = startState.record?.sources;
		if (sources !== gateway.sources()) gateway.fix(sources);
		if (activeContext) sayLate(activeContext);
	};
	pi.on("session_shutdown", (event) => {
		activeContext = undefined;
		notifiedStaleModelId = undefined;
		listReads.stop();
		startState.listeners.delete(onLate);
		// The process owns the start's late read: a `/reload`, a new or resumed session keep it going; only the last copy
		// quitting ends it.
		if (event?.reason === "quit" && startState.listeners.size === 0) startState.pending?.abort();
	});

	/**
	 * Reads the list for a connection, with every value from providers.dev, and saves it for the next start (a newer read
	 * supersedes it: undefined then). Registers nothing: only the start does (start.ts). A login also saves the address
	 * and the key, once its list was read.
	 */
	const readList = async (
		connection: { baseUrlInput: string; apiKey: string },
		options: { login?: boolean } = {},
	): Promise<CatalogRead | undefined> => {
		const read = listReads.begin();
		const isCurrent = () => listReads.isCurrent(read.generation);
		const catalog = await readCatalog(agentDir, connection, {
			fastMode: fastMode.getPreference(),
			claudeMessages: resolveClaudeMessagesDefault(agentDir),
			signal: read.signal,
			shouldCommit: isCurrent,
		});
		if (!isCurrent()) return undefined;
		// Saved by hand: a late start read still on its way no longer overwrites it.
		startState.saves++;
		if (options.login) {
			try {
				saveConfigFile(agentDir, {
					baseUrl: connection.baseUrlInput,
					apiKey: connection.apiKey,
					// The key is for this address only: a later change of the address alone does not send it elsewhere.
					apiKeyFor: connection.baseUrlInput,
					providerId: identity.providerId,
					providerName: identity.providerName,
				});
			} catch (error) {
				throw new ConfigPersistenceError(error);
			}
		}
		return catalog;
	};

	/** Registers this process's start: the one registration of its models (start.ts). */
	const registerStart = (record: StartRecord): void => {
		startState.listeners.add(onLate);
		gateway.fix(record.sources);
		fastMode.setServiceTiers(record.models ?? []);
		listsCredentials = record.listsCredentials ?? false;
		latestStaleModelIds = (record.models ?? []).filter((model) => model.stale).map((model) => model.id);
		if (record.models && record.models.length > 0) {
			registerProvider(pi, {
				...providerOptions,
				baseUrlInput: record.connection?.baseUrlInput ?? defaultBaseUrl,
				apiKey: record.hasStoredLogin ? undefined : record.connection?.apiKey,
				models: record.models,
			});
		}
	};

	registerRefreshCommand({
		pi,
		agentDir,
		providerId: identity.providerId,
		providerName: identity.providerName,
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
		providerId: identity.providerId,
		providerName: identity.providerName,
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

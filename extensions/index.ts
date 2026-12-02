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
import { FastModeController, type FastPreference } from "./fast.ts";
import { FastFooterController } from "./fast-footer.ts";
import { GatewayList, type ListedSources, namedByModel, type SourcesReader } from "./gateway-list.ts";
import { asRegistered, levelsUnknownStream, registerLevelsFooter, unnamedAccountLines } from "./levels-unknown.ts";
import {
	ANTHROPIC_MESSAGES_API,
	CONFIG_FILE_NAME,
	CREDENTIAL_TTL_MS,
	DEFAULT_BASE_URL,
	decodeRefreshMeta,
	describeMissingConnection,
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
	resolveConnection,
	resolveConnectionStatus,
	resolveEndpoints,
	resolveFastDefault,
	resolveIdentity,
	resolveMappedModels,
	resolvePauseDefault,
	resolveTpsDefault,
	saveConfigFile,
	tightenSavedFiles,
	UNKNOWN_WINDOW,
	withSessionAffinity,
} from "./lib.ts";
import { sameLifetimes } from "./lifetimes.ts";
import type { PauseController } from "./pause.ts";
import { pauseController, readPauseSetting, waitForPauseToEnd } from "./pause.ts";
import { registerPauseFooter } from "./pause-footer.ts";
import { readHeldDataset } from "./providers-dev.ts";
import { registerTransientNetworkErrorRetry } from "./retry.ts";
import { registerRouteCommand } from "./route.ts";
import { answeringAdds, registerAnswerSettlement } from "./settle.ts";
import { likelyAccounts } from "./sources.ts";
import { registerThinkingLevelGuard } from "./thinking-levels.ts";
import registerTpsStatus from "./tps.ts";
import {
	answeredClaudeMessages,
	answeredStream,
	fetchModelAccounts,
	levelTakenOff,
	routesOfSources,
	type Statement,
	statedEntry,
	UpstreamsAnnouncer,
} from "./upstreams.ts";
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
	staleCount?: number;
}

export const DEFAULT_AUTO_RECOVERY_DELAY_MS = 60_000;
export const MAX_AUTO_RECOVERY_DELAY_MS = 300_000;

export interface RecoverySnapshot {
	action: () => Promise<unknown>;
	attempt: number;
	delayMs: number;
}

class ModelRefreshCoordinator {
	private generation = 0;
	private activeController: AbortController | undefined;
	private recoveryTimer: NodeJS.Timeout | undefined;
	private recoveryAttempt = 0;
	private activeRecovery: RecoverySnapshot | undefined;
	private stopped = false;

	begin(): { generation: number; signal: AbortSignal } {
		this.clearRecoveryTimer();
		this.activeController?.abort();
		const controller = new AbortController();
		this.activeController = controller;
		this.generation += 1;
		return { generation: this.generation, signal: controller.signal };
	}

	isCurrent(generation: number): boolean {
		return !this.stopped && this.generation === generation;
	}

	scheduleRecovery(
		action: () => Promise<unknown>,
		baseDelayMs = DEFAULT_AUTO_RECOVERY_DELAY_MS,
		maxDelayMs = MAX_AUTO_RECOVERY_DELAY_MS,
	): void {
		if (this.stopped) return;
		this.clearRecoveryTimer();
		const delay = Math.min(baseDelayMs * 1.5 ** this.recoveryAttempt, maxDelayMs);
		this.recoveryAttempt += 1;
		this.activeRecovery = { action, attempt: this.recoveryAttempt, delayMs: delay };

		this.recoveryTimer = setTimeout(() => {
			this.recoveryTimer = undefined;
			if (this.stopped) return;
			void action().catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				if (message.includes("is stale after session replacement or reload")) {
					this.clearRecovery();
					return;
				}
				// Suppressed: logging this into the TUI corrupts the display.
				// The refresh path already reschedules the next attempt.
			});
		}, delay);
		this.recoveryTimer.unref?.();
	}

	snapshotRecovery(): RecoverySnapshot | undefined {
		if (!this.stopped && this.activeRecovery) {
			return { ...this.activeRecovery };
		}
		return undefined;
	}

	restoreRecovery(snapshot: RecoverySnapshot): void {
		if (this.stopped || !snapshot) return;
		this.clearRecoveryTimer();
		this.recoveryAttempt = snapshot.attempt;
		this.activeRecovery = snapshot;
		this.recoveryTimer = setTimeout(() => {
			this.recoveryTimer = undefined;
			if (this.stopped) return;
			void snapshot.action().catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				if (message.includes("is stale after session replacement or reload")) {
					this.clearRecovery();
					return;
				}
				// Suppressed: logging this into the TUI corrupts the display.
				// The refresh path already reschedules the next attempt.
			});
		}, snapshot.delayMs);
		this.recoveryTimer.unref?.();
	}

	clearRecoveryTimer(): void {
		if (this.recoveryTimer) {
			clearTimeout(this.recoveryTimer);
			this.recoveryTimer = undefined;
		}
	}

	clearRecovery(): void {
		this.clearRecoveryTimer();
		this.recoveryAttempt = 0;
		this.activeRecovery = undefined;
	}

	stop(): void {
		this.stopped = true;
		this.clearRecovery();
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

/** Loads and registers the models of a connection: the one function the start, a refresh and /login all go through. */
type ConnectionLoader = (
	connection: { baseUrlInput: string; apiKey: string },
	options: { forceRefresh?: boolean; replaceCache?: boolean; offline?: boolean; login?: boolean },
) => Promise<RefreshResult | undefined>;

function createOAuthHandlers(options: {
	agentDir: string;
	providerId: string;
	providerName: string;
	defaultBaseUrl: string;
	refreshCoordinator: ModelRefreshCoordinator;
	load: ConnectionLoader;
}) {
	const { agentDir, providerId, providerName, defaultBaseUrl, refreshCoordinator, load } = options;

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
				const previousRecovery = refreshCoordinator.snapshotRecovery();
				try {
					// A login's list replaces the saved one: nothing of another key's or another address's list is kept.
					const result = await load(
						{ baseUrlInput, apiKey },
						{ forceRefresh: true, replaceCache: true, login: true },
					);
					if (!result) throw new Error("Model refresh was superseded by a newer request.");

					logInfo(`login ok: registered ${result.modelCount} models from ${result.modelsUrl}`);
					return buildOAuthCredentials(baseUrlInput, apiKey);
				} catch (error) {
					if (previousRecovery) {
						refreshCoordinator.restoreRecovery(previousRecovery);
					}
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
			return credentials.access;
		},

		modifyModels(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[] {
			const meta = decodeRefreshMeta(credentials.refresh);
			if (!meta?.baseUrl) {
				return models;
			}
			try {
				const endpoints = resolveEndpoints(meta.baseUrl);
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
 * Where a model's requests go, by its format: Claude's Messages format to the gateway's root (the client appends
 * /v1/messages), Pi's OpenAI Responses adapter to its /v1, the Codex format to its /backend-api.
 */
export function baseUrlFor(api: string | undefined, endpoints: ReturnType<typeof resolveEndpoints>): string {
	if (api === ANTHROPIC_MESSAGES_API) return endpoints.messagesBaseUrl;
	if (api === OPENAI_RESPONSES_API) return endpoints.responsesBaseUrl;
	return endpoints.inferenceBaseUrl;
}

/** The models last registered, by provider id: an answer's settlement reads its model's format from here. */
const registeredModels = new Map<string, Map<string, PiProviderModel>>();

/** pi-ai's lookup of an API's implementation, once loaded: whether Pi's own adapters are wrapped is read through it. */
let apiProviderLookup: ((api: string) => unknown) | undefined;

/**
 * Whether a request of a model sent by Pi's own adapter for `api` has its level taken off where the model's levels are
 * unknown (upstreams.ts): where it does not, such a model is registered as before (`asRegistered`).
 */
const piAdapterTakesLevelOff = (api: string): boolean => !!apiProviderLookup && levelTakenOff(api, apiProviderLookup);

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
		refreshCoordinator: ModelRefreshCoordinator;
		load: ConnectionLoader;
	},
): void {
	const {
		providerId,
		providerName,
		baseUrlInput,
		apiKey,
		defaultBaseUrl,
		agentDir,
		streamSimple,
		refreshCoordinator,
		load,
	} = options;

	const endpoints = resolveEndpoints(baseUrlInput);
	// A model of unknown levels on Pi's own adapter, where the level cannot be taken off its payload: as before.
	const models = options.models?.map((model) => asRegistered(model, piAdapterTakesLevelOff));
	if (models) registeredModels.set(providerId, new Map(models.map((model) => [model.id, model])));
	const oauth = createOAuthHandlers({ agentDir, providerId, providerName, defaultBaseUrl, refreshCoordinator, load });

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

export function registerFastCommands(options: {
	pi: ExtensionAPI;
	agentDir: string;
	providerId: string;
	fastMode: FastModeController;
	onStatusChange?: (ctx: ExtensionContext) => void;
	onModeChange?: (ctx: ExtensionContext) => Promise<void>;
}): void {
	const { pi, agentDir, providerId, fastMode, onStatusChange, onModeChange } = options;
	let modeChangeInProgress = false;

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
			if (modeChangeInProgress) {
				ctx.ui.notify(
					"A change of Fast or Ultra Fast mode is still being applied. Try again in a moment.",
					"warning",
				);
				return;
			}

			modeChangeInProgress = true;
			try {
				const previousPreference = fastMode.getPreference();
				const preference = previousPreference === selected ? false : selected;
				let previousSavedPreference: FastPreference | undefined;
				try {
					previousSavedPreference = saveConfigFile(agentDir, { fast: preference }).fast;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(
						`Could not save ${label} mode in ${CONFIG_FILE_NAME}: ${message}. ${label} mode stays as it was in this window.`,
						"error",
					);
					return;
				}
				fastMode.setPreference(preference);
				try {
					await onModeChange?.(ctx);
				} catch (error) {
					// Restore all three views of the mode after a partial refresh:
					// in-memory request behavior, persisted preference, and model metadata.
					fastMode.setPreference(previousPreference);
					const rollbackErrors: string[] = [];
					try {
						saveConfigFile(agentDir, { fast: previousSavedPreference });
					} catch (rollbackError) {
						rollbackErrors.push(
							`config rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
						);
					}
					try {
						await onModeChange?.(ctx);
					} catch (rollbackError) {
						rollbackErrors.push(
							`pricing rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
						);
					}
					const message = error instanceof Error ? error.message : String(error);
					const undone =
						rollbackErrors.length > 0
							? ` Putting back the saved setting or the prices failed (${rollbackErrors.join("; ")}): check ${CONFIG_FILE_NAME}.`
							: " The saved setting was put back, and reloading the model list for it reported no error.";
					ctx.ui.notify(
						`${label} mode is back to what it was in this window: the model list, which carries the prices, could not be reloaded: ${message}.${undone}`,
						"warning",
					);
					onStatusChange?.(ctx);
					return;
				}
				onStatusChange?.(ctx);

				const currentModel = ctx.model;
				const sent =
					currentModel !== undefined && currentModel.provider === providerId
						? fastMode.getServiceTierFor(currentModel.id)
						: undefined;
				const supported = sent !== undefined;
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
				} else if (supported && currentModel) {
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
			} finally {
				modeChangeInProgress = false;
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

export function registerRefreshCommand(options: {
	pi: ExtensionAPI;
	agentDir: string;
	providerId: string;
	providerName: string;
	/** Reloads the list for the connection and registers it; undefined when a newer load superseded it. */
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
						? `${describeMissingConnection(status, providerName, providerId)} Until then there is no model list to reload.`
						: `${providerName} has no key set up (no login, no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY), so there is no model list to reload. Type /login ${providerName} (or /login ${providerId}) and enter your server's address and key.`,
					"error",
				);
				return;
			}

			try {
				const result = await onRefresh(status.connection);
				if (!result) return;

				const staleSuffix =
					result.staleCount && result.staleCount > 0
						? ` (${result.staleCount} of them missing from the server's list right now, kept from the saved list for a while)`
						: "";
				ctx.ui.notify(
					`Reloaded ${result.modelCount} ${providerName} models${staleSuffix} from ${result.modelsUrl}. /model shows the new list.`,
					"info",
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`Could not reload the ${providerName} models: ${message}. Check that the server is running, or type /login ${providerName} to change its address or key.`,
					"error",
				);
			}
		};

	pi.registerCommand(REFRESH_COMMAND, {
		description:
			"Reload the model list from your Provimux server now, with the accounts behind each model and the providers.dev entries their answers named, and every value from providers.dev for those entries",
		handler: refreshHandler(REFRESH_COMMAND),
	});
}

export { PROVIMUX_CODEX_API } from "./codex-stream.ts";
export { resolveEndpoints, toPiModel } from "./lib.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
	const agentDir = getAgentDir();
	// provimux.json can hold the client key: owner-only, also when an older version wrote it 0644.
	tightenSavedFiles(agentDir);
	const identity = resolveIdentity(agentDir);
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

	let fastPreference: FastPreference = false;
	try {
		fastPreference = resolveFastDefault(agentDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logWarn(`invalid Fast configuration (${message}); using fast=false`);
	}
	const fastMode = new FastModeController(fastPreference);
	const modelRefreshCoordinator = new ModelRefreshCoordinator();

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
		// Each request keeps what its answer says (which credential answered) to itself: requests overlap. A model of
		// unknown levels: its requests carry no effort, outermost, so what is recorded as sent is what is sent.
		streamSimple = levelsUnknownStream(answeredStream(proactiveCompaction.wrapStreamSimple(streams.streamSimple)));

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
				rawStream: levelsUnknownStream(answeredStream(streams.rawStream)),
				rawStreamSimple: levelsUnknownStream(answeredStream(streams.rawStreamSimple)),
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
	let refreshModelsForFast: ((ctx: ExtensionContext) => Promise<void>) | undefined;
	registerFastCommands({
		pi,
		agentDir,
		providerId: identity.providerId,
		fastMode,
		onStatusChange: (ctx) => fastFooter.refresh(ctx),
		onModeChange: async (ctx) => {
			await refreshModelsForFast?.(ctx);
		},
	});
	fastFooter.register(pi);

	const scheduleActiveRecovery = (): void => {
		if (offline) return;
		modelRefreshCoordinator.scheduleRecovery(async () => {
			const activeConn = resolveConnection(agentDir, identity.providerId);
			if (!activeConn) {
				modelRefreshCoordinator.clearRecovery();
				return;
			}
			// As the start's first background refresh: the list read replaces the saved one.
			await registerConfiguredProvider(activeConn, { forceRefresh: true, replaceCache: true });
		}, DEFAULT_AUTO_RECOVERY_DELAY_MS);
	};

	/** The last model list (fetched, or the cache it was saved to) listed credentials: the proxy names what answers. */
	let listsCredentials = false;
	/** Said once per run: the gateway names no providers.dev entry, so every model's values are unknown (D3). */
	let saidNoEntry = false;
	/** Said once per run: models whose effort switch or default effort providers.dev does not publish. */
	let saidEffortUnknown = false;
	/** Said once per run: the models with an account that names no entry (tried first; only a fallback). */
	let saidUnnamed = false;
	const sayUnnamed = (loaded: MappedModels): void => {
		// A server that names no entry at all has its own line.
		if (saidUnnamed || loaded.namesEntries === false) return;
		const lines = unnamedAccountLines(loaded.unnamedAccounts, loaded.models.length);
		if (lines.length === 0) return;
		saidUnnamed = true;
		for (const line of lines) logWarn(line);
	};
	/** The dataset last said to be held instead of a later one that could not be read whole. */
	let saidHeld: string | undefined;
	/**
	 * A price that changes on a date changes at its instant (R4): the models are registered again then, from the saved
	 * list priced at that instant from providers.dev's answers held, with no request.
	 */
	let priceTimer: ReturnType<typeof setTimeout> | undefined;
	const schedulePriceChange = (loaded: MappedModels): void => {
		if (priceTimer) clearTimeout(priceTimer);
		priceTimer = undefined;
		const at = loaded.nextPriceChange ? Date.parse(loaded.nextPriceChange) : Number.NaN;
		if (!Number.isFinite(at)) return;
		// setTimeout holds at most about 24.8 days: a later change is scheduled again when that one fires.
		const delay = Math.min(Math.max(at - Date.now(), 0) + 1000, 2_147_000_000);
		priceTimer = setTimeout(() => {
			priceTimer = undefined;
			const current = resolveConnection(agentDir, identity.providerId);
			if (!current) return;
			void registerConfiguredProvider(current, { offline: true }).catch(() => {
				// Suppressed: logging this into the TUI corrupts the display. The next load prices it.
			});
		}, delay);
		priceTimer.unref?.();
	};
	const handleRefreshOutcome = (loaded: MappedModels): void => {
		// Only a credential lookup that answered (or the cache it was saved to) changes what is known.
		if (typeof loaded.listsCredentials === "boolean") listsCredentials = loaded.listsCredentials;
		if (loaded.namesEntries === false && loaded.models.length > 0 && !saidNoEntry) {
			saidNoEntry = true;
			logWarn(
				`the ${identity.providerName} server names no providers.dev entry for its models (it does not serve Provimux's contract 2: Provimux before pmx.4, or plain CLIProxyAPI; or no answer recorded yet): their prices, windows, output limits and thinking levels are unknown (0) until an answer names its entry; a thinking level you set is kept, and sent from then.`,
			);
		}
		sayUnnamed(loaded);
		const held = loaded.providersDev;
		if (held && !held.latest && held.dataset && saidHeld !== held.dataset) {
			saidHeld = held.dataset;
			logWarn(
				`providers.dev: the values are of dataset ${held.dataset} of ${held.generatedAt ?? "an unknown date"}: a later one is published and could not be read whole, so nothing of it is mixed in. It is read again at the next load.`,
			);
		}
		if (loaded.effortUnknown && loaded.effortUnknown.length > 0 && !saidEffortUnknown) {
			saidEffortUnknown = true;
			const shown = loaded.effortUnknown.slice(0, 8).join(", ");
			const more = loaded.effortUnknown.length > 8 ? ` and ${loaded.effortUnknown.length - 8} more` : "";
			logWarn(
				`providers.dev publishes no mid-conversation effort switch or no default effort for ${shown}${more}: Pi's own behaviour there (no switch; the effort Pi sends).`,
			);
		}
		const staleModels = loaded.models.filter((m) => m.stale);
		latestStaleModelIds = staleModels.map((m) => m.id);

		if (staleModels.length > 0) {
			if (activeContext) {
				checkAndNotifyStaleModel(activeContext);
			}
			scheduleActiveRecovery();
		} else {
			notifiedStaleModelId = undefined;
			modelRefreshCoordinator.clearRecovery();
		}
	};

	// Always register oauth so the provider is visible in /login immediately after install.
	registerProvider(pi, {
		providerId: identity.providerId,
		providerName: identity.providerName,
		baseUrlInput: defaultBaseUrl,
		defaultBaseUrl,
		agentDir,
		streamSimple,
		refreshCoordinator: modelRefreshCoordinator,
		load: (connection, options) => registerConfiguredProvider(connection, options),
	});
	registerTransientNetworkErrorRetry(pi, identity.providerId);
	// `pi -p --thinking low` on a model without low is refused, not moved silently.
	registerThinkingLevelGuard(pi, identity.providerId);
	// A model whose window is unknown is compacted by no window, as Pi means it to be.
	registerUnknownWindowGuard(pi, identity.providerId);
	// The footer says so while the session's model is one whose thinking levels are unknown: its level is not sent.
	const showLevelsStatus = registerLevelsFooter(pi, identity.providerId);
	// Each answer that names its entry is counted at that entry's price, its cache writes at the lifetime written.
	registerAnswerSettlement(pi, {
		providerId: identity.providerId,
		// Only what is held: an answer never waits on providers.dev.
		dataset: (entry) => readHeldDataset(agentDir, [entry]),
		// null where the gateway does not know what it adds there, or the held list has no row for the account that
		// answered: neither the lifetime written nor its price is known.
		adds: (modelId, account) => answeringAdds(gateway.sources()?.accounts.get(modelId), account),
		onSettled: (modelId, priceUnknown) => fastMode.setAnswerPriceUnknown(modelId, priceUnknown),
	});
	// Which providers.dev entries each model is, for other extensions: read when they are told (at the start, on
	// /provimux-refresh), and told again when a list read names other entries.
	const gateway = new GatewayList(fetchModelSources, () => {
		// Offline: an answer that names a new entry brings no read of the list.
		const current = offline ? null : resolveConnection(agentDir, identity.providerId);
		return current
			? { plainModelsUrl: resolveEndpoints(current.baseUrlInput).plainModelsUrl, apiKey: current.apiKey }
			: null;
	});
	// The cache lifetime Pi schedules its refreshes on: each model declares its answering account's (lifetimes.ts), and
	// the guard stops a refresh where the answer's lifetime is unknown or not what Pi scheduled on (warm-guard.ts).
	const lifetimes = new CacheLifetimes({
		rows: (modelId) => gateway.sources()?.accounts.get(modelId),
		// Only what is held: an answer never waits on providers.dev.
		dataset: (entries) => readHeldDataset(agentDir, entries),
	});
	/** What was registered last: registered again, each model with its declaration now, where an answer changes one. */
	let lastRegistration: Omit<Parameters<typeof registerProvider>[1], "models"> & { models: PiProviderModel[] } = {
		providerId: identity.providerId,
		providerName: identity.providerName,
		baseUrlInput: defaultBaseUrl,
		defaultBaseUrl,
		agentDir,
		streamSimple,
		refreshCoordinator: modelRefreshCoordinator,
		load: (connection, options) => registerConfiguredProvider(connection, options),
		models: [],
	};
	const registerDeclared = (): void => {
		registerProvider(pi, { ...lastRegistration, models: lifetimes.declare(lastRegistration.models) });
	};
	/** Whether a registered model's declaration is no longer what this process knows. */
	const declarationsChanged = (): boolean => {
		const held = registeredModels.get(identity.providerId);
		return lifetimes
			.declare(lastRegistration.models)
			.some((model) => !sameLifetimes(model.promptCache, held?.get(model.id)?.promptCache));
	};
	// Before the routes' announcer: its handler takes each answer's statement off the stream event once read.
	registerWarmGuard(pi, {
		providerId: identity.providerId,
		lifetimes,
		registered: (modelId) => registeredModels.get(identity.providerId)?.get(modelId),
		declareAgain: () => {
			if (lastRegistration.models.length > 0) registerDeclared();
		},
		// Once per contradicting report (CacheLifetimes.settle); never while Pi is offline.
		readList: () => {
			const current = offline ? null : resolveConnection(agentDir, identity.providerId);
			if (!current) return;
			void gateway.read(resolveEndpoints(current.baseUrlInput).plainModelsUrl, current.apiKey).catch(() => {
				// Suppressed: logging this into the TUI corrupts the display. The next contradicting report reads again.
			});
		},
	});
	// A list read says what each account adds now: a declaration that follows from it is registered at once.
	gateway.onChange(() => {
		if (loadReads > 0 || lastRegistration.models.length === 0) return;
		if (declarationsChanged()) registerDeclared();
	});
	const routesFrom = async (baseUrlInput: string, apiKey: string, signal?: AbortSignal) => {
		if (gateway.namesEntries !== true) return fetchModelAccounts(baseUrlInput, apiKey, signal);
		const url = resolveEndpoints(baseUrlInput).plainModelsUrl;
		const sources = await gateway.read(url, apiKey, undefined, signal);
		if (!sources.read) throw new Error(`${url} was not read`);
		return routesOfSources(sources);
	};
	const upstreams = new UpstreamsAnnouncer(
		pi,
		identity.providerId,
		// Offline: the routes are not looked up for other extensions.
		() => (offline ? null : resolveConnection(agentDir, identity.providerId)),
		routesFrom,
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
	/**
	 * An answer from a fallback that names no entry (the server does not try it first, no answer of it named one, none is
	 * expected), itself naming none: its values are unknown, and the footer says so.
	 */
	const fromUnnamedFallback = (modelId: string, said: Statement): boolean => {
		const marker = typeof said.account === "string" ? said.account.trim() : "";
		if (!marker || statedEntry(said) !== undefined) return false;
		const accounts = gateway.sources()?.accounts.get(modelId) ?? [];
		const account = accounts.find((one) => one.account === marker);
		if (!account || likelyAccounts(accounts).includes(account)) return false;
		return (account.answered?.length ?? 0) === 0 && !account.expected;
	};
	if (answeredEnabled)
		registerAnsweredFooter(
			pi,
			identity.providerId,
			() => listsCredentials || upstreams.namesAnswers(),
			fromUnnamedFallback,
		);
	// The Claude Messages and OpenAI Responses models are sent by pi-ai's own implementations: their requests get their
	// own callbacks there, one wrap for each API.
	try {
		const { getApiProvider } = await import("@earendil-works/pi-ai/compat");
		apiProviderLookup = getApiProvider as (api: string) => unknown;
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
						`Model '${affectedStaleId}' is missing from the ${identity.providerName} server's list right now; Pi keeps it from the saved list for a while.`,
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

	/**
	 * A registration gave the session's model its thinking levels, which were unknown: Pi's own move of the session's
	 * level, by Pi's own rule. Pi changes it only where the model lacks it (and records that), so a level the user set
	 * that the model has is never touched. Nothing is restored: the level was never moved while unknown.
	 */
	const followKnownLevels = (before: Map<string, PiProviderModel> | undefined): void => {
		const ctx = activeContext;
		if (!ctx) return;
		try {
			const model = ctx.model;
			if (model?.provider === identity.providerId) {
				const now = registeredModels.get(identity.providerId)?.get(model.id);
				if (before?.get(model.id)?.levelsUnknown && now && !now.levelsUnknown)
					pi.setThinkingLevel(pi.getThinkingLevel());
			}
		} catch {
			// A session that is gone: nothing to move.
		}
		showLevelsStatus();
	};

	pi.on("session_start", (_event, ctx) => {
		activeContext = ctx;
		checkAndNotifyStaleModel(ctx);
	});
	pi.on("session_shutdown", () => {
		activeContext = undefined;
		latestStaleModelIds = [];
		notifiedStaleModelId = undefined;
		modelRefreshCoordinator.stop();
		if (priceTimer) clearTimeout(priceTimer);
		priceTimer = undefined;
	});

	const connectionStatus = resolveConnectionStatus(agentDir, identity.providerId);
	const connection = connectionStatus.connection;
	// The model loads read the list through the shared reader: what they read is also what the routes told use. The
	// entries a load's list named are those its models' values were read for.
	let namedAtLoad: string | undefined;
	// By model and account: a model's first answer as an entry another model already named is a change.
	const namedKey = (sources: ListedSources) => JSON.stringify([...namedByModel(sources)].sort());
	let loadReads = 0;
	const readSources: SourcesReader = async (url, apiKey, timeoutMs, signal) => {
		// A load's own read registers the models it reads: it brings no second registration.
		loadReads++;
		try {
			const sources = await gateway.read(url, apiKey, timeoutMs, signal, false);
			if (sources.read) namedAtLoad = namedKey(sources);
			return sources;
		} finally {
			loadReads--;
		}
	};
	// A read an answer brought names entries the models were not read for (a model's first answer): the models are
	// registered again, with the values of those entries. Once per change; never while Pi is offline.
	let rereading = false;
	gateway.onChange((sources) => {
		if (offline || rereading || loadReads > 0 || namedAtLoad === undefined || namedKey(sources) === namedAtLoad)
			return;
		const current = resolveConnection(agentDir, identity.providerId);
		if (!current) return;
		rereading = true;
		namedAtLoad = namedKey(sources);
		void registerConfiguredProvider(current, { forceRefresh: true })
			.catch(() => {
				// Suppressed: logging this into the TUI corrupts the display. The next answer's read tries again.
			})
			.finally(() => {
				rereading = false;
			});
	});
	/**
	 * The one loader: the start, a refresh, a price change and /login all register through it, so each reads the list
	 * through the shared reader (`namedAtLoad`) and arms the price-change timer. A login saves the address and key once
	 * its list was read, and registers OAuth-only.
	 */
	const registerConfiguredProvider: ConnectionLoader = async (currentConnection, options = {}) => {
		const refresh = modelRefreshCoordinator.begin();
		try {
			const { loaded, fromCache } = await resolveMappedModels(
				agentDir,
				currentConnection.baseUrlInput,
				currentConnection.apiKey,
				{
					forceRefresh: options.forceRefresh,
					replaceCache: options.replaceCache,
					fastMode: fastMode.getPreference(),
					claudeMessages: resolveClaudeMessagesDefault(agentDir),
					signal: refresh.signal,
					shouldCommit: () => modelRefreshCoordinator.isCurrent(refresh.generation),
					readSources,
					offline: options.offline,
				},
			);
			if (!modelRefreshCoordinator.isCurrent(refresh.generation)) return undefined;

			if (options.login) {
				try {
					saveConfigFile(agentDir, {
						baseUrl: currentConnection.baseUrlInput,
						apiKey: currentConnection.apiKey,
						// The key is for this address only: a later change of the address alone does not send it elsewhere.
						apiKeyFor: currentConnection.baseUrlInput,
						providerId: identity.providerId,
						providerName: identity.providerName,
					});
				} catch (error) {
					throw new ConfigPersistenceError(error);
				}
			}

			fastMode.setServiceTiers(loaded.models);
			schedulePriceChange(loaded);

			// Prefer OAuth-only registration when /login already stored credentials (or is storing them now) so
			// `/login <provider>` jumps straight into the multi-field flow. Fall back to
			// ambient apiKey only for config-file / env setups without auth.json.
			const hasStoredLogin = options.login || hasLoginCredential(agentDir, identity.providerId);
			// Each model with its declaration: the forecast as loaded, or its answering account's once one answered.
			lastRegistration = {
				providerId: identity.providerId,
				providerName: identity.providerName,
				baseUrlInput: currentConnection.baseUrlInput,
				apiKey: hasStoredLogin ? undefined : currentConnection.apiKey,
				models: loaded.models,
				defaultBaseUrl,
				agentDir,
				streamSimple,
				refreshCoordinator: modelRefreshCoordinator,
				load: registerConfiguredProvider,
			};
			const before = registeredModels.get(identity.providerId);
			registerDeclared();
			followKnownLevels(before);

			if (fromCache) {
				// Only a credential lookup that answered (or the cache it was saved to) changes what is known.
				if (typeof loaded.listsCredentials === "boolean") listsCredentials = loaded.listsCredentials;
				// Offline, the saved list is all there is: what it says of the accounts is said.
				if (options.offline) sayUnnamed(loaded);
				const cachedStaleModels = loaded.models.filter((m) => m.stale);
				if (cachedStaleModels.length > 0) {
					latestStaleModelIds = cachedStaleModels.map((m) => m.id);
					if (activeContext) {
						checkAndNotifyStaleModel(activeContext);
					}
				}
				// The start's reload from the server: its list replaces the saved one, so a model the server no longer
				// lists (Serve only my names, another key) is gone after a restart. Not when Pi is offline.
				if (!options.forceRefresh && !options.offline) {
					void registerConfiguredProvider(currentConnection, { forceRefresh: true, replaceCache: true }).catch(
						() => {
							// Suppressed: logging this into the TUI corrupts the display.
							// The refresh path already reschedules the next attempt.
						},
					);
				}
			} else {
				handleRefreshOutcome(loaded);
			}

			return {
				modelCount: loaded.models.length,
				modelsUrl: loaded.modelsUrl,
				staleCount: loaded.models.filter((m) => m.stale).length,
			};
		} catch (error) {
			if (!modelRefreshCoordinator.isCurrent(refresh.generation)) return undefined;
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("is stale after session replacement or reload")) {
				modelRefreshCoordinator.clearRecovery();
				return undefined;
			}
			// A failed login asks again: its own recovery is put back by the login.
			if (options.forceRefresh && !options.login) {
				scheduleActiveRecovery();
			}
			throw error;
		}
	};
	refreshModelsForFast = async (ctx: ExtensionContext): Promise<void> => {
		const currentConnection = resolveConnection(agentDir, identity.providerId);
		if (!currentConnection) return;

		const refreshed = await registerConfiguredProvider(currentConnection, { forceRefresh: true });
		if (!refreshed) return;
		const currentModel = ctx.model;
		if (!currentModel || currentModel.provider !== identity.providerId) return;

		const refreshedModel = ctx.modelRegistry.find(identity.providerId, currentModel.id);
		if (!refreshedModel) {
			throw new Error(`Refreshed model ${identity.providerId}/${currentModel.id} is unavailable`);
		}
		if (JSON.stringify(refreshedModel.cost) === JSON.stringify(currentModel.cost)) return;
		if (!(await pi.setModel(refreshedModel))) {
			throw new Error(`Unable to activate refreshed model ${identity.providerId}/${currentModel.id}`);
		}
	};
	registerRefreshCommand({
		pi,
		agentDir,
		providerId: identity.providerId,
		providerName: identity.providerName,
		onRefresh: async (currentConnection) => {
			gateway.forgetReads();
			const result = await registerConfiguredProvider(currentConnection, { forceRefresh: true, replaceCache: true });
			void upstreams.refreshed();
			return result;
		},
	});

	// Where this conversation is bound on the server, and moving it back to its first route (Provimux only).
	registerRouteCommand({
		pi,
		providerId: identity.providerId,
		providerName: identity.providerName,
		closeWebSocketSessions: (sessionId) => closeCodexWebSockets?.(sessionId),
		priceNote: (modelId) => {
			const tier = fastMode.getServiceTierFor(modelId);
			if (!tier || !fastMode.isTierPriceUnknown(modelId, tier)) return undefined;
			const label = tier === "ultrafast" ? "Ultra Fast" : "Fast";
			return `Price unknown: this conversation's requests ask for the ${label} tier, and providers.dev publishes no price for it on ${modelId}. Pi counts them at 0.`;
		},
	});

	if (!connection) {
		if (connectionStatus.invalidAddress || connectionStatus.keyHeldFor || connectionStatus.unboundKey) {
			logWarn(describeMissingConnection(connectionStatus, identity.providerName, identity.providerId));
			return;
		}
		logInfo(
			`not configured yet. Use /login ${identity.providerName} or /login ${identity.providerId}. ` +
				`Menu path: /login → Sign in with an account → ${identity.providerName}. ` +
				`Or set ${CONFIG_FILE_NAME} / PROVIMUX_API_KEY.`,
		);
		return;
	}

	try {
		// No saved list that matches: the first load replaces whatever was saved (another mode's list).
		await registerConfiguredProvider(connection, { offline, replaceCache: true });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof OfflineNoCacheError) {
			logWarn(
				`${message}: no ${identity.providerName} models are registered, and nothing was sent. Start Pi without --offline, or type /provimux-refresh to ask the server now.`,
			);
		} else if (isUnauthorizedModelsError(error)) {
			logWarn(`models request unauthorized (${message}). Use /login ${identity.providerName} to reconfigure.`);
		} else {
			logWarn(
				`failed to load models (${message}). When the server answers, type /provimux-refresh or /reload; or use /login ${identity.providerName}, or check ${CONFIG_FILE_NAME} / PROVIMUX_* env vars.`,
			);
		}
	}
}

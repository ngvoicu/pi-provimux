/**
 * Per-canonical-`agentDir` process startup state, startup catalog loading, `--api-key` runtime rebinding,
 * and late-read coordination.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RESTART_TO_USE } from "./commands.ts";
import {
	baseUrlFor,
	type ClaudeMessagesMode,
	CONFIG_FILE_NAME,
	describeMissingConnection,
	PROVIDER_ID,
	PROVIDER_NAME,
	resolveClaudeMessagesDefault,
	resolveConnectionStatus,
	resolveEndpoints,
} from "./config.ts";
import type { FastPreference } from "./fast.ts";
import {
	emptyGatewaySources,
	fetchGatewaySources,
	type GatewayProtocolStatus,
	type GatewaySources,
	hasCliApiKeyFlag,
	type ListedAccount,
	namedEntriesOf,
	providersOfRefs,
	rebindPendingSources,
} from "./gateway.ts";
import { isUnauthorizedModelsError, type MappedModels, type PiProviderModel } from "./model-map.ts";
import { OfflineNoCacheError, resolveMappedModels, resolveSavedModels } from "./models-cache.ts";
import { PauseController } from "./pause.ts";
import { createGatewayReadingsClient, mirrorOf, type ReadingsEvent, type ReadingsMirror } from "./readings/fallback.ts";
import { canonicalDir, type ReadingsCatalog, type ReadingsClient } from "./readings/index.ts";
import { getRuntime, scopeKey } from "./runtime.ts";
import { changeLines, listChanges, logInfo, logWarn, sameRoute, sayLoaded } from "./start-diff.ts";
import type { ListRead } from "./thinking-levels.ts";

export {
	changeLines,
	hasChanges,
	type ListChanges,
	ListReadCoordinator,
	listChanges,
	logInfo,
	logWarn,
	type ModelChange,
	readSetting,
	safeDefaultBaseUrl,
	sayLoaded,
} from "./start-diff.ts";

export type StartConnection = { baseUrlInput: string; apiKey: string };

/** How long a refused one-shot run waits for the start's list read to finish and be saved. */
export const START_READ_WAIT_MS = 5_000;
/** How long startup waits for the server's list when a saved list can serve immediately. */
export const START_LIST_WAIT_MS = 3_000;

export interface StartRecord {
	models?: PiProviderModel[];
	/** Immutable model lookup map replacing the legacy module-level `registeredModels` singleton. */
	readonly modelsById: ReadonlyMap<string, PiProviderModel>;
	connection?: StartConnection;
	initialApiKey?: string;
	sources?: GatewaySources;
	startupSources?: GatewaySources;
	catalog: ReadingsCatalog;
	readingsClient: ReadingsClient;
	listsCredentials?: boolean;
	protocol?: GatewayProtocolStatus;
}

/** Process startup state scoped strictly to one `(canonicalAgentDir, instanceScope)`. */
export interface ProcessStart {
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly pauseController: PauseController;
	readonly readingsClient: ReadingsClient;
	/** The gateway that last answered, where the readings are read; `null` without one that speaks Protocol 3. */
	readingsMirror: ReadingsMirror | null;
	readonly readingsNotices: ReadingsNotices;
	record?: StartRecord;
	renameNoticePending?: boolean;
	starting?: Promise<StartRecord>;
	requestKeyReady?: Promise<void>;
	/** Flips true once the first `session_start` `--api-key` check settles (prevents pre-rebind `answered[]` leaks). */
	requestKeySettled: boolean;
	pending?: { promise: Promise<boolean>; abort: () => void };
	notice?: string;
	listeners: Set<() => void>;
	saves: number;
}

/** Where one session shows readings notices. */
export interface ReadingsNoticeBinding {
	readonly sink: (message: string) => void;
}

/** The gateway readings' notices: the sessions showing them, and the one kept for the next while there is none. */
export interface ReadingsNotices {
	stale?: string;
	readonly bindings: Set<ReadingsNoticeBinding>;
}

export interface CatalogRead {
	loaded: MappedModels;
	sources?: GatewaySources;
	catalog: ReadingsCatalog;
	readingsClient: ReadingsClient;
}

const starts = (): Map<string, ProcessStart> => getRuntime().starts;

/** Shows a gateway readings event in every session, or keeps it for the next session while there is none. */
function noticeReadings(state: ProcessStart, event: ReadingsEvent): void {
	const notices = state.readingsNotices;
	const message = `Provimux readings at ${event.baseUrl} are older than the local cache; keeping local readings for 15 min.`;
	if (notices.bindings.size === 0) {
		notices.stale = message;
		return;
	}
	for (const binding of notices.bindings) binding.sink(message);
}

/**
 * A session starts showing readings notices, the one kept for it first. The callback it gets back ends that, for this
 * session alone.
 */
export function bindReadingsNotices(state: ProcessStart, sink: (message: string) => void): () => void {
	const notices = state.readingsNotices;
	const binding: ReadingsNoticeBinding = { sink };
	notices.bindings.add(binding);
	if (notices.stale) sink(notices.stale);
	notices.stale = undefined;
	return () => {
		notices.bindings.delete(binding);
	};
}

/** Points the readings at the gateway that answered `sources`, or at none when it does not speak Protocol 3. */
function setReadingsMirror(
	state: ProcessStart,
	baseUrlInput: string,
	apiKey: string,
	sources: GatewaySources,
): ReadingsMirror | null {
	state.readingsMirror = sources.protocol.supported ? mirrorOf(baseUrlInput, apiKey) : null;
	return state.readingsMirror;
}

function newProcessStart(agentDir: string, offline: boolean, instanceScope: string | undefined): ProcessStart {
	const state: ProcessStart = {
		agentDir,
		...(instanceScope !== undefined ? { instanceScope } : {}),
		pauseController: new PauseController(),
		readingsClient: createGatewayReadingsClient({
			agentDir,
			offline: () => offline,
			onWarning: logWarn,
			mirror: () => state.readingsMirror,
			onEvent: (event) => noticeReadings(state, event),
		}),
		readingsMirror: null,
		readingsNotices: { bindings: new Set() },
		requestKeySettled: false,
		listeners: new Set(),
		saves: 0,
	};
	return state;
}

/** Return or create this process's `ProcessStart` for `(canonicalDir(agentDir), instanceScope)`. */
export function processStart(
	agentDir: string,
	onFirstStart: (start: ProcessStart) => void,
	options: { offline?: boolean; instanceScope?: string } = {},
): ProcessStart {
	const dir = canonicalDir(agentDir);
	const key = scopeKey(dir, options.instanceScope);
	let start = starts().get(key);
	if (!start) {
		start = newProcessStart(dir, options.offline === true, options.instanceScope);
		starts().set(key, start);
		onFirstStart(start);
	}
	return start;
}

export const startRecord = (agentDir: string, instanceScope?: string): StartRecord | undefined =>
	starts().get(scopeKey(agentDir, instanceScope))?.record;

export function setStartRecord(start: ProcessStart, record: StartRecord): void {
	start.record = record;
}

export function resetStartRecords(): void {
	for (const start of starts().values()) start.pending?.abort();
	starts().clear();
}

export function withStartConnection<M extends { provider: string; api?: string; baseUrl?: string }, O>(
	model: M,
	options: O,
	connection: StartConnection | undefined,
): { model: M; options: O } {
	if (!connection) return { model, options };
	const baseUrl = baseUrlFor(model.api, resolveEndpoints(connection.baseUrlInput));
	return {
		model: model.baseUrl === baseUrl ? model : { ...model, baseUrl },
		options: { ...(options ?? {}), apiKey: connection.apiKey } as O,
	};
}

export function notifyStartListeners(state: ProcessStart): void {
	for (const listener of [...state.listeners]) listener();
}

export async function waitForPendingStartRead(state: ProcessStart): Promise<ListRead> {
	const startRead = state.pending?.promise;
	if (!startRead) return undefined;
	let timer: NodeJS.Timeout | undefined;
	try {
		const timeout = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), START_READ_WAIT_MS);
		});
		return (await Promise.race([startRead, timeout])) ? "saved" : "unsaved";
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Reads the gateway's list and the readings its accounts name, from the gateway alone. `forceReadings` (`/login`,
 * `/provimux-refresh`) asks the gateway's readings again however fresh the held ones, and however recently it failed.
 * The gateway that answers becomes where readings are read; a read that fails leaves the one read before, and a start
 * read that ends after an `--api-key` rebind leaves the rebind's.
 */
export async function readCatalog(
	agentDir: string,
	connection: StartConnection,
	state: ProcessStart,
	options: {
		fastMode: FastPreference;
		claudeMessages: ClaudeMessagesMode;
		signal: AbortSignal;
		shouldCommit: () => boolean;
		forceReadings?: boolean;
	},
): Promise<CatalogRead> {
	let sources: GatewaySources | undefined;
	const readingsClient = state.readingsClient;
	const mirrorBefore = state.readingsMirror;
	let mirrorSet: ReadingsMirror | null | undefined;
	let failed = false;
	try {
		const { loaded } = await resolveMappedModels(agentDir, connection.baseUrlInput, connection.apiKey, {
			...options,
			forceRefresh: true,
			replaceCache: true,
			readingsClient,
			readSources: async (url, apiKey, timeoutMs, signal) => {
				sources = await fetchGatewaySources(url, apiKey, timeoutMs, signal);
				// A start read that ends after `--api-key` rebound the connection leaves the mirror the rebind set.
				const keyRebound = connection.apiKey !== apiKey;
				if (!failed && !keyRebound && options.shouldCommit()) {
					mirrorSet = setReadingsMirror(state, connection.baseUrlInput, apiKey, sources);
				}
				return sources;
			},
		});
		return { loaded, sources, catalog: readingsClient.getCatalog(), readingsClient };
	} catch (error) {
		failed = true;
		if (mirrorSet !== undefined && state.readingsMirror === mirrorSet && options.shouldCommit()) {
			state.readingsMirror = mirrorBefore;
		}
		throw error;
	}
}

export function recordOf(
	{ loaded, sources, catalog, readingsClient }: CatalogRead,
	connection: StartConnection,
	options: { holdForRebind?: boolean; offline?: boolean } = {},
): StartRecord {
	const hold = options.holdForRebind === true;
	const effectiveSources = hold
		? rebindPendingSources(sources?.owners)
		: (sources ?? emptyGatewaySources(options.offline ? "offline_no_protocol_3" : "unreachable"));
	return {
		models: loaded.models,
		modelsById: new Map(loaded.models.map((m) => [m.id, m])),
		sources: effectiveSources,
		...(hold && sources ? { startupSources: sources } : {}),
		catalog,
		readingsClient,
		connection,
		initialApiKey: connection.apiKey,
		listsCredentials: hold ? false : loaded.listsCredentials,
		protocol: effectiveSources.protocol,
	};
}

/**
 * The late read's sources for a window registered from the saved list. A saved list without routes takes the read
 * whole. Otherwise a model takes the read's accounts and owner only where the read reaches the same accounts on the
 * same format as its saved route (`sameRoute`); a model the read changed or dropped keeps none until the next start.
 */
function lateSourcesFor(models: readonly PiProviderModel[], late: CatalogRead, src: GatewaySources): GatewaySources {
	if (!models.some((model) => (model.route?.length ?? 0) > 0)) return src;
	const read = new Map(late.loaded.models.map((model) => [model.id, model]));
	const owners = new Map<string, string>();
	const accounts = new Map<string, readonly ListedAccount[]>();
	for (const saved of models) {
		const now = read.get(saved.id);
		const listed = src.accounts.get(saved.id);
		if (!now || !listed || !sameRoute(saved, now)) continue;
		accounts.set(saved.id, listed);
		const owner = src.owners.get(saved.id);
		if (owner !== undefined) owners.set(saved.id, owner);
	}
	return { ...src, owners, accounts };
}

function finishLateRead(state: ProcessStart, record: StartRecord, late: CatalogRead): void {
	const models = record.models ?? [];
	const keyRebound = record.initialApiKey !== undefined && record.connection?.apiKey !== record.initialApiKey;
	const src = late.sources;
	if (!keyRebound && src && (src.read || src.status === 406)) {
		const adopted = lateSourcesFor(models, late, src);
		if (record.protocol && !record.protocol.supported && record.protocol.reason === "rebind_pending") {
			record.startupSources = adopted;
		} else {
			record.sources = adopted;
			record.protocol = adopted.protocol;
			if (adopted.accounts.size > 0) record.listsCredentials = true;
		}
	}
	if (record.catalog.snapshot === null && late.catalog.snapshot !== null) record.catalog = late.catalog;
	const lines = changeLines(listChanges(models, late.loaded.models));
	if (lines.length > 0) {
		state.notice = `The ${PROVIDER_NAME} server's model list came after the start, so this window uses the list saved before. The list read is saved for the next start; against the models in use here:\n${lines.join("\n")}\n${RESTART_TO_USE}`;
	}
	notifyStartListeners(state);
}

export async function loadStart(
	agentDir: string,
	state: ProcessStart,
	fastMode: FastPreference,
	offline: boolean,
): Promise<StartRecord> {
	const readingsClient = state.readingsClient;
	const initialCatalog = readingsClient.getCatalog();
	let record: StartRecord = {
		modelsById: new Map(),
		catalog: initialCatalog,
		readingsClient,
		protocol: { supported: false, reason: offline ? "offline_no_protocol_3" : "not_configured" },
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
		record.sources = emptyGatewaySources(offline ? "offline_no_protocol_3" : "unreachable");
		record.protocol = record.sources.protocol;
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
		const fresh = readCatalog(agentDir, connection, state, {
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

function releaseHeldStartup(record: StartRecord, offline: boolean): void {
	if (record.protocol?.supported !== false || record.protocol.reason !== "rebind_pending") return;
	const released = record.startupSources ?? emptyGatewaySources(offline ? "offline_no_protocol_3" : "unreachable");
	Object.assign(record, {
		sources: released,
		startupSources: undefined,
		protocol: released.protocol,
		listsCredentials: released.accounts.size > 0,
	});
}

/** Settle runtime `--api-key` override & fail-closed forecast rebinding once on first `session_start`. */
export async function settleSessionStartKey(
	state: ProcessStart,
	ctx: ExtensionContext,
	offline: boolean,
): Promise<void> {
	const record = state.record;
	const connection = record?.connection;
	const registry = ctx.modelRegistry;
	if (!record || !connection || !registry?.getProviderAuthStatus) {
		if (record) releaseHeldStartup(record, offline);
		if (!state.requestKeySettled) {
			state.requestKeySettled = true;
			notifyStartListeners(state);
		}
		return;
	}
	state.requestKeyReady ??= (async () => {
		const status = registry.getProviderAuthStatus(PROVIDER_ID);
		const allModels = typeof registry.getAll === "function" ? registry.getAll() : [];
		const model = ctx.model?.provider === PROVIDER_ID ? ctx.model : allModels.find((c) => c.provider === PROVIDER_ID);
		let runtimeKey: string | undefined;
		if (status.source === "runtime" && model) {
			const auth = await registry.getApiKeyAndHeaders(model);
			if (auth.ok && auth.apiKey) runtimeKey = auth.apiKey;
		}
		const initialKey = record.initialApiKey ?? connection.apiKey;
		if (!runtimeKey || runtimeKey === initialKey) {
			releaseHeldStartup(record, offline);
			state.requestKeySettled = true;
			notifyStartListeners(state);
			return;
		}
		connection.apiKey = runtimeKey;
		const owners = record.sources?.owners ?? record.startupSources?.owners;
		const pending = rebindPendingSources(owners);
		Object.assign(record, {
			sources: pending,
			startupSources: undefined,
			protocol: pending.protocol,
			listsCredentials: false,
		});
		notifyStartListeners(state);
		if (offline) {
			const failClosed = emptyGatewaySources("offline_key_changed", { owners });
			Object.assign(record, { sources: failClosed, protocol: failClosed.protocol });
			state.requestKeySettled = true;
			notifyStartListeners(state);
			return;
		}
		const rebound = await fetchGatewaySources(
			resolveEndpoints(connection.baseUrlInput).plainModelsUrl,
			runtimeKey,
			START_LIST_WAIT_MS,
		);
		setReadingsMirror(state, connection.baseUrlInput, runtimeKey, rebound);
		if (rebound.protocol.supported) {
			const refs = [...new Set([...rebound.accounts.values()].flatMap(namedEntriesOf))];
			if (refs.length > 0) {
				try {
					await record.readingsClient.ensureProviders(providersOfRefs(refs));
				} catch {}
			}
			Object.assign(record, {
				catalog: record.readingsClient.getCatalog(),
				sources: rebound,
				protocol: rebound.protocol,
				listsCredentials: rebound.accounts.size > 0,
			});
		} else {
			Object.assign(record, {
				sources: rebound,
				protocol: rebound.protocol,
				listsCredentials: false,
			});
		}
		state.requestKeySettled = true;
		notifyStartListeners(state);
	})();
	await state.requestKeyReady;
}

/** Shared startup record, readings and catalog access for one (agentDir, instanceScope). */
import { baseUrlFor, type ClaudeMessagesMode, resolveEndpoints } from "./config.ts";
import type { FastPreference } from "./fast.ts";
import {
	emptyGatewaySources,
	fetchGatewaySources,
	type GatewayProtocolStatus,
	type GatewaySources,
	rebindPendingSources,
} from "./gateway.ts";
import type { MappedModels, PiProviderModel } from "./model-map.ts";
import { resolveMappedModels } from "./models-cache.ts";
import { PauseController } from "./pause.ts";
import { createGatewayReadingsClient, mirrorOf, type ReadingsEvent, type ReadingsMirror } from "./readings/fallback.ts";
import { canonicalDir, type ReadingsCatalog, type ReadingsClient } from "./readings/index.ts";
import { getRuntime, scopeKey } from "./runtime.ts";
import { logWarn } from "./start-diff.ts";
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
export function setReadingsMirror(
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

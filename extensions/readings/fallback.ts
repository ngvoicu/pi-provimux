/**
 * Readings through the Provimux gateway alone. Every round asks the gateway's held copy of the providers.dev dataset,
 * at `/v1/provimux/readings/v3/`, and nothing in this package ever asks providers.dev: without a gateway that speaks
 * Protocol 3, or while a failing one is left alone, a round asks nobody and the client keeps the readings it holds.
 */
import { resolveEndpoints } from "../config.ts";
import { GatewayRetries, needsRequestFacts, predatesRequestFacts, type RequestDemand } from "../readings-upgrade.ts";
import { READINGS_MAX_BYTES, readingsCachePath, sameSnapshot } from "./cache.ts";
import {
	IncompleteGenerationError,
	ReadingsClient,
	type ReadingsClientOptions,
	RefreshFailure,
	type RoundRouter,
} from "./client.ts";
import { isObj } from "./guards.ts";
import {
	answerOf,
	type JsonAnswer,
	ReadingsSource,
	type ReadingsTransport,
	raceAbort,
	readBounded,
	readingsHeaders,
	StaleGenerationError,
} from "./source.ts";
import type { ReadingsDiskCache, Snapshot } from "./types.ts";

/** A gateway's readings: its root with a trailing slash (`https://host/gw/`), that root's origin, and its key. */
export interface ReadingsMirror {
	readonly baseUrl: string;
	readonly origin: string;
	readonly apiKey: string;
}
export type ReadingsEvent = { kind: "stale_suppressed"; baseUrl: string };
export type GatewayReadingsOptions = Omit<
	ReadingsClientOptions,
	"baseUrl" | "fetch" | "route" | "timeoutMs" | "maxBytes"
> & {
	/** The gateway to read, asked at each round; `null` when there is none that speaks Protocol 3. */
	mirror: () => ReadingsMirror | null;
	/** Sends the gateway requests; by default `globalThis.fetch` as it is at each request. */
	fetch?: typeof fetch;
	onEvent?: (event: ReadingsEvent) => void;
};
/** Shard paths a gateway said it holds none of, and how many times the set has been cleared. */
type AbsentShards = { readonly paths: Set<string>; epoch: number };
/** What this process knows of one gateway's readings, for one URL and key. */
type MirrorRecord = {
	readonly target: ReadingsMirror;
	readonly source: ReadingsSource;
	/** Shards not asked for again until the gateway's `/meta` answers 200 or a round is forced. */
	readonly absent: AbsentShards;
	suppressedUntil: number;
	staleWarned: boolean;
};

const HEADERS_MS = 3_000;
const TOTAL_MS = 5_000;
const SHORT_SUPPRESSION_MS = 30_000;
const LONG_SUPPRESSION_MS = 15 * 60 * 1000;
const MIRROR_PATH = "v1/provimux/readings/v3";
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/** The gateway answered a readings GET with an error status; `code` is its JSON `error.code`. */
class MirrorRefusal extends Error {
	readonly status: number;
	readonly code: string | undefined;
	readonly meta: boolean;

	constructor(status: number, code: string | undefined, meta: boolean) {
		super(`Provimux readings HTTP ${status}${code ? ` ${code}` : ""}`);
		this.status = status;
		this.code = code;
		this.meta = meta;
	}
}

/** The gateway at `baseUrlInput` as a readings mirror, or `null` when the address does not parse. */
export function mirrorOf(baseUrlInput: string, apiKey: string): ReadingsMirror | null {
	try {
		const baseUrl = `${resolveEndpoints(baseUrlInput).messagesBaseUrl}/`;
		return Object.freeze({ baseUrl, origin: new URL(baseUrl).origin, apiKey: apiKey.trim() });
	} catch {
		return null;
	}
}

/** The gateway gave no answer: network, DNS, TLS, proxy, a refused redirect, or its clock ran out. */
const unreachable = (reason: unknown) =>
	new Error(`Provimux readings unreachable: ${reason instanceof Error ? reason.message : String(reason)}`, {
		cause: reason,
	});

/**
 * One GET on its own clock: 3 s until the headers arrive, 5 s in all. No caller's signal reaches it, it follows no
 * redirect, and its timers end with it.
 */
async function timedGet(
	fetchImpl: typeof fetch,
	url: URL,
	headers: Record<string, string>,
	read: (response: Response) => Promise<JsonAnswer>,
): Promise<JsonAnswer> {
	const controller = new AbortController();
	const arm = (ms: number, what: string) =>
		setTimeout(() => controller.abort(unreachable(`${what} within ${ms} ms`)), ms);
	const totalTimer = arm(TOTAL_MS, "no answer");
	const headersTimer = arm(HEADERS_MS, "no headers");
	try {
		const sent = fetchImpl(url, { headers, redirect: "error", signal: controller.signal }).catch((error) => {
			throw unreachable(error);
		});
		const response = await raceAbort(sent, controller.signal);
		clearTimeout(headersTimer);
		return await raceAbort(read(response), controller.signal);
	} finally {
		clearTimeout(headersTimer);
		clearTimeout(totalTimer);
	}
}

/** A gateway error status, with the `error.code` of its JSON body when there is one. */
async function refusalOf(response: Response, meta: boolean): Promise<MirrorRefusal> {
	let code: string | undefined;
	try {
		const body: unknown = JSON.parse((await readBounded(response, ERROR_BODY_MAX_BYTES)).toString("utf8"));
		if (isObj(body) && isObj(body.error) && typeof body.error.code === "string") code = body.error.code;
	} catch {}
	return new MirrorRefusal(response.status, code, meta);
}

/** Forgets every absent shard; an answer asked for before this, and still on its way, will not be remembered. */
function clearAbsent(absent: AbsentShards): void {
	absent.paths.clear();
	absent.epoch++;
}

/** The gateway's held readings, each GET on its clock. A shard it holds none of is remembered in `absent`. */
function mirrorTransport(fetchImpl: typeof fetch, target: ReadingsMirror, absent: AbsentShards): ReadingsTransport {
	const read = async (response: Response, path: string, etag: string | null, epoch: number): Promise<JsonAnswer> => {
		if (response.redirected) {
			await response.body?.cancel();
			throw new Error("Provimux readings redirected");
		}
		if (response.status === 200 || response.status === 304) {
			const answer = await answerOf(response, etag, READINGS_MAX_BYTES);
			if (path === "/meta" && answer.status === 200) clearAbsent(absent);
			return answer;
		}
		const refusal = await refusalOf(response, path === "/meta");
		if (refusal.meta || refusal.status !== 404 || refusal.code !== "reading_not_cached") throw refusal;
		if (absent.epoch === epoch) absent.paths.add(path);
		return { status: "absent" };
	};
	return async (path, etag) => {
		if (absent.paths.has(path)) return { status: "absent" };
		const url = new URL(`${MIRROR_PATH}${path}`, target.baseUrl);
		if (url.origin !== target.origin) throw new Error("Provimux readings URL left the gateway's origin");
		const headers = readingsHeaders(etag);
		const apiKey = target.apiKey.trim();
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		const epoch = absent.epoch;
		return timedGet(fetchImpl, url, headers, (response) => read(response, path, etag, epoch));
	};
}

/**
 * How long a round that failed for `cause` leaves the gateway alone: 15 min when it holds an older or conflicting
 * generation than the one held here, has no readings mirror (`/meta` 404), or has its readings turned off; 30 s after
 * any other failure.
 */
function suppressionOf(cause: unknown): number {
	if (cause instanceof StaleGenerationError || cause instanceof IncompleteGenerationError) return LONG_SUPPRESSION_MS;
	if (!(cause instanceof MirrorRefusal)) return SHORT_SUPPRESSION_MS;
	const noMirror = cause.meta && cause.status === 404;
	const disabled = cause.status === 503 && cause.code === "readings_disabled";
	return noMirror || disabled ? LONG_SUPPRESSION_MS : SHORT_SUPPRESSION_MS;
}

/**
 * Each round, whole, against the gateway `mirror()` names, or no round (`null`) when it names none or the gateway is
 * left alone after a failure. A forced round is never held back.
 */
function createGatewayReadingsRouter(
	retries: GatewayRetries,
	currentSnapshot: () => Snapshot | null,
	options: Required<Pick<GatewayReadingsOptions, "mirror" | "fetch" | "now" | "onEvent">>,
): RoundRouter {
	let record: MirrorRecord | null = null;

	/** The one mirror record, built afresh when the gateway's URL or key changes. */
	const stateFor = (target: ReadingsMirror): MirrorRecord => {
		if (record?.target.baseUrl === target.baseUrl && record.target.apiKey === target.apiKey) return record;
		const absent: AbsentShards = { paths: new Set(), epoch: 0 };
		const source = new ReadingsSource(mirrorTransport(options.fetch, target, absent));
		record = { target, source, absent, suppressedUntil: 0, staleWarned: false };
		return record;
	};

	/** Leaves a failed gateway alone; an older or conflicting copy is said once while it is left alone for it. */
	const suppress = (mirror: MirrorRecord, cause: unknown): number => {
		const delay = suppressionOf(cause);
		const stale = cause instanceof StaleGenerationError;
		const now = options.now();
		const warned = mirror.staleWarned && now < mirror.suppressedUntil;
		mirror.suppressedUntil = Math.max(mirror.suppressedUntil, now + delay);
		mirror.staleWarned = stale;
		if (stale && !warned) options.onEvent({ kind: "stale_suppressed", baseUrl: mirror.target.baseUrl });
		return delay;
	};

	return async (run, ask) => {
		const target = options.mirror();
		if (!target) return null;
		const mirror = stateFor(target);
		if (ask.force) clearAbsent(mirror.absent);
		else if (options.now() < mirror.suppressedUntil || retries.cooling(target, ask.heldSnapshot, true)) return null;

		// A gateway switch, a superseding round or a cancelled caller cannot set the next retry.
		const current = (snapshot: Snapshot | null) => {
			const live = options.mirror();
			const held = currentSnapshot();
			return (
				record === mirror &&
				live?.baseUrl === target.baseUrl &&
				live.apiKey === target.apiKey &&
				(snapshot && held ? sameSnapshot(snapshot, held) : snapshot === held) &&
				ask.allowDisk()
			);
		};
		try {
			const outcome = await run(mirror.source);
			const snapshot = outcome.catalog.snapshot;
			if (outcome.supplied && current(snapshot)) {
				if (ask.metaRound && snapshot) {
					const delay = predatesRequestFacts(snapshot) ? LONG_SUPPRESSION_MS : 0;
					retries.record(target, ask.heldSnapshot, snapshot, delay, false);
				}
				mirror.suppressedUntil = 0;
				mirror.staleWarned = false;
			}
			return outcome;
		} catch (failure) {
			if (current(ask.heldSnapshot)) {
				const delay = suppress(mirror, failure instanceof RefreshFailure ? failure.cause : failure);
				if (ask.metaRound) retries.record(target, ask.heldSnapshot, ask.heldSnapshot, delay, true);
			}
			throw failure;
		}
	};
}

const lateFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
/** The client's own direct source, which the gateway router never picks, could not send a request if it did. */
const noDirectFetch: typeof fetch = () =>
	Promise.reject(new Error("pi-provimux reads readings through the Provimux gateway alone"));

// Only gateway clients participate in the upgrade check. Their router and mapper share one retry policy.
const gatewayRetries = new WeakMap<ReadingsClient, GatewayRetries>();

export function requestFactsCheck(client: ReadingsClient, target: ReadingsMirror | null, demand: RequestDemand) {
	const retries = gatewayRetries.get(client);
	if (!target || !retries || !demand.size) return;
	return (held: ReadingsDiskCache) => needsRequestFacts(held, demand) && !retries.cooling(target, held.snapshot);
}

/** A readings client that reads through the Provimux gateway `mirror()` names, and never asks providers.dev. */
export function createGatewayReadingsClient(options: GatewayReadingsOptions): ReadingsClient {
	const { mirror, fetch: fetchImpl = lateFetch, onEvent = () => {}, ...client } = options;
	const now = client.now ?? Date.now;
	const cachePath = client.cachePath ?? readingsCachePath(client.agentDir);
	const retries = new GatewayRetries(cachePath, now);
	const currentSnapshot = (): Snapshot | null => readings.getCatalog().snapshot;
	const readings: ReadingsClient = new ReadingsClient({
		...client,
		cachePath,
		now,
		fetch: noDirectFetch,
		route: createGatewayReadingsRouter(retries, currentSnapshot, { mirror, fetch: fetchImpl, now, onEvent }),
	});
	gatewayRetries.set(readings, retries);
	return readings;
}

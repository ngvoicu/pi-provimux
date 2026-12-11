/**
 * Readings through the Provimux gateway when providers.dev cannot be reached from here. Direct stays first: with a
 * gateway, a round asks providers.dev on a quick clock and, only when it cannot be reached, runs again, whole, against
 * the gateway's held copy. Each round has one source, so direct and mirror answers never mix in one generation.
 */
import { resolveEndpoints } from "../config.ts";
import { PROVIDERS_DEV_V2_API, READINGS_MAX_BYTES } from "./cache.ts";
import { RefreshFailure, type RoundAsk, type RoundOutcome, type RoundRouter } from "./client.ts";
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

/** A gateway's readings: its root with a trailing slash (`https://host/gw/`), that root's origin, and its key. */
export interface ReadingsMirror {
	readonly baseUrl: string;
	readonly origin: string;
	readonly apiKey: string;
}
export type ReadingsEvent = { kind: "committed" | "stale_suppressed"; baseUrl: string };
export type ReadingsFallbackOptions = {
	mirror: () => ReadingsMirror | null;
	fetch: typeof fetch;
	now: () => number;
	onEvent: (event: ReadingsEvent) => void;
};
type RunRound = Parameters<RoundRouter>[0];
type Deadlines = { headersMs: number; bodyMs?: number; totalMs?: number };
/** Shard paths a gateway said it holds none of, and how many times the set has been cleared. */
type AbsentShards = { readonly paths: Set<string>; epoch: number };
/** What this process knows of one gateway's readings, for one URL and key. */
type MirrorRecord = {
	readonly target: ReadingsMirror;
	readonly source: ReadingsSource;
	/** Shards not asked for again until the gateway's `/meta` answers 200, a round is forced, or direct succeeds. */
	readonly absent: AbsentShards;
	suppressedUntil: number;
	staleWarned: boolean;
};

const DIRECT_FALLBACK_TTFB_MS = 1_500;
const DIRECT_FALLBACK_BODY_MS = 15_000;
const FALLBACK_TTFB_MS = 3_000;
const FALLBACK_TOTAL_MS = 5_000;
const QUICK_DIRECT: Deadlines = { headersMs: DIRECT_FALLBACK_TTFB_MS, bodyMs: DIRECT_FALLBACK_BODY_MS };
const MIRROR: Deadlines = { headersMs: FALLBACK_TTFB_MS, totalMs: FALLBACK_TOTAL_MS };
const DIRECT_COOLDOWN_MS = 15 * 60 * 1000;
const SHORT_SUPPRESSION_MS = 30_000;
const LONG_SUPPRESSION_MS = 15 * 60 * 1000;
const MIRROR_PATH = "v1/provimux/readings/v2";
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/** providers.dev cannot be reached from here: the only direct failure that moves a round to the gateway. */
export class UnreachableError extends Error {}

/** The gateway answered a readings GET with an error status; `code` is its JSON `error.code`. */
export class MirrorRefusal extends Error {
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

/** A request that failed before any answer came: network, DNS, TLS, proxy, or a refused redirect. */
const unreachable = (error: unknown): never => {
	throw new UnreachableError(error instanceof Error ? error.message : String(error), { cause: error });
};

/**
 * One GET on its own clock: `headersMs` until the headers arrive, then `bodyMs` to read the answer, all within
 * `totalMs`. No caller's signal reaches it, it follows no redirect, and its timers end with it. A request that never
 * answers, or runs out of time, fails as unreachable.
 */
async function timedGet(
	fetchImpl: typeof fetch,
	url: URL,
	headers: Record<string, string>,
	deadlines: Deadlines,
	read: (response: Response) => Promise<JsonAnswer>,
): Promise<JsonAnswer> {
	const controller = new AbortController();
	const timers: ReturnType<typeof setTimeout>[] = [];
	const arm = (ms: number, what: string) => {
		const timer = setTimeout(() => controller.abort(new UnreachableError(`${what} within ${ms} ms`)), ms);
		timers.push(timer);
		return timer;
	};
	if (deadlines.totalMs !== undefined) arm(deadlines.totalMs, "no answer");
	const headersTimer = arm(deadlines.headersMs, "no headers");
	try {
		const sent = fetchImpl(url, { headers, redirect: "error", signal: controller.signal }).catch(unreachable);
		const response = await raceAbort(sent, controller.signal);
		clearTimeout(headersTimer);
		if (deadlines.bodyMs !== undefined) arm(deadlines.bodyMs, "no body");
		return await raceAbort(read(response), controller.signal);
	} finally {
		for (const timer of timers) clearTimeout(timer);
	}
}

/** Why a direct response shows providers.dev cannot be reached from here, or `null` for a real answer. */
function outageOf(response: Response, path: string, sentEtag: string | null): string | null {
	const { status } = response;
	if (response.redirected) return "redirected";
	if (status === 304) return sentEtag ? null : "304 without If-None-Match";
	if (status === 200 || status === 400 || status === 410) return null;
	if (status === 404 && path !== "/meta") return null;
	return `HTTP ${status}`;
}

/** providers.dev on the quick clock, telling a failure to reach it from every other failure. */
function quickDirectTransport(fetchImpl: typeof fetch): ReadingsTransport {
	const read = async (response: Response, path: string, etag: string | null): Promise<JsonAnswer> => {
		const outage = outageOf(response, path, etag);
		if (outage) {
			await response.body?.cancel();
			throw new UnreachableError(outage);
		}
		try {
			return await answerOf(response, etag, READINGS_MAX_BYTES);
		} catch (error) {
			if (error instanceof SyntaxError) throw new UnreachableError(`invalid JSON: ${error.message}`);
			throw error;
		}
	};
	return (path, etag) => {
		const url = new URL(`${PROVIDERS_DEV_V2_API}${path}`);
		return timedGet(fetchImpl, url, readingsHeaders(etag), QUICK_DIRECT, (response) => read(response, path, etag));
	};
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

/** The gateway's held readings on the mirror clock. A shard it holds none of is remembered in `absent`. */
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
		return timedGet(fetchImpl, url, headers, MIRROR, (response) => read(response, path, etag, epoch));
	};
}

const isUnreachable = (failure: unknown) =>
	failure instanceof RefreshFailure && failure.cause instanceof UnreachableError;

/**
 * The round router for a process with a Provimux gateway. Without one (`mirror()` is `null`) every round asks
 * providers.dev directly on the client's patient clock, as without a router.
 */
export function createReadingsFallback(options: ReadingsFallbackOptions): RoundRouter {
	const quickDirect = new ReadingsSource(quickDirectTransport(options.fetch));
	let directCooldownUntil = 0;
	let record: MirrorRecord | null = null;

	/** The one mirror record, built afresh when the gateway's URL or key changes. */
	const stateFor = (target: ReadingsMirror): MirrorRecord => {
		if (record?.target.baseUrl === target.baseUrl && record.target.apiKey === target.apiKey) return record;
		const absent: AbsentShards = { paths: new Set(), epoch: 0 };
		const source = new ReadingsSource(mirrorTransport(options.fetch, target, absent));
		record = { target, source, absent, suppressedUntil: 0, staleWarned: false };
		return record;
	};

	/** What a failed mirror round says about the gateway: how long to leave it alone. */
	const suppress = (mirror: MirrorRecord, failure: unknown): void => {
		const cause = failure instanceof RefreshFailure ? failure.cause : failure;
		const now = options.now();
		if (cause instanceof StaleGenerationError) {
			const warned = mirror.staleWarned && now < mirror.suppressedUntil;
			mirror.suppressedUntil = now + LONG_SUPPRESSION_MS;
			mirror.staleWarned = true;
			if (!warned) options.onEvent({ kind: "stale_suppressed", baseUrl: mirror.target.baseUrl });
			return;
		}
		mirror.staleWarned = false;
		if (cause instanceof MirrorRefusal && cause.meta && cause.status === 404) {
			mirror.suppressedUntil = Number.POSITIVE_INFINITY;
			directCooldownUntil = 0;
			return;
		}
		const disabled = cause instanceof MirrorRefusal && cause.status === 503 && cause.code === "readings_disabled";
		mirror.suppressedUntil = now + (disabled ? LONG_SUPPRESSION_MS : SHORT_SUPPRESSION_MS);
	};

	/**
	 * The round, whole, against the gateway; only a round the gateway supplied counts as its success. When it fails,
	 * the direct failure that led here is what is thrown.
	 */
	const viaMirror = async (
		run: RunRound,
		mirror: MirrorRecord,
		ask: RoundAsk,
		directFailure?: unknown,
	): Promise<RoundOutcome> => {
		try {
			const outcome = await run(mirror.source);
			if (outcome.supplied) {
				mirror.suppressedUntil = 0;
				mirror.staleWarned = false;
				options.onEvent({ kind: "committed", baseUrl: mirror.target.baseUrl });
			}
			return outcome;
		} catch (failure) {
			if (!ask.signal?.aborted) suppress(mirror, failure);
			throw directFailure ?? failure;
		}
	};

	return async (run, ask) => {
		const target = options.mirror();
		if (!target) return run(ask.direct);
		const mirror = stateFor(target);
		if (ask.force) clearAbsent(mirror.absent);
		const now = options.now();
		const cooling = !ask.force && now < directCooldownUntil;
		const suppressed = !ask.force && now < mirror.suppressedUntil;
		if (suppressed) return cooling ? null : run(ask.direct);
		if (cooling) return viaMirror(run, mirror, ask);
		try {
			const outcome = await run(quickDirect);
			clearAbsent(mirror.absent);
			return outcome;
		} catch (failure) {
			if (ask.signal?.aborted || !isUnreachable(failure)) throw failure;
			directCooldownUntil = options.now() + DIRECT_COOLDOWN_MS;
			return viaMirror(run, mirror, ask, failure);
		}
	};
}

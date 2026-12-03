/**
 * providers.dev's answers this extension reads its values from, and nothing else. For every provider an entry the
 * gateway names is at, two requests, both naming the provider only:
 * - `/api/v1/providers/{provider}?view=full`: the summaries of its entries (`entries`, the same as
 *   `/api/v1/entries?provider=…`, whole, not paged, with each entry's `effort` since API 1.28.0) and its entries in full
 *   (`models`, by model id), kept beside them; no value is read from an entry's full record (its
 *   `capabilities.reasoning.default` is models.dev's, which providers.dev does not publish as the entry's default);
 * - `/api/v1/listings/{provider}`: what its models accept, and a limit an entry lacks.
 * And `/api/v1/meta` for the dataset's version and date. No request names a model.
 *
 * Each answer is kept on disk (`<agentDir>/tmp/providers-dev-data.json`, owner-only) as received, with when it was read,
 * the `ETag` it came with, and the dataset it is of (its `meta.dataset_version` and `generated_at`). An answer read
 * within the last day is not asked again; an older one is asked again with `If-None-Match`, and a 304 keeps it. When the
 * dataset's version changed, every answer held is asked again.
 *
 * No two datasets are mixed. The answers used are all of one dataset: the newest dataset every held answer of these
 * providers has (the one before is kept beside each answer that moved on). When a read failed part way (`/meta` moved
 * on and a provider's answer did not), the last complete set is used, and the dataset it is of is said (`held`). Pi
 * offline (PI_OFFLINE): the copy on disk only. Nothing held: every value is unknown.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isPiOffline } from "./offline.ts";
import type { Dataset } from "./reading.ts";

export const PROVIDERS_DEV_API = "https://providers.dev/api/v1";
/** An answer is asked again once a day. */
export const DATA_TTL_MS = 24 * 60 * 60 * 1000;
export const DATA_REQUEST_TIMEOUT_MS = 30_000;
/** The version of the disk copy's structure: a change makes an older copy unread, and the next start fetches again. */
export const DATA_CACHE_SCHEMA = 3;

/** One answer as held. */
export interface Held {
	fetchedAt: number;
	etag?: string;
	/** The answer's `data`; null: providers.dev has no such resource (404). */
	data: unknown;
	/** The dataset the answer is of: its `meta.dataset_version` (else the X-Dataset-Version header). */
	dataset?: string;
	/** That dataset's `generated_at`. */
	generatedAt?: string;
}

export interface DataFile {
	schema: number;
	/** /api/v1/meta, as last read. */
	meta?: Held;
	/** Every other answer, by its URL, as last read. */
	answers: Record<string, Held>;
	/** The answer of the dataset before, where a later read brought another dataset: the last complete set's part. */
	previous: Record<string, Held>;
	/** /api/v1/meta's `data` of each dataset an answer held is of. */
	metas: Record<string, unknown>;
}

/** Which dataset the values are of, and whether it is the newest providers.dev was seen to publish. */
export interface HeldInfo {
	dataset: string | null;
	generatedAt: string | null;
	/** false: a later dataset is published and could not be read whole; the values are of `dataset`. */
	latest: boolean;
}

/** The dataset the reader takes, with the entries in full (ref → the entry) and which dataset it is. */
export interface HeldDataset extends Dataset {
	full: Record<string, unknown>;
	held: HeldInfo;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function dataCachePath(agentDir?: string): string {
	if (agentDir?.trim()) return join(agentDir, "tmp", "providers-dev-data.json");
	return join(tmpdir(), "pi-provimux-providers-dev-data.json");
}

function readDataFile(path: string): DataFile {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (isRecord(parsed) && parsed.schema === DATA_CACHE_SCHEMA && isRecord(parsed.answers)) {
			return {
				schema: DATA_CACHE_SCHEMA,
				answers: parsed.answers as Record<string, Held>,
				previous: (isRecord(parsed.previous) ? parsed.previous : {}) as Record<string, Held>,
				metas: isRecord(parsed.metas) ? parsed.metas : {},
				...(isRecord(parsed.meta) ? { meta: parsed.meta as unknown as Held } : {}),
			};
		}
	} catch {
		// None held, or of another structure: read again.
	}
	return { schema: DATA_CACHE_SCHEMA, answers: {}, previous: {}, metas: {} };
}

/** Written owner-only (0600), whole, through a temporary file: it names the providers the gateway's entries are at. */
function writeDataFile(path: string, file: DataFile): void {
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(temporary, JSON.stringify(file), { encoding: "utf8", mode: 0o600, flag: "wx" });
		chmodSync(temporary, 0o600);
		renameSync(temporary, path);
	} catch {
		try {
			unlinkSync(temporary);
		} catch {
			// Never created, or already renamed.
		}
		// A disk that cannot be written: the next start fetches again.
	}
}

/** A ref split at its first slash (a provider id never holds one); undefined where it is not `provider/model`. */
function splitRef(ref: string): { provider: string; model: string } | undefined {
	const slash = ref.indexOf("/");
	return slash > 0 && slash < ref.length - 1
		? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) }
		: undefined;
}

/** The providers of some refs. */
export function providersOf(refs: Iterable<string>): string[] {
	const providers = new Set<string>();
	for (const ref of refs) {
		const split = splitRef(ref);
		if (split) providers.add(split.provider);
	}
	return [...providers].sort();
}

/** The addresses read: a provider in full (its summaries and entries), its listing, the dataset's meta. */
export const providerUrl = (provider: string) =>
	`${PROVIDERS_DEV_API}/providers/${encodeURIComponent(provider)}?view=full`;
export const listingUrl = (provider: string) => `${PROVIDERS_DEV_API}/listings/${encodeURIComponent(provider)}`;
export const META_URL = `${PROVIDERS_DEV_API}/meta`;

const urlsOf = (providers: readonly string[]) =>
	providers.flatMap((provider) => [providerUrl(provider), listingUrl(provider)]);

/**
 * The answer of `url` in dataset `dataset`, last read or the one before; an answer of no stated dataset fits any.
 * No dataset (none stated by any answer held): the answer last read.
 */
function answerOf(file: DataFile, url: string, dataset: string | undefined): Held | undefined {
	if (dataset === undefined) return file.answers[url];
	for (const held of [file.answers[url], file.previous[url]]) {
		if (held && (held.dataset === undefined || held.dataset === dataset)) return held;
	}
	return undefined;
}

/** The datasets the answers of these URLs are of, newest first: the one /meta last named, then by publication. */
function datasetsOf(
	file: DataFile,
	urls: readonly string[],
	newest?: string,
): Array<{ dataset: string; generatedAt: string }> {
	const seen = new Map<string, string>();
	for (const url of urls) {
		for (const held of [file.answers[url], file.previous[url]]) {
			if (held?.dataset) seen.set(held.dataset, held.generatedAt ?? "");
		}
	}
	const rank = (one: { dataset: string; generatedAt: string }) =>
		[one.dataset === newest ? 1 : 0, one.generatedAt] as const;
	return [...seen]
		.map(([dataset, generatedAt]) => ({ dataset, generatedAt }))
		.sort((a, b) => {
			const [x, y] = [rank(a), rank(b)];
			return y[0] - x[0] || (x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0);
		});
}

/**
 * The answers held for these refs as the reader takes them, all of one dataset: the newest dataset every held answer
 * of their providers has; where none has them all, the newest one, with the providers it lacks left out (unknown).
 */
function datasetOf(file: DataFile, refs: readonly string[]): HeldDataset {
	const providers = providersOf(refs);
	const held = urlsOf(providers).filter((url) => file.answers[url] || file.previous[url]);
	const newest =
		isRecord(file.meta?.data) && typeof file.meta.data.dataset_version === "string"
			? file.meta.data.dataset_version
			: undefined;
	const candidates = datasetsOf(file, held, newest);
	const chosen = candidates.find(({ dataset }) => held.every((url) => answerOf(file, url, dataset))) ?? candidates[0];
	const info: HeldInfo = {
		dataset: chosen?.dataset ?? null,
		generatedAt: chosen?.generatedAt || null,
		latest: chosen === undefined || newest === undefined || chosen.dataset === newest,
	};
	const summaries: unknown[] = [];
	const listings: unknown[] = [];
	const full: Record<string, unknown> = {};
	if (chosen || held.length > 0) {
		for (const provider of providers) {
			const whole = answerOf(file, providerUrl(provider), chosen?.dataset)?.data;
			if (isRecord(whole)) {
				if (Array.isArray(whole.entries)) summaries.push(...whole.entries);
				if (isRecord(whole.models)) {
					for (const ref of refs) {
						const split = splitRef(ref);
						if (split?.provider === provider && Object.hasOwn(whole.models, split.model))
							full[ref] = whole.models[split.model];
					}
				}
			}
			const listing = answerOf(file, listingUrl(provider), chosen?.dataset)?.data;
			if (isRecord(listing)) listings.push(listing);
		}
	}
	const meta = chosen
		? (file.metas[chosen.dataset] ?? { dataset_version: chosen.dataset, generated_at: chosen.generatedAt || null })
		: isRecord(file.meta?.data)
			? file.meta.data
			: null;
	return { meta, summaries, listings, pi_providers: [], full, held: info };
}

/** The dataset an answer is of: its envelope's `meta`, else the response's headers. */
function datasetTag(body: unknown, headers: Headers): Pick<Held, "dataset" | "generatedAt"> {
	const meta = isRecord(body) && isRecord(body.meta) ? body.meta : {};
	const dataset = typeof meta.dataset_version === "string" ? meta.dataset_version : headers.get("x-dataset-version");
	const generatedAt =
		typeof meta.generated_at === "string" ? meta.generated_at : headers.get("x-dataset-generated-at");
	return { ...(dataset ? { dataset } : {}), ...(generatedAt ? { generatedAt } : {}) };
}

/**
 * Asks for one answer: with `If-None-Match` where one is held with an ETag. 304: what is held, read again now. 404: no
 * such resource. Undefined where the read failed.
 */
async function ask(url: string, held: Held | undefined, signal: AbortSignal, now: number): Promise<Held | undefined> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (held?.etag) headers["If-None-Match"] = held.etag;
	const response = await fetch(url, { headers, signal });
	const etag = response.headers.get("etag") ?? undefined;
	if (response.status === 304 && held) return { ...held, fetchedAt: now, ...(etag ? { etag } : {}) };
	if (response.status === 404)
		return { fetchedAt: now, ...(etag ? { etag } : {}), data: null, ...datasetTag(undefined, response.headers) };
	if (!response.ok) return undefined;
	const body: unknown = await response.json();
	if (!isRecord(body)) return undefined;
	return { fetchedAt: now, ...(etag ? { etag } : {}), data: body.data ?? null, ...datasetTag(body, response.headers) };
}

/** The newest dataset every held answer of these URLs has (last read or the one before): the last complete set. */
function completeDataset(file: DataFile, urls: readonly string[]): string | undefined {
	const held = urls.filter((url) => file.answers[url] || file.previous[url]);
	return datasetsOf(file, held).find(({ dataset }) => held.every((url) => answerOf(file, url, dataset)))?.dataset;
}

/**
 * Keeps an answer; one of another dataset than the held one moves that one to `previous`, unless `previous` holds the
 * last complete dataset's answer and the held one is not of it: that set is never evicted until a newer one is whole.
 */
function keep(file: DataFile, url: string, answer: Held, complete: string | undefined): void {
	const before = file.answers[url];
	if (before && before.dataset !== undefined && answer.dataset !== undefined && before.dataset !== answer.dataset) {
		const pinned = complete !== undefined && file.previous[url]?.dataset === complete && before.dataset !== complete;
		if (!pinned) file.previous[url] = before;
	}
	file.answers[url] = answer;
}

/** What is held on disk for these refs, with no request: the offline read, and the reprice of a saved list. */
export function readHeldDataset(agentDir: string | undefined, refs: Iterable<string>): HeldDataset {
	return heldDatasetOf(readHeldAnswers(agentDir), refs);
}

/**
 * Every answer held on disk now, whole: what a Pi process reads providers.dev's values from for as long as it runs
 * (start.ts), whatever another window or `/provimux-refresh` writes to the file later.
 */
export function readHeldAnswers(agentDir: string | undefined): DataFile {
	return readDataFile(dataCachePath(agentDir));
}

/**
 * Held answers with those of `later` that `held` does not have: what was held stays as it was (`undefined` held: all of
 * `later`).
 */
export function withHeldAnswers(held: DataFile | undefined, later: DataFile): DataFile {
	if (!held) return later;
	return {
		...held,
		...(held.meta || !later.meta ? {} : { meta: later.meta }),
		answers: { ...later.answers, ...held.answers },
		previous: { ...later.previous, ...held.previous },
		metas: { ...later.metas, ...held.metas },
	};
}

/** The answers of some held answers for these refs, as `readHeldDataset` reads the file. */
export function heldDatasetOf(file: DataFile, refs: Iterable<string>): HeldDataset {
	return datasetOf(file, [...new Set(refs)].sort());
}

/**
 * providers.dev's answers for these refs: what is held where it is less than a day old, else asked again (with its
 * ETag). An answer whose read fails keeps what is held, however old; a provider never read is not in the dataset (its
 * values are unknown). The answers used are always of one dataset (`held`).
 */
export async function fetchDataset(
	agentDir: string | undefined,
	refs: Iterable<string>,
	signal?: AbortSignal,
	now = Date.now(),
): Promise<HeldDataset> {
	const named = [...new Set(refs)].filter((ref) => splitRef(ref) !== undefined).sort();
	const path = dataCachePath(agentDir);
	const file = readDataFile(path);
	const fresh = (held: Held | undefined) => !!held && held.fetchedAt <= now && now - held.fetchedAt < DATA_TTL_MS;
	const urls = urlsOf(providersOf(named));
	if (isPiOffline() || (urls.every((url) => fresh(file.answers[url])) && fresh(file.meta)))
		return datasetOf(file, named);
	const timeout = AbortSignal.timeout(DATA_REQUEST_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let changed = false;
	const read = async (url: string, held: Held | undefined) => {
		try {
			return await ask(url, held, requestSignal, now);
		} catch {
			return undefined;
		}
	};
	try {
		// The dataset's version first: another version than the one held asks every answer again.
		const before = isRecord(file.meta?.data) ? file.meta.data.dataset_version : undefined;
		const meta = await read(META_URL, file.meta);
		if (meta) {
			file.meta = meta;
			changed = true;
			if (isRecord(meta.data) && typeof meta.data.dataset_version === "string")
				file.metas[meta.data.dataset_version] = meta.data;
		}
		const after = isRecord(file.meta?.data) ? file.meta.data.dataset_version : undefined;
		const force = after !== undefined && before !== undefined && after !== before;
		const complete = completeDataset(file, urls);
		await Promise.all(
			urls.map(async (url) => {
				const held = file.answers[url];
				if (!force && fresh(held)) return;
				const answer = await read(url, held);
				if (!answer) return;
				keep(file, url, answer, complete);
				changed = true;
			}),
		);
		// Only the metas of a dataset an answer is held of are kept.
		const inUse = new Set(
			[...Object.values(file.answers), ...Object.values(file.previous), ...(file.meta ? [file.meta] : [])]
				.map((held) => held.dataset ?? (isRecord(held.data) ? held.data.dataset_version : undefined))
				.filter((one): one is string => typeof one === "string"),
		);
		for (const dataset of Object.keys(file.metas)) if (!inUse.has(dataset)) delete file.metas[dataset];
	} finally {
		if (changed) writeDataFile(path, file);
	}
	return datasetOf(file, named);
}

/**
 * providers.dev's answers this extension reads its values from, and nothing else: for every provider an entry the
 * gateway names is at, the summaries of its entries (`/api/v1/entries?provider=…`) and its listing
 * (`/api/v1/listings/{provider}`); for each named entry, the entry in full (`/api/v1/entries/{provider}/{model}`, for the
 * capabilities a summary does not carry); and `/api/v1/meta` for the dataset's version and date. A request names
 * providers, or one named entry, never a model to look up.
 *
 * They are kept on disk (`<agentDir>/tmp/providers-dev-data.json`) as received, each with when it was read and the
 * `ETag` it came with. An answer read within the last day is not asked again; an older one is asked again with
 * `If-None-Match`, and a 304 keeps it as held. When the dataset's version changed, every answer held is asked again
 * (with its `ETag`), so that no two datasets are mixed. A read that fails keeps what is held, however old. Pi offline
 * (PI_OFFLINE): the copy on disk only. Nothing held: every value is unknown.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isPiOffline } from "./offline.ts";
import type { Dataset } from "./reading.ts";

export const PROVIDERS_DEV_API = "https://providers.dev/api/v1";
/** An answer is asked again once a day. */
export const DATA_TTL_MS = 24 * 60 * 60 * 1000;
export const DATA_REQUEST_TIMEOUT_MS = 15_000;
/** The version of the disk copy's structure: a change makes an older copy unread, and the next start fetches again. */
export const DATA_CACHE_SCHEMA = 2;
/** The largest page /api/v1/entries gives. */
const PAGE = 200;

/** One answer as held: its body (`data` of the API's envelope, or a page's list), when it was read, its ETag. */
interface Held {
	fetchedAt: number;
	etag?: string;
	/** The answer's `data`; null: providers.dev has no such resource (404). */
	data: unknown;
	/** A page of a list: the offset of the next page; null on the last. */
	next?: number | null;
}

interface DataFile {
	schema: number;
	/** /api/v1/meta, as held. */
	meta?: Held;
	/** Every other answer, by its URL. */
	answers: Record<string, Held>;
}

/** The dataset the reader takes, with the entries in full of the named refs (ref → the entry, as `/entries/{ref}` gives it). */
export interface HeldDataset extends Dataset {
	full: Record<string, unknown>;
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
		if (isRecord(parsed) && parsed.schema === DATA_CACHE_SCHEMA && isRecord(parsed.answers))
			return parsed as unknown as DataFile;
	} catch {
		// None held, or of another structure: read again.
	}
	return { schema: DATA_CACHE_SCHEMA, answers: {} };
}

function writeDataFile(path: string, file: DataFile): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify(file), "utf8");
		renameSync(temporary, path);
	} catch {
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

/** The addresses read: a page of a provider's summaries, its listing, a named entry in full, the dataset's meta. */
export const entriesUrl = (provider: string, offset: number) =>
	`${PROVIDERS_DEV_API}/entries?provider=${encodeURIComponent(provider)}&limit=${PAGE}&offset=${offset}`;
export const listingUrl = (provider: string) => `${PROVIDERS_DEV_API}/listings/${encodeURIComponent(provider)}`;
export const fullUrl = (ref: string) => {
	const split = splitRef(ref)!;
	return `${PROVIDERS_DEV_API}/entries/${encodeURIComponent(split.provider)}/${split.model.split("/").map(encodeURIComponent).join("/")}`;
};
export const META_URL = `${PROVIDERS_DEV_API}/meta`;

/** The answers held for these refs, as the reader takes them. Pi's providers are not read here: no Pi route. */
function datasetOf(file: DataFile, refs: readonly string[]): HeldDataset {
	const summaries: unknown[] = [];
	const listings: unknown[] = [];
	for (const provider of providersOf(refs)) {
		let offset: number | null = 0;
		while (offset !== null) {
			const page: Held | undefined = file.answers[entriesUrl(provider, offset)];
			if (!page || !Array.isArray(page.data)) break;
			summaries.push(...page.data);
			offset = typeof page.next === "number" && page.next > offset ? page.next : null;
		}
		const listing = file.answers[listingUrl(provider)];
		if (listing && isRecord(listing.data)) listings.push(listing.data);
	}
	const full: Record<string, unknown> = {};
	for (const ref of refs) {
		const held = splitRef(ref) ? file.answers[fullUrl(ref)] : undefined;
		if (held && isRecord(held.data) && isRecord(held.data.entry)) full[ref] = held.data.entry;
	}
	return { meta: file.meta?.data ?? null, summaries, listings, pi_providers: [], full };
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
	if (response.status === 404) return { fetchedAt: now, ...(etag ? { etag } : {}), data: null };
	if (!response.ok) return undefined;
	const body: unknown = await response.json();
	if (!isRecord(body)) return undefined;
	const next = body.next_offset;
	return {
		fetchedAt: now,
		...(etag ? { etag } : {}),
		data: body.data ?? null,
		...(Array.isArray(body.data) ? { next: typeof next === "number" ? next : null } : {}),
	};
}

/**
 * providers.dev's answers for these refs: what is held where it is less than a day old, else asked again (with its
 * ETag). An answer whose read fails keeps what is held, however old; one never read is not in the dataset (its values
 * are unknown).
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
	if (isPiOffline()) return datasetOf(file, named);
	const timeout = AbortSignal.timeout(DATA_REQUEST_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let changed = false;
	/** Asks for one answer where it is not fresh (or `force`), keeping it where the read fails. */
	const refresh = async (url: string, force: boolean) => {
		const held = file.answers[url];
		if (!force && fresh(held)) return held;
		try {
			const answer = await ask(url, held, requestSignal, now);
			if (!answer) return held;
			file.answers[url] = answer;
			changed = true;
			return answer;
		} catch {
			return held;
		}
	};
	const providers = providersOf(named);
	const urlsHeld = () => [
		...providers.flatMap((provider) => [entriesUrl(provider, 0), listingUrl(provider)]),
		...named.map(fullUrl),
	];
	if (urlsHeld().every((url) => fresh(file.answers[url])) && fresh(file.meta)) return datasetOf(file, named);
	try {
		// The dataset's version first: another version than the one held asks every answer again.
		const before = isRecord(file.meta?.data) ? file.meta.data.dataset_version : undefined;
		const meta = await (async () => {
			try {
				return await ask(META_URL, file.meta, requestSignal, now);
			} catch {
				return undefined;
			}
		})();
		if (meta) {
			file.meta = meta;
			changed = true;
		}
		const after = isRecord(file.meta?.data) ? file.meta.data.dataset_version : undefined;
		const force = after !== undefined && before !== undefined && after !== before;
		await Promise.all([
			...providers.map(async (provider) => {
				let offset: number | null = 0;
				while (offset !== null) {
					const page: Held | undefined = await refresh(entriesUrl(provider, offset), force);
					if (!page || !Array.isArray(page.data)) break;
					offset = typeof page.next === "number" && page.next > offset ? page.next : null;
				}
			}),
			...providers.map((provider) => refresh(listingUrl(provider), force)),
			...named.map((ref) => refresh(fullUrl(ref), force)),
		]);
	} finally {
		if (changed) writeDataFile(path, file);
	}
	return datasetOf(file, named);
}

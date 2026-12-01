/**
 * providers.dev's answers this extension reads its values from, and nothing else: for every provider an entry the
 * gateway names is at, the summaries of its entries (`/api/v1/entries?provider=…`) and its listing
 * (`/api/v1/listings/{provider}`), with `/api/v1/meta` for the dataset's version and date. A request names providers,
 * never a model.
 *
 * They are kept on disk (`<agentDir>/tmp/providers-dev-data.json`) as received, with the dataset's version and date and
 * when each provider was read. A provider read within the last day is not asked again; an older one, or one not held, is
 * asked, and kept as it was when that fails. Pi offline (PI_OFFLINE): the copy on disk only. Nothing held: every value
 * is unknown.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isPiOffline } from "./offline.ts";
import type { Dataset } from "./reading.ts";

export const PROVIDERS_DEV_API = "https://providers.dev/api/v1";
/** A provider's answers are asked again once a day. */
export const DATA_TTL_MS = 24 * 60 * 60 * 1000;
export const DATA_REQUEST_TIMEOUT_MS = 15_000;
/** The version of the disk copy's structure: a change makes an older copy unread, and the next start fetches again. */
export const DATA_CACHE_SCHEMA = 1;
/** The largest page /api/v1/entries gives. */
const PAGE = 200;

/** What is held of one provider: its summaries and its listing as providers.dev gave them, and when they were read. */
interface HeldProvider {
	fetchedAt: number;
	summaries: unknown[];
	/** null: providers.dev has no listing for the provider. */
	listing: unknown | null;
}

interface DataFile {
	schema: number;
	/** /api/v1/meta's `data`: dataset_version, generated_at and the rest. */
	meta: unknown;
	providers: Record<string, HeldProvider>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function dataCachePath(agentDir?: string): string {
	if (agentDir?.trim()) return join(agentDir, "tmp", "providers-dev-data.json");
	return join(tmpdir(), "pi-provimux-providers-dev-data.json");
}

function readDataFile(path: string): DataFile | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed) || parsed.schema !== DATA_CACHE_SCHEMA || !isRecord(parsed.providers)) return null;
		return parsed as unknown as DataFile;
	} catch {
		return null;
	}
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

/** The providers of some refs: what is before each ref's first slash (a provider id never holds one). */
export function providersOf(refs: Iterable<string>): string[] {
	const providers = new Set<string>();
	for (const ref of refs) {
		const slash = ref.indexOf("/");
		if (slash > 0 && slash < ref.length - 1) providers.add(ref.slice(0, slash));
	}
	return [...providers].sort();
}

/** The held answers as the reader takes them. Pi's providers are not read here: this extension has no Pi route. */
function datasetOf(file: DataFile | null, providers: readonly string[]): Dataset {
	const held = providers.flatMap((id) => (file && Object.hasOwn(file.providers, id) ? [file.providers[id]!] : []));
	return {
		meta: file?.meta ?? null,
		summaries: held.flatMap((one) => one.summaries),
		listings: held.flatMap((one) => (one.listing === null ? [] : [one.listing])),
		pi_providers: [],
	};
}

async function getJson(url: string, signal: AbortSignal): Promise<{ status: number; body: unknown }> {
	const response = await fetch(url, { headers: { Accept: "application/json" }, signal });
	if (!response.ok) return { status: response.status, body: undefined };
	return { status: response.status, body: await response.json() };
}

/** Every summary of these providers: /api/v1/entries, page after page. Undefined where a page failed. */
async function fetchSummaries(providers: readonly string[], signal: AbortSignal): Promise<unknown[] | undefined> {
	const summaries: unknown[] = [];
	let offset: number | null = 0;
	while (offset !== null) {
		const query = `provider=${providers.map(encodeURIComponent).join(",")}&limit=${PAGE}&offset=${offset}`;
		const { body } = await getJson(`${PROVIDERS_DEV_API}/entries?${query}`, signal);
		if (!isRecord(body) || !Array.isArray(body.data)) return undefined;
		summaries.push(...body.data);
		const next: unknown = body.next_offset;
		offset = typeof next === "number" && next > offset ? next : null;
	}
	return summaries;
}

/** A provider's listing; null where providers.dev has none (404); undefined where the read failed. */
async function fetchListing(provider: string, signal: AbortSignal): Promise<unknown | null | undefined> {
	const { status, body } = await getJson(`${PROVIDERS_DEV_API}/listings/${encodeURIComponent(provider)}`, signal);
	if (status === 404) return null;
	return isRecord(body) && isRecord(body.data) ? body.data : undefined;
}

/**
 * providers.dev's answers for the providers of these refs: the copy on disk where it is less than a day old, else read
 * again (all the providers to read in one request of summaries, one listing each). A provider whose read fails keeps
 * what is held of it, however old; one never read is not in the dataset (its entries are unknown).
 */
export async function fetchDataset(
	agentDir: string | undefined,
	refs: Iterable<string>,
	signal?: AbortSignal,
	now = Date.now(),
): Promise<Dataset> {
	const providers = providersOf(refs);
	const path = dataCachePath(agentDir);
	const file = readDataFile(path);
	const stale = providers.filter((id) => {
		const held = file && Object.hasOwn(file.providers, id) ? file.providers[id] : undefined;
		return !held || !(now - held.fetchedAt < DATA_TTL_MS && held.fetchedAt <= now);
	});
	if (stale.length === 0 || isPiOffline()) return datasetOf(file, providers);
	const timeout = AbortSignal.timeout(DATA_REQUEST_TIMEOUT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	try {
		const meta = await getJson(`${PROVIDERS_DEV_API}/meta`, requestSignal);
		const metaData = isRecord(meta.body) ? meta.body.data : undefined;
		if (!isRecord(metaData)) return datasetOf(file, providers);
		// Nothing is mixed across two datasets: of another dataset than the one held, every provider is read again.
		const sameDataset =
			file !== null && isRecord(file.meta) && file.meta.dataset_version === metaData.dataset_version;
		const toRead = sameDataset ? stale : providers;
		const [summaries, listings] = await Promise.all([
			fetchSummaries(toRead, requestSignal),
			Promise.all(toRead.map((id) => fetchListing(id, requestSignal))),
		]);
		if (!summaries || listings.some((one) => one === undefined)) return datasetOf(file, providers);
		const next: DataFile = {
			schema: DATA_CACHE_SCHEMA,
			meta: metaData,
			providers: sameDataset ? { ...file.providers } : {},
		};
		toRead.forEach((id, index) => {
			next.providers[id] = {
				fetchedAt: now,
				summaries: summaries.filter((one) => isRecord(one) && one.provider === id),
				listing: listings[index] ?? null,
			};
		});
		writeDataFile(path, next);
		return datasetOf(next, providers);
	} catch {
		// Offline, too slow, or not JSON: the copy on disk, however old.
		return datasetOf(file, providers);
	}
}

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { READINGS_CACHE_FILE, READINGS_TEMP_PREFIX } from "./identity.ts";
import type * as T from "./types.ts";
import * as V from "./validate.ts";

export const PROVIDERS_DEV_V2_API = "https://providers.dev/api/v2";
export const READINGS_TTL_MS = 24 * 60 * 60 * 1000;
export const READINGS_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
export const READINGS_TIMEOUT_MS = 30_000;
export const READINGS_MAX_BYTES = 16 * 1024 * 1024;
export const READINGS_CACHE_FORMAT = 1 as const;

export const sameSnap = (a: T.Snapshot, b: T.Snapshot) =>
	a.contract_version === b.contract_version &&
	a.dataset_version === b.dataset_version &&
	a.generated_at === b.generated_at;
export const genKey = (s: T.Snapshot) => `${s.dataset_version}@${s.generated_at}`;
export const sig = (c: T.ReadingsDiskCache) =>
	`${genKey(c.snapshot)}|${c.checked_at}|${c.meta.etag ?? ""}|${Object.entries(c.providers)
		.map(([k, v]) => `${k}:${v.etag ?? ""}`)
		.sort()
		.join(",")}`;

export function canonicalDir(raw: string): string {
	const abs = resolve(raw),
		tail: string[] = [];
	for (let cur = abs; ; ) {
		try {
			return join(fs.realpathSync.native(cur), ...tail.reverse());
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			tail.push(cur.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
			cur = parent;
		}
	}
}

export const readingsCachePath = (agentDir?: string, file = READINGS_CACHE_FILE) =>
	agentDir?.trim() ? join(canonicalDir(agentDir), "tmp", file) : join(tmpdir(), `${READINGS_TEMP_PREFIX}${file}`);

export function createReadingsCatalog(
	meta: T.Meta | null,
	shards: Iterable<T.ProviderReadings>,
	latest = true,
): T.ReadingsCatalog {
	const snapshot: T.Snapshot | null = meta
		? Object.freeze({ contract_version: 2, dataset_version: meta.dataset_version, generated_at: meta.generated_at })
		: null;
	const listed = new Set(meta?.directory.providers ?? []),
		loaded = new Set<string>();
	const byProv = new Map<string, Map<string, T.Reading>>(),
		offMap = new Map<string, readonly T.Offer[] | undefined>();
	const piOrd = new Map<string, readonly string[]>(),
		piIdx = new Map<string, T.Reading[]>();
	if (meta) {
		for (const w of meta.directory.pi_routes) {
			if (w.api_key) piOrd.set(`${w.pi_provider}\0api_key`, w.api_key);
			if (w.login) piOrd.set(`${w.pi_provider}\0login`, w.login);
		}
		for (const s of shards) {
			loaded.add(s.provider);
			byProv.set(s.provider, new Map(s.readings.map((r) => [r.model, r])));
			offMap.set(
				s.provider,
				s.listing === null
					? undefined
					: Object.freeze(s.readings.flatMap((r) => r.offers).sort((a, b) => a.position - b.position)),
			);
			for (const r of s.readings)
				for (const p of r.pi) {
					const k = `${p.provider}\0${p.sign_in}\0${p.model}`;
					(piIdx.get(k) ?? piIdx.set(k, []).get(k)!).push(r);
				}
		}
		for (const [k, xs] of piIdx) {
			const o = piOrd.get(k.slice(0, k.lastIndexOf("\0")));
			if (o) xs.sort((a, b) => o.indexOf(a.provider) - o.indexOf(b.provider));
			Object.freeze(xs);
		}
	}
	return Object.freeze({
		snapshot,
		meta,
		latest,
		hasProvider: (p: string) => loaded.has(p),
		isListedProvider: (p: string) => listed.has(p),
		lookup: (ref: T.Ref) => {
			const s = V.splitRef(ref);
			return s ? byProv.get(s.provider)?.get(s.model) : undefined;
		},
		offers: (p: string) => offMap.get(p),
		piLookup: (p: string, s: "api_key" | "login", m: string) => piIdx.get(`${p}\0${s}\0${m}`) ?? [],
	});
}

export function parseDiskCache(raw: unknown): T.ReadingsDiskCache | null {
	try {
		if (!V.isObj(raw) || raw.format !== READINGS_CACHE_FORMAT || !V.isInstant(raw.checked_at)) return null;
		const snap = V.parseSnapshot(raw.snapshot),
			etagOk = (x: unknown) => x === null || typeof x === "string";
		if (!V.isObj(raw.meta) || !etagOk(raw.meta.etag) || !sameSnap(snap, V.parseMeta(raw.meta.body))) return null;
		if (!V.isObj(raw.providers)) return null;
		for (const [p, e] of Object.entries(raw.providers)) {
			if (!V.isProviderId(p) || !V.isObj(e) || !etagOk(e.etag)) return null;
			if (!sameSnap(snap, V.parseProviderReadingEnvelope(e.body, p).meta)) return null;
		}
		return raw as unknown as T.ReadingsDiskCache;
	} catch {
		return null;
	}
}

export function writeDiskCacheAtomic(path: string, cache: T.ReadingsDiskCache): boolean {
	const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		fs.writeFileSync(fd, JSON.stringify(cache), "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.chmodSync(tmp, 0o600);
		fs.renameSync(tmp, path);
		return true;
	} catch {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {}
		}
		try {
			fs.unlinkSync(tmp);
		} catch {}
		return false;
	}
}

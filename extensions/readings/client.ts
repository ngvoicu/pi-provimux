import * as fs from "node:fs";
import {
	createReadingsCatalog,
	PROVIDERS_DEV_V2_API,
	parseDiskCache,
	READINGS_CACHE_FORMAT,
	READINGS_FUTURE_TOLERANCE_MS,
	READINGS_MAX_BYTES,
	READINGS_TIMEOUT_MS,
	READINGS_TTL_MS,
	readingsCachePath,
	sameSnap,
	sig,
	writeDiskCacheAtomic,
} from "./cache.ts";
import { type MetaRound, ReadingsSource, raceAbort, type ShardFetch, SkewError } from "./source.ts";
import type * as T from "./types.ts";
import * as V from "./validate.ts";

export type ReadingsClientOptions = {
	agentDir?: string;
	cachePath?: string;
	baseUrl?: string;
	fetch?: typeof fetch;
	now?: () => number;
	offline?: () => boolean;
	ttlMs?: number;
	timeoutMs?: number;
	maxBytes?: number;
	futureToleranceMs?: number;
	onWarning?: (message: string) => void;
};
export type EnsureProvidersOptions = { force?: boolean; signal?: AbortSignal; shouldCommit?: () => boolean };

const isOfflineEnv = () => ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.trim().toLowerCase() ?? "");

export class ReadingsClient {
	readonly cachePath: string;
	private readonly o: Required<Omit<ReadingsClientOptions, "agentDir" | "cachePath" | "onWarning">> & {
		onWarning?: (m: string) => void;
	};
	private loaded = false;
	private cache: T.ReadingsDiskCache | null = null;
	private catalog: T.ReadingsCatalog = createReadingsCatalog(null, [], true);
	private persistedSig = "";
	private readonly source: ReadingsSource;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(o: ReadingsClientOptions = {}) {
		this.cachePath = o.cachePath ?? readingsCachePath(o.agentDir);
		this.o = {
			baseUrl: (o.baseUrl ?? PROVIDERS_DEV_V2_API).replace(/\/+$/, ""),
			fetch: o.fetch ?? globalThis.fetch,
			now: o.now ?? Date.now,
			offline: o.offline ?? isOfflineEnv,
			ttlMs: o.ttlMs ?? READINGS_TTL_MS,
			timeoutMs: o.timeoutMs ?? READINGS_TIMEOUT_MS,
			maxBytes: o.maxBytes ?? READINGS_MAX_BYTES,
			futureToleranceMs: o.futureToleranceMs ?? READINGS_FUTURE_TOLERANCE_MS,
			onWarning: o.onWarning,
		};
		this.source = new ReadingsSource({ ...this.o, held: () => this.cache });
	}

	private rebuild = (c: T.ReadingsDiskCache | null, latest: boolean) =>
		createReadingsCatalog(c?.meta.body ?? null, c ? Object.values(c.providers).map((p) => p.body.data) : [], latest);
	private warn = (prefix: string, err: unknown, signal?: AbortSignal) => {
		if (!signal?.aborted) this.o.onWarning?.(`${prefix}: ${err instanceof Error ? err.message : String(err)}`);
	};

	private loadOnce(): void {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const c = parseDiskCache(JSON.parse(fs.readFileSync(this.cachePath, "utf8")));
			if (c) {
				this.cache = c;
				this.persistedSig = sig(c);
				this.catalog = this.rebuild(c, true);
			}
		} catch {}
	}

	getCatalog(): T.ReadingsCatalog {
		this.loadOnce();
		return this.catalog;
	}
	loadOffline = (): T.ReadingsCatalog => this.getCatalog();

	getCheckedAtMs(): number | undefined {
		this.loadOnce();
		const t = this.cache ? Date.parse(this.cache.checked_at) : Number.NaN;
		return Number.isFinite(t) ? t : undefined;
	}

	private commit(
		round: MetaRound,
		fetched: ReadonlyMap<string, ShardFetch>,
		allowDisk: boolean,
	): Promise<T.ReadingsCatalog> {
		const task = this.writeChain.then(() => {
			const prev = this.cache,
				sameGen = prev !== null && sameSnap(prev.snapshot, round.snapshot);
			const providers: Record<string, ShardFetch> = sameGen ? { ...prev.providers } : {};
			for (const [p, e] of fetched) providers[p] = e;
			const next: T.ReadingsDiskCache = {
				format: READINGS_CACHE_FORMAT,
				checked_at: round.checkedAt,
				snapshot: round.snapshot,
				meta: { etag: round.etag, body: round.meta },
				providers,
			};
			const s = sig(next);
			if (allowDisk && s !== this.persistedSig && writeDiskCacheAtomic(this.cachePath, next)) this.persistedSig = s;
			if (prev && sig(prev) === s) return this.catalog;
			this.cache = next;
			this.catalog = this.rebuild(next, true);
			return this.catalog;
		});
		this.writeChain = task.then(
			() => {},
			() => {},
		);
		return task;
	}

	async ensureProviders(providers: readonly string[], opts: EnsureProvidersOptions = {}): Promise<T.ReadingsCatalog> {
		this.loadOnce();
		if (this.o.offline()) return this.catalog;
		const req = [...new Set(providers)].filter(V.isProviderId).sort();
		const allowDisk = () => !opts.signal?.aborted && (opts.shouldCommit?.() ?? true);
		const held = this.cache,
			age = held ? this.o.now() - Date.parse(held.checked_at) : -1;
		let uncond = false;
		if (!opts.force && held && age >= 0 && age < this.o.ttlMs) {
			const missing = req.filter((p) => this.catalog.isListedProvider(p) && !this.catalog.hasProvider(p));
			if (missing.length === 0) {
				if (allowDisk() && sig(held) !== this.persistedSig) {
					const flush = this.writeChain.then(() => {
						const cur = this.cache;
						if (!cur || !allowDisk()) return;
						const s = sig(cur);
						if (s !== this.persistedSig && writeDiskCacheAtomic(this.cachePath, cur)) this.persistedSig = s;
					});
					this.writeChain = flush.then(
						() => {},
						() => {},
					);
					await flush;
				}
				return this.catalog;
			}
			try {
				const got = await this.source.loadShards(held.snapshot, missing, () => null, opts.signal);
				const r: MetaRound = {
					etag: held.meta.etag,
					meta: held.meta.body,
					snapshot: held.snapshot,
					checkedAt: held.checked_at,
					newGen: false,
				};
				return await this.commit(r, new Map(got), allowDisk());
			} catch (err) {
				if (!(err instanceof SkewError)) {
					this.warn("providers.dev shard fetch failed", err, opts.signal);
					return this.catalog;
				}
				this.source.clearGen(held.snapshot);
				uncond = true;
			}
		}
		let newer = false;
		for (let attempt = 0; attempt < 2; attempt++) {
			let round: MetaRound | undefined;
			this.source.roundUsers++;
			try {
				round = await raceAbort(this.source.fetchMeta(attempt > 0 || uncond, opts.force === true), opts.signal);
				if (this.source.activeRound === null || attempt > 0 || uncond || opts.force)
					this.source.activeRound = round;
				if (round.newGen) newer = true;
				const listed = new Set(round.meta.directory.providers);
				const all = round.newGen && this.cache ? new Set([...req, ...Object.keys(this.cache.providers)]) : req;
				const needed = [...all].filter((p) => listed.has(p)).sort();
				const toFetch =
					round.newGen || opts.force
						? needed
						: needed.filter((p) => !this.cache?.providers[p] || !sameSnap(this.cache.snapshot, round!.snapshot));
				const etagFor = (p: string) =>
					attempt === 0 && !round!.newGen ? (this.cache?.providers[p]?.etag ?? null) : null;
				return await this.commit(
					round,
					new Map(await this.source.loadShards(round.snapshot, toFetch, etagFor, opts.signal)),
					allowDisk(),
				);
			} catch (err) {
				if (err instanceof SkewError && round && attempt === 0) {
					this.source.clearGen(round.snapshot);
					continue;
				}
				this.warn("providers.dev refresh failed", err, opts.signal);
				if (newer && !opts.signal?.aborted) this.catalog = this.rebuild(this.cache, false);
				return this.catalog;
			} finally {
				if (--this.source.roundUsers === 0) this.source.activeRound = null;
			}
		}
		return this.catalog;
	}
}

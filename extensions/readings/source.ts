import { genKey, sameSnap } from "./cache.ts";
import type * as T from "./types.ts";
import * as V from "./validate.ts";

export type MetaRound = { etag: string | null; meta: T.Meta; snapshot: T.Snapshot; checkedAt: string; newGen: boolean };
export type ShardFetch = { etag: string | null; body: T.One<T.ProviderReadings> };
export type ReadingsSourceOptions = {
	baseUrl: string;
	fetch: typeof fetch;
	now: () => number;
	timeoutMs: number;
	maxBytes: number;
	futureToleranceMs: number;
	held: () => T.ReadingsDiskCache | null;
};

export class SkewError extends Error {}

export function raceAbort<X>(p: Promise<X>, signal?: AbortSignal): Promise<X> {
	if (!signal) return p;
	if (signal.aborted) {
		void p.catch(() => {});
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise<X>((res, rej) => {
		const onAbort = () => {
			void p.catch(() => {});
			rej(signal.reason ?? new Error("Aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		p.finally(() => signal.removeEventListener("abort", onAbort)).then(res, rej);
	});
}

export class ReadingsSource {
	private readonly o: ReadingsSourceOptions;
	metaFlight: Promise<MetaRound> | null = null;
	activeRound: MetaRound | null = null;
	roundUsers = 0;
	private readonly shardFlights = new Map<string, Promise<ShardFetch>>();

	constructor(o: ReadingsSourceOptions) {
		this.o = o;
	}

	private async fetchJson(
		path: string,
		etag: string | null,
	): Promise<{ status: 304; etag: string | null } | { status: 200; etag: string | null; body: unknown }> {
		const res = await this.o.fetch(`${this.o.baseUrl}${path}`, {
			headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
			signal: AbortSignal.timeout(this.o.timeoutMs),
		});
		const resEtag = res.headers.get("etag"),
			max = this.o.maxBytes;
		const drop = async (msg: string): Promise<never> => {
			await res.body?.cancel();
			throw new Error(msg);
		};
		if (res.status === 304) {
			await res.body?.cancel();
			return { status: 304, etag: resEtag ?? etag };
		}
		if (res.status !== 200) return drop(`HTTP ${res.status}`);
		const cl = res.headers.get("content-length");
		if (cl !== null && Number(cl) > max) return drop("Response too large");
		const chunks: Uint8Array[] = [];
		let total = 0;
		if (res.body) {
			const reader = res.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > max) {
					await reader.cancel();
					throw new Error("Response too large");
				}
				chunks.push(value);
			}
		} else {
			const ab = await res.arrayBuffer();
			if (ab.byteLength > max) throw new Error("Response too large");
			chunks.push(new Uint8Array(ab));
			total = ab.byteLength;
		}
		return { status: 200, etag: resEtag, body: JSON.parse(Buffer.concat(chunks, total).toString("utf8")) };
	}

	fetchMeta(uncond: boolean, force = false): Promise<MetaRound> {
		if (!uncond && this.metaFlight) return this.metaFlight;
		if (!uncond && !force && this.activeRound && this.roundUsers > 0) return Promise.resolve(this.activeRound);
		const run = (async (): Promise<MetaRound> => {
			const held = this.o.held(),
				nowMs = this.o.now(),
				checkedAt = new Date(nowMs).toISOString();
			const res = await this.fetchJson("/meta", uncond ? null : (held?.meta.etag ?? null));
			if (res.status === 304) {
				if (!held) throw new Error("304 without meta");
				return { etag: res.etag, meta: held.meta.body, snapshot: held.snapshot, checkedAt, newGen: false };
			}
			const meta = V.parseMeta(res.body);
			if (Date.parse(meta.generated_at) > nowMs + this.o.futureToleranceMs) throw new Error("future generated_at");
			if (held) {
				const nk = V.instantKey(meta.generated_at),
					pk = V.instantKey(held.snapshot.generated_at);
				if (nk < pk || (nk === pk && meta.dataset_version !== held.snapshot.dataset_version))
					throw new Error("stale or conflicting generation");
			}
			const { dataset_version, generated_at } = meta;
			const snapshot: T.Snapshot = { contract_version: 2, dataset_version, generated_at };
			return { etag: res.etag, meta, snapshot, checkedAt, newGen: !held || !sameSnap(held.snapshot, snapshot) };
		})();
		this.metaFlight = run;
		void run
			.finally(() => {
				if (this.metaFlight === run) this.metaFlight = null;
			})
			.catch(() => {});
		return run;
	}

	private fetchShard(snap: T.Snapshot, prov: string, etag: string | null): Promise<ShardFetch> {
		const key = `${genKey(snap)}\0${prov}`,
			hit = this.shardFlights.get(key);
		if (hit) return hit;
		const run = (async (): Promise<ShardFetch> => {
			const res = await this.fetchJson(`/readings/${encodeURIComponent(prov)}`, etag);
			if (res.status === 304) {
				const prev = this.o.held()?.providers[prov];
				if (!prev || !sameSnap(prev.body.meta, snap)) throw new SkewError("304 mismatch");
				return { etag: res.etag, body: prev.body };
			}
			const env = V.parseProviderReadingEnvelope(res.body, prov);
			if (!sameSnap(env.meta, snap)) throw new SkewError(`skew on ${prov}`);
			return { etag: res.etag, body: env };
		})();
		this.shardFlights.set(key, run);
		void run.finally(() => this.shardFlights.get(key) === run && this.shardFlights.delete(key)).catch(() => {});
		return run;
	}

	loadShards(snap: T.Snapshot, provs: readonly string[], etagFor: (p: string) => string | null, signal?: AbortSignal) {
		return raceAbort(
			Promise.all(provs.map(async (p) => [p, await this.fetchShard(snap, p, etagFor(p))] as const)),
			signal,
		);
	}

	clearGen(snap: T.Snapshot): void {
		const pfx = `${genKey(snap)}\0`;
		for (const k of this.shardFlights.keys()) if (k.startsWith(pfx)) this.shardFlights.delete(k);
		this.metaFlight = null;
		this.activeRound = null;
	}
}

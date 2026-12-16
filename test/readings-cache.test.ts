import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createReadingsFallback, mirrorOf } from "../extensions/readings/fallback.ts";
import {
	createReadingsCatalog,
	type Meta,
	type One,
	type ProviderReadings,
	parseDiskCache,
	parseMeta,
	parseProviderReadings,
	READINGS_CACHE_FORMAT,
	ReadingsClient,
	ReadingsSource,
	type ReadingsTransport,
	RefreshFailure,
	readingsCachePath,
	writeDiskCacheAtomic,
} from "../extensions/readings/index.ts";

const FIXTURE_PATH = join(import.meta.dirname, "fixtures", "examples.json");
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
	contract_version: 3;
	dataset_version: string;
	generated_at: string;
	directory: Meta["directory"];
	providers: ProviderReadings[];
};

const openaiShard = parseProviderReadings(fixture.providers.find((p) => p.provider === "openai")!, "openai");
const anthropicShard = parseProviderReadings(fixture.providers.find((p) => p.provider === "anthropic")!, "anthropic");

function makeMeta(version: string, generatedAt: string, providers = ["openai", "anthropic"]): Meta {
	return parseMeta({
		contract_version: 3,
		dataset_version: version,
		generated_at: generatedAt,
		directory: { providers, pi_routes: [] },
	});
}

function makeEnvelope(meta: Meta, shard: ProviderReadings): One<ProviderReadings> {
	return {
		meta: { contract_version: 3, dataset_version: meta.dataset_version, generated_at: meta.generated_at },
		data: shard,
	};
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(status === 304 ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

async function waitUntil(condition: () => boolean): Promise<void> {
	while (!condition()) await new Promise((r) => setTimeout(r, 1));
}

const dirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ppx03-readings-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ReadingsClient HTTP/ETag/skew/coalescing/disk-cache lifecycle", () => {
	it("fetches 200, writes atomic 0600 disk cache, serves fresh cache with 0 HTTP, reloads offline, and honors 304 on revalidate", async () => {
		const agentDir = makeTempDir();
		let clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const calls: Array<{ url: string; inm: string | null }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			const inm = new Headers(init?.headers).get("if-none-match");
			calls.push({ url, inm });
			if (url.endsWith("/meta")) {
				if (inm === '"meta-1"') return jsonResponse(null, 304, { etag: '"meta-1"' });
				return jsonResponse(meta1, 200, { etag: '"meta-1"' });
			}
			if (url.endsWith("/readings/openai")) {
				if (inm === '"openai-1"') return jsonResponse(null, 304, { etag: '"openai-1"' });
				return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"openai-1"' });
			}
			if (url.endsWith("/readings/anthropic")) {
				return jsonResponse(makeEnvelope(meta1, anthropicShard), 200, { etag: '"anthropic-1"' });
			}
			throw new Error(`Unexpected URL ${url}`);
		};

		// The previous format's cache file is removed on the first load, whatever it holds.
		const staleFile = join(dirname(readingsCachePath(agentDir)), "providers-dev-readings-v2.json");
		mkdirSync(dirname(staleFile), { recursive: true });
		writeFileSync(staleFile, "{}");
		const client = new ReadingsClient({ agentDir, fetch: mockFetch, now: () => clock, offline: () => false });
		// Unlisted provider "not-listed" must not trigger any 404 fetch
		const cat1 = await client.ensureProviders(["openai", "not-listed"]);
		expect(cat1.snapshot).toEqual({
			contract_version: 3,
			dataset_version: "gen-1",
			generated_at: "2026-12-05T00:00:00.000Z",
		});
		expect(cat1.latest).toBe(true);
		expect(cat1.hasProvider("openai")).toBe(true);
		expect(cat1.isListedProvider("not-listed")).toBe(false);
		expect(cat1.lookup("openai/gpt-6.2-astra")?.model).toBe("gpt-6.2-astra");
		expect(calls.map((c) => c.url)).toEqual([
			"https://providers.dev/api/v3/meta",
			"https://providers.dev/api/v3/readings/openai",
		]);

		// Disk file exists at <agentDir>/tmp/providers-dev-readings.json with 0600 permissions, in format 2
		const path = readingsCachePath(agentDir);
		expect(basename(path)).toBe("providers-dev-readings.json");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8")).format).toBe(2);
		expect(parseDiskCache(JSON.parse(readFileSync(path, "utf8")))).not.toBeNull();
		expect(existsSync(staleFile)).toBe(false);

		// Fresh cache within 24h -> 0 HTTP requests
		calls.length = 0;
		const cat2 = await client.ensureProviders(["openai"]);
		expect(calls).toHaveLength(0);
		expect(cat2.hasProvider("openai")).toBe(true);

		// Incremental shard addition while meta is fresh -> fetches ONLY anthropic (0 /meta requests!)
		const cat3 = await client.ensureProviders(["openai", "anthropic"]);
		expect(calls.map((c) => c.url)).toEqual(["https://providers.dev/api/v3/readings/anthropic"]);
		expect(cat3.hasProvider("openai")).toBe(true);
		expect(cat3.hasProvider("anthropic")).toBe(true);

		// Offline reload in a brand-new client instance reads disk with 0 HTTP
		const offlineClient = new ReadingsClient({
			agentDir,
			fetch: () => {
				throw new Error("network forbidden offline");
			},
			now: () => clock,
			offline: () => true,
		});
		const offCat = await offlineClient.ensureProviders(["openai", "anthropic"]);
		expect(offCat.snapshot?.dataset_version).toBe("gen-1");
		expect(offCat.hasProvider("openai")).toBe(true);
		expect(offCat.hasProvider("anthropic")).toBe(true);

		// Cold offline client returns empty catalog with 0 HTTP
		const coldOffline = new ReadingsClient({
			agentDir: makeTempDir(),
			fetch: () => {
				throw new Error("network forbidden offline");
			},
			offline: () => true,
		});
		expect(coldOffline.loadOffline().snapshot).toBeNull();
		expect((await coldOffline.ensureProviders(["openai"])).snapshot).toBeNull();

		// After >24h -> conditional GET /meta with If-None-Match gets 304, retains cached shards
		calls.length = 0;
		clock += 25 * 60 * 60 * 1000;
		const cat4 = await client.ensureProviders(["openai"]);
		expect(calls).toEqual([{ url: "https://providers.dev/api/v3/meta", inm: '"meta-1"' }]);
		expect(cat4.hasProvider("openai")).toBe(true);
		expect(cat4.hasProvider("anthropic")).toBe(true);
	});

	it("coalesces concurrent cold ensureProviders calls to 1 /meta, 1 /readings/openai, and 1 atomic disk write", async () => {
		const agentDir = makeTempDir();
		const meta1 = makeMeta("gen-coalesce", "2026-12-05T00:00:00.000Z");
		let metaCount = 0;
		let openaiCount = 0;
		let anthropicCount = 0;
		const delay = () => new Promise((r) => setTimeout(r, 15));
		const mockFetch: typeof fetch = async (input) => {
			const url = String(input);
			await delay();
			if (url.endsWith("/meta")) {
				metaCount++;
				return jsonResponse(meta1, 200, { etag: '"m-c"' });
			}
			if (url.endsWith("/readings/openai")) {
				openaiCount++;
				return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o-c"' });
			}
			if (url.endsWith("/readings/anthropic")) {
				anthropicCount++;
				return jsonResponse(makeEnvelope(meta1, anthropicShard), 200, { etag: '"a-c"' });
			}
			throw new Error(`Unexpected ${url}`);
		};

		const client = new ReadingsClient({
			agentDir,
			fetch: mockFetch,
			now: () => Date.parse("2026-12-05T12:00:00.000Z"),
			offline: () => false,
		});

		const [c1, c2, c3] = await Promise.all([
			client.ensureProviders(["openai"]),
			client.ensureProviders(["openai"]),
			client.ensureProviders(["openai", "anthropic"]),
		]);
		expect(metaCount).toBe(1);
		expect(openaiCount).toBe(1);
		expect(anthropicCount).toBe(1);
		expect(c1.hasProvider("openai")).toBe(true);
		expect(c2.hasProvider("openai")).toBe(true);
		expect(c3.hasProvider("anthropic")).toBe(true);
	});

	it("performs single unconditional skew retry on mismatched snapshot and rolls back atomically on persistent skew or error", async () => {
		const agentDir = makeTempDir();
		let clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const meta2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");
		const meta3 = makeMeta("gen-3", "2026-12-05T09:00:00.000Z");

		// Phase 1: Skew on first shard fetch -> single unconditional retry succeeds cleanly on gen-2
		let phase1MetaHits = 0;
		const phase1Calls: Array<{ url: string; inm: string | null }> = [];
		const client = new ReadingsClient({
			agentDir,
			fetch: async (input, init) => {
				const url = String(input);
				const inm = new Headers(init?.headers).get("if-none-match");
				phase1Calls.push({ url, inm });
				if (url.endsWith("/meta")) {
					phase1MetaHits++;
					return phase1MetaHits === 1
						? jsonResponse(meta1, 200, { etag: '"m1"' })
						: jsonResponse(meta2, 200, { etag: '"m2"' });
				}
				if (url.endsWith("/readings/openai")) {
					return jsonResponse(makeEnvelope(meta2, openaiShard), 200, { etag: '"o2"' });
				}
				throw new Error(`Unexpected ${url}`);
			},
			now: () => clock,
			offline: () => false,
		});
		const recovered = await client.ensureProviders(["openai"]);
		expect(recovered.snapshot?.dataset_version).toBe("gen-2");
		expect(recovered.latest).toBe(true);
		expect(phase1MetaHits).toBe(2);
		// Retry must be unconditional (no If-None-Match)
		expect(phase1Calls[2]).toEqual({ url: "https://providers.dev/api/v3/meta", inm: null });

		// Phase 2: Newer generation advertised (gen-3), but shard fails with 503 -> keeps complete gen-2, marks latest: false
		const warnings: string[] = [];
		clock += 25 * 60 * 60 * 1000;
		const client2 = new ReadingsClient({
			agentDir,
			fetch: async (input) => {
				const url = String(input);
				if (url.endsWith("/meta")) return jsonResponse(meta3, 200, { etag: '"m3"' });
				return new Response("unavailable", { status: 503 });
			},
			now: () => clock,
			offline: () => false,
			onWarning: (m) => warnings.push(m),
		});
		const fallback = await client2.ensureProviders(["openai"]);
		expect(fallback.snapshot?.dataset_version).toBe("gen-2");
		expect(fallback.latest).toBe(false);
		expect(fallback.hasProvider("openai")).toBe(true);
		expect(warnings.length).toBeGreaterThan(0);

		// Phase 3: Persistent skew across retry -> keeps complete gen-2 untouched, never mixes snapshots
		const client3 = new ReadingsClient({
			agentDir,
			fetch: async (input) => {
				const url = String(input);
				if (url.endsWith("/meta")) return jsonResponse(meta3, 200, { etag: '"m3"' });
				// Always returns gen-1 envelope against gen-3 meta
				return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o1"' });
			},
			now: () => clock,
			offline: () => false,
		});
		const stillGen2 = await client3.ensureProviders(["openai"]);
		expect(stillGen2.snapshot?.dataset_version).toBe("gen-2");
		expect(stillGen2.latest).toBe(false);
	});

	it("rejects older, future (>24h), conflicting, oversized, and corrupt disk/wire payloads, and preserves durable file on write error", async () => {
		const agentDir = makeTempDir();
		const nowMs = Date.parse("2026-12-05T12:00:00.000Z");
		const metaCur = makeMeta("gen-cur", "2026-12-05T06:00:00.000Z");
		const metaOlder = makeMeta("gen-old", "2026-12-05T01:00:00.000Z");
		const metaConflict = makeMeta("gen-other", "2026-12-05T06:00:00.000Z");
		const metaFuture = makeMeta("gen-future", "2026-12-07T00:00:00.000Z");

		// Seed valid gen-cur cache on disk
		const path = readingsCachePath(agentDir);
		expect(
			writeDiskCacheAtomic(path, {
				format: READINGS_CACHE_FORMAT,
				checked_at: "2026-12-04T00:00:00.000Z", // >24h old so client revalidates
				snapshot: { contract_version: 3, dataset_version: "gen-cur", generated_at: "2026-12-05T06:00:00.000Z" },
				meta: { etag: '"mcur"', body: metaCur },
				providers: { openai: { etag: '"ocur"', body: makeEnvelope(metaCur, openaiShard) } },
			}),
		).toBe(true);

		for (const badMeta of [metaOlder, metaConflict, metaFuture]) {
			const c = new ReadingsClient({
				agentDir,
				fetch: async () => jsonResponse(badMeta, 200),
				now: () => nowMs,
				offline: () => false,
			});
			const cat = await c.ensureProviders(["openai"]);
			expect(cat.snapshot?.dataset_version).toBe("gen-cur");
		}

		// Oversized response rejected
		const oversizedClient = new ReadingsClient({
			agentDir,
			maxBytes: 64,
			fetch: async () => jsonResponse(metaCur, 200),
			now: () => nowMs,
			offline: () => false,
		});
		expect((await oversizedClient.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-cur");

		// Commit guard: shouldCommit: () => false skips disk write while still returning valid in-memory catalog
		const guardDir = makeTempDir();
		const guardClient = new ReadingsClient({
			agentDir: guardDir,
			fetch: async (input) =>
				String(input).endsWith("/meta")
					? jsonResponse(metaCur, 200)
					: jsonResponse(makeEnvelope(metaCur, openaiShard), 200),
			now: () => nowMs,
			offline: () => false,
		});
		const guarded = await guardClient.ensureProviders(["openai"], { shouldCommit: () => false });
		expect(guarded.hasProvider("openai")).toBe(true);
		expect(() => statSync(readingsCachePath(guardDir))).toThrow();

		// Corrupt/mixed disk cache is rejected cleanly
		const corruptDir = makeTempDir();
		const corruptPath = readingsCachePath(corruptDir);
		mkdirSync(join(corruptDir, "tmp"), { recursive: true });
		writeFileSync(
			corruptPath,
			JSON.stringify({
				format: READINGS_CACHE_FORMAT,
				checked_at: "2026-12-05T12:00:00.000Z",
				snapshot: { contract_version: 3, dataset_version: "gen-cur", generated_at: "2026-12-05T06:00:00.000Z" },
				meta: { etag: null, body: metaCur },
				// Mismatched provider snapshot!
				providers: { openai: { etag: null, body: makeEnvelope(metaOlder, openaiShard) } },
			}),
		);
		expect(new ReadingsClient({ agentDir: corruptDir, offline: () => true }).loadOffline().snapshot).toBeNull();

		// Preserve old durable file if atomic write fails (read-only parent directory)
		const roDir = makeTempDir();
		const roPath = readingsCachePath(roDir);
		const oldDisk = {
			format: READINGS_CACHE_FORMAT,
			checked_at: "2026-12-05T12:00:00.000Z",
			snapshot: {
				contract_version: 3 as const,
				dataset_version: "gen-cur",
				generated_at: "2026-12-05T06:00:00.000Z",
			},
			meta: { etag: '"mcur"', body: metaCur },
			providers: { openai: { etag: '"ocur"', body: makeEnvelope(metaCur, openaiShard) } },
		};
		expect(writeDiskCacheAtomic(roPath, oldDisk)).toBe(true);
		const tmpDir = join(roDir, "tmp");
		chmodSync(tmpDir, 0o500);
		try {
			expect(writeDiskCacheAtomic(roPath, { ...oldDisk, checked_at: "2026-12-05T13:00:00.000Z" })).toBe(false);
			// Old durable file remains completely intact
			expect(JSON.parse(readFileSync(roPath, "utf8")).checked_at).toBe("2026-12-05T12:00:00.000Z");
		} finally {
			chmodSync(tmpDir, 0o700);
		}
		expect(createReadingsCatalog(null, []).lookup("openai/gpt-6.2-astra")).toBeUndefined();
	});

	it("handles incremental shard skew, 404/malformed JSON rollback, AbortSignal isolation, single disk write on coalescing, and piLookup directory order", async () => {
		const agentDir = makeTempDir();
		const clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const meta2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");

		// 1. Concurrent identical ensureProviders writes disk file ONCE (inode unchanged across second commit)
		let phase = 1;
		const client = new ReadingsClient({
			agentDir,
			fetch: async (input) => {
				const url = String(input);
				await new Promise((r) => setTimeout(r, 10));
				if (phase === 1) {
					if (url.endsWith("/meta")) return jsonResponse(meta1, 200, { etag: '"m1"' });
					if (url.endsWith("/readings/openai"))
						return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o1"' });
				} else if (phase === 2) {
					// Incremental fetch of anthropic returns gen-2 (skew!) -> unconditional /meta + full refresh to gen-2
					if (url.endsWith("/meta")) return jsonResponse(meta2, 200, { etag: '"m2"' });
					if (url.endsWith("/readings/openai"))
						return jsonResponse(makeEnvelope(meta2, openaiShard), 200, { etag: '"o2"' });
					if (url.endsWith("/readings/anthropic"))
						return jsonResponse(makeEnvelope(meta2, anthropicShard), 200, { etag: '"a2"' });
				}
				return new Response("not found", { status: 404 });
			},
			now: () => clock,
			offline: () => false,
		});
		const [r1, r2] = await Promise.all([client.ensureProviders(["openai"]), client.ensureProviders(["openai"])]);
		expect(r1.snapshot?.dataset_version).toBe("gen-1");
		expect(r2.snapshot?.dataset_version).toBe("gen-1");
		const inoBefore = statSync(readingsCachePath(agentDir)).ino;
		await client.ensureProviders(["openai"]);
		expect(statSync(readingsCachePath(agentDir)).ino).toBe(inoBefore);

		// 2. Incremental shard skew recovers cleanly to gen-2 with both shards on gen-2 (never mixing gen-1 + gen-2)
		phase = 2;
		const incRecovered = await client.ensureProviders(["openai", "anthropic"]);
		expect(incRecovered.snapshot?.dataset_version).toBe("gen-2");
		expect(incRecovered.hasProvider("openai")).toBe(true);
		expect(incRecovered.hasProvider("anthropic")).toBe(true);
		expect(incRecovered.latest).toBe(true);

		// 3. 404 and malformed JSON rollback preserve complete gen-2 without mixing
		const bad404 = new ReadingsClient({
			agentDir,
			fetch: async (input) =>
				String(input).endsWith("/meta")
					? jsonResponse(makeMeta("gen-3", "2026-12-05T09:00:00.000Z"), 200)
					: new Response("missing", { status: 404 }),
			now: () => clock + 25 * 60 * 60 * 1000,
			offline: () => false,
		});
		const after404 = await bad404.ensureProviders(["openai"]);
		expect(after404.snapshot?.dataset_version).toBe("gen-2");
		expect(after404.latest).toBe(false);

		const badJson = new ReadingsClient({
			agentDir,
			fetch: async (input) =>
				String(input).endsWith("/meta")
					? jsonResponse(makeMeta("gen-3", "2026-12-05T09:00:00.000Z"), 200)
					: new Response("{not valid json", { status: 200, headers: { "content-type": "application/json" } }),
			now: () => clock + 25 * 60 * 60 * 1000,
			offline: () => false,
		});
		const afterBadJson = await badJson.ensureProviders(["openai"]);
		expect(afterBadJson.snapshot?.dataset_version).toBe("gen-2");
		expect(afterBadJson.latest).toBe(false);

		// 4. AbortSignal aborts only the aborted caller while coalesced peer finishes and writes disk cleanly
		const abortDir = makeTempDir();
		const abortWarnings: string[] = [];
		const abortClient = new ReadingsClient({
			agentDir: abortDir,
			fetch: async (input) => {
				await new Promise((r) => setTimeout(r, 25));
				return String(input).endsWith("/meta")
					? jsonResponse(meta1, 200)
					: jsonResponse(makeEnvelope(meta1, openaiShard), 200);
			},
			now: () => clock,
			offline: () => false,
			onWarning: (m) => abortWarnings.push(m),
		});
		const ac = new AbortController();
		const pAborted = abortClient.ensureProviders(["openai"], { signal: ac.signal });
		const pPeer = abortClient.ensureProviders(["openai"]);
		ac.abort();
		const [resAborted, resPeer] = await Promise.all([pAborted, pPeer]);
		expect(resAborted.snapshot).toBeNull();
		expect(resPeer.snapshot?.dataset_version).toBe("gen-1");
		expect(resPeer.hasProvider("openai")).toBe(true);
		expect(abortWarnings).toEqual([]);

		// 5. piLookup orders results by meta.directory.pi_routes provider order
		const codexShard = parseProviderReadings(
			fixture.providers.find((p) => p.provider === "openai-codex")!,
			"openai-codex",
		);
		const piMeta = parseMeta({
			contract_version: 3,
			dataset_version: fixture.dataset_version,
			generated_at: fixture.generated_at,
			directory: fixture.directory,
		});
		const piCat = createReadingsCatalog(piMeta, [codexShard, openaiShard], true);
		const codexHits = piCat.piLookup("openai-codex", "login", "gpt-6-astra");
		expect(codexHits.map((r) => `${r.provider}/${r.model}`)).toContain("openai-codex/gpt-6-astra");
	});

	it("emits zero unhandledRejection when AbortSignal is pre-aborted or aborts mid-flight against a rejecting fetch", async () => {
		const agentDir = makeTempDir();
		const clock = Date.parse("2026-12-05T12:00:00.000Z");
		const meta1 = makeMeta("gen-abort", "2026-12-05T00:00:00.000Z");
		const unhandled: unknown[] = [];
		const warnings: string[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			// Seed warm catalog with `openai` only so requesting `anthropic` hits loadShards' Promise.all path.
			const client = new ReadingsClient({
				agentDir,
				now: () => clock,
				offline: () => false,
				onWarning: (m) => warnings.push(m),
				fetch: async (input) => {
					const url = String(input);
					if (url.endsWith("/meta")) return jsonResponse(meta1, 200);
					if (url.endsWith("/readings/openai")) return jsonResponse(makeEnvelope(meta1, openaiShard), 200);
					await new Promise((r) => setTimeout(r, 10));
					throw new Error("shard network boom");
				},
			});
			await client.ensureProviders(["openai"]);

			// 1. Pre-aborted signal on warm shard fetch (abandoned Promise.all rejects asynchronously).
			const preAborted = new AbortController();
			preAborted.abort(new Error("already aborted"));
			const warmRes = await client.ensureProviders(["anthropic"], { signal: preAborted.signal });
			expect(warmRes.hasProvider("openai")).toBe(true);
			expect(warmRes.hasProvider("anthropic")).toBe(false);

			// 2. Pre-aborted signal on cold /meta fetch.
			const coldClient = new ReadingsClient({
				agentDir: makeTempDir(),
				now: () => clock,
				offline: () => false,
				onWarning: (m) => warnings.push(m),
				fetch: async () => {
					await new Promise((r) => setTimeout(r, 10));
					throw new Error("meta network boom");
				},
			});
			expect((await coldClient.ensureProviders(["openai"], { signal: preAborted.signal })).snapshot).toBeNull();

			// 3. Mid-flight abort on rejecting shard fetch.
			const mid = new AbortController();
			const midPromise = client.ensureProviders(["anthropic"], { signal: mid.signal });
			mid.abort(new Error("aborted mid-flight"));
			await midPromise;

			// Allow abandoned fetches to reject and settle through Node's rejection tracking.
			await new Promise((r) => setTimeout(r, 40));
			expect(unhandled).toEqual([]);
			expect(warnings).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("flushes an uncommitted disk cache within the TTL and does not flip catalog.latest to false on a caller abort", async () => {
		const dir = makeTempDir();
		let gen = "2026-12-01";
		let abortNextShard = false;
		const makeMeta = (dv: string) => ({
			contract_version: 3,
			dataset_version: dv,
			generated_at: `${dv}T00:00:00Z`,
			directory: { providers: ["openai"], pi_routes: [] },
		});
		const makeShard = (dv: string) => ({
			meta: { contract_version: 3, dataset_version: dv, generated_at: `${dv}T00:00:00Z` },
			data: { provider: "openai", readings: [] },
		});
		let metaCalls = 0;
		const client = new ReadingsClient({
			agentDir: dir,
			now: () => Date.parse(`${gen}T00:01:00Z`),
			fetch: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/meta")) {
					metaCalls++;
					return new Response(JSON.stringify(makeMeta(gen)), { status: 200, headers: { etag: `"m-${gen}"` } });
				}
				if (abortNextShard) {
					return await new Promise<Response>((_res, rej) => {
						init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
					});
				}
				return new Response(JSON.stringify(makeShard(gen)), { status: 200, headers: { etag: `"s-${gen}"` } });
			}) as typeof fetch,
		});

		// First ensure populates memory only (shouldCommit: false).
		await client.ensureProviders(["openai"], { shouldCommit: () => false });
		expect(existsSync(client.cachePath)).toBe(false);

		// Second ensure within TTL with zero missing shards flushes disk cache without re-fetching meta.
		const beforeMeta = metaCalls;
		await client.ensureProviders(["openai"], { shouldCommit: () => true });
		expect(metaCalls).toBe(beforeMeta);
		expect(existsSync(client.cachePath)).toBe(true);
		expect(client.getCatalog().latest).toBe(true);

		// Caller-aborted force refresh on a newer generation must NOT flip catalog.latest to false.
		gen = "2026-12-02";
		abortNextShard = true;
		const ac = new AbortController();
		const pending = client.ensureProviders(["openai"], { force: true, signal: ac.signal });
		await new Promise((r) => setTimeout(r, 15));
		ac.abort();
		const after = await pending;
		expect(after.latest).toBe(true);
	});

	it("keeps the newer observed snapshot across a skew retry so a failed retry still marks a committed older gen as not latest", async () => {
		const agentDir = makeTempDir();
		const meta1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
		const meta2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");
		const retryOpenaiGate = deferred();
		let metaCount = 0;
		let openaiCount = 0;
		let retryOpenaiPending = false;
		const client = new ReadingsClient({
			agentDir,
			now: () => Date.parse("2026-12-05T12:00:00.000Z"),
			offline: () => false,
			fetch: (async (input: string | URL | Request) => {
				const url = String(input);
				if (url.endsWith("/meta")) {
					metaCount++;
					return metaCount === 1
						? jsonResponse(meta2, 200, { etag: '"m2"' })
						: jsonResponse(meta1, 200, { etag: '"m1"' });
				}
				if (url.endsWith("/readings/openai")) {
					openaiCount++;
					if (openaiCount === 1) return jsonResponse(makeEnvelope(meta1, openaiShard), 200, { etag: '"o1"' });
					retryOpenaiPending = true;
					await retryOpenaiGate.promise;
					return new Response("missing", { status: 404 });
				}
				if (url.endsWith("/readings/anthropic")) {
					return jsonResponse(makeEnvelope(meta1, anthropicShard), 200, { etag: '"a1"' });
				}
				throw new Error(`Unexpected URL ${url}`);
			}) as typeof fetch,
		});

		const caller1 = client.ensureProviders(["openai"]);
		await waitUntil(() => retryOpenaiPending);

		// Ordinary (non-forced) coalesced caller 2 commits gen-1 while caller 1's retried openai GET is still pending.
		const caller2 = await client.ensureProviders(["anthropic"]);
		expect(caller2.snapshot?.dataset_version).toBe("gen-1");
		expect(caller2.hasProvider("anthropic")).toBe(true);
		expect(caller2.latest).toBe(true);

		// Now caller 1's pending retried openai GET returns 404.
		retryOpenaiGate.resolve();
		const res1 = await caller1;
		expect(res1.snapshot?.dataset_version).toBe("gen-1");
		expect(res1.latest).toBe(false);

		const subsequent = await client.ensureProviders(["anthropic"]);
		expect(subsequent.snapshot?.dataset_version).toBe("gen-1");
		expect(subsequent.latest).toBe(false);
	});
});

describe("one source a round: the RoundRouter seam", () => {
	const T = Date.parse("2026-12-05T12:00:00.000Z");
	const gen1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
	const gen2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");
	const shards: Record<string, ProviderReadings> = { openai: openaiShard, anthropic: anthropicShard };

	/**
	 * A source's transport serving `meta`'s generation, ETags named `"<tag>-<path>"`: a shard in `absent` is one it
	 * holds none of, and `fail` may throw instead of answering. `asked` records each path and the ETag it carried.
	 */
	function transportOf(
		meta: Meta,
		options: { tag?: string; absent?: string[]; fail?: (path: string) => Promise<void> | void } = {},
	) {
		const asked: string[] = [];
		const tag = options.tag ?? meta.dataset_version;
		const transport: ReadingsTransport = async (path, etag) => {
			asked.push(etag ? `${path} ${etag}` : path);
			await options.fail?.(path);
			const answerEtag = `"${tag}-${path}"`;
			if (etag === answerEtag) return { status: 304, etag };
			if (path === "/meta") return { status: 200, etag: answerEtag, body: meta };
			const provider = path.slice("/readings/".length);
			if (options.absent?.includes(provider)) return { status: "absent" };
			return { status: 200, etag: answerEtag, body: makeEnvelope(meta, shards[provider]!) };
		};
		return { transport, asked };
	}

	/** Holds `meta`'s generation on disk with these shards, checked at `checkedAt`. */
	function seed(agentDir: string, meta: Meta, checkedAt: string, providers = ["openai"]): void {
		const snapshot = makeEnvelope(meta, openaiShard).meta;
		const held = Object.fromEntries(
			providers.map((p) => [p, { etag: `"held-${p}"`, body: makeEnvelope(meta, shards[p]!) }]),
		);
		writeDiskCacheAtomic(readingsCachePath(agentDir), {
			format: READINGS_CACHE_FORMAT,
			checked_at: checkedAt,
			snapshot,
			meta: { etag: '"held-meta"', body: meta },
			providers: held,
		});
	}
	const onDisk = (agentDir: string) => parseDiskCache(JSON.parse(readFileSync(readingsCachePath(agentDir), "utf8")));
	const refused = () => Promise.reject(new TypeError("fetch failed"));

	it("without a route every round asks baseUrl directly; a route's null keeps the held catalog with no request", async () => {
		const asked: string[] = [];
		const fetchGen1 = (async (input: string | URL | Request) => {
			const url = String(input);
			asked.push(url);
			return url.endsWith("/meta") ? jsonResponse(gen1) : jsonResponse(makeEnvelope(gen1, openaiShard));
		}) as typeof fetch;
		const kept = new ReadingsClient({
			agentDir: makeTempDir(),
			fetch: fetchGen1,
			now: () => T,
			route: async () => null,
		});
		expect((await kept.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(asked).toEqual([]);

		const routes: string[] = [];
		const direct = new ReadingsClient({
			agentDir: makeTempDir(),
			fetch: fetchGen1,
			now: () => T,
			route: (run, ask) => {
				routes.push(`force=${ask.force}`);
				return run(ask.direct);
			},
		});
		expect((await direct.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-1");
		expect(routes).toEqual(["force=true"]);
		expect(asked).toEqual(["https://providers.dev/api/v3/meta", "https://providers.dev/api/v3/readings/openai"]);
	});

	it("a failed round throws RefreshFailure { cause, phase, newer }; the client warns today's texts once", async () => {
		const failures: RefreshFailure[] = [];
		const warnings: string[] = [];
		let answer: (url: string) => Response = () => new Response("down", { status: 503 });
		const agentDir = makeTempDir();
		const client = () =>
			new ReadingsClient({
				agentDir,
				fetch: (async (input: string | URL | Request) => answer(String(input))) as typeof fetch,
				now: () => T,
				onWarning: (message) => warnings.push(message),
				route: async (run, ask) => {
					try {
						return await run(ask.direct);
					} catch (failure) {
						failures.push(failure as RefreshFailure);
						throw failure;
					}
				},
			});

		expect((await client().ensureProviders(["openai"])).latest).toBe(true);
		expect(failures[0]).toBeInstanceOf(RefreshFailure);
		expect(failures[0]).toMatchObject({ phase: "round", newer: false, cause: new Error("HTTP 503") });
		expect(warnings).toEqual(["providers.dev refresh failed: HTTP 503"]);

		// A newer generation seen, its shard failed: the held catalog is no longer the latest.
		seed(agentDir, gen1, "2026-12-03T00:00:00.000Z");
		answer = (url) => (url.endsWith("/meta") ? jsonResponse(gen2) : new Response("down", { status: 503 }));
		const behind = await client().ensureProviders(["openai"]);
		expect(behind.snapshot?.dataset_version).toBe("gen-1");
		expect(behind.latest).toBe(false);
		expect(failures[1]).toMatchObject({ phase: "round", newer: true });

		// Within the day: the missing shard's fill fails with its own text.
		seed(agentDir, gen1, "2026-12-05T11:00:00.000Z");
		const filled = await client().ensureProviders(["openai", "anthropic"]);
		expect(filled.latest).toBe(true);
		expect(failures[2]).toMatchObject({ phase: "fill", newer: false });
		expect(warnings).toEqual([
			"providers.dev refresh failed: HTTP 503",
			"providers.dev refresh failed: HTTP 503",
			"providers.dev shard fetch failed: HTTP 503",
		]);
	});

	it("a round failed on one source commits nothing; its replay on another commits that source's round whole", async () => {
		const agentDir = makeTempDir();
		seed(agentDir, gen1, "2026-12-03T00:00:00.000Z", ["openai", "anthropic"]);
		const first = transportOf(gen2, { tag: "first", fail: (path) => (path === "/meta" ? undefined : refused()) });
		const second = transportOf(gen2, { tag: "second" });
		const sources = [new ReadingsSource(first.transport), new ReadingsSource(second.transport)];
		let committedBeforeReplay: string | undefined;
		const client = new ReadingsClient({
			agentDir,
			now: () => T,
			fetch: () => refused(),
			route: async (run) => {
				try {
					return await run(sources[0]!);
				} catch {
					committedBeforeReplay = onDisk(agentDir)?.snapshot.dataset_version;
					return run(sources[1]!);
				}
			},
		});
		const catalog = await client.ensureProviders(["openai"]);
		expect(committedBeforeReplay).toBe("gen-1");
		expect(catalog.snapshot?.dataset_version).toBe("gen-2");
		expect(catalog.latest).toBe(true);
		// Both rounds asked /meta with the held ETag; a new generation's shards go without one.
		expect(first.asked).toEqual(['/meta "held-meta"', "/readings/anthropic", "/readings/openai"]);
		expect(second.asked).toEqual(['/meta "held-meta"', "/readings/anthropic", "/readings/openai"]);
		const disk = onDisk(agentDir)!;
		expect(disk.meta.etag).toBe('"second-/meta"');
		expect(Object.values(disk.providers).map((shard) => shard.etag)).toEqual([
			'"second-/readings/anthropic"',
			'"second-/readings/openai"',
		]);
	});

	it("the commit guard refuses an older generation from an overlapping round: nothing older is written", async () => {
		const agentDir = makeTempDir();
		const shardGate = deferred();
		const slow = transportOf(gen1, { fail: (path) => (path === "/meta" ? undefined : shardGate.promise) });
		const slowSource = new ReadingsSource(slow.transport);
		const warnings: string[] = [];
		const client = new ReadingsClient({
			agentDir,
			now: () => T,
			onWarning: (message) => warnings.push(message),
			fetch: (async (input: string | URL | Request) =>
				String(input).endsWith("/meta")
					? jsonResponse(gen2)
					: jsonResponse(makeEnvelope(gen2, openaiShard))) as typeof fetch,
			route: (run, ask) => run(ask.force ? ask.direct : slowSource),
		});
		const older = client.ensureProviders(["openai"]);
		await waitUntil(() => slow.asked.length === 2);
		expect((await client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-2");
		shardGate.resolve();
		const kept = await older;
		expect(kept.snapshot?.dataset_version).toBe("gen-2");
		expect(kept.latest).toBe(true);
		expect(warnings).toEqual(["providers.dev refresh failed: stale or conflicting generation"]);
		expect(onDisk(agentDir)?.snapshot.dataset_version).toBe("gen-2");
	});

	it("a failed round marks the held catalog as behind only when it saw a generation newer than the one held by then", async () => {
		const agentDir = makeTempDir();
		seed(agentDir, gen1, "2026-12-03T00:00:00.000Z");
		const shardGate = deferred();
		const shardsFail = (failed: () => Promise<void>) => (path: string) => (path === "/meta" ? undefined : failed());
		const slow = transportOf(gen2, { fail: shardsFail(() => shardGate.promise.then(refused)) });
		let source = new ReadingsSource(slow.transport);
		const client = new ReadingsClient({ agentDir, now: () => T, route: (run) => run(source) });

		// A round sees gen-2 and waits on its shard; another commits gen-2 before that shard fails.
		const failed = client.ensureProviders(["openai"]);
		await waitUntil(() => slow.asked.length === 2);
		source = new ReadingsSource(transportOf(gen2).transport);
		expect((await client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-2");
		shardGate.resolve();
		const kept = await failed;
		expect(kept.snapshot?.dataset_version).toBe("gen-2");
		expect(kept.latest).toBe(true);

		// A round that sees gen-3 and fails leaves gen-2 held, no longer the latest.
		const gen3 = makeMeta("gen-3", "2026-12-05T09:00:00.000Z");
		source = new ReadingsSource(transportOf(gen3, { fail: shardsFail(refused) }).transport);
		const behind = await client.ensureProviders(["openai"], { force: true });
		expect(behind.snapshot?.dataset_version).toBe("gen-2");
		expect(behind.latest).toBe(false);
	});

	it("an aborted caller starts no request: none at the door, none when a router replays its round", async () => {
		const idle = transportOf(gen1);
		const idleSource = new ReadingsSource(idle.transport);
		let routed = 0;
		const cold = new ReadingsClient({
			agentDir: makeTempDir(),
			now: () => T,
			route: (run) => {
				routed++;
				return run(idleSource);
			},
		});
		expect((await cold.ensureProviders(["openai"], { signal: AbortSignal.abort() })).snapshot).toBeNull();
		expect([routed, idle.asked]).toEqual([0, []]);

		// A router that replays a failed round without looking at the signal: a whole round, then a fill within the day.
		for (const checkedAt of ["2026-12-03T00:00:00.000Z", "2026-12-05T11:00:00.000Z"]) {
			const agentDir = makeTempDir();
			seed(agentDir, gen1, checkedAt);
			const caller = new AbortController();
			const first = transportOf(gen1, {
				fail: () => {
					caller.abort();
					return refused();
				},
			});
			const second = transportOf(gen1);
			const sources = [new ReadingsSource(first.transport), new ReadingsSource(second.transport)];
			const client = new ReadingsClient({
				agentDir,
				now: () => T,
				route: (run) => run(sources[0]!).catch(() => run(sources[1]!)),
			});
			const catalog = await client.ensureProviders(["openai", "anthropic"], { signal: caller.signal });
			expect(first.asked).toHaveLength(1);
			expect(second.asked).toEqual([]);
			expect(catalog.hasProvider("anthropic")).toBe(false);
		}
	});

	it("a fill whose source holds none of the missing shards commits nothing, and tells the router so", async () => {
		const agentDir = makeTempDir();
		seed(agentDir, gen1, "2026-12-05T11:00:00.000Z");
		const lacking = transportOf(gen1, { absent: ["anthropic"] });
		const source = new ReadingsSource(lacking.transport);
		const supplied: boolean[] = [];
		const client = new ReadingsClient({
			agentDir,
			now: () => T,
			route: async (run) => {
				const outcome = await run(source);
				supplied.push(outcome.supplied);
				return outcome;
			},
		});
		const held = client.getCatalog();
		expect(await client.ensureProviders(["openai", "anthropic"])).toBe(held);
		expect(lacking.asked).toEqual(["/readings/anthropic"]);
		expect(onDisk(agentDir)?.checked_at).toBe("2026-12-05T11:00:00.000Z");

		// A whole round revalidates from the source, so it did supply.
		await client.ensureProviders(["openai"], { force: true });
		expect(supplied).toEqual([false, true]);
	});

	it("an absent shard is asked, then left out on commit; a new generation drops a held shard the source lacks", async () => {
		const cold = transportOf(gen1, { absent: ["anthropic"] });
		const coldSource = new ReadingsSource(cold.transport);
		const coldClient = new ReadingsClient({ agentDir: makeTempDir(), now: () => T, route: (run) => run(coldSource) });
		const catalog = await coldClient.ensureProviders(["openai", "anthropic"]);
		expect(cold.asked).toEqual(["/meta", "/readings/anthropic", "/readings/openai"]);
		expect(catalog.hasProvider("openai")).toBe(true);
		expect(catalog.hasProvider("anthropic")).toBe(false);

		const agentDir = makeTempDir();
		seed(agentDir, gen1, "2026-12-03T00:00:00.000Z", ["openai", "anthropic"]);
		const rollover = transportOf(gen2, { absent: ["anthropic"] });
		const rolloverSource = new ReadingsSource(rollover.transport);
		const client = new ReadingsClient({ agentDir, now: () => T, route: (run) => run(rolloverSource) });
		const next = await client.ensureProviders(["openai"]);
		expect(rollover.asked).toEqual(['/meta "held-meta"', "/readings/anthropic", "/readings/openai"]);
		expect(next.snapshot?.dataset_version).toBe("gen-2");
		expect(next.hasProvider("anthropic")).toBe(false);
		expect(Object.keys(onDisk(agentDir)!.providers)).toEqual(["openai"]);
	});

	it("a fill within the day moves to the gateway when providers.dev cannot be reached", async () => {
		const agentDir = makeTempDir();
		seed(agentDir, gen1, "2026-12-05T11:00:00.000Z");
		const asked: string[] = [];
		const fetchImpl = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			asked.push(`${url.host}${url.pathname}`);
			if (url.host === "providers.dev") throw new TypeError("fetch failed");
			return jsonResponse(makeEnvelope(gen1, anthropicShard), 200, { etag: '"gw-anthropic"' });
		}) as typeof fetch;
		const events: string[] = [];
		const client = new ReadingsClient({
			agentDir,
			now: () => T,
			fetch: fetchImpl,
			route: createReadingsFallback({
				mirror: () => mirrorOf("http://127.0.0.1:8317/gw", "sk"),
				fetch: fetchImpl,
				now: () => T,
				onEvent: (event) => events.push(event.kind),
			}),
		});
		const catalog = await client.ensureProviders(["openai", "anthropic"]);
		expect(catalog.hasProvider("anthropic")).toBe(true);
		expect(asked).toEqual([
			"providers.dev/api/v3/readings/anthropic",
			"127.0.0.1:8317/gw/v1/provimux/readings/v3/readings/anthropic",
		]);
		expect(events).toEqual(["committed"]);
	});
});

// pi-provimux's readings through the Provimux gateway alone (readings/fallback.ts): every round asks the gateway's
// `/v1/provimux/readings/v3/`, none ever asks providers.dev (whatever fails), how long a failing gateway is left alone,
// and what a request carries. Each client's fetch fails the test on any URL outside the gateway's readings.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMappedModels } from "../extensions/model-map.ts";
import {
	createGatewayReadingsClient,
	mirrorOf,
	type ReadingsEvent,
	type ReadingsMirror,
} from "../extensions/readings/fallback.ts";
import {
	type Meta,
	type ProviderReadings,
	parseMeta,
	parseProviderReadings,
	READINGS_CACHE_FORMAT,
	type Ref,
	readingsCachePath,
	writeDiskCacheAtomic,
} from "../extensions/readings/index.ts";
import { exampleDataset, gatewayReadingsAnswer } from "./providers-dev-fixture.ts";
import { provimuxList } from "./provimux-fixture.ts";
import { parseManifest } from "./readings-manifest.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "examples.json"), "utf8")) as {
	providers: ProviderReadings[];
};
const shardOf = (id: string) => structuredClone(fixture.providers.find((p) => p.provider === id)!);
/** The openai shard with its first reading's window taken from pi.dev, as the site may publish it. */
const SHARDS: Record<string, ProviderReadings> = {
	openai: (() => {
		const shard = shardOf("openai");
		const reading = shard.readings[0] as { limits: { input_window: Record<string, unknown> } };
		reading.limits.input_window = { value: 400_000, source: "pi.dev", date: "2026-12-04" };
		return parseProviderReadings(shard, "openai");
	})(),
	anthropic: parseProviderReadings(shardOf("anthropic"), "anthropic"),
};
const PI_DEV_REF = `openai/${SHARDS.openai!.readings[0]!.model}` as Ref;
const T0 = Date.parse("2026-12-05T12:00:00.000Z");
const MINUTE = 60_000;
const GATEWAY = "https://gw.example/gw/";

function makeMeta(version: string, generatedAt: string): Meta {
	return parseMeta({
		contract_version: 3,
		dataset_version: version,
		generated_at: generatedAt,
		directory: { providers: ["openai", "anthropic"], pi_routes: [] },
	});
}
const GEN1 = makeMeta("gen-1", "2026-12-05T00:00:00.000Z");
const GEN2 = makeMeta("gen-2", "2026-12-05T06:00:00.000Z");

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const errorJson = (status: number, code?: string) => json({ error: code ? { code, message: code } : {} }, status);
const refuse = () => Promise.reject(new TypeError("fetch failed"));
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A request whose headers never come; it ends when its own signal aborts. */
const hang = (init: RequestInit) =>
	new Promise<Response>((_resolve, reject) =>
		init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
	);

/** `meta`'s generation as the gateway holds it, with ETags; a shard not in `holds` is `404 reading_not_cached`. */
function served(meta: Meta, path: string, init: RequestInit, holds = ["openai", "anthropic"]) {
	const ifNoneMatch = new Headers(init.headers).get("if-none-match");
	const answer = (body: unknown, etag: string) =>
		ifNoneMatch === etag ? new Response(null, { status: 304, headers: { etag } }) : json(body, 200, { etag });
	if (path === "/meta") return answer(meta, `"m-${meta.dataset_version}"`);
	const provider = decodeURIComponent(path.slice("/readings/".length));
	if (!holds.includes(provider)) return errorJson(404, "reading_not_cached");
	const { contract_version, dataset_version, generated_at } = meta;
	const envelope = { meta: { contract_version, dataset_version, generated_at }, data: SHARDS[provider] };
	return answer(envelope, `"${provider}-${dataset_version}"`);
}

type Answer = (path: string, init: RequestInit) => Response | Promise<Response>;
type Seen = { path: string; url: string; init: RequestInit; headers: Headers };

const dirs: string[] = [];
/** Every request a test's client sent outside its gateway's readings: none may be. */
const strays: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	expect(strays.splice(0)).toEqual([]);
});

/** pi-provimux's readings client on the gateway `answers.target`, answered by `answers.gateway`. */
function setup(options: { target?: ReadingsMirror | null; ttlMs?: number } = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-gateway-readings-"));
	dirs.push(agentDir);
	const answers = {
		clock: T0,
		target: options.target === undefined ? mirrorOf(GATEWAY, "sk-gw") : options.target,
		gateway: ((path, init) => served(GEN1, path, init)) as Answer,
	};
	const seen: Seen[] = [];
	const events: ReadingsEvent[] = [];
	const warnings: string[] = [];
	const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const readings = answers.target ? new URL("v1/provimux/readings/v3/", answers.target.baseUrl).href : null;
		if (url.hostname === "providers.dev" || !readings || !url.href.startsWith(readings)) {
			strays.push(url.href);
			throw new Error(`a readings request outside the gateway: ${url.href}`);
		}
		const path = `/${url.href.slice(readings.length)}`;
		seen.push({ path, url: url.href, init, headers: new Headers(init.headers) });
		return answers.gateway(path, init);
	}) as typeof fetch;
	const client = createGatewayReadingsClient({
		agentDir,
		fetch: fetchImpl,
		now: () => answers.clock,
		offline: () => false,
		onWarning: (message) => warnings.push(message),
		...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
		mirror: () => answers.target,
		onEvent: (event) => events.push(event),
	});
	const paths = () => seen.splice(0).map((request) => request.path);
	return { answers, seen, events, warnings, client, agentDir, paths };
}

/** Holds `meta`'s generation on disk, checked at `checkedAt`, with the openai shard. */
function seed(agentDir: string, meta: Meta, checkedAt: string): void {
	const { contract_version, dataset_version, generated_at } = meta;
	const snapshot = { contract_version, dataset_version, generated_at };
	writeDiskCacheAtomic(readingsCachePath(agentDir), {
		format: READINGS_CACHE_FORMAT,
		checked_at: checkedAt,
		snapshot,
		meta: { etag: `"m-${dataset_version}"`, body: meta },
		providers: { openai: { etag: `"openai-${dataset_version}"`, body: { meta: snapshot, data: SHARDS.openai! } } },
	});
}
/** A day and more before T0: the held copy is due to be checked again. */
const EXPIRED = "2026-12-03T00:00:00.000Z";

describe("static guard: no pi-provimux code can ask providers.dev", () => {
	const root = new URL("../extensions/", import.meta.url);
	/** The readings files shared byte for byte with pi-cache-keeper, which reads providers.dev directly. */
	const shared = parseManifest(readFileSync(new URL("./readings-shared.sha256", import.meta.url), "utf8")).sums;
	const lines = (pattern: RegExp) =>
		(readdirSync(root, { recursive: true }) as string[])
			.filter((file) => file.endsWith(".ts") && !(file.startsWith("readings/") && shared.has(file.slice(9))))
			.flatMap((file) =>
				readFileSync(new URL(file, root), "utf8")
					.split("\n")
					.filter((line) => pattern.test(line))
					.map((line) => `${file}: ${line.trim()}`),
			);

	it("outside the shared readings files, nothing names providers.dev's API or the client's direct source", () => {
		expect(shared.size).toBe(13);
		expect(lines(/PROVIDERS_DEV_V3_API|providers\.dev\/api|quickDirect|ask\.direct|\.direct\b/)).toEqual([]);
	});

	it("every readings client that may go online is the gateway's; the other reads the disk alone", () => {
		expect(lines(/new ReadingsClient\(/)).toEqual([
			"models-cache.ts: const held = catalog ?? new ReadingsClient({ agentDir, offline: () => true }).getCatalog();",
			"readings/fallback.ts: const readings: ReadingsClient = new ReadingsClient({",
		]);
	});
});

describe("mirrorOf: the gateway root, never its origin alone", () => {
	it.each([
		["https://gw.example/gw", "https://gw.example/gw/"],
		["https://gw.example/gw/v1", "https://gw.example/gw/"],
		["https://gw.example/gw/backend-api/", "https://gw.example/gw/"],
		["http://127.0.0.1:8317", "http://127.0.0.1:8317/"],
		["127.0.0.1:8317/v1", "http://127.0.0.1:8317/"],
	])("%s → %s, an immutable copy with a trimmed key", (input, baseUrl) => {
		const mirror = mirrorOf(input, "  sk-gw \n");
		expect(mirror).toEqual({ baseUrl, origin: new URL(baseUrl).origin, apiKey: "sk-gw" });
		expect(Object.isFrozen(mirror)).toBe(true);
	});

	it("an address that does not parse is no mirror", () => {
		expect(mirrorOf("http://", "sk")).toBeNull();
		expect(mirrorOf("   ", "sk")).toBeNull();
	});
});

describe("every round asks the gateway alone", () => {
	it("a cold start: the gateway's /meta and shards, written to provimux-readings.json, pi.dev values as served", async () => {
		const t = setup();
		const catalog = await t.client.ensureProviders(["openai"]);
		expect(catalog.snapshot?.dataset_version).toBe("gen-1");
		expect(catalog.lookup(PI_DEV_REF)?.limits.input_window).toEqual({
			value: 400_000,
			source: "pi.dev",
			date: "2026-12-04",
		});
		expect(t.paths()).toEqual(["/meta", "/readings/openai"]);
		expect(basename(t.client.cachePath)).toBe("provimux-readings.json");
		expect(readdirSync(join(t.agentDir, "tmp")).sort()).toEqual([
			"provimux-readings.json",
			"provimux-readings.json.retry",
		]);
		expect(t.events).toEqual([]);
		expect(t.warnings).toEqual([]);
	});

	it("a held copy within the day: no request; a provider it lacks: only that shard, from the gateway", async () => {
		const t = setup();
		seed(t.agentDir, GEN1, "2026-12-05T11:00:00.000Z");
		await t.client.ensureProviders(["openai"]);
		expect(t.paths()).toEqual([]);
		expect((await t.client.ensureProviders(["openai", "anthropic"])).hasProvider("anthropic")).toBe(true);
		expect(t.paths()).toEqual(["/readings/anthropic"]);
	});

	it("a held copy a day old: revalidated at the gateway with If-None-Match", async () => {
		const t = setup();
		seed(t.agentDir, GEN1, EXPIRED);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.seen.map((request) => [request.path, request.headers.get("if-none-match")])).toEqual([
			["/meta", '"m-gen-1"'],
		]);
	});

	it("no gateway (mirror() is null): no request, forced or not, and the held readings kept without a warning", async () => {
		const t = setup({ target: null });
		seed(t.agentDir, GEN1, EXPIRED);
		expect((await t.client.ensureProviders(["openai", "anthropic"])).snapshot?.dataset_version).toBe("gen-1");
		expect((await t.client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-1");
		const empty = setup({ target: null });
		expect((await empty.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect([...t.seen, ...empty.seen]).toEqual([]);
		expect([...t.warnings, ...empty.warnings]).toEqual([]);
	});

	it("a gateway with a newer generation: the whole round from it", async () => {
		const t = setup();
		seed(t.agentDir, GEN1, EXPIRED);
		t.answers.gateway = (path, init) => served(GEN2, path, init);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-2");
		expect(t.paths()).toEqual(["/meta", "/readings/openai"]);
	});
});

describe("a failing gateway: the held readings kept, the gateway left alone, providers.dev never asked", () => {
	const redirected: Answer = (path, init) =>
		Object.defineProperty(served(GEN1, path, init), "redirected", { value: true });
	it.each<[string, Answer, number, string]>([
		[
			"503 readings_unavailable",
			() => errorJson(503, "readings_unavailable"),
			30_000,
			"HTTP 503 readings_unavailable",
		],
		["503 readings_disabled", () => errorJson(503, "readings_disabled"), 15 * MINUTE, "HTTP 503 readings_disabled"],
		["/meta 404 (a gateway without the mirror)", () => errorJson(404, "not_found"), 15 * MINUTE, "HTTP 404"],
		["503 with no error code", () => errorJson(503), 30_000, "HTTP 503"],
		["500", () => errorJson(500), 30_000, "HTTP 500"],
		["401", () => errorJson(401, "unauthorized"), 30_000, "HTTP 401"],
		["403 from a proxy", () => new Response("<html>blocked</html>", { status: 403 }), 30_000, "HTTP 403"],
		["a refused connection", () => refuse(), 30_000, "Provimux readings unreachable: fetch failed"],
		["a redirect", redirected, 30_000, "Provimux readings redirected"],
		["JSON that does not parse", () => new Response("{nope", { status: 200 }), 30_000, "JSON"],
		["a v3 schema failure", () => json({ hello: "world" }), 30_000, "Invalid"],
		["a generation from the future", () => json(makeMeta("gen-f", "2026-12-07T00:00:00.000Z")), 30_000, "future"],
		[
			"a shard 404 other than reading_not_cached",
			(path, init) => (path === "/meta" ? served(GEN2, path, init) : errorJson(404, "not_found")),
			30_000,
			"HTTP 404 not_found",
		],
	])("%s", async (_name, answer, suppressedMs, cause) => {
		const t = setup();
		seed(t.agentDir, GEN1, EXPIRED);
		t.answers.gateway = answer;
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.paths()[0]).toBe("/meta");
		expect(t.warnings).toHaveLength(1);
		expect(t.warnings[0]).toContain(cause);
		expect(t.events).toEqual([]);

		// Left alone: plain rounds ask nobody, and say nothing more, until the window ends.
		t.answers.clock += suppressedMs - 1;
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.paths()).toEqual([]);
		expect(t.warnings).toHaveLength(1);
		t.answers.clock += 1;
		t.answers.gateway = (path, init) => served(GEN2, path, init);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-2");
		expect(t.paths()).toEqual(["/meta", "/readings/openai"]);
	});

	it("a forced round (/login, /provimux-refresh) asks again inside the window, and recovers at once", async () => {
		const t = setup();
		seed(t.agentDir, GEN1, EXPIRED);
		t.answers.gateway = () => errorJson(503, "readings_disabled");
		await t.client.ensureProviders(["openai"]);
		t.answers.clock += MINUTE;
		await t.client.ensureProviders(["openai"], { force: true });
		expect(t.paths()).toEqual(["/meta", "/meta"]);
		t.answers.gateway = (path, init) => served(GEN2, path, init);
		expect((await t.client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-2");
		expect(t.paths()).toEqual(["/meta", "/readings/openai"]);
		// Recovered: the next plain round is not held back.
		t.answers.clock += 25 * 60 * MINUTE;
		await t.client.ensureProviders(["openai"]);
		expect(t.paths()).toEqual(["/meta"]);
	});

	it("nothing held and the gateway failing: no readings, and still no other request", async () => {
		const t = setup();
		t.answers.gateway = () => errorJson(503, "readings_unavailable");
		expect((await t.client.ensureProviders(["openai", "anthropic"])).snapshot).toBeNull();
		expect(t.paths()).toEqual(["/meta"]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: Provimux readings HTTP 503 readings_unavailable"]);
	});

	it.each([
		["older", makeMeta("gen-0", "2026-12-04T00:00:00.000Z")],
		["conflicting", makeMeta("gen-x", "2026-12-05T06:00:00.000Z")],
	])("an %s gateway copy: local readings kept, left alone 15 min, one notice per window", async (_name, meta) => {
		const t = setup();
		seed(t.agentDir, GEN2, EXPIRED);
		t.answers.gateway = (path, init) => served(meta, path, init);
		const stale = { kind: "stale_suppressed", baseUrl: GATEWAY };
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-2");
		expect(t.events).toEqual([stale]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: stale or conflicting generation"]);

		// Forced inside the window: asked again, still kept local, and no second notice.
		t.answers.clock += 5 * MINUTE;
		expect((await t.client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-2");
		expect(t.paths()).toEqual(["/meta", "/meta"]);
		expect(t.events).toEqual([stale]);

		// Plain rounds inside the window ask nobody; after it, the notice may come again.
		await t.client.ensureProviders(["openai"]);
		expect(t.paths()).toEqual([]);
		t.answers.clock += 15 * MINUTE;
		await t.client.ensureProviders(["openai"]);
		expect(t.paths()).toEqual(["/meta"]);
		expect(t.events).toEqual([stale, stale]);
	});

	it("a caller's abort is no failure of the gateway: not left alone, no warning", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.gateway = (_path, init) => hang(init);
		const caller = new AbortController();
		const pending = t.client.ensureProviders(["openai"], { signal: caller.signal });
		await vi.advanceTimersByTimeAsync(500);
		caller.abort();
		expect((await pending).snapshot).toBeNull();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(t.paths()).toEqual(["/meta"]);
		expect(t.warnings).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);

		t.answers.gateway = (path, init) => served(GEN1, path, init);
		await t.client.ensureProviders(["openai"]);
		expect(t.paths()).toEqual(["/meta", "/readings/openai"]);
	});
});

describe("the clock: 3 s to headers, 5 s in all", () => {
	it("no headers within 3 s ends the round, and every timer ends", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.gateway = (_path, init) => hang(init);
		let settled = false;
		const pending = t.client.ensureProviders(["openai"]).finally(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(2_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).snapshot).toBeNull();
		expect(t.warnings).toEqual([
			"providers.dev refresh failed: Provimux readings unreachable: no headers within 3000 ms",
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("a body ends at 5 s in all, however late its headers came", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.gateway = async () => {
			await later(2_900);
			return new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 });
		};
		let settled = false;
		const pending = t.client.ensureProviders(["openai"]).finally(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(4_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).snapshot).toBeNull();
		expect(t.warnings).toEqual([
			"providers.dev refresh failed: Provimux readings unreachable: no answer within 5000 ms",
		]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("one record per gateway URL and key", () => {
	it.each([
		["a rotated key on the same URL", "https://gw.example/gw", "sk-new"],
		["another URL", "https://gw2.example", "sk-gw"],
	])("%s gets a fresh record: asked at once, and the old key never sent again", async (_name, url, key) => {
		const t = setup();
		t.answers.gateway = () => errorJson(404, "not_found");
		await t.client.ensureProviders(["openai"]);
		await t.client.ensureProviders(["openai"]);
		expect(t.paths()).toEqual(["/meta"]);

		t.answers.target = mirrorOf(url, key);
		t.answers.gateway = (path, init) => served(GEN1, path, init);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.seen.map((request) => request.url)).toEqual([
			`${mirrorOf(url, key)!.baseUrl}v1/provimux/readings/v3/meta`,
			`${mirrorOf(url, key)!.baseUrl}v1/provimux/readings/v3/readings/openai`,
		]);
		expect(t.seen.map((request) => request.headers.get("authorization"))).toEqual([`Bearer ${key}`, `Bearer ${key}`]);
	});
});

describe("a shard the gateway holds none of (404 reading_not_cached)", () => {
	it("is left out, not asked again until /meta answers 200, a forced round, or another target", async () => {
		const t = setup({ ttlMs: MINUTE });
		t.answers.gateway = (path, init) => served(GEN1, path, init, ["openai"]);
		const first = await t.client.ensureProviders(["openai", "anthropic"]);
		expect(first.hasProvider("openai")).toBe(true);
		expect(first.hasProvider("anthropic")).toBe(false);
		expect(t.paths()).toEqual(["/meta", "/readings/anthropic", "/readings/openai"]);
		expect(t.warnings).toEqual([]);

		// Fresh copy, anthropic missing: the gateway's absent answer needs no request.
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.paths()).toEqual([]);

		// The gateway's /meta answers 200 in a full round: anthropic is asked again.
		t.answers.clock += 2 * MINUTE;
		t.answers.gateway = (path, init) => served(GEN2, path, init, ["openai"]);
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.paths()).toEqual(["/meta", "/readings/anthropic", "/readings/openai"]);

		// A forced round asks again.
		await t.client.ensureProviders(["anthropic"], { force: true });
		expect(t.paths()).toEqual(["/meta", "/readings/anthropic"]);

		// Another target starts with nothing known absent.
		t.answers.target = mirrorOf("https://gw.example/gw", "sk-rotated");
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.paths()).toEqual(["/readings/anthropic"]);
	});

	it("an answer already on its way when the set was cleared is not remembered", async () => {
		const t = setup();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		t.answers.gateway = async (path, init) => {
			if (path === "/readings/anthropic") await gate;
			return served(GEN1, path, init, ["openai"]);
		};
		const waiting = t.client.ensureProviders(["openai", "anthropic"]);
		await vi.waitFor(() => expect(t.seen.map((request) => request.path)).toContain("/readings/anthropic"));

		// A forced round clears the set while the first answer is on its way.
		await t.client.ensureProviders(["openai"], { force: true });
		release();
		expect((await waiting).hasProvider("anthropic")).toBe(false);
		t.paths();

		// The gateway is asked, not answered for from memory.
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.paths()).toEqual(["/readings/anthropic"]);
	});
});

describe("what a gateway request carries", () => {
	it("the gateway key, only to the gateway's origin, and no redirect followed", async () => {
		const t = setup();
		await t.client.ensureProviders(["openai"]);
		expect(t.seen.map((request) => request.headers.get("authorization"))).toEqual(["Bearer sk-gw", "Bearer sk-gw"]);
		expect(t.seen.map((request) => request.init.redirect)).toEqual(["error", "error"]);
		expect(t.seen.map((request) => request.url)).toEqual([
			"https://gw.example/gw/v1/provimux/readings/v3/meta",
			"https://gw.example/gw/v1/provimux/readings/v3/readings/openai",
		]);
	});

	it.each([
		["an empty key", mirrorOf("http://127.0.0.1:8317", "")],
		["a whitespace key", { baseUrl: "http://127.0.0.1:8317/", origin: "http://127.0.0.1:8317", apiKey: " \t " }],
	])("%s sends no Authorization", async (_name, target) => {
		const t = setup({ target });
		await t.client.ensureProviders(["openai"]);
		expect(t.seen.map((request) => request.url)).toEqual([
			"http://127.0.0.1:8317/v1/provimux/readings/v3/meta",
			"http://127.0.0.1:8317/v1/provimux/readings/v3/readings/openai",
		]);
		expect(t.seen.map((request) => request.headers.has("authorization"))).toEqual([false, false]);
	});

	it("a mirror whose URL leaves its origin is never asked, and its key never sent", async () => {
		const t = setup({ target: { baseUrl: "https://gw.example/gw/", origin: "https://other.example", apiKey: "sk" } });
		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.seen).toEqual([]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: Provimux readings URL left the gateway's origin"]);
	});
});

describe("loadMappedModels with no readings client passed: its own reads the gateway it lists from, alone", () => {
	const GW = "http://127.0.0.1:18561";
	const ENTRY = "acme/acme-small";

	/** The gateway at GW: its lists (Protocol 3 or plain) and its readings as `readings` answers them. */
	function serve(list: "protocol3" | "plain", readings: (url: string, init?: RequestInit) => Response) {
		const asked: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = new URL(String(input));
			if (url.origin !== GW) {
				strays.push(url.href);
				throw new Error(`a request outside the gateway: ${url.href}`);
			}
			asked.push(url.pathname);
			if (url.pathname.startsWith("/v1/provimux/readings/v3/")) return readings(url.href, init);
			if (url.searchParams.has("client_version")) return Response.json({ models: [{ slug: "m" }] });
			const rows = provimuxList([{ id: "m", accounts: [{ provider: "codex", kind: "oauth", expected: ENTRY }] }]);
			return Response.json(list === "plain" ? { object: "list", data: [{ id: "m" }] } : rows);
		});
		return asked;
	}
	/** An agent directory of its own, so no readings copy left in the system's temp directory is read. */
	function freshAgentDir(): string {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-standalone-"));
		dirs.push(agentDir);
		return agentDir;
	}
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("a Protocol-3 gateway: the entry's readings from its /v1/provimux/readings/v3/", async () => {
		const asked = serve("protocol3", (url, init) => gatewayReadingsAnswer(exampleDataset(), url, init)!);
		const agentDir = freshAgentDir();
		const loaded = await loadMappedModels(GW, "sk", false, agentDir);
		expect(loaded.models.find((model) => model.id === "m")?.contextWindow).toBe(120_000);
		expect(asked.filter((path) => path.includes("/readings/"))).toEqual([
			"/v1/provimux/readings/v3/meta",
			"/v1/provimux/readings/v3/readings/acme",
		]);
		expect(readdirSync(join(agentDir, "tmp")).sort()).toEqual([
			"provimux-readings.json",
			"provimux-readings.json.retry",
		]);
	});

	it.each<[string, () => Response]>([
		["503 readings_unavailable", () => errorJson(503, "readings_unavailable")],
		["503 readings_disabled", () => errorJson(503, "readings_disabled")],
		["/meta 404", () => errorJson(404, "not_found")],
		["500", () => errorJson(500)],
	])("the gateway's readings failing (%s): the values unknown, and nothing asked anywhere else", async (_name, fail) => {
		const asked = serve("protocol3", fail);
		const loaded = await loadMappedModels(GW, "sk", false, freshAgentDir());
		expect(loaded.models.find((model) => model.id === "m")?.contextWindow).toBe(0);
		expect(asked.filter((path) => path.includes("/readings/"))).toEqual(["/v1/provimux/readings/v3/meta"]);
	});

	it("a gateway connection refused for its readings: the values unknown, and nothing asked anywhere else", async () => {
		const asked = serve("protocol3", () => {
			throw new TypeError("fetch failed");
		});
		const loaded = await loadMappedModels(GW, "sk", false, freshAgentDir());
		expect(loaded.models.find((model) => model.id === "m")?.contextWindow).toBe(0);
		expect(asked.filter((path) => path.includes("/readings/"))).toEqual(["/v1/provimux/readings/v3/meta"]);
	});

	it("a gateway without Protocol 3 (no mirror): no readings request at all", async () => {
		const asked = serve("plain", () => {
			throw new Error("no readings may be asked");
		});
		const loaded = await loadMappedModels(GW, "sk", false, freshAgentDir());
		expect(loaded.namesEntries).toBe(false);
		expect(asked.filter((path) => path.includes("/readings/"))).toEqual([]);
	});
});

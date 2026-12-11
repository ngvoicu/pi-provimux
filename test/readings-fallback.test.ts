// The Provimux readings fallback (readings/fallback.ts): which failures of providers.dev move a round to the gateway,
// the clocks of both legs, how long a failing gateway is left alone, and what a mirror request carries.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createReadingsFallback,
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
	ReadingsClient,
	readingsCachePath,
	writeDiskCacheAtomic,
} from "../extensions/readings/index.ts";

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "examples.json"), "utf8")) as {
	providers: ProviderReadings[];
};
const SHARDS: Record<string, ProviderReadings> = Object.fromEntries(
	["openai", "anthropic"].map((id) => [
		id,
		parseProviderReadings(fixture.providers.find((p) => p.provider === id)!, id),
	]),
);
const T0 = Date.parse("2026-12-05T12:00:00.000Z");
const MINUTE = 60_000;

function makeMeta(version: string, generatedAt: string): Meta {
	return parseMeta({
		contract_version: 2,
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

/** `meta`'s generation as providers.dev or the gateway serves it, with ETags; a shard not in `holds` is a 404. */
function served(meta: Meta, path: string, init: RequestInit, holds = ["openai", "anthropic"], missing = "not_found") {
	const ifNoneMatch = new Headers(init.headers).get("if-none-match");
	const answer = (body: unknown, etag: string) =>
		ifNoneMatch === etag ? new Response(null, { status: 304, headers: { etag } }) : json(body, 200, { etag });
	if (path === "/meta") return answer(meta, `"m-${meta.dataset_version}"`);
	const provider = decodeURIComponent(path.slice("/readings/".length));
	if (!holds.includes(provider)) return errorJson(404, missing);
	const { contract_version, dataset_version, generated_at } = meta;
	const envelope = { meta: { contract_version, dataset_version, generated_at }, data: SHARDS[provider] };
	return answer(envelope, `"${provider}-${dataset_version}"`);
}

type Answer = (path: string, init: RequestInit) => Response | Promise<Response>;
type Seen = { leg: "patient" | "quick" | "mirror"; path: string; url: string; init: RequestInit; headers: Headers };

const dirs: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A client routed through the fallback, with providers.dev and the gateway answered by `answers`. */
function setup(options: { target?: ReadingsMirror | null; ttlMs?: number } = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-fallback-"));
	dirs.push(agentDir);
	const answers = {
		clock: T0,
		target: options.target === undefined ? mirrorOf("https://gw.example/gw", "sk-gw") : options.target,
		direct: ((path, init) => served(GEN1, path, init)) as Answer,
		mirror: ((path, init) => served(GEN1, path, init, ["openai", "anthropic"], "reading_not_cached")) as Answer,
	};
	const seen: Seen[] = [];
	const events: ReadingsEvent[] = [];
	const warnings: string[] = [];
	const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const headers = new Headers(init.headers);
		if (url.hostname === "providers.dev") {
			const path = url.pathname.slice("/api/v2".length);
			seen.push({ leg: init.redirect === "error" ? "quick" : "patient", path, url: url.href, init, headers });
			return answers.direct(path, init);
		}
		const path = url.pathname.replace(/^.*\/v1\/provimux\/readings\/v2/, "");
		seen.push({ leg: "mirror", path, url: url.href, init, headers });
		return answers.mirror(path, init);
	}) as typeof fetch;
	const client = new ReadingsClient({
		agentDir,
		fetch: fetchImpl,
		now: () => answers.clock,
		offline: () => false,
		onWarning: (message) => warnings.push(message),
		...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
		route: createReadingsFallback({
			mirror: () => answers.target,
			fetch: fetchImpl,
			now: () => answers.clock,
			onEvent: (event) => events.push(event),
		}),
	});
	const legs = () => seen.splice(0).map((request) => `${request.leg} ${request.path}`);
	return { answers, seen, events, warnings, client, agentDir, legs };
}

/** Holds `meta`'s generation on disk, checked at `checkedAt`; `metaEtag` replaces the validator held for `/meta`. */
function seed(agentDir: string, meta: Meta, checkedAt: string, metaEtag?: string | null): void {
	const { contract_version, dataset_version, generated_at } = meta;
	const snapshot = { contract_version, dataset_version, generated_at };
	writeDiskCacheAtomic(readingsCachePath(agentDir), {
		format: READINGS_CACHE_FORMAT,
		checked_at: checkedAt,
		snapshot,
		meta: { etag: metaEtag === undefined ? `"m-${dataset_version}"` : metaEtag, body: meta },
		providers: { openai: { etag: `"openai-${dataset_version}"`, body: { meta: snapshot, data: SHARDS.openai! } } },
	});
}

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

describe("which source a round runs on", () => {
	it("healthy providers.dev: quick direct only, and nothing is said", async () => {
		const t = setup();
		const catalog = await t.client.ensureProviders(["openai"]);
		expect(catalog.snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["quick /meta", "quick /readings/openai"]);
		expect(t.events).toEqual([]);
		expect(t.warnings).toEqual([]);
	});

	it("no gateway: providers.dev on the patient 30 s clock, slower than 1.5 s to answer, and no mirror", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup({ target: null });
		t.answers.direct = async (path, init) => {
			await later(2_000);
			return served(GEN1, path, init);
		};
		const pending = t.client.ensureProviders(["openai"]);
		await vi.advanceTimersByTimeAsync(4_000);
		expect((await pending).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["patient /meta", "patient /readings/openai"]);
		expect(t.events).toEqual([]);
	});

	it("an unreachable providers.dev: the round runs again, whole, on the gateway; then the gateway alone for 15 min", async () => {
		const t = setup({ ttlMs: MINUTE });
		t.answers.direct = () => refuse();
		const catalog = await t.client.ensureProviders(["openai", "anthropic"]);
		expect(catalog.snapshot?.dataset_version).toBe("gen-1");
		expect(catalog.hasProvider("anthropic")).toBe(true);
		expect(t.legs()).toEqual([
			"quick /meta",
			"mirror /meta",
			"mirror /readings/anthropic",
			"mirror /readings/openai",
		]);
		expect(t.events).toEqual([{ kind: "committed", baseUrl: "https://gw.example/gw/" }]);
		expect(t.warnings).toEqual([]);

		// For 15 min a plain round asks only the gateway; a forced one tries providers.dev first, and cools it down again.
		t.answers.clock += 2 * MINUTE;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["mirror /meta"]);
		await t.client.ensureProviders(["openai"], { force: true });
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta", "mirror /readings/openai"]);
		t.answers.clock += 14 * MINUTE;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["mirror /meta"]);
		t.answers.clock += MINUTE;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
	});

	it("direct cooling down and the gateway left alone: the held catalog, with no request", async () => {
		const t = setup();
		t.answers.direct = () => refuse();
		t.answers.mirror = () => errorJson(503, "readings_unavailable");
		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: fetch failed"]);

		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.legs()).toEqual([]);
		expect(t.warnings).toHaveLength(1);

		// `force` bypasses both: providers.dev first, then the gateway.
		await t.client.ensureProviders(["openai"], { force: true });
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
	});
});

describe("Direct Failure Classification: six failures move the round to the gateway", () => {
	const redirected = (path: string, init: RequestInit) => {
		const response = served(GEN1, path, init);
		Object.defineProperty(response, "redirected", { value: true });
		return response;
	};
	it.each<[string, Answer]>([
		["a rejected fetch (network, DNS, TLS, proxy, redirect: error)", () => refuse()],
		["res.redirected", redirected],
		["HTTP 404 on /meta", () => errorJson(404)],
		["HTTP 503", () => errorJson(503)],
		["HTTP 500", () => errorJson(500)],
		["HTTP 403 from a proxy", () => new Response("<html>blocked</html>", { status: 403 })],
		["HTTP 302 answered as a status", () => new Response(null, { status: 302, headers: { location: "https://x" } })],
		["a 304 nobody asked for", () => new Response(null, { status: 304 })],
		["HTML on a 200", () => new Response("<html>captive portal</html>", { status: 200 })],
		[
			"a shard's JSON that does not parse",
			(path, init) => (path === "/meta" ? served(GEN1, path, init) : new Response("{not json", { status: 200 })),
		],
	])("%s", async (_name, answer) => {
		const t = setup();
		t.answers.direct = answer;
		const catalog = await t.client.ensureProviders(["openai"]);
		expect(catalog.snapshot?.dataset_version).toBe("gen-1");
		expect(t.seen.filter((request) => request.leg === "mirror").map((request) => request.path)).toEqual([
			"/meta",
			"/readings/openai",
		]);
		expect(t.events).toEqual([{ kind: "committed", baseUrl: "https://gw.example/gw/" }]);
	});

	const tooLarge = () =>
		new Response("{}", { status: 200, headers: { "content-length": String(16 * 1024 * 1024 + 1) } });
	it.each<[string, Answer, string]>([
		["HTTP 400", () => errorJson(400), "HTTP 400"],
		["HTTP 410", () => errorJson(410), "HTTP 410"],
		[
			"a shard 404 after /meta answered",
			(path, init) => (path === "/meta" ? served(GEN1, path, init) : errorJson(404)),
			"HTTP 404",
		],
		["a response over 16 MiB", tooLarge, "Response too large"],
		["valid JSON that is no v2 meta", () => json({ hello: "world" }), "Invalid"],
		[
			"a generation from the future",
			() => json(makeMeta("gen-f", "2026-12-07T00:00:00.000Z")),
			"future generated_at",
		],
	])("fails closed on %s: no gateway request, the held catalog, today's warning", async (_name, answer, cause) => {
		const t = setup();
		t.answers.direct = answer;
		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.seen.some((request) => request.leg === "mirror")).toBe(false);
		expect(t.warnings).toHaveLength(1);
		expect(t.warnings[0]).toContain(`providers.dev refresh failed: ${cause}`);
		expect(t.events).toEqual([]);
	});

	it.each([
		["older", makeMeta("gen-0", "2026-12-04T00:00:00.000Z")],
		["conflicting", makeMeta("gen-x", "2026-12-05T06:00:00.000Z")],
	])("fails closed on an %s generation than the one held", async (_name, meta) => {
		const t = setup();
		seed(t.agentDir, GEN2, "2026-12-03T00:00:00.000Z");
		t.answers.direct = (path, init) => served(meta, path, init);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-2");
		expect(t.legs()).toEqual(["quick /meta"]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: stale or conflicting generation"]);
	});

	it("a caller's abort is no failure of providers.dev: no gateway round, no cooldown, no warning", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = (_path, init) => hang(init);
		const caller = new AbortController();
		const pending = t.client.ensureProviders(["openai"], { signal: caller.signal });
		await vi.advanceTimersByTimeAsync(500);
		caller.abort();
		expect((await pending).snapshot).toBeNull();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(t.legs()).toEqual(["quick /meta"]);
		expect(t.warnings).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);

		// Not cooling down: the next round asks providers.dev again.
		t.answers.direct = (path, init) => served(GEN1, path, init);
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["quick /meta", "quick /readings/openai"]);
	});

	it("a caller's abort leaves a peer on the same requests, which providers.dev answers", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = async (path, init) => {
			await later(1_000);
			return served(GEN1, path, init);
		};
		const caller = new AbortController();
		const aborted = t.client.ensureProviders(["openai"], { signal: caller.signal });
		const peer = t.client.ensureProviders(["openai"]);
		await vi.advanceTimersByTimeAsync(500);
		caller.abort();
		await vi.advanceTimersByTimeAsync(3_000);
		expect((await aborted).snapshot).toBeNull();
		expect((await peer).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["quick /meta", "quick /readings/openai"]);
		expect(t.events).toEqual([]);
	});
});

describe("a 304 nobody asked for: the held /meta ETag is null or empty, so no If-None-Match went out", () => {
	const unasked = () => new Response(null, { status: 304 });
	const CHECKED = "2026-12-03T00:00:00.000Z";
	const checkedAt = (agentDir: string) =>
		(JSON.parse(readFileSync(readingsCachePath(agentDir), "utf8")) as { checked_at: string }).checked_at;

	it.each([null, ""])("held ETag %j, from providers.dev: the round moves to the gateway", async (etag) => {
		const t = setup();
		seed(t.agentDir, GEN1, CHECKED, etag);
		t.answers.direct = unasked;
		await t.client.ensureProviders(["openai"]);
		expect(t.seen.map((request) => request.headers.has("if-none-match"))).toEqual([false, false]);
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
		expect(t.events).toEqual([{ kind: "committed", baseUrl: "https://gw.example/gw/" }]);
	});

	it.each([null, ""])("held ETag %j, from the gateway: a transient failure, left alone 30 s", async (etag) => {
		const t = setup();
		seed(t.agentDir, GEN1, CHECKED, etag);
		t.answers.direct = () => refuse();
		t.answers.mirror = unasked;
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
		expect(t.events).toEqual([]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: fetch failed"]);
		expect(checkedAt(t.agentDir)).toBe(CHECKED);

		t.answers.clock += 29_999;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual([]);
		t.answers.clock += 1;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["mirror /meta"]);
	});

	it.each([null, ""])("held ETag %j, with no gateway: the round fails, nothing is revalidated", async (etag) => {
		const t = setup({ target: null });
		seed(t.agentDir, GEN1, CHECKED, etag);
		t.answers.direct = unasked;
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["patient /meta"]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: 304 without If-None-Match"]);
		expect(checkedAt(t.agentDir)).toBe(CHECKED);
	});
});

describe("the clocks: 1.5 s to headers then 15 s of body direct, 3 s to headers and 5 s in all on the gateway", () => {
	it("no headers from providers.dev within 1.5 s moves the round to the gateway, and every timer ends", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = (_path, init) => hang(init);
		const pending = t.client.ensureProviders(["openai"]);
		await vi.advanceTimersByTimeAsync(1_499);
		expect(t.legs()).toEqual(["quick /meta"]);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["mirror /meta", "mirror /readings/openai"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("a body still streaming past 1.5 s is not cut off", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = async (path, init) => {
			await later(1_400);
			const text = await served(GEN1, path, init).text();
			let sent = 0;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					await later(1_000);
					const piece = text.slice(sent, sent + Math.ceil(text.length / 3));
					sent += piece.length;
					if (piece) controller.enqueue(new TextEncoder().encode(piece));
					else controller.close();
				},
			});
			return new Response(body, { status: 200, headers: { etag: `"${path}"` } });
		};
		const pending = t.client.ensureProviders(["openai"]);
		await vi.advanceTimersByTimeAsync(20_000);
		expect((await pending).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["quick /meta", "quick /readings/openai"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("a body stalled for 15 s after its headers moves the round to the gateway", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 });
		const pending = t.client.ensureProviders(["openai"]);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(t.legs()).toEqual(["quick /meta"]);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["mirror /meta", "mirror /readings/openai"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("no headers from the gateway within 3 s ends the round with the direct failure", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = () => refuse();
		t.answers.mirror = (_path, init) => hang(init);
		let settled = false;
		const pending = t.client.ensureProviders(["openai"]).finally(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(2_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).snapshot).toBeNull();
		expect(t.warnings).toEqual(["providers.dev refresh failed: fetch failed"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("the gateway's body ends at 5 s in all, however late its headers came", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = () => refuse();
		t.answers.mirror = async () => {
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
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("Suppression: how long a failing gateway is left alone", () => {
	it("a gateway without the mirror (/meta 404): never again, direct cooldown cleared, no same-round retry", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const t = setup();
		t.answers.direct = () => refuse();
		t.answers.mirror = () => errorJson(404, "not_found");
		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: fetch failed"]);

		// The next round runs on the patient 30 s clock: an answer after 2 s is still taken.
		t.answers.direct = async (path, init) => {
			await later(2_000);
			return served(GEN1, path, init);
		};
		const pending = t.client.ensureProviders(["openai"]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect((await pending).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs()).toEqual(["patient /meta", "patient /readings/openai"]);

		t.answers.clock += 7 * 24 * 60 * MINUTE;
		t.answers.direct = () => refuse();
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["patient /meta"]);
		expect(t.events).toEqual([]);
	});

	it.each<[string, Answer, number]>([
		["503 readings_disabled", () => errorJson(503, "readings_disabled"), 15 * MINUTE],
		["503 readings_unavailable", () => errorJson(503, "readings_unavailable"), 30_000],
		["503 with no error code", () => errorJson(503), 30_000],
		["401", () => errorJson(401, "unauthorized"), 30_000],
		["a refused connection", () => refuse(), 30_000],
		[
			"a redirect",
			(path, init) => Object.defineProperty(served(GEN1, path, init), "redirected", { value: true }),
			30_000,
		],
		["JSON that does not parse", () => new Response("{nope", { status: 200 }), 30_000],
		["a v2 schema failure", () => json({ hello: "world" }), 30_000],
		["a generation from the future", () => json(makeMeta("gen-f", "2026-12-07T00:00:00.000Z")), 30_000],
		[
			"a shard 404 other than reading_not_cached",
			(path, init) => (path === "/meta" ? served(GEN1, path, init) : errorJson(404, "not_found")),
			30_000,
		],
	])("%s", async (_name, answer, suppressedMs) => {
		const t = setup();
		t.answers.direct = () => refuse();
		t.answers.mirror = answer;
		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.events).toEqual([]);
		t.legs();

		// While direct cools down, the gateway is asked again only once its suppression ends.
		t.answers.clock += suppressedMs - 1;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual([]);
		t.answers.clock += 1;
		t.answers.mirror = (path, init) => served(GEN1, path, init);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		expect(t.legs().filter((leg) => leg.startsWith("mirror"))).toEqual(["mirror /meta", "mirror /readings/openai"]);
		expect(t.events).toEqual([{ kind: "committed", baseUrl: "https://gw.example/gw/" }]);
	});

	it.each([
		["older", makeMeta("gen-0", "2026-12-04T00:00:00.000Z")],
		["conflicting", makeMeta("gen-x", "2026-12-05T06:00:00.000Z")],
	])("an %s gateway copy: local readings kept, left alone 15 min, one warning per window", async (_name, meta) => {
		const t = setup();
		seed(t.agentDir, GEN2, "2026-12-03T00:00:00.000Z");
		t.answers.direct = () => refuse();
		t.answers.mirror = (path, init) => served(meta, path, init);
		const stale = { kind: "stale_suppressed", baseUrl: "https://gw.example/gw/" };
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-2");
		expect(t.events).toEqual([stale]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: fetch failed"]);

		// Forced inside the window: asked again, still kept local, and no second warning.
		t.answers.clock += 5 * MINUTE;
		expect((await t.client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-2");
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta", "quick /meta", "mirror /meta"]);
		expect(t.events).toEqual([stale]);

		// Plain rounds inside the window ask nobody; after it, the warning may come again.
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual([]);
		t.answers.clock += 15 * MINUTE;
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta"]);
		expect(t.events).toEqual([stale, stale]);
	});
	it("a gateway round overtaken by a newer direct commit is refused at commit: stale, never a false notice", async () => {
		const t = setup({ ttlMs: MINUTE });
		t.answers.direct = () => refuse();
		await t.client.ensureProviders(["openai"]);
		expect(t.events).toEqual([{ kind: "committed", baseUrl: "https://gw.example/gw/" }]);

		// While direct cools down, a gateway round waits on a shard of the generation it read.
		t.answers.clock += 2 * MINUTE;
		let release!: () => void;
		const shardGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		t.answers.mirror = async (path, init) => {
			if (path !== "/meta") await shardGate;
			return served(GEN1, path, init);
		};
		const overtaken = t.client.ensureProviders(["openai", "anthropic"]);
		await vi.waitFor(() => expect(t.seen.at(-1)?.path).toBe("/readings/anthropic"));

		// A forced round reaches providers.dev, which now holds a newer generation, and commits it first.
		t.answers.direct = (path, init) => served(GEN2, path, init);
		expect((await t.client.ensureProviders(["openai"], { force: true })).snapshot?.dataset_version).toBe("gen-2");
		release();
		expect((await overtaken).snapshot?.dataset_version).toBe("gen-2");
		expect(t.events).toEqual([
			{ kind: "committed", baseUrl: "https://gw.example/gw/" },
			{ kind: "stale_suppressed", baseUrl: "https://gw.example/gw/" },
		]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: stale or conflicting generation"]);
	});
});

describe("one record per gateway URL and key", () => {
	it.each([
		["a rotated key on the same URL", "https://gw.example/gw", "sk-new"],
		["another URL", "https://gw2.example", "sk-gw"],
	])("%s gets a fresh record: probed again, and the old key never sent again", async (_name, url, key) => {
		const t = setup();
		t.answers.direct = () => refuse();
		t.answers.mirror = () => errorJson(404, "not_found");
		await t.client.ensureProviders(["openai"]);
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta", "patient /meta"]);

		t.answers.target = mirrorOf(url, key);
		t.answers.mirror = (path, init) => served(GEN1, path, init);
		expect((await t.client.ensureProviders(["openai"])).snapshot?.dataset_version).toBe("gen-1");
		const mirrored = t.seen.filter((request) => request.leg === "mirror");
		expect(mirrored.map((request) => request.url)).toEqual([
			`${mirrorOf(url, key)!.baseUrl}v1/provimux/readings/v2/meta`,
			`${mirrorOf(url, key)!.baseUrl}v1/provimux/readings/v2/readings/openai`,
		]);
		expect(mirrored.map((request) => request.headers.get("authorization"))).toEqual([
			`Bearer ${key}`,
			`Bearer ${key}`,
		]);
	});
});

describe("a shard the gateway holds none of", () => {
	it("is left out, not asked again until /meta answers 200, force, a direct success, or another target", async () => {
		const t = setup({ ttlMs: MINUTE });
		t.answers.direct = () => refuse();
		t.answers.mirror = (path, init) => served(GEN1, path, init, ["openai"], "reading_not_cached");
		const first = await t.client.ensureProviders(["openai", "anthropic"]);
		expect(first.hasProvider("openai")).toBe(true);
		expect(first.hasProvider("anthropic")).toBe(false);
		expect(t.legs()).toEqual([
			"quick /meta",
			"mirror /meta",
			"mirror /readings/anthropic",
			"mirror /readings/openai",
		]);
		expect(t.events).toHaveLength(1);

		// Fresh cache, anthropic missing, direct cooling down: the gateway's absent answer needs no request, or notice.
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.legs()).toEqual([]);
		expect(t.events).toHaveLength(1);

		// The gateway's /meta answers 200 in a full round: anthropic is asked again.
		t.answers.clock += 2 * MINUTE;
		t.answers.mirror = (path, init) => served(GEN2, path, init, ["openai"], "reading_not_cached");
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.legs()).toEqual(["mirror /meta", "mirror /readings/anthropic", "mirror /readings/openai"]);

		// Force asks again.
		await t.client.ensureProviders(["anthropic"], { force: true });
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta", "mirror /readings/anthropic"]);

		// A direct success clears it: the next gateway fill asks for anthropic.
		t.answers.clock += 16 * MINUTE;
		t.answers.direct = (path, init) => served(GEN2, path, init, ["openai"]);
		await t.client.ensureProviders(["openai"]);
		expect(t.legs()).toEqual(["quick /meta"]);
		t.answers.direct = () => refuse();
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.legs()).toEqual(["quick /readings/anthropic", "mirror /readings/anthropic"]);

		// Another target starts with nothing known absent.
		t.answers.target = mirrorOf("https://gw.example/gw", "sk-rotated");
		t.answers.clock += 16 * MINUTE;
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.legs()).toEqual(["quick /meta", "mirror /meta", "mirror /readings/anthropic"]);
	});

	it("an answer already on its way when the set was cleared is not remembered", async () => {
		const t = setup();
		t.answers.direct = () => refuse();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		t.answers.mirror = async (path, init) => {
			if (path === "/readings/anthropic") await gate;
			return served(GEN1, path, init, ["openai"], "reading_not_cached");
		};
		const waiting = t.client.ensureProviders(["openai", "anthropic"]);
		await vi.waitFor(() => expect(t.seen.map((request) => request.path)).toContain("/readings/anthropic"));

		// A forced round reaches providers.dev: the force and its success both clear the set.
		t.answers.direct = (path, init) => served(GEN1, path, init);
		await t.client.ensureProviders(["openai"], { force: true });
		release();
		expect((await waiting).hasProvider("anthropic")).toBe(false);
		t.legs();

		// Direct is still cooling down from the first round: the gateway is asked, not answered for from memory.
		await t.client.ensureProviders(["openai", "anthropic"]);
		expect(t.legs()).toEqual(["mirror /readings/anthropic"]);
	});

	it("a fill the gateway supplies no shard of commits nothing, so no notice says it is in use", async () => {
		const t = setup();
		seed(t.agentDir, GEN1, "2026-12-05T11:00:00.000Z");
		t.answers.direct = () => refuse();
		t.answers.mirror = (path, init) => served(GEN1, path, init, ["openai"], "reading_not_cached");
		const catalog = await t.client.ensureProviders(["openai", "anthropic"]);
		expect(catalog.hasProvider("anthropic")).toBe(false);
		expect(t.legs()).toEqual(["quick /readings/anthropic", "mirror /readings/anthropic"]);
		expect(t.events).toEqual([]);
		expect(t.warnings).toEqual([]);
	});
});

describe("what a mirror request carries", () => {
	it("the gateway key, only to the gateway's origin, and both legs refuse redirects", async () => {
		const t = setup();
		t.answers.direct = (path, init) => (path === "/meta" ? served(GEN1, path, init) : refuse());
		await t.client.ensureProviders(["openai"]);
		const direct = t.seen.filter((request) => request.leg !== "mirror");
		const mirrored = t.seen.filter((request) => request.leg === "mirror");
		expect(direct.map((request) => request.headers.get("authorization"))).toEqual([null, null]);
		expect(direct.every((request) => !request.url.includes("sk-gw"))).toBe(true);
		expect(mirrored.map((request) => request.headers.get("authorization"))).toEqual(["Bearer sk-gw", "Bearer sk-gw"]);
		expect(t.seen.map((request) => request.init.redirect)).toEqual(["error", "error", "error", "error"]);
		expect(mirrored.map((request) => request.url)).toEqual([
			"https://gw.example/gw/v1/provimux/readings/v2/meta",
			"https://gw.example/gw/v1/provimux/readings/v2/readings/openai",
		]);
	});

	it.each([
		["an empty key", mirrorOf("http://127.0.0.1:8317", "")],
		["a whitespace key", { baseUrl: "http://127.0.0.1:8317/", origin: "http://127.0.0.1:8317", apiKey: " \t " }],
	])("%s sends no Authorization", async (_name, target) => {
		const t = setup({ target });
		t.answers.direct = () => refuse();
		await t.client.ensureProviders(["openai"]);
		const mirrored = t.seen.filter((request) => request.leg === "mirror");
		expect(mirrored.map((request) => request.url)).toEqual([
			"http://127.0.0.1:8317/v1/provimux/readings/v2/meta",
			"http://127.0.0.1:8317/v1/provimux/readings/v2/readings/openai",
		]);
		expect(mirrored.map((request) => request.headers.has("authorization"))).toEqual([false, false]);
	});

	it("a mirror whose URL leaves its origin is never asked, and its key never sent", async () => {
		const t = setup({ target: { baseUrl: "https://gw.example/gw/", origin: "https://other.example", apiKey: "sk" } });
		t.answers.direct = () => refuse();
		expect((await t.client.ensureProviders(["openai"])).snapshot).toBeNull();
		expect(t.legs()).toEqual(["quick /meta"]);
		expect(t.warnings).toEqual(["providers.dev refresh failed: fetch failed"]);
	});
});

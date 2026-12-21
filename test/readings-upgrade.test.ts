import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_MESSAGES_API, type ClaudeMessagesMode, OPENAI_RESPONSES_API } from "../extensions/config.ts";
import { loadMappedModels } from "../extensions/model-map.ts";
import { createGatewayReadingsClient, mirrorOf } from "../extensions/readings/fallback.ts";
import { type ReadingsClient, readingsCachePath, writeDiskCacheAtomic } from "../extensions/readings/index.ts";
import { processStart, resetStartRecords } from "../extensions/start.ts";
import { exampleDataset, gatewayReadingsAnswer, readingOf } from "./providers-dev-fixture.ts";
import { type ModelSpec, provimuxList } from "./provimux-fixture.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FLOOR = "2026-12-20T15:50:31.155Z";
const BEFORE = "2026-12-20T15:50:31.154999Z";
const PROVIDERS = ["anthropic", "claude-subscription", "deepseek", "google", "openai"];
const NATIVE = [ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API];
const CLAUDE = { provider: "claude", kind: "apikey", expected: "anthropic/claude-opus-5-5" } as const;
const GPT = { provider: "codex", kind: "apikey", expected: "openai/gpt-6.1-sol" } as const;
const ROUTES: ModelSpec[] = [
	{ id: "c", accounts: [CLAUDE] },
	{ id: "g", accounts: [GPT] },
];
const CONDITIONAL = "/meta (If-None-Match)";
const UPGRADE = [CONDITIONAL, ...PROVIDERS.map((provider) => `/readings/${provider}`)];

function generation(generated_at: string, version: string, facts: boolean) {
	const data = exampleDataset();
	data.meta = { ...data.meta, generated_at, dataset_version: version };
	if (!facts) {
		for (const provider of PROVIDERS) {
			for (const row of data.providers.get(provider)!.readings) delete row.request;
		}
	}
	return data;
}

const old = generation(BEFORE, "zzz-old", false);
const capable = generation(FLOOR, "aaa-capable", true);
const dirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	resetStartRecords();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gate() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { wait, release };
}

function setup() {
	const agentDir = mkdtempSync(join(tmpdir(), "ppmx-upgrade-"));
	dirs.push(agentDir);
	const path = readingsCachePath(agentDir);
	const retry = `${path}.retry`;
	const seen: string[] = [];
	const stray: string[] = [];
	const host = {
		url: "https://gateway.invalid/proxy",
		key: "sk-private",
		now: Date.parse("2026-12-22T00:00:00Z"),
		data: capable,
		routes: ROUTES,
		decisions: false,
		offline: false,
		online: true,
		meta: undefined as (() => Promise<Response> | Response) | undefined,
	};
	const mirror = () => (host.online ? mirrorOf(host.url, host.key) : null);
	const client = () =>
		createGatewayReadingsClient({ agentDir, mirror, now: () => host.now, offline: () => host.offline });
	const seed = (data = old, age = MINUTE, providers = PROVIDERS) => {
		const { contract_version, dataset_version, generated_at } = data.meta;
		const snapshot = { contract_version, dataset_version, generated_at };
		const etag = (path: string) =>
			gatewayReadingsAnswer(data, `${host.url}/v1/provimux/readings/v3/${path}`)!.headers.get("etag");
		writeDiskCacheAtomic(path, {
			format: 2,
			checked_at: new Date(host.now - age).toISOString(),
			snapshot,
			meta: { body: data.meta, etag: etag("meta") },
			providers: Object.fromEntries(
				providers.map((id) => [
					id,
					{
						etag: etag(`readings/${id}`),
						body: { meta: snapshot, data: data.providers.get(id)! },
					},
				]),
			),
		});
	};
	// Pause a single response after the gateway has chosen its generation.
	const pauses = new Map<string, () => Promise<void>>();
	const pauseNext = (path: string) => {
		const started = gate();
		const paused = gate();
		pauses.set(path, () => {
			pauses.delete(path);
			started.release();
			return paused.wait;
		});
		return { started: started.wait, release: paused.release };
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(String(input));
		if (url.origin !== new URL(host.url).origin) {
			stray.push(url.origin);
			throw new Error("outside gateway");
		}
		if (url.searchParams.has("client_version")) {
			return Response.json({
				models: host.routes.map(({ id }) => ({ slug: id, supports_decisions: host.decisions })),
			});
		}
		if (url.pathname.endsWith("/v1/models")) return Response.json(provimuxList(host.routes));
		const response = gatewayReadingsAnswer(host.data, url.href, init, seen);
		if (!response) {
			stray.push(url.pathname);
			throw new Error("unexpected path");
		}
		const path = url.pathname.split("/v3")[1]!;
		const answer = host.meta && path === "/meta" ? host.meta() : response;
		const pause = pauses.get(path);
		if (pause) await pause();
		return answer;
	});
	const map = async (
		readingsClient: ReadingsClient = client(),
		claudeMode: ClaudeMessagesMode = "on",
		force = false,
		shouldCommit?: () => boolean,
	) => {
		const loaded = await loadMappedModels(host.url, host.key, false, agentDir, undefined, claudeMode, {
			readingsClient,
			forceReadings: force,
			shouldCommit,
		});
		return loaded.models.map((model) => model.api);
	};
	const paths = () => {
		expect(stray).toEqual([]);
		return seen.splice(0);
	};
	return { agentDir, host, path, retry, client, seed, map, paths, pauseNext };
}

describe("conditional gateway check for typed request facts", () => {
	it.each([MINUTE, 60 * MINUTE])("upgrades fresh readings aged %i ms before the first registration", async (age) => {
		const t = setup();
		t.seed(old, age);
		const legacy = join(dirname(t.path), "providers-dev-readings.json");
		writeFileSync(legacy, "unchanged");
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
		expect(readFileSync(legacy, "utf8")).toBe("unchanged");
		expect(existsSync(t.retry)).toBe(false);
		t.host.data = old;
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual([]);
	});

	it("coalesces overlapping checks and recognizes subscription Messages alone", async () => {
		const t = setup();
		t.seed();
		t.host.routes = [
			{ id: "sub", accounts: [{ ...CLAUDE, kind: "oauth", expected: "claude-subscription/claude-opus-5-5" }] },
		];
		const client = t.client();
		const results = await Promise.all(Array.from({ length: 8 }, () => t.map(client)));
		expect(results).toEqual(Array(8).fill([ANTHROPIC_MESSAGES_API]));
		expect(t.paths()).toEqual(UPGRADE);
	});

	it.each([
		"cold",
		"304",
		"200",
		"newer old",
	])("bounds an old successful %s answer across restarts", async (answer) => {
		const t = setup();
		if (answer !== "cold") t.seed();
		t.host.data = answer === "newer old" ? generation("2026-12-20T15:50:31.1549999Z", "intermediate", false) : old;
		if (answer === "200") t.host.meta = () => Response.json(old.meta, { headers: { etag: '"changed"' } });
		const client = t.client();
		expect(await t.map(client)).toEqual([undefined, undefined]);
		expect(t.paths()).toEqual(
			answer === "cold"
				? ["/meta", "/readings/anthropic", "/readings/openai"]
				: answer === "newer old"
					? UPGRADE
					: [CONDITIONAL],
		);
		const record = readFileSync(t.retry, "utf8");
		expect(record).not.toMatch(/gateway|private|anthropic|openai|claude|gpt|zzz-old/);
		expect(statSync(t.retry).mode & 0o777).toBe(0o600);
		t.host.data = capable;
		t.host.meta = undefined;
		await t.map(client);
		t.host.now += 15 * MINUTE - 1;
		await t.map();
		expect(t.paths()).toEqual([]);
		expect(readFileSync(t.retry, "utf8")).toBe(record);
		t.host.now++;
		expect(await t.map()).toEqual(NATIVE);
		expect(existsSync(t.retry)).toBe(false);
		expect(t.paths()).toEqual(answer === "cold" ? [CONDITIONAL, "/readings/anthropic", "/readings/openai"] : UPGRADE);
	});

	it.each([
		["Google", { provider: "gemini", expected: "google/gemini-4-neon" }],
		["DeepSeek", { provider: "deepseek", expected: "deepseek/deepseek-flash" }],
		["OAuth Codex", { ...GPT, kind: "oauth" }],
		["Decisions", GPT],
		["Claude off", CLAUDE],
		["fallback only", { ...GPT, kind: "oauth", priority: 1 }],
	] as const)("skips %s routes", async (label, account) => {
		const t = setup();
		t.seed();
		t.host.routes = [{ id: "model", accounts: label === "fallback only" ? [account, GPT] : [account] }];
		t.host.decisions = label === "Decisions";
		await t.map(t.client(), label === "Claude off" ? "off" : "on");
		expect(t.paths()).toEqual([]);
		expect(existsSync(t.retry)).toBe(false);
	});

	it.each([
		"whole shard",
		"one missing",
		"optional",
		"early proof",
		"listing only",
	])("does not probe for a request gap (%s)", async (kind) => {
		const t = setup();
		const early = kind === "early proof" || kind === "listing only";
		const held = generation(early ? BEFORE : FLOOR, "custom", kind !== "whole shard" && kind !== "listing only");
		const gpt = readingOf(held, GPT.expected)!;
		if (kind === "one missing" || kind === "early proof") delete gpt.request;
		if (kind === "optional") gpt.request = { responses: { source: "models.dev" } };
		if (kind === "listing only")
			held.providers.set("openai", {
				provider: "openai",
				readings: [{ model: gpt.model, name: gpt.name, listing_only: true }],
			});
		t.seed(held);
		if (early) t.host.routes = [ROUTES[1]!];
		const registered = await t.map();
		if (!early && kind !== "whole shard") expect(registered[0]).toBe(ANTHROPIC_MESSAGES_API);
		expect(t.paths()).toEqual([]);
	});

	it("an unheld shard is a normal fill and its absence does not disturb another native route", async () => {
		const t = setup();
		t.seed(capable, MINUTE, ["openai"]);
		t.host.data = structuredClone(capable);
		t.host.data.providers.delete("anthropic");
		expect(await t.map()).toEqual([undefined, OPENAI_RESPONSES_API]);
		expect(t.paths()).toEqual(["/readings/anthropic"]);
		expect(existsSync(t.retry)).toBe(false);
	});

	it("an early block on one demanded shard also rules out probes for the other", async () => {
		const t = setup();
		const held = structuredClone(old);
		readingOf(held, CLAUDE.expected)!.request = { messages: { source: "models.dev" } };
		t.seed(held);
		await t.map();
		expect(t.paths()).toEqual([]);
	});
});

describe("gateway retry deadlines", () => {
	it.each([
		["503", 30_000, () => new Response(null, { status: 503 })],
		[
			"unreachable",
			30_000,
			() => {
				throw new TypeError("disconnected");
			},
		],
		["disabled", 15 * MINUTE, () => Response.json({ error: { code: "readings_disabled" } }, { status: 503 })],
		["no mirror endpoint", 15 * MINUTE, () => new Response(null, { status: 404 })],
		["older", 15 * MINUTE, () => Response.json({ ...old.meta, generated_at: "2026-12-19T00:00:00Z" })],
		["conflicting", 15 * MINUTE, () => Response.json({ ...old.meta, dataset_version: "conflict" })],
	] as const)("keeps offline bytes and retries %s once at the deadline", async (_reason, delay, refusal) => {
		const t = setup();
		t.seed();
		const before = readFileSync(t.path);
		const client = t.client();
		t.host.meta = refusal;
		expect(await t.map(client)).toEqual([undefined, undefined]);
		expect(t.paths()).toEqual([CONDITIONAL]);
		const deadline = readFileSync(t.retry);
		t.host.meta = undefined;
		t.host.now += delay - 1;
		await t.map(client);
		await t.map();
		expect(t.paths()).toEqual([]);
		expect(readFileSync(t.retry)).toEqual(deadline);
		expect(readFileSync(t.path)).toEqual(before);
		t.host.now++;
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
	});

	it.each(["cold", "expired"] as const)("suppresses ordinary %s outages across restarts", async (kind) => {
		const t = setup();
		if (kind === "expired") t.seed(capable, DAY);
		t.host.meta = () => new Response(null, { status: 503 });
		await t.map();
		const meta = kind === "expired" ? CONDITIONAL : "/meta";
		expect(t.paths()).toEqual([meta]);
		t.host.now += 29_999;
		t.host.meta = undefined;
		await t.map();
		expect(t.paths()).toEqual([]);
		t.host.now++;
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual(kind === "expired" ? [meta] : [meta, "/readings/anthropic", "/readings/openai"]);
	});

	it("a due capable generation refuses an older mirror even on a forced round", async () => {
		const t = setup();
		t.seed(capable, DAY);
		const before = readFileSync(t.path);
		t.host.data = old;
		expect(await t.map()).toEqual(NATIVE);
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL]);
		expect(await t.map(t.client(), "on", true)).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL]);
		expect(readFileSync(t.path)).toEqual(before);
	});

	it("force bypasses an old success, retains a longer delay on failure, and can recover immediately", async () => {
		const t = setup();
		t.seed();
		t.host.data = old;
		await t.map();
		expect(t.paths()).toEqual([CONDITIONAL]);
		t.host.meta = () => new Response(null, { status: 503 });
		t.host.now += MINUTE;
		await t.map(t.client(), "on", true);
		expect(t.paths()).toEqual([CONDITIONAL]);
		t.host.meta = undefined;
		t.host.data = capable;
		t.host.now += MINUTE;
		await t.map();
		expect(t.paths()).toEqual([]);
		expect(await t.map(t.client(), "on", true)).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
		expect(existsSync(t.retry)).toBe(false);
	});

	it("a normal fill neither waits for an old success nor extends its deadline", async () => {
		const t = setup();
		t.seed(old, MINUTE, ["openai"]);
		t.host.data = old;
		t.host.routes = [ROUTES[1]!];
		await t.map();
		expect(t.paths()).toEqual([CONDITIONAL]);
		const record = readFileSync(t.retry);
		t.host.routes = ROUTES;
		t.host.now += MINUTE;
		await t.map();
		expect(t.paths()).toEqual(["/readings/anthropic"]);
		expect(readFileSync(t.retry)).toEqual(record);
	});

	it("a failed check also leaves a missing shard alone across restarts", async () => {
		const t = setup();
		t.seed(old, MINUTE, ["openai"]);
		t.host.meta = () => new Response(null, { status: 503 });
		await t.map();
		expect(t.paths()).toEqual([CONDITIONAL]);
		t.host.meta = undefined;
		t.host.now += 29_999;
		await t.map();
		expect(t.paths()).toEqual([]);
		t.host.now++;
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL, "/readings/anthropic", "/readings/openai"]);
	});

	it("uses an in-memory deadline if the retry file is not writable", async () => {
		const t = setup();
		t.seed();
		mkdirSync(t.retry);
		t.host.data = old;
		const client = t.client();
		await t.map(client);
		await t.map(client);
		expect(t.paths()).toEqual([CONDITIONAL]);
		t.host.now += 15 * MINUTE;
		t.host.data = capable;
		expect(await t.map(client)).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
	});

	it("scopes checks to the normalized target, key and generation", async () => {
		const t = setup();
		t.seed();
		t.host.meta = () => new Response(null, { status: 503 });
		await t.map();
		t.host.url += "/v1";
		await t.map();
		expect(t.paths()).toEqual([CONDITIONAL]);
		t.host.key = "rotated";
		await t.map();
		t.host.url = "https://another.invalid";
		await t.map();
		expect(t.paths()).toEqual([CONDITIONAL, CONDITIONAL]);
		t.host.url = "https://gateway.invalid/proxy";
		t.host.key = "sk-private";
		await t.map();
		expect(t.paths()).toEqual([]);
		t.seed(generation("2026-12-19T00:00:00Z", "other", false));
		await t.map();
		expect(t.paths()).toEqual([CONDITIONAL]);
	});

	it("offline, absent mirror and already-aborted callers make no attempt", async () => {
		const t = setup();
		t.seed();
		const before = readFileSync(t.path);
		t.host.offline = true;
		await t.map();
		t.host.offline = false;
		t.host.online = false;
		await t.map();
		t.host.online = true;
		await t.client().ensureProviders(["openai"], { signal: AbortSignal.abort(), revalidate: () => true });
		expect(t.paths()).toEqual([]);
		expect(existsSync(t.retry)).toBe(false);
		expect(readFileSync(t.path)).toEqual(before);
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
	});

	it.each([
		"aborted",
		"superseded",
		"changed target",
	] as const)("an %s meta check cannot leave a cooldown", async (reason) => {
		const t = setup();
		t.seed();
		const controller = new AbortController();
		let current = true;
		t.host.meta = () => {
			if (reason === "aborted") controller.abort();
			if (reason === "superseded") current = false;
			if (reason === "changed target") t.host.key = "changed";
			return new Response(null, { status: 503 });
		};
		await t.client().ensureProviders(["openai"], {
			revalidate: () => true,
			signal: controller.signal,
			shouldCommit: () => current,
		});
		expect(t.paths()).toEqual([CONDITIONAL]);
		expect(existsSync(t.retry)).toBe(false);
		t.host.meta = undefined;
		t.host.key = "sk-private";
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
	});
});

describe("a generation change must preserve coherent offline coverage", () => {
	it("a listed held shard temporarily absent rejects the upgrade until the mirror recovers", async () => {
		const t = setup();
		t.seed();
		const before = readFileSync(t.path);
		t.host.data = structuredClone(capable);
		t.host.data.providers.delete("anthropic");
		const client = t.client();
		expect(await t.map(client)).toEqual([undefined, undefined]);
		expect(client.getCatalog().latest).toBe(false);
		expect(client.getCatalog().snapshot?.dataset_version).toBe(old.meta.dataset_version);
		expect(t.paths()).toEqual(UPGRADE);
		expect(readFileSync(t.path)).toEqual(before);
		expect(t.client().loadOffline().lookup(CLAUDE.expected)).toBeDefined();
		t.host.data = capable;
		t.host.now += 15 * MINUTE - 1;
		await t.map();
		expect(t.paths()).toEqual([]);
		t.host.now++;
		expect(await t.map(client)).toEqual(NATIVE);
		expect(t.paths()).toEqual(UPGRADE);
	});

	it.each(["removed", "never held"])("accepts a newer generation when the absent provider was %s", async (kind) => {
		const t = setup();
		t.seed(old, MINUTE, kind === "removed" ? PROVIDERS : ["openai"]);
		t.host.data = structuredClone(capable);
		t.host.data.providers.delete("anthropic");
		if (kind === "removed") {
			const directory = t.host.data.meta.directory;
			directory.providers = directory.providers.filter((provider) => provider !== "anthropic");
			directory.pi_routes = [];
		}
		expect(await t.map()).toEqual([undefined, OPENAI_RESPONSES_API]);
		expect(t.paths()).toEqual(
			kind === "removed"
				? UPGRADE.filter((path) => path !== "/readings/anthropic")
				: [CONDITIONAL, "/readings/anthropic", "/readings/openai"],
		);
		const offline = t.client().loadOffline();
		expect(offline.snapshot?.dataset_version).toBe(capable.meta.dataset_version);
		expect(offline.hasProvider("anthropic")).toBe(false);
	});
});

function setupScopes() {
	const t = setup();
	vi.spyOn(Date, "now").mockImplementation(() => t.host.now);
	const scope = (instanceScope: string) => {
		const state = processStart(t.agentDir, () => {}, { instanceScope });
		state.readingsMirror = mirrorOf(t.host.url, t.host.key);
		return state.readingsClient;
	};
	return { ...t, scope };
}

describe("startup scopes sharing a readings cache", () => {
	it("a fill completes an in-memory upgrade before checking coverage against older disk data", async () => {
		const t = setupScopes();
		t.seed(old, MINUTE, ["openai"]);
		const before = readFileSync(t.path);
		const client = t.scope("a");
		t.host.routes = [ROUTES[1]!];
		expect(await t.map(client, "on", false, () => false)).toEqual([OPENAI_RESPONSES_API]);
		expect(t.paths()).toEqual([CONDITIONAL, "/readings/openai"]);
		expect(client.getCatalog().snapshot?.dataset_version).toBe(capable.meta.dataset_version);
		expect(readFileSync(t.path)).toEqual(before);

		t.host.routes = ROUTES;
		expect(await t.map(client)).toEqual(NATIVE);
		expect(t.paths()).toEqual(["/readings/anthropic"]);
		const offline = t.scope("restart").loadOffline();
		expect(offline.snapshot?.dataset_version).toBe(capable.meta.dataset_version);
		expect(offline.lookup(CLAUDE.expected)).toBeDefined();
		expect(offline.lookup(GPT.expected)).toBeDefined();
		expect(existsSync(t.retry)).toBe(false);
	});

	it.each([
		"404",
		"not requested",
	])("keeps a concurrent old fill when the upgrade lacks Anthropic (%s)", async (kind) => {
		const t = setupScopes();
		t.seed(old, MINUTE, ["openai"]);
		const a = t.scope("a");
		expect(a.loadOffline().hasProvider("anthropic")).toBe(false);
		t.host.data = old;
		await t.scope("b").ensureProviders(["anthropic"]);
		expect(t.paths()).toEqual(["/readings/anthropic"]);
		const filled = readFileSync(t.path);
		t.host.data = structuredClone(capable);
		t.host.data.providers.delete("anthropic");
		if (kind === "not requested") t.host.routes = [ROUTES[1]!];
		await t.map(a);
		expect(t.paths()).toEqual([CONDITIONAL, ...(kind === "404" ? ["/readings/anthropic"] : []), "/readings/openai"]);
		expect(a.getCatalog().snapshot?.dataset_version).toBe(old.meta.dataset_version);
		expect(a.getCatalog().latest).toBe(false);
		expect(readFileSync(t.path)).toEqual(filled);
		expect(t.scope("offline").loadOffline().lookup(CLAUDE.expected)).toBeDefined();
		t.host.data = capable;
		t.host.routes = ROUTES;
		t.host.now += 15 * MINUTE - 1;
		await t.map(t.scope("restart"));
		expect(t.paths()).toEqual([]);
		t.host.now++;
		expect(await t.map(t.scope("retry"))).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL, "/readings/anthropic", "/readings/openai"]);
	});

	it("a narrower upgrade finishing last keeps the other scope's shards and later check time", async () => {
		const t = setupScopes();
		t.seed(old, MINUTE, ["openai"]);
		const a = t.scope("a");
		const openai = t.pauseNext("/readings/openai");
		const narrow = a.ensureProviders(["openai"], { revalidate: () => true });
		await openai.started;
		t.host.now += MINUTE;
		expect(await t.map(t.scope("b"))).toEqual(NATIVE);
		openai.release();
		await narrow;
		expect(t.paths()).toEqual([
			CONDITIONAL,
			"/readings/openai",
			CONDITIONAL,
			"/readings/anthropic",
			"/readings/openai",
		]);
		for (const client of [a, t.scope("restart")]) {
			expect(client.loadOffline().hasProvider("anthropic")).toBe(true);
			expect(client.getCheckedAtMs()).toBe(t.host.now);
			expect(await t.map(client)).toEqual(NATIVE);
		}
		expect(t.paths()).toEqual([]);
	});

	it("a deferred flush merges both scopes' shards and keeps the later check time", async () => {
		const t = setupScopes();
		const a = t.scope("a");
		await a.ensureProviders(["openai", "google"], { shouldCommit: () => false });
		expect(existsSync(t.path)).toBe(false);
		t.host.now += MINUTE;
		expect(await t.map(t.scope("b"))).toEqual(NATIVE);
		expect(t.paths()).toEqual([
			"/meta",
			"/readings/google",
			"/readings/openai",
			"/meta",
			"/readings/anthropic",
			"/readings/openai",
		]);
		await a.ensureProviders(["openai"]);
		for (const client of [a, t.scope("restart")]) {
			for (const provider of ["anthropic", "google", "openai"]) {
				expect(client.loadOffline().hasProvider(provider)).toBe(true);
			}
			expect(client.getCheckedAtMs()).toBe(t.host.now);
			expect(await t.map(client)).toEqual(NATIVE);
		}
		expect(t.paths()).toEqual([]);
	});

	it("a deferred upgrade cannot erase an older shard filled before the flush", async () => {
		const t = setupScopes();
		t.seed(old, MINUTE, ["openai"]);
		const a = t.scope("a");
		await a.ensureProviders(["openai"], { revalidate: () => true, shouldCommit: () => false });
		expect(a.getCatalog().snapshot?.dataset_version).toBe(capable.meta.dataset_version);
		t.host.data = old;
		await t.scope("b").ensureProviders(["anthropic"]);
		const filled = readFileSync(t.path);
		await a.ensureProviders(["openai"]);
		expect(readFileSync(t.path)).toEqual(filled);
		expect(t.scope("restart").loadOffline().hasProvider("anthropic")).toBe(true);
	});
});

describe("overlapping gateway rounds", () => {
	it("a delayed 304 cannot undo another startup scope's upgrade or start a stale cooldown", async () => {
		const t = setupScopes();
		t.seed();
		t.host.data = old;
		const meta = t.pauseNext("/meta");
		const delayed = t.map(t.scope("a"));
		await meta.started;
		t.host.data = capable;
		expect(await t.map(t.scope("b"))).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL, ...UPGRADE]);
		const saved = readFileSync(t.path);
		meta.release();
		await delayed;
		expect(readFileSync(t.path)).toEqual(saved);
		expect(existsSync(t.retry)).toBe(false);
		t.host.now += 1_000;
		expect(await t.map(t.scope("restart"))).toEqual(NATIVE);
		expect(t.paths()).toEqual([]);
	});

	it("a deferred flush skips a newer generation saved while disk writes were disabled", async () => {
		const t = setupScopes();
		t.host.data = old;
		const a = t.scope("a");
		await a.ensureProviders(["openai"], { shouldCommit: () => false });
		t.host.data = capable;
		expect(await t.map(t.scope("b"))).toEqual(NATIVE);
		const saved = readFileSync(t.path);
		await a.ensureProviders(["openai"]);
		expect(readFileSync(t.path)).toEqual(saved);
		expect(existsSync(t.retry)).toBe(false);
	});

	it("an equal-time conflict on disk refuses a delayed commit", async () => {
		const t = setup();
		t.seed();
		t.host.data = old;
		const client = t.client();
		const meta = t.pauseNext("/meta");
		const delayed = t.map(client);
		await meta.started;
		t.seed(generation(BEFORE, "conflict", false));
		const saved = readFileSync(t.path);
		meta.release();
		await delayed;
		expect(client.getCheckedAtMs()).toBe(t.host.now - MINUTE);
		expect(t.paths()).toEqual([CONDITIONAL]);
		expect(readFileSync(t.path)).toEqual(saved);
		expect(existsSync(t.retry)).toBe(false);
	});

	it("a late failed check cannot change a newer generation's retry state", async () => {
		const t = setup();
		t.seed();
		t.host.meta = () => new Response(null, { status: 503 });
		const meta = t.pauseNext("/meta");
		const delayed = t.map();
		await meta.started;
		t.host.meta = undefined;
		t.host.data = generation("2026-12-20T15:50:31.1549999Z", "intermediate", false);
		await t.map();
		const deadline = readFileSync(t.retry);
		meta.release();
		await delayed;
		expect(readFileSync(t.retry)).toEqual(deadline);
	});

	it("an upgrade planned before a fill and a coalesced 404 both preserve the filled shard", async () => {
		const t = setup();
		t.seed(old, MINUTE, ["openai"]);
		const client = t.client();
		const openai = t.pauseNext("/readings/openai");
		const check = { revalidate: () => true };
		const narrow = client.ensureProviders(["openai"], check);
		await openai.started;
		t.host.data = old;
		const filled = await client.ensureProviders(["anthropic"]);
		expect(filled.hasProvider("anthropic")).toBe(true);
		const saved = readFileSync(t.path);
		t.host.data = structuredClone(capable);
		t.host.data.providers.delete("anthropic");
		const missing = t.pauseNext("/readings/anthropic");
		const wider = client.ensureProviders(["openai", "anthropic"], check);
		await missing.started;
		missing.release();
		openai.release();
		await Promise.all([narrow, wider]);
		expect(t.paths()).toEqual([CONDITIONAL, "/readings/openai", "/readings/anthropic", "/readings/anthropic"]);
		expect(readFileSync(t.path)).toEqual(saved);
		for (const held of [client.getCatalog(), t.client().loadOffline()]) {
			expect(held.snapshot?.dataset_version).toBe(old.meta.dataset_version);
			expect(held.hasProvider("anthropic")).toBe(true);
			expect(held.hasProvider("openai")).toBe(true);
		}
	});

	it("a same-generation fill does not invalidate a pending check's 503 cooldown", async () => {
		const t = setup();
		t.seed(old, MINUTE, ["openai"]);
		t.host.data = old;
		t.host.meta = () => new Response(null, { status: 503 });
		const client = t.client();
		const meta = t.pauseNext("/meta");
		const delayed = t.map(client);
		await meta.started;
		const filled = await client.ensureProviders(["anthropic"]);
		expect(filled.hasProvider("anthropic")).toBe(true);
		meta.release();
		await delayed;
		expect(t.paths()).toEqual([CONDITIONAL, "/readings/anthropic"]);
		t.host.now += 1_000;
		t.host.meta = undefined;
		t.host.data = capable;
		await t.map();
		expect(t.paths()).toEqual([]);
		// Isolate the same client's in-process suppression from the restart's disk check.
		rmSync(t.retry);
		await t.map(client);
		expect(t.paths()).toEqual([]);
		t.host.now += 29_000;
		expect(await t.map(client)).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL, "/readings/anthropic", "/readings/openai"]);
	});
});

describe("a fresh fill that escalates to metadata on generation skew", () => {
	it.each(["503", "incomplete", "newer old"])("persists the %s deadline across restarts", async (result) => {
		const t = setup();
		t.seed(old, MINUTE, ["openai"]);
		const before = readFileSync(t.path);
		if (result === "503") t.host.meta = () => new Response(null, { status: 503 });
		if (result === "incomplete") {
			t.host.data = structuredClone(capable);
			t.host.data.providers.delete("openai");
		}
		if (result === "newer old") t.host.data = generation("2026-12-20T15:50:31.1549999Z", "intermediate", false);
		await t.client().ensureProviders(["anthropic"]);
		const shards = ["/readings/anthropic", "/readings/openai"];
		expect(t.paths()).toEqual(["/readings/anthropic", "/meta", ...(result === "503" ? [] : shards)]);
		if (result !== "newer old") expect(readFileSync(t.path)).toEqual(before);
		t.host.now += 1_000;
		await t.client().ensureProviders(["anthropic"]);
		await t.map();
		expect(t.paths()).toEqual([]);
		t.host.now += (result === "503" ? 30_000 : 15 * MINUTE) - 1_000;
		t.host.meta = undefined;
		t.host.data = capable;
		expect(await t.map()).toEqual(NATIVE);
		expect(t.paths()).toEqual([CONDITIONAL, ...shards]);
	});
});

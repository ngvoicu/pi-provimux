import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANSWERED_STATUS_KEY, registerAnsweredFooter } from "../extensions/answered-footer.ts";
import {
	AttemptTracker,
	attachConfirmedAttempt,
	type ConfirmedAttempt,
	type KeeperAttemptOutcome,
	type SentAttemptHandle,
	type TurnOutcomeEvent,
} from "../extensions/attempt-tracker.ts";
import { ProactiveCompactionController } from "../extensions/auto-compact.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import type { ConfirmedTurnOutcomeEvent, KeeperTurnOutcome } from "../extensions/bridge-contract.ts";
import {
	defaultCodexCacheDir,
	ensurePatchedModuleCache,
	ensureSecureCacheDir,
	writePatchedModuleCache,
} from "../extensions/codex-loader.ts";
import { registerUnknownWindowGuard } from "../extensions/commands.ts";
import { PROVIDER_ID } from "../extensions/config.ts";
import { type GatewayAccount, GatewayState } from "../extensions/gateway.ts";
import { ensureNativeApiWrap, registerNativeApiWrap } from "../extensions/native-api-wrap.ts";
import { PauseController, waitForPauseToEnd } from "../extensions/pause.ts";
import { wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";
import { canonicalDir, type Reading, ReadingsClient, type Ref, type Snapshot } from "../extensions/readings/index.ts";
import { attachModelBinding, getRuntime, type ModelBinding, scopeKey } from "../extensions/runtime.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
import { createSseReceiptStripper } from "../extensions/sse-receipt-stripper.ts";
import { processStart, resetStartRecords, setStartRecord, startRecord } from "../extensions/start.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetStartRecords();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function miniEvents() {
	const map = new Map<string, Set<(raw: unknown) => void>>();
	return {
		on(ch: string, fn: (raw: unknown) => void) {
			const set = map.get(ch) ?? new Set();
			set.add(fn);
			map.set(ch, set);
			return () => set.delete(fn);
		},
		emit(ch: string, raw: unknown) {
			for (const fn of [...(map.get(ch) ?? [])]) fn(raw);
		},
	};
}

const ACCT_PRIMARY = "a.aaaaaaaaaaaaaaaaaaaa";
const ACCT_FALLBACK = "a.bbbbbbbbbbbbbbbbbbbb";

function makeReading(ref: Ref, overrides: Partial<Reading> = {}): Reading {
	const [provider, ...rest] = ref.split("/");
	const model = rest.join("/");
	return {
		provider: provider!,
		model,
		name: model,
		canonical_id: ref,
		type: "chat",
		release_date: "2026-01-01",
		access: "api",
		family: "test",
		limits: { context: 200_000, input_window: 200_000, max_output: 16_000 },
		limit_notes: {
			context: { at_least: false },
			input_window: { at_least: false },
			max_output: { at_least: false },
		},
		modalities: { input: ["text"], output: ["text"] },
		recommended_api: "responses",
		apis: {
			responses: { effort_levels: null, effort_default: null, effort_updates: null },
		},
		offers: [],
		controls: {
			"cache.retention": { support: "unsupported", default: [], options: null },
			service_tier: { support: "unsupported", default: [], options: null },
		},
		cache: {
			short_profile: "short",
			long_profile: null,
			profiles: { short: { retention_s: 300, rely_on_s: 300, through: {} } },
			regimes: [{ when: {}, value: "short" }],
		},
		pricing: {
			billing: [{ when: {}, value: "per_use" }],
			reference: null,
			conditions: [],
			rates: {
				text: [{ when: {}, value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } } }],
				other: [],
				withheld: [],
			},
		},
		...overrides,
	} as unknown as Reading;
}

describe("audit fixes p3 (pi-provimux)", () => {
	it("F-1: routes attributed and unattributed keeper_paid outcomes strictly to per-fetch onOutcome (never 1-arg onConfirmedTurnOutcome)", async () => {
		const dir = makeTempDir("pipmx-f1-");
		const gateway = new GatewayState();
		gateway.set({
			owners: new Map(),
			accounts: new Map(),
			protocol: { supported: true, version: 3 },
			keeperPinSupported: true,
			endpoints: null,
		} as never);
		const readingsClient = new ReadingsClient({ agentDir: dir, offline: () => true });
		const lifetimes = new CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() });
		let settled = false;
		const host = new ProvimuxBridgeHost({
			pi: { events: miniEvents() } as never,
			agentDir: dir,
			gateway,
			readingsClient,
			lifetimes,
			hasStartRecord: () => true,
			isSessionStartSettled: () => settled,
			getConnection: () => ({ baseUrlInput: "http://gw.invalid", apiKey: "k" }),
			getModelById: () => undefined,
		});
		expect(host.bridge.getCapabilities().keeperOutcomesSupported).toBe(false);
		settled = true;
		expect(host.bridge.getCapabilities().keeperOutcomesSupported).toBe(true);

		const bridgeEvents: ConfirmedTurnOutcomeEvent[] = [];
		const dispatches: SentAttemptHandle[] = [];
		host.bridge.onConfirmedTurnOutcome((e) => bridgeEvents.push(e));

		const attrOutcomes: KeeperTurnOutcome[] = [];
		const keeperFetch = (async () =>
			new Response(
				JSON.stringify({
					id: "resp_1",
					provimux_answered_attempt: {
						gateway_protocol: 3,
						request_id: "req-fb",
						attempt_id: "att-1",
						account: ACCT_FALLBACK,
						entry: "openai/gpt-5",
						api: "responses",
						billing_mode: null,
						block_ttls: null,
						write_tokens: null,
					},
				}),
				{ status: 200, headers: { "content-type": "application/json", "x-provimux-request-id": "req-fb" } },
			)) as typeof fetch;
		const unreg = host.bridge.registerKeeperFetch(keeperFetch, "unpinned_responses", (ev) => attrOutcomes.push(ev));

		const unattrOutcomes: KeeperTurnOutcome[] = [];
		const noReceiptFetch = (async () =>
			new Response(JSON.stringify({ id: "resp_2" }), {
				status: 200,
				headers: { "content-type": "application/json", "x-provimux-request-id": "req-missing" },
			})) as typeof fetch;
		const unregNoRec = host.bridge.registerKeeperFetch(noReceiptFetch, "unpinned_responses", (ev) =>
			unattrOutcomes.push(ev),
		);

		let throwCalls = 0;
		const throwingFetch = (async () =>
			new Response(JSON.stringify({ id: "resp_3" }), {
				status: 200,
				headers: { "content-type": "application/json", "x-provimux-request-id": "req-throw" },
			})) as typeof fetch;
		const unregThrow = host.bridge.registerKeeperFetch(throwingFetch, "unpinned_responses", () => {
			throwCalls += 1;
			throw new Error("boom in listener");
		});

		const wrapped = wrapStreamWithProtocol3(
			(_model, _ctx, opts?: { fetch?: typeof fetch }) => {
				const p = (async () => {
					await opts?.fetch?.("http://gw.invalid/v1/responses", { method: "POST" });
					return { stopReason: "stop", usage: { input: 100, output: 1, cacheRead: 900, cacheWrite: 0 } };
				})();
				return { result: () => p };
			},
			{
				providerId: PROVIDER_ID,
				isProtocol3: () => true,
				getKeeperFetchMode: (fn) => host.getKeeperFetchMode(fn),
				getKeeperFetchOutcome: (fn) => host.getKeeperFetchOutcome(fn),
				onDispatch: (h) => dispatches.push(h),
				onOutcome: (e) => host.onTurnOutcome(e),
			},
		);

		try {
			await wrapped(
				{ provider: PROVIDER_ID, id: "gpt-5", api: "openai-responses" },
				{},
				{ fetch: keeperFetch },
			).result();
			expect(dispatches).toEqual([]);
			expect(bridgeEvents).toEqual([]);
			expect(attrOutcomes).toHaveLength(1);
			expect(Object.isFrozen(attrOutcomes[0])).toBe(true);
			expect(attrOutcomes[0]).toMatchObject({
				kind: "attributed",
				operation: "keeper_paid",
				modelId: "gpt-5",
				receipt: { account: ACCT_FALLBACK, entry: "openai/gpt-5", request_id: "req-fb" },
			});

			await wrapped(
				{ provider: PROVIDER_ID, id: "gpt-5", api: "openai-responses" },
				{},
				{ fetch: noReceiptFetch },
			).result();
			expect(bridgeEvents).toEqual([]);
			expect(unattrOutcomes).toHaveLength(1);
			expect(Object.isFrozen(unattrOutcomes[0])).toBe(true);
			expect(unattrOutcomes[0]).toMatchObject({
				kind: "unattributed",
				operation: "keeper_paid",
				modelId: "gpt-5",
				reason: "no_receipt",
			});

			// Throwing callback is swallowed cleanly and per-attempt formatter is strictly single-shot.
			await wrapped(
				{ provider: PROVIDER_ID, id: "gpt-5", api: "openai-responses" },
				{},
				{ fetch: throwingFetch },
			).result();
			expect(throwCalls).toBe(1);
			let onceCount = 0;
			const onceFetch = (async () => new Response("")) as typeof fetch;
			const unregOnce = host.bridge.registerKeeperFetch(onceFetch, "unpinned_responses", () => {
				onceCount += 1;
			});
			const deliverOnce = host.getKeeperFetchOutcome(onceFetch)!;
			const syntheticUnattr: KeeperAttemptOutcome = {
				kind: "unattributed",
				reason: "no_receipt",
				attempt: {
					providerId: PROVIDER_ID,
					modelId: "gpt-5",
					registeredApi: "openai-responses",
					operation: "keeper_paid",
					dispatchAt: "2026-12-01T00:00:00.000Z",
					completedAt: "2026-12-01T00:00:01.000Z",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
				} as never,
			};
			deliverOnce(syntheticUnattr);
			deliverOnce(syntheticUnattr);
			expect(onceCount).toBe(1);
			unregOnce();

			// All 4 unattributed reasons route exclusively to onKeeperOutcome and never to onOutcome.
			const cases: Array<{
				expected: "no_receipt" | "invalid_receipt" | "uncorrelated" | "protocol_unnegotiated";
				protocolNegotiated: boolean;
				headerId?: string;
				receipt?: unknown;
			}> = [
				{ expected: "no_receipt", protocolNegotiated: true, headerId: "r-1" },
				{
					expected: "invalid_receipt",
					protocolNegotiated: true,
					headerId: "r-2",
					receipt: { gateway_protocol: 3, bad: true },
				},
				{
					expected: "uncorrelated",
					protocolNegotiated: true,
					headerId: "r-3",
					receipt: {
						gateway_protocol: 3,
						request_id: "r-other",
						attempt_id: "att-1",
						account: ACCT_FALLBACK,
						entry: "openai/gpt-5",
						api: "responses",
						billing_mode: null,
						block_ttls: null,
						write_tokens: null,
					},
				},
				{ expected: "protocol_unnegotiated", protocolNegotiated: false },
			];
			for (const c of cases) {
				const rawOutcomes: TurnOutcomeEvent[] = [];
				const perKeeper: KeeperAttemptOutcome[] = [];
				const tracker = new AttemptTracker({
					providerId: PROVIDER_ID,
					modelId: "gpt-5",
					registeredApi: "openai-responses",
					operation: "keeper_paid",
					protocolNegotiated: c.protocolNegotiated,
					onOutcome: (e) => rawOutcomes.push(e),
					onKeeperOutcome: (e) => perKeeper.push(e),
				});
				tracker.onHttpAttemptStart(new Headers(c.headerId ? { "x-provimux-request-id": c.headerId } : {}));
				if (c.receipt !== undefined) tracker.onProvisionalReceipt(c.receipt);
				tracker.onNonStreamJsonBodyComplete();
				tracker.finalize({
					ok: true,
					message: { stopReason: "stop", usage: { input: 10, output: 1, cacheRead: 90, cacheWrite: 0 } },
				});
				expect(rawOutcomes).toEqual([]);
				expect(perKeeper).toHaveLength(1);
				expect(perKeeper[0]).toMatchObject({ kind: "unattributed", reason: c.expected });
			}
			expect(bridgeEvents).toEqual([]);
		} finally {
			unreg();
			unregNoRec();
			unregThrow();
			host.dispose();
			expect(host.bridge.getCapabilities().keeperOutcomesSupported).toBe(false);
		}
	});

	it("F-2: setKeeperActive(true) no longer blocks proven safe built-in warming while unsafe runs still stop", () => {
		const ref = "openai/gpt-5" as Ref;
		const reading = makeReading(ref);
		const snap: Snapshot = {
			contract_version: 2,
			dataset_version: "2026-12-01",
			generated_at: "2026-12-01T00:00:00Z",
		};
		const catalog = {
			snapshot: snap,
			latest: true,
			lookup: (r: string) => (r === ref ? reading : undefined),
			hasProvider: (p: string) => p === "openai",
			isListedProvider: (p: string) => p === "openai",
		};
		const row: GatewayAccount = {
			provider: "openai",
			kind: "apikey",
			priority: 10,
			host: null,
			forecast: {
				gateway_protocol: 3,
				account: ACCT_PRIMARY,
				model: "gpt-5",
				answered: [ref],
				expected: ref,
				adds: {},
				billing_mode: null,
			},
		};
		const lifetimes = new CacheLifetimes({
			rows: (id) => (id === "gpt-5" ? [row] : undefined),
			catalog: () => catalog as never,
			now: () => Date.parse("2026-12-02T00:00:00Z"),
		});
		const model = { provider: PROVIDER_ID, id: "gpt-5", api: "openai-responses", promptCache: { short: 300 } };
		const handle: SentAttemptHandle = {
			provider: PROVIDER_ID,
			model,
			options: { cacheRetention: "short", sessionId: "s-1" },
			operation: "ordinary",
			done: Promise.resolve(null),
		};
		lifetimes.turnStarted();
		lifetimes.observed(handle);
		const attempt: ConfirmedAttempt = {
			version: 3,
			providerId: PROVIDER_ID,
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-02T00:00:00Z",
			completedAt: "2026-12-02T00:00:01Z",
			receipt: {
				gateway_protocol: 3,
				request_id: "r-1",
				attempt_id: "a-1",
				account: ACCT_PRIMARY,
				entry: ref,
				api: "responses",
				billing_mode: null,
				block_ttls: null,
				write_tokens: null,
			},
			auth: { kind: "apikey", provider: "openai" },
			sentBody: {},
			sentServiceTier: null,
			usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 500 },
			stopReason: "stop",
		};
		const msg: Record<string, unknown> = {
			role: "assistant",
			provider: PROVIDER_ID,
			model: "gpt-5",
			stopReason: "stop",
			usage: attempt.usage,
			[getRuntime().sentAttemptKey]: handle,
		};
		attachConfirmedAttempt(msg, attempt);
		lifetimes.settle(msg, PROVIDER_ID);

		lifetimes.setKeeperActive(true);
		expect(lifetimes.decide("gpt-5", "warm")).toBeUndefined();
		// Unsettled / unknown model is still stopped by safety guard.
		expect(lifetimes.decide("other-model", "warm")).toBe("stop");
	});

	it("F-3: codex cache defaults under agentDir (or UID tmpdir), rejects symlink dir, writes atomically with 0600, and replaces tampered files", () => {
		const agentDir = makeTempDir("pipmx-f3-agent-");
		expect(defaultCodexCacheDir(agentDir)).toBe(join(canonicalDir(agentDir), "tmp", "codex-cache"));
		const uid = typeof process.getuid === "function" ? String(process.getuid()) : "local";
		expect(defaultCodexCacheDir()).toBe(join(tmpdir(), `pi-provimux-${uid}`));

		const targetDir = makeTempDir("pipmx-f3-target-");
		const parent = makeTempDir("pipmx-f3-parent-");
		const linkDir = join(parent, "symlink-cache");
		symlinkSync(targetDir, linkDir);
		expect(() => ensureSecureCacheDir(linkDir)).toThrow(/insecure codex cache directory/i);

		const cacheDir = defaultCodexCacheDir(agentDir);
		mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
		chmodSync(cacheDir, 0o755);
		ensureSecureCacheDir(cacheDir);
		if (process.platform !== "win32") {
			expect(lstatSync(cacheDir).mode & 0o777).toBe(0o700);
		}

		const origPath = join(agentDir, "orig.js");
		writeFileSync(origPath, "export const x = 1;\n");
		const outPath = join(cacheDir, "patched.mjs");
		writePatchedModuleCache(outPath, "export const ok = 42;\n", origPath);
		expect(readdirSync(cacheDir)).toEqual(["patched.mjs"]);
		const st1 = lstatSync(outPath);
		if (process.platform !== "win32") expect(st1.mode & 0o777).toBe(0o600);

		// Matching SHA-256 keeps the existing file without rewriting.
		ensurePatchedModuleCache(outPath, "export const ok = 42;\n", origPath);
		expect(lstatSync(outPath).ino).toBe(st1.ino);

		// Truncated / tampered file is detected via SHA-256 and atomically replaced.
		writeFileSync(outPath, "export const ok = 'tampered';\n");
		ensurePatchedModuleCache(outPath, "export const ok = 42;\n", origPath);
		expect(readFileSync(outPath, "utf8")).toBe("export const ok = 42;\n");

		// Pre-planted symlink at outputPath is replaced atomically without modifying target.
		const victim = join(targetDir, "victim.mjs");
		writeFileSync(victim, "untouched");
		const linkOut = join(cacheDir, "linked.mjs");
		symlinkSync(victim, linkOut);
		ensurePatchedModuleCache(linkOut, "export const safe = true;\n", origPath);
		expect(lstatSync(linkOut).isSymbolicLink()).toBe(false);
		expect(readFileSync(linkOut, "utf8")).toBe("export const safe = true;\n");
		expect(readFileSync(victim, "utf8")).toBe("untouched");
	});

	it("F-7: partitions processStart/startRecord by (agentDir, instanceScope) and re-wraps after resetApiProviders", () => {
		const dir = makeTempDir("pipmx-f7-");
		expect(scopeKey(dir, "a")).not.toBe(scopeKey(dir, "b"));
		expect(scopeKey(dir, "a")).not.toBe(scopeKey(dir));

		const sA = processStart(dir, () => {}, { offline: true, instanceScope: "a" });
		const sB = processStart(dir, () => {}, { offline: true, instanceScope: "b" });
		const sDefault = processStart(dir, () => {}, { offline: true });
		expect(sA).not.toBe(sB);
		expect(sA).not.toBe(sDefault);

		setStartRecord(sA, {
			modelsById: new Map(),
			connection: { baseUrlInput: "http://a.invalid", apiKey: "key-a" },
			catalog: sA.readingsClient.getCatalog(),
			readingsClient: sA.readingsClient,
		});
		setStartRecord(sB, {
			modelsById: new Map(),
			connection: { baseUrlInput: "http://b.invalid", apiKey: "key-b" },
			catalog: sB.readingsClient.getCatalog(),
			readingsClient: sB.readingsClient,
		});
		expect(startRecord(dir, "a")?.connection?.apiKey).toBe("key-a");
		expect(startRecord(dir, "b")?.connection?.apiKey).toBe("key-b");
		expect(startRecord(dir)).toBeUndefined();

		// ensureNativeApiWrap re-wraps only when provider object identity changes.
		const api = "test-f7-reset";
		const calls: string[] = [];
		let currentImpl = {
			stream: () => "orig-1",
			streamSimple: () => "orig-1",
		};
		const binding = {
			agentDir: canonicalDir(dir),
			instanceId: "inst-f7",
			providerId: PROVIDER_ID,
			getConnection: () => undefined,
			protocol3Enabled: () => false,
			isKeeperFetch: () => undefined,
			keeperMessagesUrl: () => undefined,
			transport: {} as never,
		} satisfies ModelBinding;
		const release = registerNativeApiWrap({
			api,
			getApiProvider: () => currentImpl,
			instanceId: binding.instanceId,
			agentDir: binding.agentDir,
			binding,
			wrapStream: (orig) => (m, c, o) => {
				calls.push("wrapped");
				return orig(m, c, o);
			},
		});
		try {
			// External outer wrapper on the same object must NOT trigger double-wrap.
			const prev = currentImpl.streamSimple;
			currentImpl.streamSimple = (...args) => {
				calls.push("outer");
				return (prev as (...a: unknown[]) => string)(...args);
			};
			expect(ensureNativeApiWrap(api, () => currentImpl)).toBe(false);

			// Replacing provider object (resetApiProviders) triggers re-wrap and preserves instance dispatch.
			currentImpl = { stream: () => "orig-2", streamSimple: () => "orig-2" };
			expect(ensureNativeApiWrap(api, () => currentImpl)).toBe(true);
			const model = attachModelBinding({ provider: PROVIDER_ID, id: "gpt-5", api }, binding);
			calls.length = 0;
			expect((currentImpl.streamSimple as (m: unknown, c: unknown, o: unknown) => unknown)(model, {}, {})).toBe(
				"orig-2",
			);
			expect(calls).toEqual(["wrapped"]);
		} finally {
			release();
			expect(getRuntime().apiWraps.has(api)).toBe(false);
		}
	});

	it("F-9: handles pi-virtual models in unknown-window guard, auto-compact, and answered footer", async () => {
		const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
		const pi = {
			on(ev: string, fn: (e: unknown, ctx: unknown) => unknown) {
				handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
			},
		};
		registerUnknownWindowGuard(pi as never, PROVIDER_ID);
		const compactGuard = handlers.get("session_before_compact")![0]!;
		expect(
			compactGuard(
				{ reason: "threshold" },
				{ model: { provider: PROVIDER_ID, id: "auto", api: "pi-virtual", contextWindow: 0 } },
			),
		).toBeUndefined();
		expect(
			compactGuard(
				{ reason: "threshold" },
				{ model: { provider: PROVIDER_ID, id: "phys", api: "openai-responses", contextWindow: 0 } },
			),
		).toEqual({ cancel: true });

		// auto-compact resolves physical model via modelRegistry.find when ctx.model is pi-virtual.
		const dir = makeTempDir("pipmx-f9-");
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ compaction: { enabled: true, reserveTokens: 20_000 } }),
		);
		const acHandlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
		const controller = new ProactiveCompactionController(dir, PROVIDER_ID);
		controller.register({
			on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => acHandlers.set(ev, fn),
		} as never);
		await acHandlers.get("session_start")!({}, { cwd: dir, isProjectTrusted: () => false });
		const physical = {
			provider: PROVIDER_ID,
			id: "gpt-5-codex",
			api: "provimux-codex-responses",
			contextWindow: 100_000,
		};
		await acHandlers.get("turn_end")!(
			{
				message: {
					role: "assistant",
					provider: PROVIDER_ID,
					model: "gpt-5-codex",
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }],
				},
			},
			{
				model: { provider: "router", id: "auto", api: "pi-virtual", contextWindow: 0 },
				modelRegistry: {
					find: (p: string, id: string) => (p === PROVIDER_ID && id === "gpt-5-codex" ? physical : undefined),
				},
				getContextUsage: () => ({ tokens: 85_000 }),
			},
		);
		let underlyingCalled = false;
		const wrapped = controller.wrapStreamSimple(() => {
			underlyingCalled = true;
			return {} as never;
		});
		const stream = wrapped(physical as never, { messages: [] } as never);
		const msg = await stream.result();
		expect(underlyingCalled).toBe(false);
		expect(msg.stopReason).toBe("error");

		// answered-footer shows answered: on pi-virtual when assistant message is own, and clears/restores on model_select.
		const afHandlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
		registerAnsweredFooter(
			{ on: (ev: string, fn: (e: unknown, ctx: unknown) => unknown) => afHandlers.set(ev, fn) } as never,
			PROVIDER_ID,
			() => true,
		);
		const statuses: Array<string | undefined> = [];
		const branch: Array<{ type: string; message: Record<string, unknown> }> = [];
		const virtualModel = { provider: "router", id: "auto", api: "pi-virtual" };
		const foreignModel = { provider: "other", id: "m", api: "anthropic-messages" };
		const ctx = {
			hasUI: true,
			model: virtualModel,
			ui: {
				setStatus: (k: string, v: string | undefined) => {
					if (k === ANSWERED_STATUS_KEY) statuses.push(v);
				},
				theme: { fg: (_c: string, s: string) => s },
			},
			sessionManager: { getBranch: () => branch },
		};
		const ownMsg: Record<string, unknown> = {
			role: "assistant",
			provider: PROVIDER_ID,
			stopReason: "stop",
			timestamp: 1234,
			content: [{ type: "text", text: "hi" }],
		};
		attachConfirmedAttempt(ownMsg, {
			auth: { kind: "oauth", provider: "anthropic" },
		} as ConfirmedAttempt);
		branch.push({ type: "message", message: ownMsg });
		afHandlers.get("message_end")!({ message: ownMsg }, ctx);
		expect(statuses.at(-1)).toBe("answered: anthropic sub");

		// Switch to non-virtual foreign model clears footer; switching back to pi-virtual restores from latest branch answer.
		ctx.model = foreignModel;
		afHandlers.get("model_select")!({ model: foreignModel }, ctx);
		expect(statuses.at(-1)).toBeUndefined();
		ctx.model = virtualModel;
		afHandlers.get("model_select")!({ model: virtualModel }, ctx);
		expect(statuses.at(-1)).toBe("answered: anthropic sub");

		// Foreign answer under virtual model clears footer.
		const otherMsg = {
			role: "assistant",
			provider: "openai",
			stopReason: "stop",
			timestamp: 2345,
			content: [{ type: "text", text: "yo" }],
		};
		branch.push({ type: "message", message: otherMsg });
		afHandlers.get("message_end")!({ message: otherMsg }, ctx);
		expect(statuses.at(-1)).toBeUndefined();
	});

	it("F-11: flushes uncommitted disk cache within TTL and does not flip catalog.latest=false on caller abort", async () => {
		const dir = makeTempDir("pipmx-f11-");
		let gen = "2026-12-01";
		let abortNextShard = false;
		const makeMeta = (dv: string) => ({
			contract_version: 2,
			dataset_version: dv,
			generated_at: `${dv}T00:00:00Z`,
			directory: { providers: ["openai"], pi_routes: [] },
		});
		const makeShard = (dv: string) => ({
			meta: { contract_version: 2, dataset_version: dv, generated_at: `${dv}T00:00:00Z` },
			data: { provider: "openai", listing: null, readings: [] },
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

	it("F-13: allNullCard detects empty cache_write at cacheWrite=0, waitForPauseToEnd honors AbortSignal, and SSE stripper handles 1-byte splits linearly", async () => {
		const ref = "meta/muse-null" as Ref;
		const reading = makeReading(ref, {
			pricing: {
				billing: [{ when: {}, value: "per_use" }],
				reference: null,
				stamp: { source: null, date: null },
				conditions: [],
				rates: {
					text: [{ when: {}, value: { input: null, output: null, cache_read: null, cache_write: {} } }],
					other: [],
					withheld: [],
				},
			},
		} as unknown as Partial<Reading>);
		const catalog = {
			snapshot: { contract_version: 2, dataset_version: "2026-12-01", generated_at: "2026-12-01T00:00:00Z" },
			latest: true,
			lookup: (r: string) => (r === ref ? reading : undefined),
		};
		const settled = settleConfirmedAttempt(catalog as never, {
			version: 3,
			providerId: PROVIDER_ID,
			modelId: "muse-null",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-02T00:00:00Z",
			completedAt: "2026-12-02T00:00:01Z",
			receipt: {
				gateway_protocol: 3,
				request_id: "req-1",
				attempt_id: "att-1",
				account: "acct-1",
				entry: ref,
				api: "responses",
				billing_mode: "per_use",
				block_ttls: null,
				write_tokens: null,
			},
			auth: null,
			sentBody: {},
			sentServiceTier: null,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		})!;
		expect(settled.priceUnknown).toBe(true);
		expect(settled.cost.total).toBe(0);

		// waitForPauseToEnd stops immediately on abort while paused.
		const dir = makeTempDir("pipmx-f13-");
		writeFileSync(join(dir, "provimux.json"), JSON.stringify({ pause: true }));
		const pause = new PauseController();
		pause.setEnabled(true);
		const ac = new AbortController();
		const t0 = Date.now();
		setTimeout(() => ac.abort(), 20);
		await waitForPauseToEnd(dir, pause, ac.signal);
		expect(Date.now() - t0).toBeLessThan(150);

		// SSE receipt stripper: 1-byte chunk splits across all four delimiter forms.
		const receipt = {
			gateway_protocol: 3,
			request_id: "req-sse",
			attempt_id: "att-1",
			account: ACCT_PRIMARY,
			entry: "openai/gpt-5",
			api: "responses",
			billing_mode: null,
			block_ttls: null,
			write_tokens: null,
		};
		const tracker = new AttemptTracker({
			providerId: PROVIDER_ID,
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
		});
		tracker.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-sse" }));
		const payload =
			`data: first\n\n` +
			`event: provimux.answered_attempt\r\ndata: ${JSON.stringify(receipt)}\r\n\r\n` +
			`data: second\n\r\n` +
			`data: third\r\n\n`;
		const bytes = new TextEncoder().encode(payload);
		const source = new ReadableStream<Uint8Array>({
			start(c) {
				for (let i = 0; i < bytes.length; i++) c.enqueue(bytes.subarray(i, i + 1));
				c.close();
			},
		});
		const stripped = await new Response(source.pipeThrough(createSseReceiptStripper(tracker))).text();
		expect(stripped).toBe("data: first\n\ndata: second\n\r\ndata: third\r\n\n");
		tracker.onProviderStreamEvent({ type: "response.completed", response: { status: "completed" } });
		const confirmed = tracker.finalize({
			ok: true,
			message: { stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
		});
		expect(confirmed?.receipt?.account).toBe(ACCT_PRIMARY);

		// Large multi-chunk frame finishes well within linear time budget.
		const bigTracker = new AttemptTracker({
			providerId: PROVIDER_ID,
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
		});
		const chunk = new Uint8Array(256).fill(97); // "a"
		const bigStart = Date.now();
		const bigStream = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode("data: "));
				for (let i = 0; i < 2000; i++) c.enqueue(chunk);
				c.enqueue(new TextEncoder().encode("\n\n"));
				c.close();
			},
		});
		const outBuf = await new Response(bigStream.pipeThrough(createSseReceiptStripper(bigTracker))).arrayBuffer();
		expect(outBuf.byteLength).toBe(6 + 2000 * 256 + 2);
		expect(Date.now() - bigStart).toBeLessThan(1000);
	});
});

// A running Pi's models never change after its start (start.ts): what a later call of the extension registers, what a
// list read later changes, and how /provimux-refresh says what a restart would bring.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfirmedAttempt, confirmedAttemptOf } from "../extensions/attempt-tracker.ts";
import {
	type ConfirmedTurnOutcomeEvent,
	type ModelRouteView,
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ProvimuxBridgeV5,
} from "../extensions/bridge-contract.ts";
import { PROVIMUX_CODEX_API } from "../extensions/codex-stream.ts";
import { CONFIG_FILE_NAME, MODEL_FORMATS, resolveEndpoints, VALUES_SOURCE } from "../extensions/config.ts";
import { FastModeController } from "../extensions/fast.ts";
import { type GatewayAccount, type GatewaySources, GatewayState, type ListedAccount } from "../extensions/gateway.ts";
import providerExtension, { createProvimuxExtension } from "../extensions/index.ts";
import type { PiProviderModel } from "../extensions/model-map.ts";
import { loadModelsCache, saveModelsCache } from "../extensions/models-cache.ts";
import { readAndSaveList } from "../extensions/oauth.ts";
import {
	READINGS_CACHE_FORMAT,
	ReadingsClient,
	type Ref,
	readingsCachePath,
	writeDiskCacheAtomic,
} from "../extensions/readings/index.ts";
import { scopeKey } from "../extensions/runtime.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
import {
	changeLines,
	hasChanges,
	ListReadCoordinator,
	listChanges,
	processStart,
	resetStartRecords,
	START_READ_WAIT_MS,
	setStartRecord,
	startRecord,
	waitForPendingStartRead,
} from "../extensions/start.ts";
import { sameRoute } from "../extensions/start-diff.ts";
import {
	exampleDataset,
	gatewayReadingsAnswer,
	gatewayReadingsClient,
	readingOf,
	withEntry,
	withServiceTiers,
} from "./providers-dev-fixture.ts";
import {
	answeredAttempt,
	hasProtocol3Header,
	marker,
	provimuxList,
	type RowSpec,
	sseAnsweredFrame,
} from "./provimux-fixture.ts";

const BASE = "http://127.0.0.1:18541";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settled) => {
		resolve = settled;
	});
	return { promise, resolve };
}

function holdKeyLookup(ctx: ExtensionContext) {
	const entered = deferred<void>();
	const held = deferred<void>();
	const lookup = ctx.modelRegistry.getApiKeyAndHeaders;
	vi.spyOn(ctx.modelRegistry, "getApiKeyAndHeaders").mockImplementation(async (...args) => {
		entered.resolve();
		await held.promise;
		return lookup(...args);
	});
	return { entered: entered.promise, release: () => held.resolve() };
}

function model(id: string, extra: Partial<PiProviderModel> = {}): PiProviderModel {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
		...extra,
	};
}

function account(entry: Ref, adds: Record<string, string> = {}): ListedAccount {
	return {
		provider: "codex",
		kind: "oauth",
		priority: 0,
		host: null,
		forecast: {
			gateway_protocol: 3,
			account: marker(entry),
			model: "kept",
			answered: [],
			expected: entry,
			adds,
			billing_mode: null,
		},
		keeperPin: [],
	};
}

describe("what /provimux-refresh says changes", () => {
	it("models added and removed, and each value changed, in words", () => {
		const before = [
			model("kept", {
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
				promptCache: { short: 3600, long: 3600 },
				entries: ["claude-subscription/claude-opus-5-5"],
				route: [account("claude-subscription/claude-opus-5-5", { "cache.retention": "1h" })],
			}),
			model("dropped"),
			model("same", { contextWindow: 200_000, lastSeenAt: 1 }),
		];
		const after = [
			model("kept", {
				contextWindow: 200_000,
				maxTokens: 32_000,
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				entries: ["anthropic/claude-opus-5-5"],
				route: [account("anthropic/claude-opus-5-5", {})],
			}),
			model("added"),
			// When it was last seen is no value Pi uses.
			model("same", { contextWindow: 200_000, lastSeenAt: 2 }),
		];
		const changes = listChanges(before, after);
		expect(hasChanges(changes)).toBe(true);
		expect(changeLines(changes)).toEqual([
			"Added: added.",
			"Removed: dropped.",
			"Changed: kept: window 1,000,000 → 200,000; price $4 in, $20 out, $0.2 cache read, $8 cache write per million → $4 in, $20 out, $0.2 cache read, $5 cache write per million; providers.dev entries claude-subscription/claude-opus-5-5 → anthropic/claude-opus-5-5; output limit 128,000 → 32,000; cache lifetime 3,600 s → none; accounts subscription (claude-subscription/claude-opus-5-5, adds cache.retention 1h) → subscription (anthropic/claude-opus-5-5, adds nothing).",
		]);
		expect(hasChanges(listChanges(after, structuredClone(after)))).toBe(false);
	});
});

describe("sameRoute: whether a late read may hand a saved model its accounts", () => {
	const saved = model("m", { api: "openai-responses", route: [account("acme/acme-small" as Ref)] });
	it("holds for the same rows on the same format, and for nothing else", () => {
		expect(sameRoute(saved, structuredClone(saved))).toBe(true);
		expect(sameRoute(saved, { ...saved, api: "provimux-codex-responses" })).toBe(false);
		expect(
			sameRoute(saved, { ...saved, route: [account("acme/acme-small" as Ref, { "cache.retention": "1h" })] }),
		).toBe(false);
		expect(sameRoute(saved, { ...saved, route: [account("acme/acme-large" as Ref)] })).toBe(false);
		expect(sameRoute(saved, { ...saved, route: [{ ...saved.route![0]!, priority: 1 }] })).toBe(false);
		expect(sameRoute(saved, { ...saved, route: [...saved.route!, ...saved.route!] })).toBe(false);
		expect(sameRoute(saved, { ...saved, route: [] })).toBe(false);
		// Values that are not the route stay with the registered model and decide nothing here.
		expect(sameRoute(saved, { ...saved, contextWindow: 1, cost: { ...saved.cost, input: 9 } })).toBe(true);
	});

	// D-1: `answered` is the gateway's history of the account, not its route. An answer on the entry it was expected on
	// (or a restarted gateway that forgot one) keeps the route; an answer on any other entry, or with none expected, not.
	const E = "acme/acme-small" as Ref;
	const OTHER = "acme/acme-large" as Ref;
	const row = (answered: Ref[], expected: Ref | null, extra: Partial<ListedAccount> = {}): ListedAccount => {
		const base = account(E);
		return { ...base, ...extra, forecast: { ...base.forecast!, answered, expected } };
	};
	const routed = (...route: GatewayAccount[]) => model("m", { api: "openai-responses", route });

	it.each([
		["no answer yet, then one on the expected entry", [], E, [E], E],
		["an answer on the expected entry, then a restarted gateway that forgot it", [E], E, [], E],
		["the same answers, in another order and repeated", [E, OTHER], E, [OTHER, E, OTHER], E],
	] as const)("%s: the same route, and no change to say", (_name, savedAnswered, savedExpected, readAnswered, readExpected) => {
		const inUse = routed(row([...savedAnswered], savedExpected));
		const read = routed(row([...readAnswered], readExpected));
		expect(sameRoute(inUse, read)).toBe(true);
		expect(sameRoute(read, inUse)).toBe(true);
		expect(listChanges([inUse], [read])).toEqual({ added: [], removed: [], changed: [] });
		expect(listChanges([read], [inUse])).toEqual({ added: [], removed: [], changed: [] });
	});

	it.each([
		["an answer on another entry", [], E, [OTHER], E, "acme/acme-small", "acme/acme-large"],
		["an answer, then none, with no entry expected", [E], null, [], null, "acme/acme-small", "no entry"],
		["the expected entry answered, then expected", [E], null, [], E, "acme/acme-small", "acme/acme-small"],
		[
			"an answer on another entry beside the expected one",
			[E],
			E,
			[E, OTHER],
			E,
			"acme/acme-small",
			"acme/acme-small or acme/acme-large",
		],
	] as const)("%s: another route, said as read", (_name, savedAnswered, savedExpected, readAnswered, readExpected, was, now) => {
		const inUse = routed(row([...savedAnswered], savedExpected));
		const read = routed(row([...readAnswered], readExpected));
		expect(sameRoute(inUse, read)).toBe(false);
		expect(sameRoute(read, inUse)).toBe(false);
		const changes = listChanges([inUse], [read]);
		// The change states both routes as read, not as compared.
		expect(changes.changed).toEqual([
			{ id: "m", fields: [{ field: "route", before: inUse.route, after: read.route }] },
		]);
		expect(changeLines(changes)).toEqual([
			`Changed: m: accounts subscription (${was}, adds nothing) → subscription (${now}, adds nothing).`,
		]);
	});

	it("an answer on the expected entry hides no other change to the route or its format", () => {
		const inUse = routed(row([], E), row([], OTHER, { priority: 1 }));
		const answered = routed(row([E], E), row([OTHER], OTHER, { priority: 1 }));
		expect(sameRoute(inUse, answered)).toBe(true);
		const [first, second] = answered.route!;
		const forecast = first!.forecast!;
		const changedFirstRows: Array<[string, GatewayAccount]> = [
			["provider", { ...first!, provider: "openai" }],
			["kind", { ...first!, kind: "apikey" }],
			["priority", { ...first!, priority: 2 }],
			["host", { ...first!, host: "api.openai.com" }],
			["forecast withheld", { ...first!, forecast: null }],
			["account", { ...first!, forecast: { ...forecast, account: marker("another") } }],
			["model", { ...first!, forecast: { ...forecast, model: "another" } }],
			["adds", { ...first!, forecast: { ...forecast, adds: { "cache.retention": "1h" } } }],
			["adds unknown", { ...first!, forecast: { ...forecast, adds: null } }],
			["billing_mode", { ...first!, forecast: { ...forecast, billing_mode: "usage_credits" } }],
		];
		for (const [field, changedFirst] of changedFirstRows) {
			const read = routed(changedFirst, second!);
			expect([field, sameRoute(inUse, read)]).toEqual([field, false]);
			expect([field, hasChanges(listChanges([inUse], [read]))]).toEqual([field, true]);
		}
		const reordered = routed(second!, first!);
		expect(sameRoute(inUse, reordered)).toBe(false);
		expect(sameRoute(inUse, { ...answered, api: "provimux-codex-responses" })).toBe(false);
	});
});

describe("GatewayState: Protocol-3 state & rebind_pending", () => {
	const listed = (entry: Ref): GatewaySources => ({
		protocol: { supported: true, version: 3 },
		owners: new Map([["m", "anthropic"]]),
		accounts: new Map([["m", [account(entry)]]]),
		read: true,
		keeperPinFormats: ["messages"],
	});

	it("notifies listeners on state change and clears forecasts synchronously into rebind_pending", () => {
		const gateway = new GatewayState();
		const heard = vi.fn();
		gateway.onChange(heard);
		gateway.set(listed("start/entry" as Ref));
		expect(heard).toHaveBeenCalledTimes(1);
		expect(gateway.isProtocol3()).toBe(true);
		expect(gateway.sources().accounts.get("m")?.[0]?.forecast?.expected).toBe("start/entry");
		heard.mockClear();

		gateway.beginRebind();
		expect(heard).toHaveBeenCalledTimes(1);
		expect(gateway.isProtocol3()).toBe(false);
		expect(gateway.sources().protocol).toEqual({ supported: false, reason: "rebind_pending" });
		expect(gateway.sources().accounts.size).toBe(0);
		expect(gateway.sources().keeperPinFormats).toEqual([]);
		expect(gateway.sources().owners.get("m")).toBe("anthropic");
	});

	it("starts fail-closed with empty accounts", () => {
		const gateway = new GatewayState();
		expect(gateway.isProtocol3()).toBe(false);
		expect(gateway.sources().accounts.size).toBe(0);
	});
});

describe("one Pi process: the extension called again (a new session, /reload) registers the start's models", () => {
	let agentDir: string;
	const saved: Record<string, string | undefined> = {};
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-load-at-start-"));
		for (const name of [
			"PI_CODING_AGENT_DIR",
			"PI_OFFLINE",
			"PROVIMUX_API_KEY",
			"PROVIMUX_BASE_URL",
			"PROVIMUX_FAST",
		])
			saved[name] = process.env[name];
		process.env.PI_CODING_AGENT_DIR = agentDir;
		for (const name of ["PI_OFFLINE", "PROVIMUX_API_KEY", "PROVIMUX_BASE_URL", "PROVIMUX_FAST"])
			delete process.env[name];
		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl: BASE, apiKey: "sk", apiKeyFor: BASE, claudeMessages: false }),
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(agentDir, { recursive: true, force: true });
	});

	function piMock(instanceScope?: string) {
		const listeners = new Map<string, Array<(data: unknown) => void>>();
		const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
		const told: Array<Record<string, unknown>> = [];
		let bridge: ProvimuxBridgeV5 | undefined;
		const snapshotRoutes = () => {
			if (!bridge) return;
			told.push({
				provider: bridge.providerId,
				models: Object.fromEntries(bridge.getAllModelRoutes()),
			});
		};
		const pi = {
			registerCommand: vi.fn(),
			unregisterProvider: vi.fn(),
			registerProvider: vi.fn(),
			on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			}),
			events: {
				emit: (channel: string, data: unknown) => {
					for (const listener of listeners.get(channel) ?? []) listener(data);
				},
				on: (channel: string, listener: (data: unknown) => void) => {
					listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
					return () => {
						listeners.set(
							channel,
							(listeners.get(channel) ?? []).filter((f) => f !== listener),
						);
					};
				},
			},
		} as unknown as ExtensionAPI;
		const registered = () =>
			(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls
				.map(([, config]) => (config as { models?: PiProviderModel[] }).models)
				.filter((models): models is PiProviderModel[] => !!models && models.length > 0)
				.map((models) => models.map((m) => Object.fromEntries(Object.entries(m))));
		const emit = async (event: string, ...args: unknown[]) => {
			for (const handler of handlers.get(event) ?? []) await handler(...args);
		};
		const ask = () => {
			if (!bridge) {
				pi.events.emit(PROVIMUX_BRIDGE_CHANNEL, {
					kind: "discover",
					version: PROVIMUX_BRIDGE_VERSION,
					agentDir,
					instanceScope,
					reply: (b: ProvimuxBridgeV5) => {
						bridge = b;
						b.onStartupUpdate(snapshotRoutes);
					},
				});
			}
			snapshotRoutes();
			return bridge!;
		};
		return { pi, registered, told, emit, ask };
	}

	function serve(catalog: () => string[]) {
		const reads: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			reads.push(url);
			if (url.includes("client_version"))
				return Response.json({ models: catalog().map((slug) => ({ slug, display_name: slug })) });
			if (hasProtocol3Header(init?.headers))
				return Response.json(provimuxList(catalog().map((id) => ({ id, owned_by: "openai", accounts: [] }))));
			return new Response("{}", { status: 404 });
		});
		return reads;
	}

	it("the server's list changed after the start: a second call registers the start's models, with no request", async () => {
		let catalog = ["first", "second"];
		const reads = serve(() => catalog);
		const start = piMock();
		await providerExtension(start.pi);
		expect(start.registered().map((models) => models.map((m) => m.id))).toEqual([["first", "second"]]);
		const sent = reads.length;
		expect(startRecord(agentDir)?.models?.map((m) => m.id)).toEqual(["first", "second"]);

		catalog = ["second", "third"];
		const again = piMock();
		await providerExtension(again.pi);
		expect(reads.length).toBe(sent);
		expect(again.registered()).toEqual(start.registered());
	});

	it("two SDK sessions that start together use the first read", async () => {
		const catalog = deferred<string>();
		const requested = deferred<void>();
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).includes("client_version")) {
				requested.resolve();
				const slug = await catalog.promise;
				return Response.json({ models: [{ slug, display_name: slug }] });
			}
			return Response.json(provimuxList([]));
		});
		const first = piMock();
		const second = piMock();
		const a = providerExtension(first.pi);
		await requested.promise;
		const b = providerExtension(second.pi);
		catalog.resolve("first");
		await Promise.all([a, b]);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(first.registered().map((models) => models.map((m) => m.id))).toEqual([["first"]]);
		expect(second.registered()).toEqual(first.registered());
	});

	it.each([
		{ label: "a legacy rename", providerId: "team-proxy", providerName: "Team", expectNotice: true },
		{ label: "the original defaults", providerId: "provimux", providerName: "Provimux", expectNotice: false },
	])("$label: startup delivers at most one warning per channel and registers Provimux", async (testCase) => {
		const { providerId, providerName, expectNotice } = testCase;
		const reads = serve(() => ["first"]);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const notify = vi.fn();
		const notice =
			"The provider rename option was removed. Models now register under provimux. If your gateway login is saved under the old name, run /login Provimux and remove the old entry from auth.json yourself if needed.";
		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({
				baseUrl: BASE,
				apiKey: "sk",
				apiKeyFor: BASE,
				providerId,
				providerName,
			}),
		);
		const first = piMock();
		await providerExtension(first.pi);
		await first.emit("session_start", { reason: "startup" }, { hasUI: false, ui: { notify } });
		expect(notify).not.toHaveBeenCalled();
		const tui = { hasUI: true, ui: { notify } };
		await first.emit("session_start", { reason: "startup" }, tui);
		expect(notify.mock.calls).toEqual(expectNotice ? [[notice, "warning"]] : []);
		await first.emit("session_shutdown", { reason: "reload" });
		const reloaded = piMock();
		await providerExtension(reloaded.pi);
		await reloaded.emit("session_start", { reason: "reload" }, tui);
		expect(notify.mock.calls).toEqual(expectNotice ? [[notice, "warning"]] : []);
		expect(reloaded.pi.registerProvider).toHaveBeenLastCalledWith(
			"provimux",
			expect.objectContaining({ name: "Provimux" }),
		);
		expect(warn.mock.calls.filter(([text]) => text.includes("The provider rename option was removed"))).toEqual(
			expectNotice ? [[`[pi-provimux] ${notice}`]] : [],
		);
		expect(reloaded.registered()).toEqual(first.registered());
		expect(reads).toHaveLength(2);
	});

	it("a start with no connection registers no model, and nor does a later call once a login saved one", async () => {
		rmSync(join(agentDir, CONFIG_FILE_NAME));
		const reads = serve(() => ["first"]);
		vi.spyOn(console, "info").mockImplementation(() => {});
		const start = piMock();
		await providerExtension(start.pi);
		expect(start.registered()).toEqual([]);
		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl: BASE, apiKey: "sk", apiKeyFor: BASE, claudeMessages: false }),
		);
		const again = piMock();
		await providerExtension(again.pi);
		expect(again.registered()).toEqual([]);
		expect(reads).toEqual([]);
	});

	it("a start on the saved list (the server refused) tells other extensions no route, rather than none at all", async () => {
		const endpoints = resolveEndpoints(BASE);
		saveModelsCache(
			agentDir,
			{
				models: [model("saved")],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
			},
			Date.now(),
			"sk",
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
		const start = piMock();
		await providerExtension(start.pi);
		expect(start.registered().map((models) => models.map((m) => m.id))).toEqual([["saved"]]);
		await start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		start.ask();
		await vi.waitFor(() => expect(start.told).toEqual([{ provider: "provimux", models: {} }]));
		// The saved list stays as it was: the read failed.
		expect(loadModelsCache(agentDir, BASE, "sk")?.models.map((m) => m.id)).toEqual(["saved"]);
	});

	it("a start with no saved accounts or providers.dev copy fills both from the late read", async () => {
		const endpoints = resolveEndpoints(BASE);
		saveModelsCache(
			agentDir,
			{
				models: [model("saved")],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
			},
			Date.now(),
			"sk",
		);
		const entry = "acme/acme-small" as Ref;
		const data = exampleDataset();
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const published = gatewayReadingsAnswer(data, url, init);
			if (published) return published;
			await new Promise((resolve) => setTimeout(resolve, 4_500));
			if (url.includes("client_version")) return Response.json({ models: [{ slug: "late", display_name: "late" }] });
			const list = provimuxList([
				{
					id: "late",
					owned_by: "openai",
					accounts: [{ provider: "codex", kind: "oauth", expected: entry, answered: [] }],
				},
			]);
			Object.assign(list.data[0]!.accounts[0]!, { keeper_pin: ["responses"] });
			return Response.json(list);
		});
		const start = piMock();
		await providerExtension(start.pi);
		await start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		start.ask();
		await vi.waitFor(() => expect(start.told).toEqual([{ provider: "provimux", models: {} }]));
		await vi.waitFor(() => expect(start.told).toHaveLength(2), { timeout: 6_000 });
		const told = (start.told[1] as { models: Record<string, ModelRouteView> }).models;
		expect(Object.keys(told)).toEqual(["late"]);
		// The live row reaches Keeper with what the gateway pins on it.
		expect(told.late!.accounts.map((account) => account.keeperPin)).toEqual([["responses"]]);
		// The models as registered at the start, from the saved list.
		expect(start.registered().map((models) => models.map((m) => m.id))).toEqual([["saved"]]);
		expect(startRecord(agentDir)?.sources?.read).toBe(true);
		expect(startRecord(agentDir)?.catalog.lookup(entry)).toBeDefined();
		expect(startRecord(agentDir)?.catalog.hasProvider("acme")).toBe(true);
	}, 15_000);

	it("reload during the wait saves the late list and dataset without filling over saved accounts or prices", async () => {
		const entry = "acme/acme-small" as Ref;
		const nextEntry = "late/entry" as Ref;
		const v1 = exampleDataset();
		const next = withEntry(withServiceTiers(exampleDataset(), entry), nextEntry);
		v1.meta = { ...v1.meta, dataset_version: "v1", generated_at: "2026-12-01T00:00:00Z" };
		next.meta = { ...next.meta, dataset_version: "next", generated_at: "2026-12-02T00:00:00Z" };
		const late = deferred<void>();
		let published = v1;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (published === v1) return gatewayReadingsAnswer(v1, url, init)!;
			await late.promise;
			const answer = gatewayReadingsAnswer(next, url, init);
			if (answer) return answer;
			if (url.includes("client_version")) return Response.json({ models: [{ slug: "c", display_name: "c" }] });
			return Response.json(
				provimuxList([
					{
						id: "c",
						owned_by: "openai",
						accounts: [{ provider: "codex", kind: "oauth", expected: entry, answered: [nextEntry] }],
					},
				]),
			);
		});
		const preSeed = gatewayReadingsClient({ agentDir, now: () => Date.now() - 172_800_000 });
		await preSeed.ensureProviders(["acme"]);
		published = next;
		const endpoints = resolveEndpoints(BASE);
		saveModelsCache(
			agentDir,
			{
				models: [model("saved", { route: [account(entry, { "cache.retention": "1h" })] })],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
			},
			Date.now(),
			"sk",
		);

		const price = (ref: Ref) => {
			const attempt: ConfirmedAttempt = {
				version: 3,
				providerId: "provimux",
				modelId: "saved",
				registeredApi: "openai-responses",
				operation: "ordinary",
				protocolNegotiated: true,
				dispatchAt: "2026-12-03T00:00:00Z",
				completedAt: "2026-12-03T00:00:00Z",
				receipt: answeredAttempt({ entry: ref, api: "responses" }),
				auth: null,
				sentBody: undefined,
				sentServiceTier: null,
				usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
				stopReason: "stop",
			};
			const settled = settleConfirmedAttempt(startRecord(agentDir)!.catalog, attempt);
			return settled?.priceUnknown ? undefined : settled?.cost.input;
		};
		const first = piMock();
		await providerExtension(first.pi);
		expect(price(entry)).toBe(0.5);
		await first.emit("session_shutdown", { reason: "reload" });
		const reloaded = piMock();
		await providerExtension(reloaded.pi);
		const notify = vi.fn();
		await reloaded.emit("session_start", { reason: "reload" }, { ui: { notify } });
		reloaded.ask();
		late.resolve();
		await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("Restart Pi"), "info"));

		expect(loadModelsCache(agentDir, BASE, "sk")?.models.map((m) => m.id)).toEqual(["c"]);
		const diskCatalog = new ReadingsClient({ agentDir, offline: () => true }).getCatalog();
		expect(diskCatalog.snapshot?.dataset_version).toBe("next");
		expect(reloaded.registered()).toEqual(first.registered());
		expect(reloaded.told).toEqual([
			{ provider: "provimux", models: {} },
			{ provider: "provimux", models: {} },
		]);
		expect(startRecord(agentDir)?.protocol).toEqual({ supported: true, version: 3 });
		expect(price(entry)).toBe(0.5);
		expect(price(nextEntry)).toBeUndefined();
		expect(startRecord(agentDir)!.catalog.snapshot?.dataset_version).toBe("v1");
	}, 10_000);

	it("slow start on a saved list with routes reports unreachable until late read recovers Protocol 3 headers and attribution", async () => {
		const entry = "acme/acme-small" as Ref;
		const liveAcct = marker("late-live");
		const data = exampleDataset();
		const late = deferred<void>();
		let blockGateway = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const pd = gatewayReadingsAnswer(data, url, init);
			if (pd) return pd;
			if (blockGateway) await late.promise;
			if (url.includes("client_version")) {
				return Response.json({
					models: [
						{ slug: "saved", display_name: "saved" },
						{ slug: "added-later", display_name: "added-later" },
					],
				});
			}
			const list = provimuxList([
				{
					id: "saved",
					owned_by: "anthropic",
					accounts: [
						{
							provider: "claude",
							kind: "oauth",
							account: liveAcct,
							expected: entry,
							answered: [entry],
							adds: { "cache.retention": "1h" },
						},
					],
				},
				{
					id: "added-later",
					owned_by: "openai",
					accounts: [{ provider: "codex", kind: "oauth", expected: entry, answered: [] }],
				},
			]);
			// The gateway pins both formats, and Claude Messages on the saved model's account.
			Object.assign(list.data[0]!.accounts[0]!, { keeper_pin: ["messages"] });
			return Response.json({ ...list, keeper_pin: ["messages", "responses"] });
		});
		await gatewayReadingsClient({ agentDir }).ensureProviders(["acme"]);
		blockGateway = true;

		const endpoints = resolveEndpoints(BASE);
		saveModelsCache(
			agentDir,
			{
				models: [
					model("saved", {
						api: "anthropic-messages",
						contextWindow: 200_000,
						maxTokens: 1000,
						route: [account(entry, { "cache.retention": "1h" })],
					}),
				],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
			},
			Date.now(),
			"sk",
		);

		const start = piMock();
		const notify = vi.fn();
		const outcomes: ConfirmedTurnOutcomeEvent[] = [];
		let bridge: ProvimuxBridgeV5 | undefined;
		let updates = 0;
		try {
			await providerExtension(start.pi);
			await start.emit("session_start", { reason: "startup" }, { ui: { notify } });
			start.pi.events.emit(PROVIMUX_BRIDGE_CHANNEL, {
				kind: "discover",
				version: PROVIMUX_BRIDGE_VERSION,
				agentDir,
				reply: (b: ProvimuxBridgeV5) => {
					bridge = b;
					b.onStartupUpdate(() => updates++);
					b.onConfirmedTurnOutcome((ev) => outcomes.push(ev));
				},
			});
			expect(bridge).toBeDefined();
			expect(bridge!.getCapabilities()).toMatchObject({
				protocol: { supported: false, reason: "unreachable" },
				keeperPinFormats: [],
				keeperFetchSupportedApis: [],
			});
			expect(bridge!.getModelRoute("saved")).toBeUndefined();

			const rawRegistered = (start.pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls
				.map(([, config]) => (config as { models?: Array<Record<string, unknown>> }).models)
				.filter((ms): ms is Array<Record<string, unknown>> => Boolean(ms?.length));
			expect(rawRegistered).toHaveLength(1);
			const savedModel: Record<string, unknown> = { ...rawRegistered[0]![0]!, provider: "provimux" };
			for (const sym of Object.getOwnPropertySymbols(rawRegistered[0]![0]!)) {
				(savedModel as Record<PropertyKey, unknown>)[sym] = (rawRegistered[0]![0]! as Record<PropertyKey, unknown>)[
					sym
				];
			}
			const pinnedBaseUrl = savedModel.baseUrl;

			const sendTurn = async (reqId: string) => {
				let sentProtocol: string | null = null;
				const receipt = answeredAttempt({ request_id: reqId, account: liveAcct, entry, api: "messages" });
				const turnFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
					sentProtocol = new Headers(init?.headers).get("x-provimux-protocol");
					const frames = [
						{
							type: "message_start",
							message: {
								id: reqId,
								type: "message",
								role: "assistant",
								model: "saved",
								content: [],
								stop_reason: null,
								usage: { input_tokens: 10, output_tokens: 0 },
							},
						},
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
						{ type: "content_block_stop", index: 0 },
						{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
						{ type: "message_stop" },
					];
					const body =
						(sentProtocol === "3" ? sseAnsweredFrame(receipt) : "") +
						frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join("");
					return new Response(body, {
						status: 200,
						headers: { "content-type": "text/event-stream", "X-Provimux-Request-Id": reqId },
					});
				}) as typeof fetch;
				const stream = (getApiProvider("anthropic-messages") as any).stream(
					savedModel,
					normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 0 }] }),
					{ apiKey: "sk", maxRetries: 0, fetch: turnFetch },
				);
				const msg = await stream.result();
				return { sentProtocol, msg };
			};

			// While late read is pending: fail-closed (no Protocol 3 header, unattributed).
			const before = await sendTurn("req-before-late");
			expect(before.sentProtocol).toBeNull();
			expect(confirmedAttemptOf(before.msg)).toMatchObject({
				protocolNegotiated: false,
				receipt: null,
				unattributedReason: "protocol_unnegotiated",
			});
			expect(outcomes.at(-1)).toMatchObject({ kind: "unattributed_ordinary", reason: "protocol_unnegotiated" });

			// Late live read completes: recovers Protocol 3 negotiation & keeper-pin without filling over the saved route.
			late.resolve();
			await vi.waitFor(() => expect(bridge!.getCapabilities().protocol).toEqual({ supported: true, version: 3 }));
			expect(updates).toBeGreaterThanOrEqual(1);
			expect(bridge!.getCapabilities().keeperPinFormats).toEqual(["messages", "responses"]);
			// The Codex stream this start loaded sends a pinned body plain, so Keeper may use the Codex format.
			expect(bridge!.getCapabilities().keeperFetchSupportedApis).toEqual([PROVIMUX_CODEX_API]);
			expect(bridge!.getCapabilities().sessionRouteSupported).toBe(true);
			expect(bridge!.getAllModelRoutes().size).toBe(0);
			// The live row is another account than the saved route's (a Claude login, not the saved Codex one), so it reaches
			// neither Keeper nor its per-account pin until a restart.
			expect(bridge!.getModelRoute("saved")?.accounts).toEqual([]);
			expect(bridge!.getModelRoute("added-later")).toBeUndefined();
			expect(start.registered().map((ms) => ms.map((m) => m.id))).toEqual([["saved"]]);
			expect(savedModel.baseUrl).toBe(pinnedBaseUrl);

			// Subsequent turn sends X-Provimux-Protocol: 3 and commits attributed outcome.
			const after = await sendTurn("req-after-late");
			expect(after.sentProtocol).toBe("3");
			expect(confirmedAttemptOf(after.msg)?.receipt).toMatchObject({
				request_id: "req-after-late",
				account: liveAcct,
				entry,
			});
			expect(outcomes.at(-1)).toMatchObject({
				kind: "attributed",
				modelId: "saved",
				operation: "ordinary",
				receipt: { request_id: "req-after-late", account: liveAcct, entry },
			});
		} finally {
			late.resolve();
			await start.emit("session_shutdown", { reason: "quit" });
		}
	}, 15_000);

	describe("a list that comes after the start's wait, in a window started from the saved list", () => {
		const entry = "acme/acme-small" as Ref;
		/**
		 * The protocol-3 list: each model with one Codex subscription named by `seeds`, expected on `entry` with no answer
		 * unless `forecast` says otherwise, and the `keeper_pin` of `pins`.
		 */
		const listOf = (
			seeds: Record<string, string>,
			pins: Record<string, unknown> = {},
			forecast: Pick<RowSpec, "answered" | "expected"> = {},
		) => {
			const list = provimuxList(
				Object.entries(seeds).map(([id, seed]) => ({
					id,
					owned_by: "openai",
					accounts: [
						{ provider: "codex", kind: "oauth" as const, account: marker(seed), expected: entry, ...forecast },
					],
				})),
			);
			for (const listed of list.data) {
				if (Object.hasOwn(pins, listed.id)) Object.assign(listed.accounts[0]!, { keeper_pin: pins[listed.id] });
			}
			return list;
		};
		const SEED = listOf({ kept: "kept", changed: "changed", dropped: "dropped" });

		/**
		 * A gateway serving `seed` (`SEED` by default) until the first start has saved it, then, in a new process, `late`
		 * for the start key: held until `release()`, so the start registers the saved list; its Codex model list names
		 * `late.ids`, or answers as `late.models` does. Another key gets `forKey` at once. `cliArgs` are on Pi's command line
		 * for the late start only.
		 */
		async function lateWindow(
			late: { ids: string[]; list: () => Response; models?: () => Promise<Response> },
			{
				seed: seedList = SEED,
				forKey = {},
				cliArgs = [],
			}: { seed?: typeof SEED; forKey?: Record<string, () => Response>; cliArgs?: string[] } = {},
		) {
			const seedIds = seedList.data.map((listed) => listed.id);
			const data = exampleDataset();
			const held = deferred<void>();
			let phase: "seed" | "late" = "seed";
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const published = gatewayReadingsAnswer(data, url, init);
				if (published) return published;
				const key = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
				if (url.includes("client_version")) {
					if (phase === "late" && late.models) return late.models();
					const ids = phase === "seed" ? seedIds : late.ids;
					return Response.json({ models: ids.map((slug) => ({ slug })) });
				}
				if (phase === "seed") return Response.json(seedList);
				if (forKey[key]) return forKey[key]();
				await held.promise;
				return late.list();
			});
			const seed = piMock();
			await providerExtension(seed.pi);
			await seed.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
			await seed.emit("session_shutdown", { reason: "quit" });
			expect(loadModelsCache(agentDir, BASE, "sk")?.models.map((m) => m.id)).toEqual(seedIds);
			resetStartRecords();
			phase = "late";

			const start = piMock();
			const argv = [...process.argv];
			process.argv.push(...cliArgs);
			try {
				await providerExtension(start.pi);
			} finally {
				process.argv.splice(0, process.argv.length, ...argv);
			}
			const bridge = start.ask();
			let updates = 0;
			bridge.onStartupUpdate(() => updates++);
			return {
				start,
				bridge: () => bridge,
				updates: () => updates,
				release: () => held.resolve(),
			};
		}

		/** A session start whose provider key is Pi's runtime key `apiKey` (`--api-key`). */
		const runtimeKey = (apiKey: string) =>
			({
				hasUI: true,
				ui: { notify: vi.fn() },
				model: { provider: "provimux", id: "kept" },
				modelRegistry: {
					getProviderAuthStatus: () => ({ source: "runtime" }),
					getAll: () => [{ provider: "provimux", id: "kept" }],
					getApiKeyAndHeaders: async () => ({ ok: true, apiKey }),
				},
			}) as unknown as ExtensionContext;

		const accountsOf = (bridge: ProvimuxBridgeV5, id: string) =>
			bridge
				.getModelRoute(id)
				?.accounts.map((row) => ({ account: row.forecast?.account, keeperPin: row.keeperPin }));

		function watchPins(bridge: ProvimuxBridgeV5) {
			const seen: string[] = [];
			const capture = () => {
				seen.push(...bridge.getCapabilities().keeperPinFormats);
				for (const route of bridge.getAllModelRoutes().values()) {
					for (const row of route.accounts) seen.push(...row.keeperPin);
				}
			};
			bridge.onStartupUpdate(capture);
			capture();
			return seen;
		}

		it.each([
			"cancel",
			"newer save",
		] as const)("a late pinned list loses to %s, even after the one-shot wait times out", async (reason) => {
			const late = listOf({ kept: "kept" }, { kept: ["responses"] });
			const window = await lateWindow(
				{ ids: ["kept"], list: () => Response.json({ ...late, keeper_pin: ["responses"] }) },
				{ forKey: { newer: () => Response.json(listOf({ kept: "newer" })) } },
			);
			const state = processStart(agentDir, () => {});
			const pins = watchPins(window.bridge());
			try {
				await window.start.emit("session_start", { reason: "startup" }, runtimeKey("sk"));
				expect(window.start.registered()[0].map((m) => m.id)).toEqual(["kept", "changed", "dropped"]);
				vi.useFakeTimers();
				const waiting = waitForPendingStartRead(state);
				await vi.advanceTimersByTimeAsync(START_READ_WAIT_MS);
				expect(await waiting).toBe("unsaved");
				vi.useRealTimers();
				if (reason === "cancel") {
					state.pending!.abort();
				} else {
					await readAndSaveList({
						agentDir,
						startState: state,
						listReads: new ListReadCoordinator(),
						fastMode: new FastModeController(false),
						connection: { baseUrlInput: BASE, apiKey: "newer" },
					});
				}
				const key = reason === "cancel" ? "sk" : "newer";
				const saved = loadModelsCache(agentDir, BASE, key);
				expect(saved).not.toBeNull();
				window.release();
				expect(await state.pending!.promise).toBe(false);
				expect(loadModelsCache(agentDir, BASE, key)).toEqual(saved);
				expect(window.bridge().getModelRoute("kept")).toBeUndefined();
				expect(window.bridge().getCapabilities().keeperPinFormats).toEqual([]);
				expect(pins).toEqual([]);
			} finally {
				vi.useRealTimers();
				window.release();
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		it.each([
			"registry first",
			"fallback first",
		])("keeps a late pin hidden throughout the key lookup (%s)", async (order) => {
			const late = listOf({ kept: "kept" }, { kept: ["responses"] });
			const window = await lateWindow(
				{ ids: ["kept"], list: () => Response.json({ ...late, keeper_pin: ["responses"] }) },
				{
					cliArgs: ["--api-key", "runtime"],
					forKey: { runtime: () => Response.json(listOf({ kept: "runtime" })) },
				},
			);
			const other = piMock();
			const ctx = runtimeKey("runtime");
			const lookup = holdKeyLookup(ctx);
			try {
				await providerExtension(other.pi);
				const bridges = [window.bridge(), other.ask()];
				const pins = bridges.map(watchPins);
				const fallback = () => other.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
				if (order === "fallback first") {
					await fallback();
					for (const bridge of bridges) expect(bridge.getCapabilities().rebindPending).toBe(false);
				}

				const updates = window.updates();
				const checking = window.start.emit("session_start", { reason: "startup" }, ctx);
				await lookup.entered;
				const pendingUpdates = window.updates() - updates;
				window.release();
				expect(await processStart(agentDir, () => {}).pending!.promise).toBe(true);
				const waiting = order === "registry first" ? fallback() : undefined;
				// Let the registry-less session reach the unresolved key check.
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(pins).toEqual([[], []]);
				for (const bridge of bridges) {
					expect(bridge.getCapabilities().rebindPending).toBe(true);
					expect(bridge.getCapabilities().getAuthHeaders()).toBeNull();
					expect(bridge.getModelRoute("kept")).toBeUndefined();
				}
				if (order === "fallback first") expect(pendingUpdates).toBeGreaterThan(0);
				lookup.release();
				await Promise.all([checking, waiting]);
				for (const bridge of bridges) {
					expect(accountsOf(bridge, "kept")).toEqual([{ account: marker("runtime"), keeperPin: [] }]);
					expect(bridge.getCapabilities().getAuthHeaders()).toEqual({ Authorization: "Bearer runtime" });
				}
				expect(pins).toEqual([[], []]);
			} finally {
				lookup.release();
				window.release();
				await other.emit("session_shutdown", { reason: "quit" });
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		it("isolates live pins across two instance scopes in the same folder when one changes keys", async () => {
			const startup = listOf({ kept: "startup" }, { kept: ["responses"] });
			const data = exampleDataset();
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const readings = gatewayReadingsAnswer(data, String(input), init);
				if (readings) return readings;
				if (String(input).includes("client_version")) return Response.json({ models: [{ slug: "kept" }] });
				if (hasProtocol3Header(init?.headers)) {
					return new Headers(init?.headers).get("authorization") === "Bearer runtime"
						? Response.json(listOf({ kept: "runtime" }))
						: Response.json({ ...startup, keeper_pin: ["responses"] });
				}
				return new Response(null, { status: 404 });
			});
			const a = piMock("a");
			const b = piMock("b");
			await createProvimuxExtension({ agentDir, instanceScope: "a" })(a.pi);
			await createProvimuxExtension({ agentDir, instanceScope: "b" })(b.pi);
			const original = a.ask();
			const rebound = b.ask();
			const pins = watchPins(rebound);
			await Promise.all([
				a.emit("session_start", {}, runtimeKey("sk")),
				b.emit("session_start", {}, runtimeKey("runtime")),
			]);
			expect(accountsOf(original, "kept")).toEqual([{ account: marker("startup"), keeperPin: ["responses"] }]);
			expect(accountsOf(rebound, "kept")).toEqual([{ account: marker("runtime"), keeperPin: [] }]);
			expect(pins).toEqual([]);
			expect(a.registered()[0].map((m) => m.id)).toEqual(["kept"]);
			expect(b.registered()[0].map((m) => m.id)).toEqual(["kept"]);
			await a.emit("session_shutdown", { reason: "quit" });
			await b.emit("session_shutdown", { reason: "quit" });
		});

		it("an empty gateway list registers the provider alone and settles without looking up a model", async () => {
			serve(() => []);
			const start = piMock();
			await providerExtension(start.pi);
			const bridge = start.ask();
			const pins = watchPins(bridge);
			const getApiKeyAndHeaders = vi.fn();
			await start.emit(
				"session_start",
				{ reason: "startup" },
				{
					ui: { notify: vi.fn() },
					modelRegistry: {
						getProviderAuthStatus: () => ({ source: "runtime" }),
						getAll: () => [],
						getApiKeyAndHeaders,
					},
				},
			);
			expect(start.pi.registerProvider).toHaveBeenCalledTimes(1);
			expect(start.registered()).toEqual([]);
			expect(getApiKeyAndHeaders).not.toHaveBeenCalled();
			expect(bridge.getCapabilities().rebindPending).toBe(false);
			expect(bridge.getAllModelRoutes().size).toBe(0);
			expect(pins).toEqual([]);
			await start.emit("session_shutdown", { reason: "quit" });
		});

		it("starts offline with no saved models, keeps login available and advertises no pins", async () => {
			process.env.PI_OFFLINE = "1";
			const fetch = vi.spyOn(globalThis, "fetch");
			const start = piMock();
			await providerExtension(start.pi);
			const bridge = start.ask();
			const pins = watchPins(bridge);
			await start.emit("session_start", { reason: "startup" }, runtimeKey("runtime"));
			expect(start.pi.registerProvider).toHaveBeenCalledWith(
				"provimux",
				expect.objectContaining({ oauth: expect.anything() }),
			);
			expect(start.registered()).toEqual([]);
			expect(fetch).not.toHaveBeenCalled();
			expect(bridge.getCapabilities().protocol).toEqual({ supported: false, reason: "offline_no_protocol_3" });
			expect(bridge.getAllModelRoutes().size).toBe(0);
			expect(pins).toEqual([]);
			await start.emit("session_shutdown", { reason: "quit" });
		});

		it("the same list, late: every model takes its live accounts, keeper_pin included, and Keeper is told", async () => {
			const late = listOf({ kept: "kept", changed: "changed", dropped: "dropped" }, { kept: ["responses"] });
			const window = await lateWindow({
				ids: ["kept", "changed", "dropped"],
				list: () => Response.json({ ...late, keeper_pin: ["responses"] }),
			});
			try {
				await window.start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
				expect(window.start.registered().map((models) => models.map((m) => m.id))).toEqual([
					["kept", "changed", "dropped"],
				]);
				expect(window.bridge().getCapabilities().protocol).toEqual({ supported: false, reason: "unreachable" });
				expect(window.bridge().getModelRoute("kept")).toBeUndefined();
				const before = window.updates();

				window.release();
				await vi.waitFor(() =>
					expect(window.bridge().getCapabilities().protocol).toEqual({ supported: true, version: 3 }),
				);
				expect(window.updates()).toBeGreaterThan(before);
				expect(window.bridge().getCapabilities()).toMatchObject({
					keeperPinFormats: ["responses"],
					keeperFetchSupportedApis: [PROVIMUX_CODEX_API],
				});
				expect(accountsOf(window.bridge(), "kept")).toEqual([
					{ account: marker("kept"), keeperPin: ["responses"] },
				]);
				expect(accountsOf(window.bridge(), "changed")).toEqual([{ account: marker("changed"), keeperPin: [] }]);
				expect(window.bridge().getModelRoute("kept")?.ownedBy).toBe("openai");
				expect([...window.bridge().getAllModelRoutes().keys()].sort()).toEqual(["changed", "dropped", "kept"]);
			} finally {
				window.release();
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		it("a list that changed some models: those keep no accounts until a restart; the rest take theirs", async () => {
			// `changed` is answered by another account now, `dropped` is gone, `added` is new.
			const late = listOf(
				{ kept: "kept", changed: "another", added: "added" },
				{ kept: ["responses"], changed: ["responses"] },
			);
			const window = await lateWindow({
				ids: ["kept", "changed", "added"],
				list: () => Response.json({ ...late, keeper_pin: ["responses"] }),
			});
			try {
				await window.start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
				window.release();
				await vi.waitFor(() =>
					expect(window.bridge().getCapabilities().protocol).toEqual({ supported: true, version: 3 }),
				);
				expect(accountsOf(window.bridge(), "kept")).toEqual([
					{ account: marker("kept"), keeperPin: ["responses"] },
				]);
				expect(accountsOf(window.bridge(), "changed")).toEqual([]);
				expect(window.bridge().getModelRoute("changed")?.ownedBy).toBeNull();
				expect(accountsOf(window.bridge(), "dropped")).toEqual([]);
				expect(window.bridge().getModelRoute("added")).toBeUndefined();
				expect([...window.bridge().getAllModelRoutes().keys()]).toEqual(["kept"]);
			} finally {
				window.release();
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		it("after an --api-key rebind, the start key's late list hands over nothing, even where it matches", async () => {
			const late = listOf({ kept: "kept", changed: "changed", dropped: "dropped" }, { kept: ["responses"] });
			const runtime = listOf({ kept: "runtime" });
			const window = await lateWindow(
				{ ids: ["kept", "changed", "dropped"], list: () => Response.json({ ...late, keeper_pin: ["responses"] }) },
				{ forKey: { "sk-runtime": () => Response.json(runtime) } },
			);
			try {
				await window.start.emit("session_start", { reason: "startup" }, runtimeKey("sk-runtime"));
				expect(startRecord(agentDir)?.connection?.apiKey).toBe("sk-runtime");
				expect(accountsOf(window.bridge(), "kept")).toEqual([{ account: marker("runtime"), keeperPin: [] }]);
				const pending = processStart(agentDir, () => {}).pending?.promise;
				window.release();
				expect(await pending).toBe(true);
				expect(accountsOf(window.bridge(), "kept")).toEqual([{ account: marker("runtime"), keeperPin: [] }]);
				expect(window.bridge().getModelRoute("changed")?.accounts).toEqual([]);
				expect(window.bridge().getCapabilities().keeperPinFormats).toEqual([]);
			} finally {
				window.release();
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		it.each([
			[
				"the runtime key's list on protocol 3: the runtime key's gateway",
				() => Response.json(listOf({ kept: "runtime" })),
				{ baseUrl: `${BASE}/`, origin: BASE, apiKey: "sk-runtime" },
			],
			[
				"the runtime key's list without protocol 3: none",
				() => Response.json({ object: "list", data: listOf({ kept: "runtime" }).data }),
				null,
			],
		] as const)(
			"after an --api-key rebind, the start key's late list leaves the readings mirror the rebind set (%s)",
			async (_name, runtime, mirror) => {
				const window = await lateWindow(
					{ ids: ["kept", "changed", "dropped"], list: () => Response.json(SEED) },
					{ forKey: { "sk-runtime": runtime } },
				);
				try {
					await window.start.emit("session_start", { reason: "startup" }, runtimeKey("sk-runtime"));
					const state = processStart(agentDir, () => {});
					expect(state.readingsMirror).toEqual(mirror);
					const pending = state.pending?.promise;
					window.release();
					expect(await pending).toBe(true);
					expect(state.readingsMirror).toEqual(mirror);
				} finally {
					window.release();
					await window.start.emit("session_shutdown", { reason: "quit" });
				}
			},
			20_000,
		);

		it("after an --api-key rebind, a start read that fails after its list leaves the rebind's mirror, not the one before the start", async () => {
			const listServed = deferred<void>();
			const window = await lateWindow(
				{
					ids: ["kept", "changed", "dropped"],
					list: () => {
						listServed.resolve();
						return Response.json(SEED);
					},
					// The start key's Codex model list is refused only once its Protocol-3 list has been read.
					models: async () => {
						await listServed.promise;
						await new Promise((resolve) => setTimeout(resolve, 50));
						return new Response("unauthorized", { status: 401 });
					},
				},
				{ forKey: { "sk-runtime": () => Response.json(listOf({ kept: "runtime" })) } },
			);
			try {
				await window.start.emit("session_start", { reason: "startup" }, runtimeKey("sk-runtime"));
				const state = processStart(agentDir, () => {});
				const rebound = state.readingsMirror;
				expect(rebound).toEqual({ baseUrl: `${BASE}/`, origin: BASE, apiKey: "sk-runtime" });
				const pending = state.pending?.promise;
				window.release();
				// The start read failed: it neither pointed the mirror at the start key nor put back the start's `null`.
				expect(await pending).toBe(false);
				expect(state.readingsMirror).toBe(rebound);
			} finally {
				window.release();
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		describe("D-1: a late list that differs from the saved one only in what its accounts answered", () => {
			const other = "acme/acme-large";
			const lateNotices = (notify: ReturnType<typeof vi.fn>) =>
				notify.mock.calls.filter(([message]) => String(message).includes("came after the start"));

			/** A window started from the saved `seed` forecast of `kept`, which reads `late` for it after the wait. */
			async function answeredWindow(
				seed: Pick<RowSpec, "answered" | "expected">,
				late: Pick<RowSpec, "answered" | "expected">,
			) {
				const list = { ...listOf({ kept: "kept" }, { kept: ["responses"] }, late), keeper_pin: ["responses"] };
				const window = await lateWindow(
					{ ids: ["kept"], list: () => Response.json(list) },
					{ seed: listOf({ kept: "kept" }, {}, seed) },
				);
				const notify = vi.fn();
				await window.start.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify } });
				expect(window.bridge().getModelRoute("kept")).toBeUndefined();
				const state = processStart(agentDir, () => {});
				const pending = state.pending?.promise;
				window.release();
				expect(await pending).toBe(true);
				return { ...window, notify, state };
			}

			it.each([
				["saved before any answer, answered since on the expected entry", { answered: [] }, { answered: [entry] }],
				[
					"saved answered on the expected entry, read from a restarted gateway",
					{ answered: [entry] },
					{ answered: [] },
				],
			])(
				"%s: the model takes its accounts, keeper_pin and owner, and no change is said",
				async (_name, seed, late) => {
					const window = await answeredWindow(seed, late);
					try {
						expect(window.bridge().getCapabilities()).toMatchObject({
							protocol: { supported: true, version: 3 },
							keeperPinFormats: ["responses"],
						});
						expect(accountsOf(window.bridge(), "kept")).toEqual([
							{ account: marker("kept"), keeperPin: ["responses"] },
						]);
						expect(window.bridge().getModelRoute("kept")?.ownedBy).toBe("openai");
						expect(window.state.notice).toBeUndefined();
						expect(lateNotices(window.notify)).toEqual([]);
					} finally {
						window.release();
						await window.start.emit("session_shutdown", { reason: "quit" });
					}
				},
				20_000,
			);

			it.each([
				[
					"saved before any answer, answered since on another entry",
					{ answered: [] },
					{ answered: [other] },
					other,
				],
				[
					"saved answered with none expected, read from a restarted gateway",
					{ answered: [entry], expected: null },
					{ answered: [], expected: null },
					"no entry",
				],
			])(
				"%s: the model keeps no accounts until a restart, and the change is said",
				async (_name, seed, late, now) => {
					const window = await answeredWindow(seed, late);
					try {
						expect(window.bridge().getCapabilities().protocol).toEqual({ supported: true, version: 3 });
						expect(accountsOf(window.bridge(), "kept")).toEqual([]);
						expect(window.bridge().getModelRoute("kept")?.ownedBy).toBeNull();
						expect(window.bridge().getAllModelRoutes().size).toBe(0);
						const [[notice]] = lateNotices(window.notify) as [[string]];
						expect(notice).toContain(
							`accounts subscription (${entry}, adds nothing) → subscription (${now}, adds nothing)`,
						);
						expect(lateNotices(window.notify)).toHaveLength(1);
					} finally {
						window.release();
						await window.start.emit("session_shutdown", { reason: "quit" });
					}
				},
				20_000,
			);
		});

		it("a start held for --api-key keeps the late list until the key proves the start's; then only unchanged models take accounts", async () => {
			const late = listOf({ kept: "kept", changed: "another" }, { kept: ["responses"] });
			const window = await lateWindow(
				{ ids: ["kept", "changed"], list: () => Response.json({ ...late, keeper_pin: ["responses"] }) },
				{ cliArgs: ["--api-key", "sk"] },
			);
			try {
				const pending = processStart(agentDir, () => {}).pending?.promise;
				window.release();
				expect(await pending).toBe(true);
				// The late list came before the session start settled the key: held, nothing reaches Keeper.
				expect(startRecord(agentDir)?.protocol).toEqual({ supported: false, reason: "rebind_pending" });
				expect(window.bridge().getCapabilities().keeperPinFormats).toEqual([]);
				expect(window.bridge().getModelRoute("kept")).toBeUndefined();

				await window.start.emit("session_start", { reason: "startup" }, runtimeKey("sk"));
				expect(window.bridge().getCapabilities()).toMatchObject({
					protocol: { supported: true, version: 3 },
					keeperPinFormats: ["responses"],
				});
				expect(accountsOf(window.bridge(), "kept")).toEqual([
					{ account: marker("kept"), keeperPin: ["responses"] },
				]);
				expect(accountsOf(window.bridge(), "changed")).toEqual([]);
				expect(accountsOf(window.bridge(), "dropped")).toEqual([]);
				expect(startRecord(agentDir)?.listsCredentials).toBe(true);
			} finally {
				window.release();
				await window.start.emit("session_shutdown", { reason: "quit" });
			}
		}, 20_000);

		it.each([
			// A list that could not be read leaves the start's own sources; one read without protocol 3 replaces them.
			["a 503", () => new Response("busy", { status: 503 }), "unreachable", true],
			[
				"a list without protocol 3",
				() => Response.json({ object: "list", data: listOf({ kept: "kept" }).data }),
				"not_protocol_3",
				false,
			],
		] as const)(
			"a late read that confirms nothing (%s) leaves the window unconfirmed",
			async (_name, list, reason, keptSources) => {
				const window = await lateWindow({ ids: ["kept"], list });
				try {
					await window.start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
					const startSources = startRecord(agentDir)?.sources;
					const pending = processStart(agentDir, () => {}).pending?.promise;
					window.release();
					await pending;
					expect(startRecord(agentDir)?.sources === startSources).toBe(keptSources);
					const capabilities = window.bridge().getCapabilities();
					expect(capabilities.protocol).toEqual({ supported: false, reason });
					expect(capabilities).toMatchObject({ keeperPinFormats: [], keeperFetchSupportedApis: [] });
					expect(window.bridge().getModelRoute("kept")).toBeUndefined();
					expect(window.bridge().getAllModelRoutes().size).toBe(0);
				} finally {
					window.release();
					await window.start.emit("session_shutdown", { reason: "quit" });
				}
			},
			20_000,
		);
	});

	it("a start that read the list tells its routes, the same in a later session, with no request", async () => {
		const reads = serve(() => ["first"]);
		const start = piMock();
		await providerExtension(start.pi);
		await start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		start.ask();
		await vi.waitFor(() => expect(start.told).toHaveLength(1));
		const sent = reads.length;
		const again = piMock();
		await providerExtension(again.pi);
		await again.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		again.ask();
		await vi.waitFor(() => expect(again.told).toEqual(start.told));
		expect(reads.length).toBe(sent);
	});

	describe("the gateway's readings, the only ones read: where, when, and never from providers.dev", () => {
		const entry = "acme/acme-small" as Ref;
		const GATEWAY_ROOT = `${BASE}/`;
		const STALE_NOTICE = `Provimux readings at ${GATEWAY_ROOT} are older than the local cache; keeping local readings for 15 min.`;
		type ReadingsAnswer = "served" | "unavailable" | "disabled" | "no-mirror" | "refused";
		/** Every request a test sent anywhere but a local gateway: none may be, providers.dev least of all. */
		const strays: string[] = [];
		afterEach(() => {
			expect(strays.splice(0)).toEqual([]);
		});

		/**
		 * A Provimux gateway at any local address, holding `data` as its readings and answering them as `readings` says.
		 * A key in `withRoutes` lists one account priced by `acme`, so its read asks readings.
		 */
		function serveGateway(options: {
			readings?: ReadingsAnswer;
			data?: ReturnType<typeof exampleDataset>;
			list?: "protocol3" | "plain" | "down";
			withRoutes?: string[];
			/** Holds the refusal of a key's Protocol-3 list until it settles; its Codex list is refused at once. */
			refusalHeld?: Promise<void>;
		}) {
			const seen = { mirror: [] as string[], lists: [] as string[] };
			const keyOf = (init?: RequestInit) =>
				new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = new URL(String(input));
				if (url.hostname !== "127.0.0.1" && !url.hostname.endsWith(".invalid")) {
					strays.push(url.href);
					throw new Error(`a request outside the gateway: ${url.href}`);
				}
				const mirrored = url.pathname.match(/\/v1\/provimux\/readings\/v3(\/.+)$/);
				if (mirrored) {
					const revalidated = new Headers(init?.headers).has("if-none-match") ? " (If-None-Match)" : "";
					seen.mirror.push(`${keyOf(init)} ${mirrored[1]}${revalidated}`);
					const readings = options.readings ?? "served";
					if (readings === "refused") throw new TypeError("fetch failed");
					if (readings === "unavailable") return errorJson(503, "readings_unavailable");
					if (readings === "disabled") return errorJson(503, "readings_disabled");
					if (readings === "no-mirror") return errorJson(404, "not_found");
					return gatewayReadingsAnswer(options.data ?? exampleDataset(), url.href, init)!;
				}
				// A key starting sk-bad is one the gateway refuses.
				if (keyOf(init).startsWith("sk-bad")) {
					if (hasProtocol3Header(init?.headers)) await options.refusalHeld;
					return new Response("unauthorized", { status: 401 });
				}
				if (url.searchParams.has("client_version")) {
					return Response.json({ models: [{ slug: "m", display_name: "m" }] });
				}
				seen.lists.push(`${url.origin} ${keyOf(init)}`);
				if (options.list === "down") return new Response("down", { status: 503 });
				const routed = (options.withRoutes ?? ["sk"]).includes(keyOf(init));
				const accounts = routed
					? [{ provider: "codex", kind: "oauth" as const, expected: entry, answered: [] }]
					: [];
				const list = provimuxList([{ id: "m", owned_by: "openai", accounts }]);
				return Response.json(options.list === "plain" ? { object: "list", data: list.data } : list);
			});
			return seen;
		}
		const errorJson = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });

		/** Holds `data`'s generation on disk, last checked `checkedAt`, with the acme shard. */
		function hold(data: ReturnType<typeof exampleDataset>, checkedAt: string): void {
			const { contract_version, dataset_version, generated_at } = data.meta;
			const snapshot = { contract_version, dataset_version, generated_at };
			writeDiskCacheAtomic(readingsCachePath(agentDir), {
				format: READINGS_CACHE_FORMAT,
				checked_at: checkedAt,
				snapshot,
				meta: { etag: `"held-${dataset_version}"`, body: data.meta },
				providers: { acme: { etag: '"held-acme"', body: { meta: snapshot, data: data.providers.get("acme")! } } },
			});
		}
		/** A dataset of its own generation, the window of acme-small `inputWindow`. */
		function generation(version: string, generatedAt: string, inputWindow = 120_000) {
			const data = exampleDataset();
			data.meta = { ...data.meta, dataset_version: version, generated_at: generatedAt };
			(readingOf(data, entry) as { limits: { input_window: { value: number } } }).limits.input_window.value =
				inputWindow;
			return data;
		}
		const DAYS_AGO = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

		const stateOf = () => processStart(agentDir, () => {});
		const runtimeKeyContext = (apiKey: string, notify = vi.fn()) =>
			({
				hasUI: true,
				ui: { notify },
				model: { provider: "provimux", id: "m" },
				modelRegistry: {
					getProviderAuthStatus: () => ({ source: "runtime" }),
					getAll: () => [{ provider: "provimux", id: "m" }],
					getApiKeyAndHeaders: async () => ({ ok: true, apiKey }),
				},
			}) as unknown as ExtensionContext;

		/** Runs `/provimux-refresh` as typed in the session `start` registered it in. */
		const refreshCommand = (start: ReturnType<typeof piMock>) => {
			const command = (start.pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls.find(
				([name]) => name === "provimux-refresh",
			)?.[1] as { handler: (args: string, ctx: unknown) => Promise<void> };
			return () => command.handler("", { hasUI: true, ui: { notify: vi.fn() } });
		};
		/** `/login` with this address and key, as the login dialog runs it. */
		const login = (baseUrlInput: string, apiKey: string) =>
			readAndSaveList({
				agentDir,
				startState: stateOf(),
				listReads: new ListReadCoordinator(),
				fastMode: new FastModeController(false),
				connection: { baseUrlInput, apiKey },
				login: true,
			});
		const readingsNotices = (notify: ReturnType<typeof vi.fn>) =>
			notify.mock.calls.filter(([message]) => String(message).includes("Provimux readings"));
		const plainRound = () => stateOf().readingsClient.ensureProviders(["acme"]);
		const forcedRound = () => stateOf().readingsClient.ensureProviders(["acme"], { force: true });

		it("a start reads /meta and the shards its accounts name from the gateway, pi.dev values as served, into provimux-readings.json", async () => {
			const data = exampleDataset();
			(readingOf(data, entry) as { limits: { input_window: unknown } }).limits.input_window = {
				value: 150_000,
				source: "pi.dev",
				date: "2026-12-04",
			};
			// A copy providers.dev's API gave an earlier version: neither read nor touched.
			mkdirSync(join(agentDir, "tmp"), { recursive: true });
			writeFileSync(join(agentDir, "tmp", "providers-dev-readings.json"), "earlier\n");
			const seen = serveGateway({ data });
			const start = piMock();
			await providerExtension(start.pi);
			expect(seen.mirror).toEqual(["sk /meta", "sk /readings/acme"]);
			expect(startRecord(agentDir)?.catalog.lookup(entry)?.limits.input_window).toEqual({
				value: 150_000,
				source: "pi.dev",
				date: "2026-12-04",
			});
			expect(start.registered()[0]?.find((m) => m.id === "m")?.contextWindow).toBe(150_000);
			expect(
				readdirSync(join(agentDir, "tmp"))
					.filter((file) => file.endsWith("readings.json"))
					.sort(),
			).toEqual(["providers-dev-readings.json", "provimux-readings.json"]);
			expect(readFileSync(join(agentDir, "tmp", "providers-dev-readings.json"), "utf8")).toBe("earlier\n");

			// A second start within the day reads its copy: no readings request.
			resetStartRecords();
			await providerExtension(piMock().pi);
			expect(seen.mirror).toHaveLength(2);
		});

		it("the start read points it at the gateway that answered, as an immutable copy; no Protocol 3, no mirror", async () => {
			const gateway: Parameters<typeof serveGateway>[0] = { list: "protocol3" };
			serveGateway(gateway);
			const start = piMock();
			await providerExtension(start.pi);
			const mirror = stateOf().readingsMirror;
			expect(mirror).toEqual({ baseUrl: GATEWAY_ROOT, origin: BASE, apiKey: "sk" });
			expect(Object.isFrozen(mirror)).toBe(true);

			const refresh = refreshCommand(start);
			for (const [list, expected] of [
				["plain", null],
				["protocol3", mirror],
				["down", null],
			] as const) {
				gateway.list = list;
				await refresh();
				expect(stateOf().readingsMirror).toEqual(expected);
			}
		});

		it.each<[string, Parameters<typeof serveGateway>[0]]>([
			["a gateway without Protocol 3 (plain CLIProxyAPI)", { list: "plain" }],
			["a gateway that is down", { list: "down" }],
		])("%s: no mirror, and no readings request, forced or not", async (_name, gateway) => {
			const seen = serveGateway(gateway);
			await providerExtension(piMock().pi);
			expect(stateOf().readingsMirror).toBeNull();
			await plainRound();
			await forcedRound();
			expect(seen.mirror).toEqual([]);
		});

		it("/provimux-refresh and /login repoint it; a superseded read writes nothing", async () => {
			const seen = serveGateway({});
			const start = piMock();
			await providerExtension(start.pi);
			const second = "http://127.0.0.1:18542";
			writeFileSync(
				join(agentDir, CONFIG_FILE_NAME),
				JSON.stringify({ baseUrl: second, apiKey: "sk-2", apiKeyFor: second }),
			);
			await refreshCommand(start)();
			expect(seen.lists.at(-1)).toBe(`${second} sk-2`);
			expect(stateOf().readingsMirror).toEqual({ baseUrl: `${second}/`, origin: second, apiKey: "sk-2" });

			const listReads = new ListReadCoordinator();
			const read = (baseUrlInput: string, apiKey: string) =>
				readAndSaveList({
					agentDir,
					startState: stateOf(),
					listReads,
					fastMode: new FastModeController(false),
					connection: { baseUrlInput, apiKey },
					login: true,
				});
			// The first read's gateway answers only after a second read has begun and finished.
			const gate = deferred<void>();
			const held: string[] = [];
			const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
			vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
				if (String(input) === "http://127.0.0.1:18543/v1/models") {
					held.push(String(input));
					await gate.promise;
				}
				return answer(input, init);
			});
			const superseded = read("http://127.0.0.1:18543", "sk-old");
			await vi.waitFor(() => expect(held).toHaveLength(1));
			await read("gw.local.invalid:18544/gw/v1", "sk-login");
			const loggedIn = { baseUrl: "http://gw.local.invalid:18544/gw/", origin: "http://gw.local.invalid:18544" };
			expect(stateOf().readingsMirror).toEqual({ ...loggedIn, apiKey: "sk-login" });
			gate.resolve();
			await superseded;
			expect(seen.lists.at(-1)).toBe("http://127.0.0.1:18543 sk-old");
			expect(stateOf().readingsMirror).toEqual({ ...loggedIn, apiKey: "sk-login" });
		});

		it("/provimux-refresh asks the gateway again while a failure leaves it alone and within the day, and takes its newer readings", async () => {
			const gateway: Parameters<typeof serveGateway>[0] = { readings: "unavailable" };
			const seen = serveGateway(gateway);
			const start = piMock();
			await providerExtension(start.pi);
			expect(seen.mirror).toEqual(["sk /meta"]);
			expect(stateOf().readingsClient.getCatalog().snapshot).toBeNull();
			// Left alone for 30 s after its 503: a plain round asks nothing.
			await plainRound();
			expect(seen.mirror).toHaveLength(1);

			gateway.readings = "served";
			await refreshCommand(start)();
			expect(seen.mirror.slice(1)).toEqual(["sk /meta", "sk /readings/acme"]);
			expect(stateOf().readingsClient.getCatalog().hasProvider("acme")).toBe(true);

			// Within the day: a plain round asks nothing, a refresh asks again and takes a newer generation.
			await plainRound();
			expect(seen.mirror).toHaveLength(3);
			gateway.data = generation("refreshed", "2026-12-06T00:00:00.000Z", 160_000);
			await refreshCommand(start)();
			expect(seen.mirror.slice(3)).toEqual(["sk /meta (If-None-Match)", "sk /readings/acme"]);
			expect(stateOf().readingsClient.getCatalog().snapshot?.dataset_version).toBe("refreshed");
			expect(stateOf().readingsClient.getCatalog().lookup(entry)?.limits.input_window?.value).toBe(160_000);
		});

		it("/login asks the gateway's readings again, however fresh or recently failed", async () => {
			const gateway: Parameters<typeof serveGateway>[0] = { readings: "disabled" };
			const seen = serveGateway(gateway);
			await providerExtension(piMock().pi);
			expect(seen.mirror).toEqual(["sk /meta"]);
			// readings_disabled leaves the gateway alone for 15 min; /login does not wait.
			gateway.readings = "served";
			await login(BASE, "sk");
			expect(seen.mirror.slice(1)).toEqual(["sk /meta", "sk /readings/acme"]);
			await login(BASE, "sk");
			expect(seen.mirror.slice(3)).toEqual(["sk /meta (If-None-Match)", "sk /readings/acme (If-None-Match)"]);
		});

		it.each([
			["its Protocol-3 list refused first", false],
			["its Codex model list refused first", true],
		])("a /login whose key the gateway refuses (%s) leaves the readings where they were read", async (_name, held) => {
			const refusal = deferred<void>();
			if (!held) refusal.resolve();
			const seen = serveGateway({ refusalHeld: refusal.promise });
			await providerExtension(piMock().pi);
			const mirror = stateOf().readingsMirror;
			expect(mirror?.apiKey).toBe("sk");
			await expect(login(BASE, "sk-bad")).rejects.toThrow();
			refusal.resolve();
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(stateOf().readingsMirror).toBe(mirror);
			expect(seen.mirror).toEqual(["sk /meta", "sk /readings/acme"]);
			await forcedRound();
			expect(seen.mirror.slice(2)).toEqual(["sk /meta (If-None-Match)", "sk /readings/acme (If-None-Match)"]);
		});

		it.each<ReadingsAnswer>([
			"unavailable",
			"disabled",
			"no-mirror",
			"refused",
		])("readings %s at the start: the copy held is kept, the gateway left alone, providers.dev never asked", async (readings) => {
			hold(generation("held", "2026-12-04T00:00:00.000Z", 110_000), DAYS_AGO);
			const seen = serveGateway({ readings });
			const start = piMock();
			await providerExtension(start.pi);
			expect(seen.mirror).toEqual(["sk /meta (If-None-Match)"]);
			expect(startRecord(agentDir)?.catalog.snapshot?.dataset_version).toBe("held");
			expect(start.registered()[0]?.find((m) => m.id === "m")?.contextWindow).toBe(110_000);
			await plainRound();
			expect(seen.mirror).toHaveLength(1);
		});

		it("a shard the gateway does not hold (404 reading_not_cached): unknown, and asked nowhere else", async () => {
			const data = exampleDataset();
			data.providers.delete("acme");
			const seen = serveGateway({ data });
			const start = piMock();
			await providerExtension(start.pi);
			expect(seen.mirror).toEqual(["sk /meta", "sk /readings/acme"]);
			expect(startRecord(agentDir)?.catalog.hasProvider("acme")).toBe(false);
			expect(start.registered()[0]?.find((m) => m.id === "m")?.contextWindow).toBe(0);
			// Not asked again until the gateway's /meta answers or a round is forced.
			await plainRound();
			expect(seen.mirror).toHaveLength(2);
			await forcedRound();
			expect(seen.mirror.slice(2)).toEqual(["sk /meta (If-None-Match)", "sk /readings/acme"]);
		});

		it("an --api-key rebind repoints it with the runtime key; the start's copy keeps its key", async () => {
			const seen = serveGateway({ withRoutes: ["sk-runtime"] });
			const start = piMock();
			await providerExtension(start.pi);
			const startMirror = stateOf().readingsMirror;
			expect(seen.mirror).toEqual([]);

			await start.emit("session_start", { reason: "startup" }, runtimeKeyContext("sk-runtime"));
			expect(startRecord(agentDir)?.connection?.apiKey).toBe("sk-runtime");
			expect(startMirror).toEqual({ baseUrl: GATEWAY_ROOT, origin: BASE, apiKey: "sk" });
			expect(stateOf().readingsMirror).toEqual({ baseUrl: GATEWAY_ROOT, origin: BASE, apiKey: "sk-runtime" });
			expect(seen.mirror).toEqual(["sk-runtime /meta", "sk-runtime /readings/acme"]);
			expect(startRecord(agentDir)?.catalog.hasProvider("acme")).toBe(true);
			await start.emit("session_shutdown", { reason: "quit" });
		});

		it.each([
			["no model registry", { hasUI: false, ui: { notify: vi.fn() } }],
			["the runtime key is the start's", runtimeKeyContext("sk")],
		])("a session start with %s leaves the start read's mirror", async (_name, ctx) => {
			serveGateway({});
			const start = piMock();
			await providerExtension(start.pi);
			const startMirror = stateOf().readingsMirror;
			await start.emit("session_start", { reason: "startup" }, ctx);
			expect(stateOf().readingsMirror).toBe(startMirror);
			expect(startMirror?.apiKey).toBe("sk");
		});

		describe("a gateway copy older than the one held (a stale sheet)", () => {
			/** Holds a newer generation than the gateway's, due to be checked, before the start. */
			const holdNewer = () => {
				hold(generation("newer", "2027-01-01T00:00:00.000Z", 110_000), DAYS_AGO);
				return serveGateway({});
			};

			it("the copy held is kept, the gateway left alone 15 min, and only a forced round asks it then", async () => {
				const seen = holdNewer();
				const start = piMock();
				await providerExtension(start.pi);
				expect(seen.mirror).toEqual(["sk /meta (If-None-Match)"]);
				expect(startRecord(agentDir)?.catalog.snapshot?.dataset_version).toBe("newer");
				expect(start.registered()[0]?.find((m) => m.id === "m")?.contextWindow).toBe(110_000);
				await plainRound();
				expect(seen.mirror).toHaveLength(1);
				await forcedRound();
				expect(seen.mirror).toHaveLength(2);
				expect(stateOf().readingsClient.getCatalog().snapshot?.dataset_version).toBe("newer");
			});

			it("said once, by the first session; a later window's notice by each session bound then", async () => {
				holdNewer();
				const start = piMock();
				await providerExtension(start.pi);
				const notify = vi.fn();
				const tui = { hasUI: true, ui: { notify } };
				await start.emit("session_start", { reason: "startup" }, tui);
				expect(readingsNotices(notify)).toEqual([[STALE_NOTICE, "warning"]]);
				// Forced inside the window: no second notice.
				await forcedRound();
				expect(readingsNotices(notify)).toHaveLength(1);

				// The next session takes the place of this extension's last one.
				await start.emit("session_start", { reason: "new" }, tui);
				expect(stateOf().readingsNotices.bindings.size).toBe(1);
				expect(readingsNotices(notify)).toHaveLength(1);
				await start.emit("session_shutdown", { reason: "quit" });
			});

			it("two sessions on one start: each bound session shows it; one ending leaves the other's", async () => {
				holdNewer();
				const [a, b] = [piMock(), piMock()];
				const [notifyA, notifyB] = [vi.fn(), vi.fn()];
				const shown = () => [notifyA, notifyB].map((notify) => readingsNotices(notify).length);
				await providerExtension(a.pi);
				await providerExtension(b.pi);
				await a.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify: notifyA } });
				await b.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify: notifyB } });
				// The start's notice was kept for the first session.
				expect(shown()).toEqual([1, 0]);
				expect(stateOf().readingsNotices.bindings.size).toBe(2);

				await a.emit("session_shutdown", { reason: "new" });
				expect(stateOf().readingsNotices.bindings.size).toBe(1);
				await b.emit("session_shutdown", { reason: "quit" });
				expect(stateOf().readingsNotices.bindings.size).toBe(0);
			});

			it("a session shut down during key lookup stays unbound when the lookup finishes", async () => {
				holdNewer();
				vi.useFakeTimers({ toFake: ["Date"] });
				try {
					const [owner, waiter] = [piMock(), piMock()];
					await providerExtension(owner.pi);
					await providerExtension(waiter.pi);
					const ctx = runtimeKeyContext("sk");
					const lookup = holdKeyLookup(ctx);
					const notify = vi.fn();
					const checking = owner.emit("session_start", { reason: "startup" }, ctx);
					await lookup.entered;
					const waiting = waiter.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify } });
					await new Promise<void>((resolve) => setImmediate(resolve));
					await waiter.emit("session_shutdown", { reason: "quit" });
					lookup.release();
					await Promise.all([checking, waiting]);
					await owner.emit("session_shutdown", { reason: "quit" });

					// After both sessions quit, a new readings notice waits for a live session.
					vi.setSystemTime(Date.now() + 16 * 60_000);
					await plainRound();
					expect.soft(stateOf().readingsNotices.bindings.size).toBe(0);
					expect.soft(notify).not.toHaveBeenCalled();
					expect(stateOf().readingsNotices.stale).toBe(STALE_NOTICE);
				} finally {
					vi.useRealTimers();
				}
			});

			it("a reload: a notice while no session is bound waits for the next one, which shows it once", async () => {
				holdNewer();
				vi.useFakeTimers({ toFake: ["Date"] });
				try {
					const [before, after] = [piMock(), piMock()];
					const [notifyBefore, notifyAfter] = [vi.fn(), vi.fn()];
					await providerExtension(before.pi);
					await before.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify: notifyBefore } });
					await before.emit("session_shutdown", { reason: "reload" });
					expect(stateOf().readingsNotices.bindings.size).toBe(0);
					// The window over, the gateway is asked again and its copy is still older.
					vi.setSystemTime(Date.now() + 16 * 60_000);
					await plainRound();

					await providerExtension(after.pi);
					await after.emit("session_start", { reason: "reload" }, { hasUI: true, ui: { notify: notifyAfter } });
					expect(readingsNotices(notifyBefore)).toEqual([[STALE_NOTICE, "warning"]]);
					expect(readingsNotices(notifyAfter)).toEqual([[STALE_NOTICE, "warning"]]);
					await after.emit("session_shutdown", { reason: "quit" });
				} finally {
					vi.useRealTimers();
				}
			});

			it.each([
				["without a UI", { hasUI: false, ui: { notify: vi.fn() } }],
				[
					"when the UI's notify throws",
					{
						hasUI: true,
						ui: {
							notify: vi.fn(() => {
								throw new Error("no UI");
							}),
						},
					},
				],
			])("%s, the notice goes to the log", async (_name, ctx) => {
				holdNewer();
				const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
				const start = piMock();
				await providerExtension(start.pi);
				await start.emit("session_start", { reason: "startup" }, ctx);
				expect(warn.mock.calls.filter(([text]) => String(text).includes("older than the local cache"))).toEqual([
					[`[pi-provimux] ${STALE_NOTICE}`],
				]);
			});
		});

		it("PI_OFFLINE: no request at all, and no mirror", async () => {
			const endpoints = resolveEndpoints(BASE);
			saveModelsCache(
				agentDir,
				{
					models: [model("saved", { route: [account(entry)] })],
					fastModelIds: [],
					inferenceBaseUrl: endpoints.inferenceBaseUrl,
					modelsUrl: endpoints.modelsUrl,
					claudeMessages: "off",
					values: VALUES_SOURCE,
					formats: MODEL_FORMATS,
				},
				Date.now(),
				"sk",
			);
			process.env.PI_OFFLINE = "1";
			const fetch = vi.spyOn(globalThis, "fetch");
			const start = piMock();
			await providerExtension(start.pi);
			await start.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify: vi.fn() } });
			await forcedRound();
			expect(stateOf().readingsMirror).toBeNull();
			expect(fetch).not.toHaveBeenCalled();
		});
	});
});

describe("start records, one per (agentDir, instanceScope)", () => {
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

	it("partitions processStart/startRecord by (agentDir, instanceScope)", () => {
		const dir = makeTempDir("pipmx-start-scope-");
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
	});
});

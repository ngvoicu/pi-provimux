/**
 * Comprehensive verification of `provimux:bridge:v5`, per-SDK-instance folder isolation,
 * shared `EventBus` scoping, cold-read shard coalescing in both extension load orders,
 * `rebindPending` pre-`session_start` gating, `unattributed_ordinary` invalidation,
 * `builtin_warm` isolation, `registerKeeperFetch` guarded bypass, and `runtime.compat` isolation.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import {
	streamSimple as compatStreamSimple,
	getApiProvider,
	unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createEventBus,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AttemptTracker,
	type ConfirmedAttempt,
	type KeeperAttemptOutcome,
	type SentAttemptHandle,
	type TurnOutcomeEvent,
} from "../extensions/attempt-tracker.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import {
	type ConfirmedTurnOutcomeEvent,
	type KeeperTurnOutcome,
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ProvimuxBridgeV5,
} from "../extensions/bridge-contract.ts";
import { CONFIG_FILE_NAME, PROVIDER_ID } from "../extensions/config.ts";
import { GatewayState } from "../extensions/gateway.ts";
import {
	COMPAT_SOURCE_ID,
	createProvimuxExtension,
	PROVIMUX_CODEX_API,
	resetCompatCoordinator,
} from "../extensions/index.ts";
import { registerNativeApiWrap } from "../extensions/native-api-wrap.ts";
import { PROVIMUX_KEEPER_PIN_HEADER, wrapStreamWithProtocol3 } from "../extensions/protocol3-transport.ts";
import {
	canonicalDir,
	createReadingsCatalog,
	ReadingsClient,
	type Ref,
	readingsCachePath,
} from "../extensions/readings/index.ts";
import { attachModelBinding, getRuntime, type ModelBinding, modelBindingOf } from "../extensions/runtime.ts";
import { processStart, resetStartRecords, startRecord } from "../extensions/start.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { exampleDataset, gatewayReadingsAnswer, gatewayReadingsClient } from "./providers-dev-fixture.ts";
import { answeredAttempt, hasProtocol3Header, marker, provimuxList, sseAnsweredFrame } from "./provimux-fixture.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function writeConfig(agentDir: string, baseUrl: string, apiKey: string, extra: Record<string, unknown> = {}): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, CONFIG_FILE_NAME),
		JSON.stringify({ baseUrl, apiKey, apiKeyFor: baseUrl, claudeMessages: false, ...extra }),
		"utf8",
	);
}

/** Build a lightweight fake `pi-cache-keeper` extension speaking `provimux:bridge:v5`. */
function createKeeperMock(options: {
	agentDir: string;
	instanceScope?: string;
	onReady?: (bridge: ProvimuxBridgeV5) => void;
	onSessionStart?: (bridge: ProvimuxBridgeV5 | undefined) => Promise<void> | void;
	onUpdate?: (bridge: ProvimuxBridgeV5) => void;
	onOutcome?: (event: ConfirmedTurnOutcomeEvent) => void;
}) {
	let bridge: ProvimuxBridgeV5 | undefined;
	const receivedBridges: ProvimuxBridgeV5[] = [];
	const outcomes: ConfirmedTurnOutcomeEvent[] = [];
	let updates = 0;

	const attach = (incoming: ProvimuxBridgeV5) => {
		if (bridge === incoming) return;
		bridge = incoming;
		receivedBridges.push(incoming);
		incoming.onStartupUpdate(() => {
			updates++;
			options.onUpdate?.(incoming);
		});
		incoming.onConfirmedTurnOutcome((event) => {
			outcomes.push(event);
			options.onOutcome?.(event);
		});
		options.onReady?.(incoming);
	};

	const factory: ExtensionFactory = (pi: ExtensionAPI) => {
		pi.events.emit(PROVIMUX_BRIDGE_CHANNEL, {
			kind: "discover",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: options.agentDir,
			...(options.instanceScope !== undefined ? { instanceScope: options.instanceScope } : {}),
			reply: attach,
		});
		pi.events.on(PROVIMUX_BRIDGE_CHANNEL, (raw: unknown) => {
			const msg = raw as
				| { kind?: string; version?: number; agentDir?: string; instanceScope?: string; bridge?: ProvimuxBridgeV5 }
				| undefined;
			if (msg?.kind !== "ready" || msg.version !== PROVIMUX_BRIDGE_VERSION || !msg.bridge) return;
			if (!msg.agentDir || canonicalDir(msg.agentDir) !== canonicalDir(options.agentDir)) return;
			if ((msg.instanceScope ?? undefined) !== (options.instanceScope ?? undefined)) return;
			attach(msg.bridge);
		});
		pi.on("session_start", async () => {
			if (!bridge) {
				pi.events.emit(PROVIMUX_BRIDGE_CHANNEL, {
					kind: "discover",
					version: PROVIMUX_BRIDGE_VERSION,
					agentDir: options.agentDir,
					...(options.instanceScope !== undefined ? { instanceScope: options.instanceScope } : {}),
					reply: attach,
				});
			}
			await options.onSessionStart?.(bridge);
		});
	};

	return {
		factory,
		getBridge: () => bridge,
		receivedBridges,
		outcomes,
		getUpdates: () => updates,
	};
}

/** Seed a minimal mock ExtensionAPI sharing an EventBus (for deterministic load-order tests). */
function createMockPi(eventBus = createEventBus()) {
	const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
	const registered: Array<{ providerId: string; config: Record<string, unknown> }> = [];
	const pi = {
		registerCommand: vi.fn(),
		unregisterProvider: vi.fn(),
		registerProvider: vi.fn((providerId: string, config: Record<string, unknown>) => {
			registered.push({ providerId, config });
		}),
		on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		}),
		events: eventBus,
	} as unknown as ExtensionAPI;
	return {
		pi,
		handlers,
		registered,
		async emit(event: string, ...args: unknown[]) {
			for (const h of handlers.get(event) ?? []) await h(...args);
		},
	};
}

afterEach(async () => {
	resetCompatCoordinator();
	unregisterApiProviders(COMPAT_SOURCE_ID);
	resetStartRecords();
	vi.restoreAllMocks();
	while (servers.length > 0) {
		const s = servers.pop()!;
		s.closeAllConnections();
		await new Promise((resolve) => s.close(resolve));
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Per-SDK-instance multi-folder isolation & fixed PI_CODING_AGENT_DIR", () => {
	it("isolates two concurrent createAgentSessionServices folders with zero reads/writes to env-profile", async () => {
		const root = makeTempDir("pi-provimux-sdk-iso-");
		const cwd = join(root, "cwd");
		const envProfile = join(root, "env-profile");
		const dirA = join(root, "dirA");
		const dirB = join(root, "dirB");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(envProfile, { recursive: true });
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });

		// Pre-seed auth.json in both folders to confirm zero extension writes to auth.json.
		const authBytesA = Buffer.from('{"seeded":"A"}\n', "utf8");
		const authBytesB = Buffer.from('{"seeded":"B"}\n', "utf8");
		writeFileSync(join(dirA, "auth.json"), authBytesA);
		writeFileSync(join(dirB, "auth.json"), authBytesB);
		const authStatA = statSync(join(dirA, "auth.json"));
		const authStatB = statSync(join(dirB, "auth.json"));

		const entryA = "acme/acme-small" as Ref;
		const entryB = "openai/gpt-5" as Ref;
		const acctA = marker("sdk-a");
		const acctB = marker("sdk-b");
		const data = exampleDataset();

		const urlA = await startHttpServer((req, res) => {
			if (req.headers.authorization !== "Bearer keyA") {
				res.writeHead(401);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (req.url?.includes("client_version")) {
				res.end(JSON.stringify({ models: [{ slug: "model-a", display_name: "Model A" }] }));
			} else {
				res.end(
					JSON.stringify(
						provimuxList([
							{
								id: "model-a",
								owned_by: "openai",
								accounts: [{ provider: "codex", kind: "oauth", account: acctA, answered: [entryA] }],
							},
						]),
					),
				);
			}
		});
		const urlB = await startHttpServer((req, res) => {
			if (req.headers.authorization !== "Bearer keyB") {
				res.writeHead(401);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (req.url?.includes("client_version")) {
				res.end(JSON.stringify({ models: [{ slug: "model-b", display_name: "Model B" }] }));
			} else {
				res.end(
					JSON.stringify(
						provimuxList([
							{
								id: "model-b",
								owned_by: "openai",
								accounts: [{ provider: "codex", kind: "oauth", account: acctB, answered: [entryB] }],
							},
						]),
					),
				);
			}
		});

		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const pd = gatewayReadingsAnswer(data, url, init);
			if (pd) return pd;
			return realFetch(input, init);
		});

		writeConfig(dirA, urlA, "keyA", { pause: true });
		writeConfig(dirB, urlB, "keyB", { pause: false });

		const keeperA = createKeeperMock({ agentDir: dirA });
		const keeperB = createKeeperMock({ agentDir: dirB });

		const prevEnvDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = envProfile;
		let sessionA: AgentSession | undefined;
		let sessionB: AgentSession | undefined;
		try {
			const [servicesA, servicesB] = await Promise.all([
				createAgentSessionServices({
					cwd,
					agentDir: dirA,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noPromptTemplates: true,
						noThemes: true,
						extensionFactories: [
							{ name: "pi-provimux-a", factory: createProvimuxExtension({ agentDir: dirA }) },
							{ name: "keeper-a", factory: keeperA.factory },
						],
					},
				}),
				createAgentSessionServices({
					cwd,
					agentDir: dirB,
					resourceLoaderOptions: {
						noExtensions: true,
						noSkills: true,
						noPromptTemplates: true,
						noThemes: true,
						extensionFactories: [
							{ name: "pi-provimux-b", factory: createProvimuxExtension({ agentDir: dirB }) },
							{ name: "keeper-b", factory: keeperB.factory },
						],
					},
				}),
			]);

			const resA = await createAgentSessionFromServices({
				services: servicesA,
				sessionManager: SessionManager.inMemory(cwd),
			});
			const resB = await createAgentSessionFromServices({
				services: servicesB,
				sessionManager: SessionManager.inMemory(cwd),
			});
			sessionA = resA.session;
			sessionB = resB.session;
			await resA.session.bindExtensions({});
			await resB.session.bindExtensions({});

			// 1. Zero reads/writes to fixed process.env.PI_CODING_AGENT_DIR (env-profile).
			expect(readdirSync(envProfile)).toEqual([]);
			expect(startRecord(envProfile)).toBeUndefined();

			// 2. Distinct ProcessStart records, configs, models, PauseControllers, and ReadingsCatalogs.
			const recA = startRecord(dirA)!;
			const recB = startRecord(dirB)!;
			expect(recA).toBeDefined();
			expect(recB).toBeDefined();
			expect(recA).not.toBe(recB);
			expect([...recA.modelsById.keys()]).toEqual(["model-a"]);
			expect([...recB.modelsById.keys()]).toEqual(["model-b"]);
			expect(recA.readingsClient).not.toBe(recB.readingsClient);
			expect(existsSync(readingsCachePath(dirA))).toBe(true);
			expect(existsSync(readingsCachePath(dirB))).toBe(true);

			const startA = processStart(dirA, () => {});
			const startB = processStart(dirB, () => {});
			expect(startA.pauseController).not.toBe(startB.pauseController);
			expect(startA.pauseController.isEnabled()).toBe(true);
			expect(startB.pauseController.isEnabled()).toBe(false);
			startA.pauseController.setEnabled(false);
			expect(startB.pauseController.isEnabled()).toBe(false);
			startB.pauseController.setEnabled(true);
			expect(startA.pauseController.isEnabled()).toBe(false);

			// 3. Distinct bridges, auth headers, and routes.
			const bA = keeperA.getBridge()!;
			const bB = keeperB.getBridge()!;
			expect(bA).toBeDefined();
			expect(bB).toBeDefined();
			expect(bA).not.toBe(bB);
			expect(bA.agentDir).toBe(canonicalDir(dirA));
			expect(bB.agentDir).toBe(canonicalDir(dirB));
			expect(bA.getCapabilities().rebindPending).toBe(false);
			expect(bB.getCapabilities().rebindPending).toBe(false);
			expect(bA.getCapabilities().getAuthHeaders()).toEqual({ Authorization: "Bearer keyA" });
			expect(bB.getCapabilities().getAuthHeaders()).toEqual({ Authorization: "Bearer keyB" });
			expect(bA.getModelRoute("model-a")?.accounts[0]?.forecast?.account).toBe(acctA);
			expect(bA.getModelRoute("model-b")).toBeUndefined();
			expect(bB.getModelRoute("model-b")?.accounts[0]?.forecast?.account).toBe(acctB);
			expect(bB.getModelRoute("model-a")).toBeUndefined();

			// 4. Distinct modelBindingKey on registered models & no LIFO compat fallback when 2 instances exist.
			const piModelA = resA.session.modelRuntime.getModel(PROVIDER_ID, "model-a");
			const piModelB = resB.session.modelRuntime.getModel(PROVIDER_ID, "model-b");
			expect(modelBindingOf(piModelA)?.agentDir).toBe(canonicalDir(dirA));
			expect(modelBindingOf(piModelB)?.agentDir).toBe(canonicalDir(dirB));
			expect(modelBindingOf(piModelA)?.instanceId).not.toBe(modelBindingOf(piModelB)?.instanceId);
			expect(() =>
				compatStreamSimple(
					{
						id: "unbound",
						provider: PROVIDER_ID,
						api: PROVIMUX_CODEX_API as Api,
						baseUrl: urlA,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					} as Model<Api>,
					{ messages: [] },
				),
			).toThrow(/No active provider streamSimple handler/);

			// 5. Seeded auth.json bytes, size, inode, and mtimeMs unchanged.
			expect(readFileSync(join(dirA, "auth.json"))).toEqual(authBytesA);
			expect(readFileSync(join(dirB, "auth.json"))).toEqual(authBytesB);
			expect(statSync(join(dirA, "auth.json")).ino).toBe(authStatA.ino);
			expect(statSync(join(dirB, "auth.json")).ino).toBe(authStatB.ino);
			expect(statSync(join(dirA, "auth.json")).mtimeMs).toBe(authStatA.mtimeMs);
			expect(statSync(join(dirB, "auth.json")).mtimeMs).toBe(authStatB.mtimeMs);
		} finally {
			await sessionA?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			await sessionB?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			await sessionA?.dispose();
			await sessionB?.dispose();
			if (prevEnvDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevEnvDir;
		}
	}, 20_000);

	it("isolates two concurrent instances sharing one EventBus by (canonicalAgentDir, instanceScope)", async () => {
		const root = makeTempDir("pi-provimux-shared-bus-");
		const dirA = join(root, "a");
		const dirB = join(root, "b");
		const symlinkA = join(root, "a-link");
		writeConfig(dirA, "http://127.0.0.1:19101", "secret-a");
		writeConfig(dirB, "http://127.0.0.1:19102", "secret-b");
		symlinkSync(dirA, symlinkA);

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("client_version")) return Response.json({ models: [{ slug: "m", display_name: "M" }] });
			return Response.json(provimuxList([{ id: "m", owned_by: "openai", accounts: [] }]));
		});

		const sharedBus = createEventBus();
		const piA = createMockPi(sharedBus);
		const piB = createMockPi(sharedBus);
		const piAScoped = createMockPi(sharedBus);

		const keeperA = createKeeperMock({ agentDir: symlinkA }); // symlink resolves to canonical dirA
		const keeperB = createKeeperMock({ agentDir: dirB });
		const keeperAScoped = createKeeperMock({ agentDir: dirA, instanceScope: "tenant-2" });
		const keeperWrongScope = createKeeperMock({ agentDir: dirA, instanceScope: "tenant-unknown" });

		await keeperA.factory(piA.pi);
		await keeperB.factory(piB.pi);
		await keeperAScoped.factory(piAScoped.pi);
		await keeperWrongScope.factory(createMockPi(sharedBus).pi);

		await createProvimuxExtension({ agentDir: dirA })(piA.pi);
		await createProvimuxExtension({ agentDir: dirB })(piB.pi);
		await createProvimuxExtension({ agentDir: dirA, instanceScope: "tenant-2" })(piAScoped.pi);

		await piA.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		await piB.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		await piAScoped.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });

		expect(keeperA.receivedBridges).toHaveLength(1);
		expect(keeperB.receivedBridges).toHaveLength(1);
		expect(keeperAScoped.receivedBridges).toHaveLength(1);
		expect(keeperWrongScope.receivedBridges).toHaveLength(0);

		expect(keeperA.getBridge()!.getCapabilities().getAuthHeaders()).toEqual({ Authorization: "Bearer secret-a" });
		expect(keeperB.getBridge()!.getCapabilities().getAuthHeaders()).toEqual({ Authorization: "Bearer secret-b" });
		expect(keeperAScoped.getBridge()!.instanceScope).toBe("tenant-2");
		expect(keeperA.getBridge()!.instanceScope).toBeUndefined();
		expect(keeperA.getBridge()).not.toBe(keeperB.getBridge());
		expect(keeperA.getBridge()).not.toBe(keeperAScoped.getBridge());

		await piA.emit("session_shutdown", { reason: "quit" });
		await piB.emit("session_shutdown", { reason: "quit" });
		await piAScoped.emit("session_shutdown", { reason: "quit" });
	});
});

describe("provimux:bridge:v5 shard coalescing in both load orders", () => {
	it.each([
		"provimux-first",
		"keeper-first",
	] as const)("%s: coalesces overlapping openai shard to 1 /meta and 1 /readings/openai at the gateway; google adds 0 /meta", async (order) => {
		const agentDir = makeTempDir(`pi-provimux-coal-${order}-`);
		writeConfig(agentDir, "http://127.0.0.1:19201", "sk-coal");
		const data = exampleDataset();
		const openaiRef = `openai/${data.providers.get("openai")!.readings[0]!.model}` as Ref;
		// The keeper asks before the gateway has answered: there is no gateway to read yet, so its round sends nothing
		// and it gets the held readings. pi-provimux's start round reads the gateway that answered; a keeper request while
		// that round is in flight shares its requests.
		const counts = { meta: 0, openai: 0, google: 0 };
		const gateMeta = deferred<void>();
		const gateOpenai = deferred<void>();
		let metaStarted = false;

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.endsWith("/v1/provimux/readings/v3/meta")) {
				counts.meta++;
				metaStarted = true;
				await gateMeta.promise;
			}
			if (url.endsWith("/v1/provimux/readings/v3/readings/openai")) {
				counts.openai++;
				await gateOpenai.promise;
			}
			if (url.endsWith("/v1/provimux/readings/v3/readings/google")) counts.google++;
			const readings = gatewayReadingsAnswer(data, url, init);
			if (readings) return readings;
			if (url.includes("client_version")) {
				return Response.json({ models: [{ slug: "gpt-shared", display_name: "GPT Shared" }] });
			}
			return Response.json(
				provimuxList([
					{
						id: "gpt-shared",
						owned_by: "openai",
						accounts: [{ provider: "codex", kind: "oauth", account: marker("coal"), answered: [openaiRef] }],
					},
				]),
			);
		});

		const cacheFile = readingsCachePath(agentDir);
		const bus = createEventBus();
		const mock = createMockPi(bus);
		let keeperLoadPromise: Promise<unknown> | undefined;
		const keeper = createKeeperMock({
			agentDir,
			onReady: (bridge) => {
				// Simulate a cold concurrent Keeper request for the overlapping `openai` shard.
				keeperLoadPromise = bridge.ensureReadingsProviders(["openai"]);
			},
		});
		const provimux = createProvimuxExtension({ agentDir });

		let provimuxPromise: Promise<void>;
		if (order === "provimux-first") {
			provimuxPromise = Promise.resolve(provimux(mock.pi));
			await keeper.factory(mock.pi);
		} else {
			await keeper.factory(mock.pi);
			provimuxPromise = Promise.resolve(provimux(mock.pi));
		}

		await vi.waitFor(() => expect(metaStarted).toBe(true));
		// Release /meta first while /readings/openai stays blocked to exercise activeRound coalescing too.
		gateMeta.resolve();
		await vi.waitFor(() => expect(counts.openai).toBe(1));
		// Trigger a second concurrent Keeper request while /readings/openai is still in flight.
		const extraConcurrent = keeper.getBridge()!.ensureReadingsProviders(["openai"]);
		gateOpenai.resolve();
		await Promise.all([provimuxPromise, keeperLoadPromise, extraConcurrent]);

		const firstStat = statSync(cacheFile);
		expect(firstStat.mode & 0o777).toBe(0o600);
		expect(counts).toEqual({ meta: 1, openai: 1, google: 0 });
		expect(((await extraConcurrent) as { hasProvider: (id: string) => boolean }).hasProvider("openai")).toBe(true);
		expect(existsSync(join(canonicalDir(agentDir), "tmp", "cache-keeper-readings.json"))).toBe(false);

		// Calling again on warm catalog writes nothing (inode unchanged) and fetches nothing.
		await keeper.getBridge()!.ensureReadingsProviders(["openai"]);
		expect(statSync(cacheFile).ino).toBe(firstStat.ino);
		expect(counts).toEqual({ meta: 1, openai: 1, google: 0 });

		// Requesting the `google` shard fetches ONLY /readings/google from the gateway, with 0 extra /meta.
		const cat = await keeper.getBridge()!.ensureReadingsProviders(["google"]);
		expect(counts).toEqual({ meta: 1, openai: 1, google: 1 });
		expect(cat.hasProvider("openai")).toBe(true);
		expect(cat.hasProvider("google")).toBe(true);

		await mock.emit("session_shutdown", { reason: "quit" });
	});

	it("writes the readings cache atomically once when overlapping cold callers finish concurrently", async () => {
		const agentDir = makeTempDir("pi-provimux-writes-");
		const data = exampleDataset();
		let metaCount = 0;
		let openaiCount = 0;
		const gateMeta = deferred<void>();
		const gateShard = deferred<void>();
		const client = gatewayReadingsClient({
			agentDir,
			fetch: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/meta")) {
					metaCount++;
					await gateMeta.promise;
				}
				if (url.endsWith("/readings/openai")) {
					openaiCount++;
					await gateShard.promise;
				}
				return gatewayReadingsAnswer(data, url, init)!;
			}) as typeof fetch,
		});

		const p1 = client.ensureProviders(["openai"]);
		await vi.waitFor(() => expect(metaCount).toBe(1));
		gateMeta.resolve();
		await vi.waitFor(() => expect(openaiCount).toBe(1));
		// Second caller arrives AFTER /meta resolved and cleared metaFlight, while /readings/openai is still running!
		const p2 = client.ensureProviders(["openai"]);
		const inos: number[] = [];
		const done1 = p1.then(() => {
			inos.push(statSync(client.cachePath).ino);
		});
		const done2 = p2.then(() => {
			inos.push(statSync(client.cachePath).ino);
		});
		gateShard.resolve();
		await Promise.all([done1, done2]);

		expect(metaCount).toBe(1);
		expect(openaiCount).toBe(1);
		expect(inos).toHaveLength(2);
		expect(inos[0]).toBe(inos[1]); // Same inode proves single atomic rename (1 disk write)!
	});

	it("forwards force and shouldCommit on bridge.ensureReadingsProviders and preserves loaded shards across generations", async () => {
		const agentDir = makeTempDir("pi-provimux-bridge-opts-");
		const v1 = exampleDataset();
		const next = exampleDataset();
		v1.meta = { ...v1.meta, dataset_version: "gen-1", generated_at: "2026-12-05T00:00:00.000Z" };
		next.meta = { ...next.meta, dataset_version: "gen-2", generated_at: "2026-12-05T06:00:00.000Z" };
		let current = v1;
		let clock = Date.parse("2026-12-05T12:00:00.000Z");
		const calls: string[] = [];

		const readingsClient = gatewayReadingsClient({
			agentDir,
			now: () => clock,
			offline: () => false,
			fetch: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				calls.push(url.replace(/^https?:\/\/[^/]+/, ""));
				return gatewayReadingsAnswer(current, url, init)!;
			}) as typeof fetch,
		});
		const onCatalogUpdated = vi.fn();
		const host = new ProvimuxBridgeHost({
			pi: createMockPi().pi,
			agentDir: canonicalDir(agentDir),
			gateway: new GatewayState(),
			readingsClient,
			lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() }),
			hasStartRecord: () => true,
			isSessionStartSettled: () => true,
			getConnection: () => undefined,
			getModelById: () => undefined,
			codexKeeperFetchSupported: () => true,
			onCatalogUpdated,
		});

		// Initial cold load of `openai` on gen-1.
		const cat1 = await host.bridge.ensureReadingsProviders(["openai"]);
		expect(cat1.snapshot?.dataset_version).toBe("gen-1");
		expect(cat1.hasProvider("openai")).toBe(true);
		expect(onCatalogUpdated).toHaveBeenCalledTimes(1);
		const initialCheckedAt = JSON.parse(readFileSync(readingsClient.cachePath, "utf8")).checked_at;

		// Even an untyped caller cannot ask to inspect or revalidate a fresh local cache over the bridge.
		calls.length = 0;
		const options = { force: false, revalidate: vi.fn(() => true) };
		await host.bridge.ensureReadingsProviders(["openai"], options);
		expect(options.revalidate).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
		expect(onCatalogUpdated).toHaveBeenCalledTimes(1);

		// `force: true` bypasses fresh TTL; `shouldCommit: () => false` skips both disk write and onCatalogUpdated.
		clock += 60_000;
		const shouldCommitFalse = vi.fn(() => false);
		await host.bridge.ensureReadingsProviders(["openai"], { force: true, shouldCommit: shouldCommitFalse });
		expect(calls).toEqual(["/v1/provimux/readings/v3/meta", "/v1/provimux/readings/v3/readings/openai"]);
		expect(shouldCommitFalse).toHaveBeenCalled();
		expect(JSON.parse(readFileSync(readingsClient.cachePath, "utf8")).checked_at).toBe(initialCheckedAt);
		expect(onCatalogUpdated).toHaveBeenCalledTimes(1);

		// Rolling to gen-2 with `force: true` for only `anthropic` preserves previously loaded `openai` shard.
		calls.length = 0;
		current = next;
		clock += 60_000;
		const cat2 = await host.bridge.ensureReadingsProviders(["anthropic"], {
			force: true,
			shouldCommit: () => true,
		});
		expect(calls).toEqual([
			"/v1/provimux/readings/v3/meta",
			"/v1/provimux/readings/v3/readings/anthropic",
			"/v1/provimux/readings/v3/readings/openai",
		]);
		expect(cat2.snapshot?.dataset_version).toBe("gen-2");
		expect(cat2.hasProvider("anthropic")).toBe(true);
		expect(cat2.hasProvider("openai")).toBe(true);
		expect(onCatalogUpdated).toHaveBeenCalledTimes(2);
		expect(onCatalogUpdated).toHaveBeenLastCalledWith(cat2);
		const diskAfter = JSON.parse(readFileSync(readingsClient.cachePath, "utf8"));
		expect(diskAfter.snapshot.dataset_version).toBe("gen-2");
		expect(Object.keys(diskAfter.providers).sort()).toEqual(["anthropic", "openai"]);
	});
});

describe("rebindPending gating, unattributed_ordinary invalidation, and Keeper fetch bypass", () => {
	it("holds rebindPending until first session_start settles so early-loaded Keeper never sees keyA answered[]", async () => {
		const agentDir = makeTempDir("pi-provimux-rebind-");
		writeConfig(agentDir, "http://127.0.0.1:19301", "keyA");
		const refA = "claude-subscription/model-a" as Ref;
		const refB = "claude-subscription/model-b" as Ref;
		const acctA = marker("rebind-a");
		const acctB = marker("rebind-b");

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			const auth = headers.get("authorization");
			if (url.includes("client_version")) {
				return Response.json({ models: [{ slug: "claude-model", display_name: "Claude" }] });
			}
			if (url.includes("/v1/models") && hasProtocol3Header(init?.headers)) {
				const isB = auth === "Bearer keyB";
				return Response.json({
					...provimuxList([
						{
							id: "claude-model",
							owned_by: "anthropic",
							accounts: [
								{
									provider: "claude",
									kind: "oauth",
									account: isB ? acctB : acctA,
									answered: [isB ? refB : refA],
								},
							],
						},
					]),
					keeper_pin: ["messages", "responses"],
				});
			}
			return new Response("not found", { status: 404 });
		});

		const snapshots: Array<{
			phase: string;
			rebindPending: boolean;
			reason?: string;
			pin: readonly string[];
			auth: unknown;
			route: unknown;
			allSize: number;
		}> = [];
		const recordSnap = (phase: string, b: ProvimuxBridgeV5) => {
			const caps = b.getCapabilities();
			snapshots.push({
				phase,
				rebindPending: caps.rebindPending,
				reason: caps.protocol.supported ? undefined : caps.protocol.reason,
				pin: caps.keeperPinFormats,
				auth: caps.getAuthHeaders(),
				route: b.getModelRoute("claude-model")?.accounts[0]?.forecast?.answered,
				allSize: b.getAllModelRoutes().size,
			});
		};

		const mock = createMockPi();
		// Load Keeper FIRST so Keeper's session_start handler executes BEFORE Provimux's session_start handler!
		const keeper = createKeeperMock({
			agentDir,
			onReady: (b) => recordSnap("ready", b),
			onSessionStart: (b) => {
				if (b) recordSnap("keeper_session_start", b);
			},
			onUpdate: (b) => recordSnap("update", b),
		});
		await keeper.factory(mock.pi);
		await createProvimuxExtension({ agentDir })(mock.pi);
		recordSnap("after_factory", keeper.getBridge()!);

		const ctxKeyB = {
			hasUI: false,
			ui: { notify: vi.fn() },
			model: { provider: PROVIDER_ID, id: "claude-model" },
			modelRegistry: {
				getProviderAuthStatus: () => ({ source: "runtime" }),
				getAll: () => [{ provider: PROVIDER_ID, id: "claude-model" }],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "keyB" }),
			},
		} as unknown as ExtensionContext;
		await mock.emit("session_start", { reason: "startup" }, ctxKeyB);

		// NEVER observed refA ("claude-subscription/model-a") or keyA at any point!
		expect(JSON.stringify(snapshots)).not.toContain(refA);
		expect(JSON.stringify(snapshots)).not.toContain("keyA");

		const early = snapshots.filter((s) => s.phase !== "update");
		expect(early.map((s) => s.phase)).toEqual(["ready", "after_factory", "keeper_session_start"]);
		for (const snap of early) {
			expect(snap.rebindPending).toBe(true);
			expect(snap.reason).toBe("rebind_pending");
			expect(snap.pin).toEqual([]);
			expect(snap.auth).toBeNull();
			expect(snap.route).toBeUndefined();
			expect(snap.allSize).toBe(0);
		}

		const final = snapshots.at(-1)!;
		expect(final.rebindPending).toBe(false);
		expect(final.pin).toEqual(["messages", "responses"]);
		expect(final.auth).toEqual({ Authorization: "Bearer keyB" });
		expect(final.route).toEqual([refB]);
		expect(final.allSize).toBe(1);

		await mock.emit("session_shutdown", { reason: "quit" });
	});

	it("releases rebindPending and emits onStartupUpdate on first session_start when key is unchanged", async () => {
		const agentDir = makeTempDir("pi-provimux-norebind-");
		writeConfig(agentDir, "http://127.0.0.1:19302", "keyA");
		const refA = "claude-subscription/model-a" as Ref;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).includes("client_version")) {
				return Response.json({ models: [{ slug: "claude-model", display_name: "Claude" }] });
			}
			return Response.json(
				provimuxList([
					{
						id: "claude-model",
						owned_by: "anthropic",
						accounts: [{ provider: "claude", kind: "oauth", account: marker("same"), answered: [refA] }],
					},
				]),
			);
		});
		const mock = createMockPi();
		const keeper = createKeeperMock({ agentDir });
		await keeper.factory(mock.pi);
		await createProvimuxExtension({ agentDir })(mock.pi);
		expect(keeper.getBridge()!.getCapabilities().rebindPending).toBe(true);
		expect(keeper.getBridge()!.getModelRoute("claude-model")).toBeUndefined();

		const updatesBefore = keeper.getUpdates();
		await mock.emit("session_start", { reason: "startup" }, {
			hasUI: false,
			ui: { notify: vi.fn() },
			modelRegistry: {
				getProviderAuthStatus: () => ({ source: "config" }),
				getAll: () => [],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "keyA" }),
			},
		} as unknown as ExtensionContext);
		expect(keeper.getUpdates()).toBeGreaterThan(updatesBefore);
		expect(keeper.getBridge()!.getCapabilities().rebindPending).toBe(false);
		expect(keeper.getBridge()!.getModelRoute("claude-model")?.accounts[0]?.forecast?.answered).toEqual([refA]);

		await mock.emit("session_shutdown", { reason: "quit" });
	});

	it("handles unattributed_ordinary invalidation, builtin_warm isolation, warmGuard, and disposal", () => {
		const gateway = new GatewayState({
			protocol: { supported: true, version: 3 },
			owners: new Map([["m", "anthropic"]]),
			accounts: new Map(),
			read: true,
			keeperPinFormats: ["messages"],
		});
		const lifetimes = new CacheLifetimes({ rows: () => undefined, catalog: () => createReadingsCatalog(null, []) });
		const mock = createMockPi();
		const agentDir = makeTempDir("pi-provimux-outcome-");
		const host = new ProvimuxBridgeHost({
			pi: mock.pi,
			agentDir: canonicalDir(agentDir),
			gateway,
			readingsClient: new ReadingsClient({ offline: () => true }),
			lifetimes,
			hasStartRecord: () => true,
			isSessionStartSettled: () => true,
			getConnection: () => ({ baseUrlInput: "http://127.0.0.1:19999", apiKey: "sk" }),
			getModelById: () => undefined,
			codexKeeperFetchSupported: () => true,
		});
		host.register();

		// Simulated Keeper pin eligibility + cache clock state.
		let pinnedAccount: string | null = null;
		let cacheClock = 0;
		const seen: ConfirmedTurnOutcomeEvent[] = [];
		host.bridge.onConfirmedTurnOutcome((ev) => {
			seen.push(ev);
			if (ev.operation === "ordinary") {
				if (ev.kind === "attributed") {
					pinnedAccount = ev.receipt.account;
					cacheClock++;
				} else {
					// unattributed_ordinary clears prior proven answer A without advancing cache clock!
					pinnedAccount = null;
				}
			}
		});

		const baseAttempt = (
			operation: "ordinary" | "builtin_warm",
			receipt: ConfirmedAttempt["receipt"],
		): ConfirmedAttempt => ({
			version: 3,
			providerId: PROVIDER_ID,
			modelId: "m",
			registeredApi: "anthropic-messages",
			operation,
			protocolNegotiated: true,
			dispatchAt: "2026-12-06T00:00:00.000Z",
			completedAt: "2026-12-06T00:00:01.000Z",
			receipt,
			auth: null,
			sentBody: undefined,
			sentServiceTier: null,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		});

		const acctA = marker("ordinary-a");
		const acctWarm = marker("warm-b");
		const recA = answeredAttempt({ account: acctA, entry: "anthropic/claude-fable" as Ref, api: "messages" });
		const recWarm = answeredAttempt({ account: acctWarm, entry: "anthropic/claude-fable" as Ref, api: "messages" });

		// 1. Proven ordinary answer A -> pins A and advances cache clock.
		host.onTurnOutcome({ kind: "attributed", attempt: baseAttempt("ordinary", recA), receipt: recA });
		expect(pinnedAccount).toBe(acctA);
		expect(cacheClock).toBe(1);

		// 2. Built-in warm attributed -> emitted with operation: "builtin_warm", does NOT overwrite ordinary A.
		host.onTurnOutcome({ kind: "attributed", attempt: baseAttempt("builtin_warm", recWarm), receipt: recWarm });
		expect(pinnedAccount).toBe(acctA);
		expect(cacheClock).toBe(1);

		// 3. Built-in warm unattributed -> ignored completely (never emits unattributed_ordinary).
		host.onTurnOutcome({
			kind: "unattributed_ordinary",
			attempt: baseAttempt("builtin_warm", null),
			reason: "no_receipt",
		});
		expect(seen).toHaveLength(2);
		expect(pinnedAccount).toBe(acctA);

		// 4. Ordinary unattributed answer B -> clears A without advancing cache clock.
		host.onTurnOutcome({
			kind: "unattributed_ordinary",
			attempt: baseAttempt("ordinary", null),
			reason: "no_receipt",
		});
		expect(pinnedAccount).toBeNull();
		expect(cacheClock).toBe(1);
		expect(seen[2]).toMatchObject({ kind: "unattributed_ordinary", operation: "ordinary", reason: "no_receipt" });

		// 5. Safety guard still blocks unsettled runs; setKeeperActive was removed in bridge v5.
		expect("setKeeperActive" in host.bridge.warmGuard).toBe(false);
		expect(lifetimes.decide("m", "warm")).toBe("stop");
		expect(lifetimes.decide("m", "stop")).toBeUndefined();

		// 6. Disposal clears listeners, stops answering discover, and invalidates Keeper fetches.
		const dummyFetch = (async () => new Response("ok")) as typeof fetch;
		host.bridge.registerKeeperFetch(dummyFetch, "guarded_messages");
		expect(host.getKeeperFetchMode(dummyFetch)).toBe("guarded_messages");
		host.dispose();
		expect(host.getKeeperFetchMode(dummyFetch)).toBeUndefined();
		expect(host.bridge.getCapabilities().getAuthHeaders()).toBeNull();
		expect(host.bridge.getModelRoute("m")).toBeUndefined();
		let replied = false;
		mock.pi.events.emit(PROVIMUX_BRIDGE_CHANNEL, {
			kind: "discover",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir,
			reply: () => {
				replied = true;
			},
		});
		expect(replied).toBe(false);
		host.onTurnOutcome({ kind: "attributed", attempt: baseAttempt("ordinary", recA), receipt: recA });
		expect(seen).toHaveLength(3);
	});

	it("registerKeeperFetch guarded_messages bypasses protocol 3 (1 POST, 0 X-Provimux-Protocol: 3, local 412, message_stop provimux_account, 0 ordinary outcomes) and unpinned_responses emits 0 outcomes", async () => {
		const keeperAcct = marker("keeper-pin");
		let mode: "ok" | "refuse412" | "responses" = "ok";
		const requests: Array<{ url: string; p3: string | null; pin: string | null; auth: string | null }> = [];
		const baseUrl = await startHttpServer((req, res) => {
			req.resume();
			req.on("end", () => {
				requests.push({
					url: req.url ?? "",
					p3: (req.headers["x-provimux-protocol"] as string | undefined) ?? null,
					pin: (req.headers[PROVIMUX_KEEPER_PIN_HEADER] as string | undefined) ?? null,
					auth: (req.headers.authorization as string | undefined) ?? null,
				});
				if (mode === "refuse412") {
					res.writeHead(412, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: "keeper_pin_mismatch", reserved: true } }));
					return;
				}
				if (mode === "responses") {
					const reqId = "resp-keep-1";
					const receipt = answeredAttempt({
						request_id: reqId,
						account: keeperAcct,
						entry: "openai/gpt-5" as Ref,
						api: "responses",
					});
					res.writeHead(200, {
						"content-type": "text/event-stream",
						"X-Provimux-Request-Id": reqId,
					});
					res.write(sseAnsweredFrame(receipt));
					res.end(
						'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n',
					);
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				const frames = [
					{
						type: "message_start",
						message: {
							id: "m1",
							type: "message",
							role: "assistant",
							model: "claude-opus-5-5",
							content: [],
							stop_reason: null,
							usage: { input_tokens: 5, output_tokens: 0 },
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
					{ type: "message_stop", provimux_account: keeperAcct },
				];
				for (const f of frames) res.write(`event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`);
				res.end();
			});
		});

		const agentDir = makeTempDir("pi-provimux-keeper-bypass-");
		const gateway = new GatewayState({
			protocol: { supported: true, version: 3 },
			owners: new Map([["claude-opus-5-5", "anthropic"]]),
			accounts: new Map(),
			read: true,
			keeperPinFormats: ["messages"],
		});
		const host = new ProvimuxBridgeHost({
			pi: createMockPi().pi,
			agentDir: canonicalDir(agentDir),
			gateway,
			readingsClient: new ReadingsClient({ offline: () => true }),
			lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => createReadingsCatalog(null, []) }),
			hasStartRecord: () => true,
			isSessionStartSettled: () => true,
			getConnection: () => ({ baseUrlInput: baseUrl, apiKey: "sk-pinned" }),
			getModelById: () => undefined,
			codexKeeperFetchSupported: () => true,
		});
		const outcomes: ConfirmedTurnOutcomeEvent[] = [];
		host.bridge.onConfirmedTurnOutcome((e) => outcomes.push(e));

		const onOutcome = (ev: TurnOutcomeEvent) => host.onTurnOutcome(ev);
		const binding: ModelBinding = {
			agentDir: canonicalDir(agentDir),
			instanceId: "keeper-bypass-inst",
			providerId: PROVIDER_ID,
			getConnection: () => ({ baseUrlInput: baseUrl, apiKey: "sk-pinned" }),
			protocol3Enabled: () => true,
			isKeeperFetch: (fn) => host.getKeeperFetchMode(fn),
			keeperMessagesUrl: () => `${baseUrl}/v1/provimux/keeper/messages`,
			transport: {
				providerId: PROVIDER_ID,
				isProtocol3: () => true,
				getApiKey: () => "sk-pinned",
				getKeeperFetchMode: (fn) => host.getKeeperFetchMode(fn),
				getKeeperFetchOutcome: (fn) => host.getKeeperFetchOutcome(fn),
				onOutcome,
			},
		};

		const wrapSpy = vi.fn((orig: any, b: ModelBinding) => wrapStreamWithProtocol3(orig, b.transport));
		const releaseAnthropic = registerNativeApiWrap({
			api: "anthropic-messages",
			getApiProvider,
			instanceId: binding.instanceId,
			agentDir: binding.agentDir,
			binding,
			wrapStream: wrapSpy,
		});
		try {
			// Inner Keeper fetch rewrites URL to /v1/provimux/keeper/messages and adds X-Provimux-Keeper-Pin.
			const inspected412: unknown[] = [];
			const keeperInnerFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				const h = new Headers(init?.headers);
				h.set(PROVIMUX_KEEPER_PIN_HEADER, keeperAcct);
				const res = await fetch(`${baseUrl}/v1/provimux/keeper/messages`, { ...init, headers: h });
				if (res.status === 412) {
					inspected412.push(await res.clone().json());
				}
				return res;
			}) as typeof fetch;
			const unreg = host.bridge.registerKeeperFetch(keeperInnerFetch, "guarded_messages");

			const boundClaude = attachModelBinding(
				{
					id: "claude-opus-5-5",
					name: "claude-opus-5-5",
					api: "anthropic-messages" as const,
					provider: PROVIDER_ID,
					baseUrl,
					reasoning: false,
					input: ["text" as const],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 1000,
				},
				binding,
			);
			const ctx: Context = { messages: [{ role: "user", content: "ping", timestamp: 0 }] };

			// 1. Successful guarded_messages POST -> 1 POST, 0 X-Provimux-Protocol: 3, message_stop provimux_account intact, wrapStream NOT even invoked!
			const stopEvents: unknown[] = [];
			const authHeaders = host.bridge.getCapabilities().getAuthHeaders()!;
			const streamOk = (getApiProvider("anthropic-messages") as any).stream(boundClaude, normalizeContext(ctx), {
				apiKey: "sk-pinned",
				headers: authHeaders,
				maxRetries: 0,
				fetch: keeperInnerFetch,
				onProviderStreamEvent: (ev: any) => {
					if (ev?.type === "message_stop") stopEvents.push(ev);
				},
			});
			const msgOk = await streamOk.result();
			expect(msgOk.stopReason).toBe("stop");
			expect(wrapSpy).not.toHaveBeenCalled();
			expect(requests).toEqual([
				{
					url: "/v1/provimux/keeper/messages",
					p3: null,
					pin: keeperAcct,
					auth: "Bearer sk-pinned",
				},
			]);
			expect(stopEvents).toEqual([{ type: "message_stop", provimux_account: keeperAcct }]);
			expect(outcomes).toEqual([]);

			// 2. Local 412 refusal -> 1 physical POST, 0 X-Provimux-Protocol: 3, JSON refusal inspected locally before SDK, 0 outcomes.
			requests.length = 0;
			mode = "refuse412";
			const stream412 = (getApiProvider("anthropic-messages") as any).stream(boundClaude, normalizeContext(ctx), {
				apiKey: "sk-pinned",
				headers: authHeaders,
				maxRetries: 0,
				fetch: keeperInnerFetch,
			});
			const msg412 = await stream412.result();
			expect(msg412.stopReason).toBe("error");
			expect(requests).toHaveLength(1);
			expect(requests[0]!.p3).toBeNull();
			expect(inspected412).toEqual([{ error: { code: "keeper_pin_mismatch", reserved: true } }]);
			expect(outcomes).toEqual([]);
			expect(wrapSpy).not.toHaveBeenCalled();
			unreg();

			// 3. unpinned_responses -> strips sideband receipt cleanly, sends X-Provimux-Protocol: 3, emits 0 bridge outcomes and delivers to per-fetch onOutcome!
			requests.length = 0;
			mode = "responses";
			const respFetch = (async (input: string | URL | Request, init?: RequestInit) =>
				fetch(input, init)) as typeof fetch;
			const keeperOutcomes: KeeperTurnOutcome[] = [];
			host.bridge.registerKeeperFetch(respFetch, "unpinned_responses", (ev) => keeperOutcomes.push(ev));
			let seenBySdk = "";
			const fakeResponsesImpl = {
				stream: (_m: any, _c: any, opts: any) => {
					const run = (async () => {
						const res = await opts.fetch(`${baseUrl}/v1/responses`, { method: "POST" });
						seenBySdk = await res.text();
						opts.onProviderStreamEvent?.({
							type: "response.completed",
							response: { id: "r1", status: "completed" },
						});
						return {
							role: "assistant",
							provider: PROVIDER_ID,
							model: "gpt-5",
							stopReason: "stop",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
						};
					})();
					return { result: () => run };
				},
				streamSimple: () => {
					throw new Error("unused");
				},
			};
			const releaseResp = registerNativeApiWrap({
				api: "test-unpinned-responses",
				getApiProvider: () => fakeResponsesImpl,
				instanceId: binding.instanceId,
				agentDir: binding.agentDir,
				binding,
				wrapStream: (orig, b) => wrapStreamWithProtocol3(orig, b.transport),
			});
			try {
				const boundResp = attachModelBinding(
					{ provider: PROVIDER_ID, id: "gpt-5", api: "openai-responses", baseUrl },
					binding,
				);
				await (fakeResponsesImpl.stream as any)(boundResp, {}, { fetch: respFetch }).result();
				expect(requests).toHaveLength(1);
				expect(requests[0]!.p3).toBe("3");
				expect(seenBySdk).not.toContain("provimux.answered_attempt");
				expect(seenBySdk).toContain("response.completed");
				expect(outcomes).toEqual([]);
				expect(keeperOutcomes).toHaveLength(1);
				expect(Object.isFrozen(keeperOutcomes[0])).toBe(true);
				expect(keeperOutcomes[0]).toMatchObject({
					kind: "attributed",
					operation: "keeper_paid",
					modelId: "gpt-5",
					registeredApi: "openai-responses",
					receipt: { request_id: "resp-keep-1", entry: "openai/gpt-5" },
				});
			} finally {
				releaseResp();
			}
		} finally {
			releaseAnthropic();
			expect(getRuntime().apiWraps.size).toBe(0);
		}
	});
});

describe("registerNativeApiWrap sibling preservation across provider reset", () => {
	function makeTestBinding(agentDir: string, instanceId: string): ModelBinding {
		return {
			agentDir,
			instanceId,
			providerId: PROVIDER_ID,
			getConnection: () => ({ baseUrlInput: "http://127.0.0.1:19400", apiKey: `key-${instanceId}` }),
			protocol3Enabled: () => true,
			isKeeperFetch: () => undefined,
			keeperMessagesUrl: () => undefined,
			transport: {
				providerId: PROVIDER_ID,
				isProtocol3: () => true,
				getApiKey: () => `key-${instanceId}`,
				getKeeperFetchMode: () => undefined,
			},
		};
	}

	it.each([
		"anthropic-messages",
		"openai-responses",
	] as const)("preserves living sibling wrapper on %s after resetApiProviders swap and unwraps cleanly on disposal", (api) => {
		const calls: string[] = [];
		const makeImpl = (label: string) => {
			const stream = vi.fn(() => `${label}:stream`);
			const streamSimple = vi.fn(() => `${label}:streamSimple`);
			return { impl: { stream, streamSimple }, origStream: stream, origStreamSimple: streamSimple };
		};
		const first = makeImpl("impl1");
		const second = makeImpl("impl2");
		let currentImpl = first.impl;
		const getProvider = (requested: string) => (requested === api ? currentImpl : undefined);

		const bindingA1 = makeTestBinding("/virtual/dirA", "inst-a-1");
		const bindingA2 = makeTestBinding("/virtual/dirA", "inst-a-2");
		const bindingB = makeTestBinding("/virtual/dirB", "inst-b");

		const makeWrap = (tag: string) => (orig: any, b: ModelBinding) => (m: any, c: any, o?: any) => {
			calls.push(`${tag}:${b.instanceId}`);
			return orig(m, c, o);
		};

		const releaseA1 = registerNativeApiWrap({
			api,
			getApiProvider: getProvider,
			instanceId: bindingA1.instanceId,
			agentDir: bindingA1.agentDir,
			binding: bindingA1,
			wrapStream: makeWrap("wrapA1"),
		});
		const releaseB = registerNativeApiWrap({
			api,
			getApiProvider: getProvider,
			instanceId: bindingB.instanceId,
			agentDir: bindingB.agentDir,
			binding: bindingB,
			wrapStream: makeWrap("wrapB"),
		});
		let releaseA2: (() => void) | undefined;
		try {
			// Simulate dirA session.reload(): dispose inst-a-1, resetApiProviders() swaps object, register inst-a-2.
			releaseA1();
			currentImpl = second.impl;
			releaseA2 = registerNativeApiWrap({
				api,
				getApiProvider: getProvider,
				instanceId: bindingA2.instanceId,
				agentDir: bindingA2.agentDir,
				binding: bindingA2,
				wrapStream: makeWrap("wrapA2"),
			});

			// Old implementation was unwrapped; new implementation is wrapped without reverting its originals.
			expect(first.impl.stream).toBe(first.origStream);
			expect(first.impl.streamSimple).toBe(first.origStreamSimple);
			expect(second.impl.stream).not.toBe(second.origStream);
			expect(second.impl.streamSimple).not.toBe(second.origStreamSimple);

			const modelB = attachModelBinding({ provider: PROVIDER_ID, id: "m-b", api }, bindingB);
			const modelA2 = attachModelBinding({ provider: PROVIDER_ID, id: "m-a", api }, bindingA2);
			expect((second.impl.stream as any)(modelB, {})).toBe("impl2:stream");
			expect((second.impl.streamSimple as any)(modelB, {})).toBe("impl2:streamSimple");
			expect((second.impl.stream as any)(modelA2, {})).toBe("impl2:stream");
			expect((second.impl.streamSimple as any)(modelA2, {})).toBe("impl2:streamSimple");
			expect(calls).toEqual(["wrapB:inst-b", "wrapB:inst-b", "wrapA2:inst-a-2", "wrapA2:inst-a-2"]);

			// Dispose migrated dirB first: removed from active wrap while dirA stays wrapped.
			calls.length = 0;
			releaseB();
			expect(getRuntime().apiWraps.get(api)?.instances.size).toBe(1);
			expect((second.impl.stream as any)(modelB, {})).toBe("impl2:stream");
			expect((second.impl.stream as any)(modelA2, {})).toBe("impl2:stream");
			expect(calls).toEqual(["wrapA2:inst-a-2"]);

			// Dispose dirA: active wrap empties, new implementation originals restored, apiWraps empty.
			releaseA2();
			expect(getRuntime().apiWraps.size).toBe(0);
			expect(second.impl.stream).toBe(second.origStream);
			expect(second.impl.streamSimple).toBe(second.origStreamSimple);
		} finally {
			releaseA1();
			releaseB();
			releaseA2?.();
			getRuntime().apiWraps.delete(api);
		}
	});

	it("preserves an external outer stream wrapper without double-wrapping migrated siblings and supports reverse disposal", () => {
		const api = "anthropic-messages";
		const calls: string[] = [];
		const origStream = vi.fn(() => "orig:stream");
		const origStreamSimple = vi.fn(() => "orig:streamSimple");
		const impl: { stream: (...args: any[]) => unknown; streamSimple: (...args: any[]) => unknown } = {
			stream: origStream,
			streamSimple: origStreamSimple,
		};
		const getProvider = (requested: string) => (requested === api ? impl : undefined);

		const bindingB = makeTestBinding("/virtual/dirB", "inst-b");
		const bindingA = makeTestBinding("/virtual/dirA", "inst-a");
		const makeWrap = (tag: string) => (orig: any, b: ModelBinding) => (m: any, c: any, o?: any) => {
			calls.push(`${tag}:${b.instanceId}`);
			return orig(m, c, o);
		};

		const releaseB = registerNativeApiWrap({
			api,
			getApiProvider: getProvider,
			instanceId: bindingB.instanceId,
			agentDir: bindingB.agentDir,
			binding: bindingB,
			wrapStream: makeWrap("wrapB"),
		});
		const innerStream = impl.stream;
		const outerStream = vi.fn((...args: any[]) => {
			calls.push("outer");
			return innerStream(...args);
		});
		impl.stream = outerStream;

		const releaseA = registerNativeApiWrap({
			api,
			getApiProvider: getProvider,
			instanceId: bindingA.instanceId,
			agentDir: bindingA.agentDir,
			binding: bindingA,
			wrapStream: makeWrap("wrapA"),
		});
		try {
			const modelB = attachModelBinding({ provider: PROVIDER_ID, id: "m-b", api }, bindingB);
			expect(impl.stream(modelB, {})).toBe("orig:stream");
			expect(impl.streamSimple(modelB, {})).toBe("orig:streamSimple");
			expect(calls).toEqual(["wrapB:inst-b", "outer", "wrapB:inst-b"]);

			// Reverse disposal: dispose dirA first, confirm migrated dirB remains active, then dispose dirB.
			calls.length = 0;
			releaseA();
			expect(impl.stream(modelB, {})).toBe("orig:stream");
			expect(calls).toEqual(["wrapB:inst-b", "outer"]);

			releaseB();
			expect(getRuntime().apiWraps.size).toBe(0);
			expect(impl.stream).toBe(outerStream);
			expect(impl.streamSimple).toBe(origStreamSimple);
		} finally {
			releaseA();
			releaseB();
			getRuntime().apiWraps.delete(api);
		}
	});
});

describe("keeper_paid outcomes reach the per-fetch onOutcome", () => {
	const ACCT_FALLBACK = "a.bbbbbbbbbbbbbbbbbbbb";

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

	it("routes attributed and unattributed keeper_paid outcomes strictly to per-fetch onOutcome (never 1-arg onConfirmedTurnOutcome)", async () => {
		const dir = makeTempDir("pipmx-keeper-paid-");
		const gateway = new GatewayState();
		gateway.set({
			owners: new Map(),
			accounts: new Map(),
			protocol: { supported: true, version: 3 },
			keeperPinFormats: ["messages"],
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
			codexKeeperFetchSupported: () => true,
		});
		// Before session_start settles the bridge is rebinding: no pin, no fetch format, no outcomes.
		expect(host.bridge.getCapabilities()).toMatchObject({
			rebindPending: true,
			keeperPinFormats: [],
			keeperFetchSupportedApis: [],
			keeperOutcomesSupported: false,
		});
		settled = true;
		expect(host.bridge.getCapabilities()).toMatchObject({
			rebindPending: false,
			keeperPinFormats: ["messages"],
			keeperFetchSupportedApis: [PROVIMUX_CODEX_API],
			keeperOutcomesSupported: true,
		});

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
});

describe("provimux:bridge:v5 contract invariants and standalone operation", () => {
	it("exposes the exact v5 contract, always returns concrete arrays, uses runtime.v5, and ignores v3/v4", () => {
		const agentDir = makeTempDir("pi-provimux-v5-contract-");
		const emittedChannels: string[] = [];
		const listeners = new Map<string, Set<(data: unknown) => void>>();
		const pi = {
			events: {
				on(channel: string, fn: (data: unknown) => void) {
					let set = listeners.get(channel);
					if (!set) {
						set = new Set();
						listeners.set(channel, set);
					}
					set.add(fn);
					return () => set.delete(fn);
				},
				emit(channel: string, raw: unknown) {
					emittedChannels.push(channel);
					for (const fn of [...(listeners.get(channel) ?? [])]) fn(raw);
				},
			},
		} as unknown as ExtensionAPI;

		const gateway = new GatewayState({
			protocol: { supported: true, version: 3 },
			owners: new Map([["claude-model", "anthropic"]]),
			accounts: new Map([
				[
					"claude-model",
					[
						{
							provider: "claude",
							kind: "oauth",
							priority: 1,
							host: null,
							forecast: null,
							keeperPin: ["messages"],
						},
						{
							provider: "openrouter",
							kind: "apikey",
							priority: 2,
							host: null,
							forecast: null,
							keeperPin: [],
						},
					],
				],
			]),
			read: true,
			keeperPinFormats: ["messages"],
		});
		const readingsClient = new ReadingsClient({ agentDir, offline: () => true });
		const lifetimes = new CacheLifetimes({ rows: () => undefined, catalog: () => readingsClient.getCatalog() });
		let settled = false;
		const host = new ProvimuxBridgeHost({
			pi,
			agentDir,
			gateway,
			readingsClient,
			lifetimes,
			hasStartRecord: () => true,
			isSessionStartSettled: () => settled,
			getConnection: () => ({ baseUrlInput: "http://127.0.0.1:19999", apiKey: "k" }),
			getModelById: () => undefined,
			codexKeeperFetchSupported: () => true,
		});
		host.register();

		try {
			// Channel, version, and single runtime.v5 symbol.
			expect(PROVIMUX_BRIDGE_CHANNEL).toBe("provimux:bridge:v5");
			expect(PROVIMUX_BRIDGE_VERSION).toBe(5);
			expect(host.bridge.version).toBe(5);
			expect(emittedChannels).toEqual(["provimux:bridge:v5"]);
			const globals = globalThis as Record<symbol, unknown>;
			expect(globals[Symbol.for("pi-provimux.runtime.v5")]).toBe(getRuntime());
			expect(globals[Symbol.for("pi-provimux.runtime.v4")]).toBeUndefined();
			expect(globals[Symbol.for("pi-provimux.runtime.v3")]).toBeUndefined();

			// Required bridge and warmGuard methods (zero deprecated setKeeperActive).
			for (const method of [
				"getReadingsCatalog",
				"ensureReadingsProviders",
				"getCapabilities",
				"getModelRoute",
				"getAllModelRoutes",
				"registerKeeperFetch",
				"onStartupUpdate",
				"onConfirmedTurnOutcome",
			] as const) {
				expect(typeof host.bridge[method]).toBe("function");
			}
			expect(typeof host.bridge.warmGuard.isAccountMarkedAgainst).toBe("function");
			expect(typeof host.bridge.warmGuard.getDeclaredLifetimes).toBe("function");
			expect("setKeeperActive" in host.bridge.warmGuard).toBe(false);

			// Concrete arrays across rebindPending, protocol-3 supported, non-protocol-3, and disposed states.
			const assertArrays = () => {
				const caps = host.bridge.getCapabilities();
				expect(Array.isArray(caps.keeperPinFormats)).toBe(true);
				expect(Array.isArray(caps.keeperFetchSupportedApis)).toBe(true);
				return caps;
			};
			expect(assertArrays()).toMatchObject({
				rebindPending: true,
				keeperPinFormats: [],
				keeperFetchSupportedApis: [],
			});
			settled = true;
			expect(assertArrays()).toMatchObject({
				rebindPending: false,
				keeperPinFormats: ["messages"],
				keeperFetchSupportedApis: [PROVIMUX_CODEX_API],
			});
			const route = host.bridge.getModelRoute("claude-model");
			expect(route?.accounts).toHaveLength(2);
			for (const account of route!.accounts) {
				expect(Array.isArray(account.keeperPin)).toBe(true);
			}
			expect(route?.accounts.map((a) => a.keeperPin)).toEqual([["messages"], []]);

			gateway.set({
				protocol: { supported: false, reason: "http_406" },
				owners: new Map(),
				accounts: new Map(),
				read: true,
				keeperPinFormats: [],
			});
			expect(assertArrays()).toMatchObject({
				keeperPinFormats: [],
				keeperFetchSupportedApis: [],
			});

			// Zero replies to retired v3/v4 channels or wrong-version v5 discover probes.
			let staleReplies = 0;
			const staleReply = () => {
				staleReplies++;
			};
			pi.events.emit("provimux:bridge:v4", { kind: "discover", version: 4, agentDir, reply: staleReply });
			pi.events.emit("provimux:bridge:v3", { kind: "discover", version: 3, agentDir, reply: staleReply });
			pi.events.emit("provimux:bridge:v5", { kind: "discover", version: 4, agentDir, reply: staleReply });
			expect(staleReplies).toBe(0);

			host.dispose();
			expect(assertArrays()).toMatchObject({
				keeperPinFormats: [],
				keeperFetchSupportedApis: [],
			});
		} finally {
			host.dispose();
		}
	});

	it("operates standalone without pi-cache-keeper and fetches readings exclusively from /v1/provimux/readings/v3/", async () => {
		const agentDir = makeTempDir("pi-provimux-standalone-");
		const baseUrl = "http://127.0.0.1:19299";
		writeConfig(agentDir, baseUrl, "sk-standalone");
		const data = exampleDataset();
		const openaiEntry = `openai/${data.providers.get("openai")!.readings[0]!.model}` as Ref;
		const seenUrls: string[] = [];

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			seenUrls.push(url);
			const readingsResp = gatewayReadingsAnswer(data, url, init);
			if (readingsResp) return readingsResp;
			if (url.includes("client_version=pi")) {
				return Response.json({ models: [{ slug: "standalone-model", display_name: "Standalone" }] });
			}
			return Response.json(
				provimuxList([
					{
						id: "standalone-model",
						owned_by: "openai",
						accounts: [{ provider: "codex", kind: "apikey", account: marker("solo"), expected: openaiEntry }],
					},
				]),
			);
		});

		const mock = createMockPi();
		const emittedChannels: string[] = [];
		const origEmit = mock.pi.events.emit.bind(mock.pi.events);
		mock.pi.events.emit = (channel: string, payload: unknown) => {
			emittedChannels.push(channel);
			origEmit(channel, payload);
		};

		const factory = createProvimuxExtension({ agentDir });
		await factory(mock.pi);
		await mock.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		try {
			const modelIds = mock.registered.flatMap((r) =>
				((r.config.models as Array<{ id: string }>) ?? []).map((m) => m.id),
			);
			expect(modelIds).toEqual(["standalone-model"]);
			expect(emittedChannels).toEqual(["provimux:bridge:v5"]);
			expect(seenUrls.some((u) => u.includes("/v1/provimux/readings/v3/meta"))).toBe(true);
			expect(seenUrls.some((u) => u.includes("/v1/provimux/readings/v3/readings/openai"))).toBe(true);
			expect(seenUrls.some((u) => u.includes("providers.dev"))).toBe(false);
		} finally {
			await mock.emit("session_shutdown", { reason: "quit" });
		}
	});
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CONFIG_FILE_NAME,
	MODEL_FORMATS,
	MODELS_CACHE_FILE_NAME,
	MODELS_REQUEST_TIMEOUT_MS,
	resolveEndpoints,
	VALUES_SOURCE,
} from "../extensions/config.ts";
import providerExtension, { RESTART_TO_USE, START_LIST_WAIT_MS } from "../extensions/index.ts";
import {
	fetchCodexModels,
	loadMappedModels,
	type MappedModels,
	type PiProviderModel,
} from "../extensions/model-map.ts";
import {
	DEFAULT_MODEL_STALE_TTL_MS,
	loadModelsCache,
	mergeModelsWithExistingCache,
	resolveMappedModels,
	saveModelsCache,
} from "../extensions/models-cache.ts";
import { exampleDataset, providersDevAnswer, readingOf, withEntry, withServiceTiers } from "./providers-dev-fixture.ts";
import { hasProtocol3Header, served } from "./provimux-fixture.ts";

const PROVIMUX_ENV_NAMES = [
	"PROVIMUX_API_KEY",
	"PROVIMUX_BASE_URL",
	"PROVIMUX_FAST",
	"PROVIMUX_CLAUDE_MESSAGES",
] as const;

function createModel(id: string): PiProviderModel {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
	};
}

function createCodexModel(id: string, fast = false) {
	return {
		slug: id,
		display_name: id,
		input_modalities: ["text"],
		...(fast ? { service_tiers: [{ id: "priority", name: "Fast" }] } : {}),
	};
}

function createMappedModels(
	options: { models?: PiProviderModel[]; fastModelIds?: string[]; fastMode?: boolean } = {},
): MappedModels {
	const endpoints = resolveEndpoints("http://127.0.0.1:8317");
	return {
		models: options.models ?? [],
		fastModelIds: options.fastModelIds ?? [],
		inferenceBaseUrl: endpoints.inferenceBaseUrl,
		modelsUrl: endpoints.modelsUrl,
		...(options.fastMode === undefined ? {} : { fastMode: options.fastMode }),
		values: VALUES_SOURCE,
		formats: MODEL_FORMATS,
	};
}

const tempPaths: string[] = [];

function tempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-cache-test-"));
	tempPaths.push(dir);
	return dir;
}

// These tests are about caching and recovery, so they keep the Claude Messages format off unless a test sets it.
// Every load also asks CLIProxyAPI's plain list for the credentials that serve each model: a side request here.
function writeConfig(
	agentDir: string,
	config: { baseUrl?: string; apiKey?: string; claudeMessages?: boolean | "auto" },
): void {
	writeFileSync(
		join(agentDir, CONFIG_FILE_NAME),
		// Bound as /login binds it: the key is for this address.
		JSON.stringify(
			{ claudeMessages: false, ...(config.baseUrl ? { apiKeyFor: config.baseUrl } : {}), ...config },
			null,
			2,
		),
		"utf8",
	);
}

/** An account whose answers named this providers.dev entry. */
const named = (entry: string) => [{ provider: "claude", kind: "apikey", answered: [{ entry, on: "2026-12-01" }] }];

/**
 * Requests beside the model catalog: providers.dev's answers and the Protocol-3 list of accounts that serve each model.
 */
function isSideRequest(input: unknown, init?: { headers?: unknown }): boolean {
	const url = String(input);
	return (
		/providers\.dev/.test(url) ||
		hasProtocol3Header(init?.headers) ||
		(url.endsWith("/v1/models") && !url.includes("client_version"))
	);
}

async function waitForAsyncRefresh(): Promise<void> {
	for (let index = 0; index < 10; index++) {
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
}

async function withTempAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = tempAgentDir();
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousEnv = new Map(PROVIMUX_ENV_NAMES.map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	for (const name of PROVIMUX_ENV_NAMES) delete process.env[name];

	try {
		await run(agentDir);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		for (const [name, value] of previousEnv) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
}

function createPiMock(commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>()): {
	pi: ExtensionAPI;
	commands: Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>;
	emit: (event: string, ...args: any[]) => Promise<void>;
} {
	const listeners = new Map<string, Array<(...args: any[]) => any>>();
	const pi = {
		registerCommand: vi.fn((name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
			commands.set(name, options);
		}),
		unregisterProvider: vi.fn(),
		registerProvider: vi.fn(),
		on: vi.fn((event: string, handler: (...args: any[]) => any) => {
			const list = listeners.get(event) ?? [];
			list.push(handler);
			listeners.set(event, list);
		}),
	} as unknown as ExtensionAPI;
	const emit = async (event: string, ...args: any[]) => {
		for (const handler of listeners.get(event) ?? []) {
			await handler(...args);
		}
	};
	return { pi, commands, emit };
}

afterEach(() => {
	while (tempPaths.length > 0) {
		const path = tempPaths.pop();
		if (path) rmSync(path, { recursive: true, force: true });
	}
});

describe("models cache helpers", () => {
	it("save and load round-trip cache when endpoints match", () => {
		const agentDir = tempAgentDir();
		const loaded = createMappedModels({
			models: [createModel("cached-model")],
			fastModelIds: ["fast-model"],
		});
		const fetchedAt = Date.now() - 60 * 60 * 1000;

		saveModelsCache(agentDir, loaded, fetchedAt);
		const cache = loadModelsCache(agentDir, "http://127.0.0.1:8317");

		expect(cache).toEqual({ ...loaded, fetchedAt });
	});

	it("returns null when the cache file is missing", () => {
		const agentDir = tempAgentDir();
		expect(loadModelsCache(agentDir, "http://127.0.0.1:8317")).toBeNull();
	});

	it("returns null when the cached endpoint URLs do not match", () => {
		const agentDir = tempAgentDir();
		const loaded = createMappedModels({ models: [createModel("m1")] });
		saveModelsCache(agentDir, loaded, Date.now());

		expect(loadModelsCache(agentDir, "http://127.0.0.1:9999")).toBeNull();
	});

	it("matches cache across equivalent baseUrl forms", () => {
		const agentDir = tempAgentDir();
		const loaded = createMappedModels({ models: [createModel("m1")] });
		const fetchedAt = Date.now();
		saveModelsCache(agentDir, loaded, fetchedAt);

		expect(loadModelsCache(agentDir, "127.0.0.1:8317")).toEqual({ ...loaded, fetchedAt });
		expect(loadModelsCache(agentDir, "http://127.0.0.1:8317/")).toEqual({ ...loaded, fetchedAt });
		expect(loadModelsCache(agentDir, "http://127.0.0.1:8317/v1")).toEqual({ ...loaded, fetchedAt });
	});

	it("writes pretty-printed JSON to disk", () => {
		const agentDir = tempAgentDir();
		const loaded = createMappedModels({ models: [createModel("m1")] });
		saveModelsCache(agentDir, loaded, 12345);

		const raw = readFileSync(join(agentDir, MODELS_CACHE_FILE_NAME), "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		expect(JSON.parse(raw)).toEqual({ ...loaded, fetchedAt: 12345 });
	});
});

describe("models request timeout wiring", () => {
	it("uses the 60-second default timeout for mapped model requests", async () => {
		const timeoutSpy = vi.spyOn(globalThis.AbortSignal, "timeout");
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ models: [] }), { status: 200 }));

		try {
			await loadMappedModels("http://127.0.0.1:8317", "key");
			expect(MODELS_REQUEST_TIMEOUT_MS).toBe(60_000);
			expect(timeoutSpy).toHaveBeenCalledWith(MODELS_REQUEST_TIMEOUT_MS);
			expect(timeoutSpy).toHaveBeenCalledTimes(2);
			const requestInit = fetchMock.mock.calls[0]?.[1];
			expect(requestInit).toBeDefined();
			expect(requestInit).toHaveProperty("signal");
		} finally {
			fetchMock.mockRestore();
			timeoutSpy.mockRestore();
		}
	});

	it("uses the 60-second default timeout through fetchCodexModels", async () => {
		const timeoutSpy = vi.spyOn(globalThis.AbortSignal, "timeout");
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ models: [] }), { status: 200 }));

		try {
			await fetchCodexModels("http://127.0.0.1:8317/v1/models?client_version=pi", "key");
			expect(timeoutSpy).toHaveBeenCalledWith(60_000);
			const requestInit = fetchMock.mock.calls[0]?.[1];
			expect(requestInit).toBeDefined();
			expect(requestInit).toHaveProperty("signal");
		} finally {
			fetchMock.mockRestore();
			timeoutSpy.mockRestore();
		}
	});
});

describe("resolveMappedModels cache behavior", () => {
	it("returns an existing cache without fetching regardless of age", async () => {
		const agentDir = tempAgentDir();
		const cached = createMappedModels({ models: [createModel("cached")], fastModelIds: ["fast-cached"] });
		saveModelsCache(agentDir, cached, 1, "key");

		const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("should not fetch"));

		try {
			const result = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key");
			expect(fetchMock).not.toHaveBeenCalled();
			expect(result.fromCache).toBe(true);
			expect(result.loaded.models).toEqual(cached.models);
			expect(result.loaded.fastModelIds).toEqual(["fast-cached"]);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("serves a cache saved in another Fast mode, priced for the mode in use (it holds each tier's price)", async () => {
		const agentDir = tempAgentDir();
		const standard = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
		const priority = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
		// Its entry offers both tiers; providers.dev publishes no price for ultrafast (null).
		const model = {
			...createModel("cached"),
			cost: standard,
			standardCost: standard,
			tierCosts: { priority, ultrafast: null },
			serviceTiers: ["priority", "ultrafast"] as Array<"priority" | "ultrafast">,
		};
		saveModelsCache(agentDir, createMappedModels({ models: [model], fastMode: false }), Date.now(), "key");
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			throw new Error("should not fetch");
		});

		try {
			const fast = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", { fastMode: true });
			expect(fetchMock).not.toHaveBeenCalled();
			expect(fast.fromCache).toBe(true);
			expect(fast.loaded.models[0]?.cost).toEqual(priority);
			// Ultra Fast: offered, with no price published for that tier: 0 (price unknown), never Fast's.
			const ultra = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", { fastMode: "ultrafast" });
			expect(ultra.loaded.models[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("fetches remotely when no cache exists", async () => {
		const agentDir = tempAgentDir();
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ models: [createCodexModel("remote")] }), { status: 200 }));

		try {
			const result = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key");
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(result.fromCache).toBe(false);
			expect(result.loaded.models.map((model) => model.id)).toEqual(["remote"]);
			const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
			expect(diskCache?.models[0].id).toBe("remote");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("forceRefresh bypasses even a fresh cache", async () => {
		const agentDir = tempAgentDir();
		const cached = createMappedModels({ models: [createModel("cached")] });
		saveModelsCache(agentDir, cached, Date.now(), "key");

		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ models: [createCodexModel("forced")] }), { status: 200 }));

		try {
			const result = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", {
				forceRefresh: true,
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(result.fromCache).toBe(false);
			expect(result.loaded.models[0].id).toBe("forced");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("leaves the existing cache untouched until a forced refresh", async () => {
		const agentDir = tempAgentDir();
		const cached = createMappedModels({ models: [createModel("cached-fallback")] });
		saveModelsCache(agentDir, cached, 1, "key");

		const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));

		try {
			const result = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key");
			expect(fetchMock).not.toHaveBeenCalled();
			expect(result.fromCache).toBe(true);
			expect(result.loaded.models[0].id).toBe("cached-fallback");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("does not fall back when forceRefresh is requested and the remote call fails", async () => {
		const agentDir = tempAgentDir();
		const stale = createMappedModels({ models: [createModel("stale")] });
		saveModelsCache(agentDir, stale, 1, "key");

		const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));

		try {
			await expect(
				resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", { forceRefresh: true }),
			).rejects.toThrow("network down");
			expect(fetchMock).toHaveBeenCalledTimes(2);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("retains previously cached models with stale marker when remote catalog temporarily shrinks (Issue #34)", async () => {
		const agentDir = tempAgentDir();
		const cached = createMappedModels({
			models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			fastModelIds: ["gemini-3.8-flash-high"],
		});
		saveModelsCache(agentDir, cached, Date.now(), "key");

		// Remote catalog temporarily drops gemini-3.8-flash-high due to transient 503
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ models: [createCodexModel("gpt-4o")] }), { status: 200 }));

		try {
			const result = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", {
				forceRefresh: true,
			});
			expect(result.fromCache).toBe(false);
			// gemini-3.8-flash-high must be preserved as stale rather than permanently dropped
			const geminiModel = result.loaded.models.find((m) => m.id === "gemini-3.8-flash-high");
			expect(geminiModel).toBeDefined();
			expect(geminiModel?.stale).toBe(true);
			expect(result.loaded.fastModelIds).toContain("gemini-3.8-flash-high");

			// On-disk cache must also retain the model across sessions
			const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
			expect(diskCache?.models.find((m) => m.id === "gemini-3.8-flash-high")).toBeDefined();
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("replaceCache overwrites the cache with the fetched catalog", async () => {
		const agentDir = tempAgentDir();
		const cached = createMappedModels({
			models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			fastModelIds: ["gemini-3.8-flash-high"],
		});
		saveModelsCache(agentDir, cached, Date.now(), "key");

		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify({ models: [createCodexModel("gpt-4o")] }), { status: 200 }));

		try {
			const result = await resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", {
				forceRefresh: true,
				replaceCache: true,
			});
			expect(result.fromCache).toBe(false);
			expect(result.loaded.models.map((model) => model.id)).toEqual(["gpt-4o"]);
			expect(result.loaded.models[0]?.stale).toBe(false);
			expect(result.loaded.fastModelIds).not.toContain("gemini-3.8-flash-high");

			const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
			expect(diskCache?.models.map((model) => model.id)).toEqual(["gpt-4o"]);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("replaceCache leaves the previous cache untouched when the refresh fails", async () => {
		const agentDir = tempAgentDir();
		const cached = createMappedModels({ models: [createModel("cached-model")] });
		saveModelsCache(agentDir, cached, 1, "key");

		const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));

		try {
			await expect(
				resolveMappedModels(agentDir, "http://127.0.0.1:8317", "key", {
					forceRefresh: true,
					replaceCache: true,
				}),
			).rejects.toThrow("network down");
			expect(loadModelsCache(agentDir, "http://127.0.0.1:8317")?.models.map((model) => model.id)).toEqual([
				"cached-model",
			]);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("retains a model from an 8-day old cache when it first goes missing", () => {
		const eightDaysMs = 8 * 24 * 60 * 60 * 1000;
		const eightDaysAgo = 1_000_000_000;
		const now = eightDaysAgo + eightDaysMs;
		const existingCache = {
			...createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			}),
			fetchedAt: eightDaysAgo,
		};
		// Google temporarily prunes gemini-3.8-flash-high
		const fresh = createMappedModels({
			models: [createModel("gpt-4o")],
		});
		const result = mergeModelsWithExistingCache(existingCache, fresh, now);
		expect(result.merged.models.map((m) => m.id)).toEqual(["gpt-4o", "gemini-3.8-flash-high"]);
		const gemini = result.merged.models.find((m) => m.id === "gemini-3.8-flash-high");
		expect(gemini?.stale).toBe(true);
		expect(gemini?.staleSince).toBe(now);
		expect(result.retainedStaleModels).toHaveLength(1);
	});

	it("drops stale models that exceed the stale retention window", () => {
		const existingCache = {
			...createMappedModels({
				models: [{ ...createModel("expired-model"), stale: true, staleSince: 1000 }],
			}),
			fetchedAt: 1000,
		};
		const fresh = createMappedModels({
			models: [createModel("fresh-model")],
		});
		const result = mergeModelsWithExistingCache(existingCache, fresh, 1000 + DEFAULT_MODEL_STALE_TTL_MS + 1);
		expect(result.merged.models.map((m) => m.id)).toEqual(["fresh-model"]);
		expect(result.droppedModelIds).toEqual(["expired-model"]);
		expect(result.retainedStaleModels).toHaveLength(0);
	});

	it("restores a stale model to fresh when it reappears in the remote catalog", () => {
		const existingCache = {
			...createMappedModels({
				models: [{ ...createModel("recovering-model"), stale: true, lastSeenAt: 5000 }],
			}),
			fetchedAt: 5000,
		};
		const fresh = createMappedModels({
			models: [createModel("recovering-model")],
		});
		const result = mergeModelsWithExistingCache(existingCache, fresh, 6000);
		expect(result.merged.models).toHaveLength(1);
		expect(result.merged.models[0].id).toBe("recovering-model");
		expect(result.merged.models[0].stale).toBe(false);
		expect(result.merged.models[0].lastSeenAt).toBe(6000);
		expect(result.retainedStaleModels).toHaveLength(0);
	});
});

describe("provider startup cache behavior", () => {
	it("waits for the remote catalog when no cache exists", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			let releaseRemote!: (response: Response) => void;
			const remoteResponse = new Promise<Response>((resolve) => {
				releaseRemote = resolve;
			});
			// The startup's two requests (the catalog and the list with its accounts; providers.dev is asked only for the
			// entries the list names, here none), however long the extension takes to send them: a fixed wait failed under
			// a parallel run.
			let sent = 0;
			let allSent!: () => void;
			const bothSent = new Promise<void>((resolve) => {
				allSent = resolve;
			});
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (++sent === 2) allSent();
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				return remoteResponse;
			});
			const { pi } = createPiMock();

			try {
				const startup = providerExtension(pi);
				await bothSent;
				expect(fetchMock).toHaveBeenCalledTimes(2);
				releaseRemote(
					new Response(JSON.stringify({ models: [createCodexModel("startup-remote")] }), { status: 200 }),
				);
				await expect(startup).resolves.toBeUndefined();

				const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCache?.models[0].id).toBe("startup-remote");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("registers Decisions aliases under provimux as classifiers and caches the capability", async () => {
		await withTempAgentDir(async (agentDir) => {
			const baseUrl = "http://gateway.invalid/proxy";
			writeConfig(agentDir, { baseUrl, apiKey: "key" });
			const models = [
				{
					...createCodexModel("ticket-router", true),
					supports_decisions: true,
					context_window: 872_000,
					input_modalities: ["text", "image"],
					visibility: "hide",
				},
				{ ...createCodexModel("chat-decisions", true), cpa_capabilities: { decisions: true } },
				{ ...createCodexModel("hidden-chat"), visibility: "hide" },
			];
			const entry = "acme/acme-small";
			const dataset = withServiceTiers(exampleDataset(), entry);
			(
				readingOf(dataset, entry) as unknown as { limits: { input_window: number | null; context: number | null } }
			).limits.input_window = null;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const answer = providersDevAnswer(dataset, url, undefined, 200, init);
				if (answer) return answer;
				if (url.includes("client_version")) return Response.json({ models });
				return Response.json(
					served({
						data: models.map(({ slug: id }) => ({ id, accounts: named(entry) })),
					}),
				);
			});
			const { pi, emit } = createPiMock();
			try {
				await providerExtension(pi);
				const [provider, config] = vi.mocked(pi.registerProvider).mock.calls.at(-1)!;
				expect(provider).toBe("provimux");
				expect(config.models?.map(({ id, type }) => [id, type])).toEqual([
					["ticket-router", "classifier"],
					["chat-decisions", undefined],
				]);
				expect(config.models?.[0]).toMatchObject({
					api: "openai-decisions",
					baseUrl: `${baseUrl}/v1/`,
					contextWindow: 872_000,
					input: ["text", "image"],
				});
				expect(config.classifiers?.["openai-decisions"]?.classify).toBeTypeOf("function");
				const diskCache = loadModelsCache(agentDir, baseUrl, "key");
				expect(diskCache?.models[0].decisions).toBe(true);
				expect(diskCache?.fastModelIds).toEqual(["chat-decisions"]);
			} finally {
				await emit("session_shutdown");
				fetchMock.mockRestore();
			}
		});
	});

	it("registers Claude-format models with the Claude Messages base URL when claudeMessages is on", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key", claudeMessages: true });
			// providers.dev gives claude-haiku-4-5's output limit: the Messages format can send it.
			const data = withEntry(exampleDataset(), "anthropic/claude-haiku-4-5");
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const answer = providersDevAnswer(data, url, undefined, 200, init);
				if (answer) return answer;
				if (url.includes("client_version")) {
					return new Response(
						JSON.stringify({ models: [createCodexModel("claude-haiku-4-5"), createCodexModel("gpt-remote")] }),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify(
						served({
							data: [
								{
									id: "claude-haiku-4-5",
									owned_by: "anthropic",
									accounts: named("anthropic/claude-haiku-4-5"),
								},
								{ id: "gpt-remote", owned_by: "openai" },
							],
						}),
					),
					{ status: 200 },
				);
			});
			const { pi } = createPiMock();
			try {
				await providerExtension(pi);
				const calls = (pi.registerProvider as unknown as { mock: { calls: any[][] } }).mock.calls;
				const models = calls.at(-1)?.[1]?.models as Array<{ id: string; api?: string; baseUrl?: string }>;
				const claude = models.find((m) => m.id === "claude-haiku-4-5");
				const gpt = models.find((m) => m.id === "gpt-remote");
				expect(claude).toMatchObject({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:8317" });
				expect(gpt?.api).toBeUndefined();
				expect(gpt?.baseUrl).toBeUndefined();
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("registers API-key OpenAI models on Pi's openai-responses adapter at the gateway's /v1; a ChatGPT-login model is unchanged", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const data = withEntry(withEntry(exampleDataset(), "openai/gpt-6.1-sol"), "openai/gpt-6.2-sol");
			const answered = (entry: string) => [{ entry, on: "2026-12-01" }];
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const answer = providersDevAnswer(data, url, undefined, 200, init);
				if (answer) return answer;
				if (url.includes("client_version")) {
					return new Response(
						JSON.stringify({ models: [createCodexModel("gpt-6.1-sol"), createCodexModel("gpt-6.2-sol")] }),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify(
						served({
							data: [
								{
									id: "gpt-6.1-sol",
									owned_by: "openai",
									accounts: [{ provider: "codex", kind: "apikey", answered: answered("openai/gpt-6.1-sol") }],
								},
								{
									id: "gpt-6.2-sol",
									owned_by: "openai",
									accounts: [{ provider: "codex", kind: "oauth", answered: answered("openai/gpt-6.2-sol") }],
								},
							],
						}),
					),
					{ status: 200 },
				);
			});
			const { pi } = createPiMock();
			try {
				await providerExtension(pi);
				const calls = (pi.registerProvider as unknown as { mock: { calls: any[][] } }).mock.calls;
				const config = calls.at(-1)?.[1];
				const models = config?.models as Array<{ id: string; api?: string; baseUrl?: string; compat?: object }>;
				const key = models.find((m) => m.id === "gpt-6.1-sol");
				const login = models.find((m) => m.id === "gpt-6.2-sol");
				expect(key).toMatchObject({ api: "openai-responses", baseUrl: "http://127.0.0.1:8317/v1" });
				expect(key?.compat).not.toHaveProperty("sendSessionAffinityHeaders");
				expect(login?.api).toBeUndefined();
				expect(login?.baseUrl).toBeUndefined();
				// The provider's own stream stays the Codex format's: pi-cache-keeper sees openai-responses as Pi's own.
				expect(config?.api).toBe("provimux-codex-responses");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("uses the Claude Messages format by default only for Claude models providers.dev gives an output limit for", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, CONFIG_FILE_NAME),
				JSON.stringify({ baseUrl: "http://127.0.0.1:8317", apiKey: "key", apiKeyFor: "http://127.0.0.1:8317" }),
				"utf8",
			);
			// claude-haiku-4-5's entry gives 64,000 (acme/acme-large's values); claude-opus-4-5's none, whatever the
			// gateway reports.
			const data = withEntry(withEntry(exampleDataset(), "anthropic/claude-haiku-4-5"), "anthropic/claude-opus-4-5");
			(
				readingOf(data, "anthropic/claude-opus-4-5") as unknown as { limits: { max_output: number | null } }
			).limits.max_output = null;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const answer = providersDevAnswer(data, url, undefined, 200, init);
				if (answer) return answer;
				if (url.includes("client_version")) {
					return new Response(
						JSON.stringify({
							models: [
								createCodexModel("claude-haiku-4-5"),
								{ ...createCodexModel("claude-opus-4-5"), max_tokens: 64000 },
								{ ...createCodexModel("gpt-remote"), max_tokens: 128000 },
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify(
						served({
							data: [
								{
									id: "claude-haiku-4-5",
									owned_by: "anthropic",
									accounts: named("anthropic/claude-haiku-4-5"),
								},
								{ id: "claude-opus-4-5", owned_by: "anthropic", accounts: named("anthropic/claude-opus-4-5") },
								{ id: "gpt-remote", owned_by: "openai" },
							],
						}),
					),
					{ status: 200 },
				);
			});
			const { pi } = createPiMock();
			try {
				await providerExtension(pi);
				const calls = (pi.registerProvider as unknown as { mock: { calls: any[][] } }).mock.calls;
				const models = calls.at(-1)?.[1]?.models as Array<{ id: string; api?: string; maxTokens?: number }>;
				expect(models.find((m) => m.id === "claude-haiku-4-5")).toMatchObject({
					api: "anthropic-messages",
					maxTokens: 64000,
				});
				// No output limit on providers.dev: the Messages format, which must send one, is not used.
				expect(models.find((m) => m.id === "claude-opus-4-5")?.api).toBeUndefined();
				expect(models.find((m) => m.id === "gpt-remote")?.api).toBeUndefined();
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("with a saved list, the start waits a short while for the server's list and registers that one, once", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			saveModelsCache(agentDir, createMappedModels({ models: [createModel("startup-cached")] }), 1, "key");
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) return new Response("{}", { status: 200 });
				return new Response(JSON.stringify({ models: [createCodexModel("startup-fresh", true)] }), { status: 200 });
			});
			const { pi } = createPiMock();
			try {
				await providerExtension(pi);
				const registered = (
					(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
						[string, { models?: PiProviderModel[] }]
					>
				).filter(([, config]) => config.models && config.models.length > 0);
				expect(registered.map(([, config]) => config.models?.map((model) => model.id))).toEqual([
					["startup-fresh"],
				]);
				expect(loadModelsCache(agentDir, "http://127.0.0.1:8317")?.models.map((model) => model.id)).toEqual([
					"startup-fresh",
				]);
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("the server's list after the wait: the saved list is registered, the list read is saved for the next start and said, and nothing is registered again", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			saveModelsCache(agentDir, createMappedModels({ models: [createModel("startup-cached")] }), 1, "key");
			let releaseRemote!: (response: Response) => void;
			const remoteResponse = new Promise<Response>((resolve) => {
				releaseRemote = resolve;
			});
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) return new Response("{}", { status: 200 });
				return remoteResponse;
			});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			try {
				// The start waits its few seconds on the real clock; the fake one from then on.
				const startup = providerExtension(pi);
				const started = Date.now();
				await expect(startup).resolves.toBeUndefined();
				expect(Date.now() - started).toBeGreaterThanOrEqual(START_LIST_WAIT_MS - 50);
				vi.useFakeTimers();
				await emit("session_start", { reason: "startup" }, { ui: { notify } });
				const registered = () =>
					(
						(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
							[string, { models?: PiProviderModel[] }]
						>
					).filter(([, config]) => config.models && config.models.length > 0);
				expect(registered().map(([, config]) => config.models?.map((model) => model.id))).toEqual([
					["startup-cached"],
				]);

				releaseRemote(
					new Response(JSON.stringify({ models: [createCodexModel("background-fresh", true)] }), { status: 200 }),
				);
				await vi.advanceTimersByTimeAsync(100);

				// Saved for the next start, said, and never registered here.
				expect(loadModelsCache(agentDir, "http://127.0.0.1:8317")?.models.map((model) => model.id)).toEqual([
					"background-fresh",
				]);
				expect(registered()).toHaveLength(1);
				expect(notify).toHaveBeenCalledWith(
					[
						"The Provimux server's model list came after the start, so this window uses the list saved before. The list read is saved for the next start; against the models in use here:",
						"Added: background-fresh.",
						"Removed: startup-cached.",
						RESTART_TO_USE,
					].join("\n"),
					"info",
				);
				// No timer reads it again.
				const sent = fetchMock.mock.calls.length;
				await vi.advanceTimersByTimeAsync(600_000);
				expect(fetchMock.mock.calls.length).toBe(sent);
			} finally {
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	}, 15_000);

	it("a late start read superseded by /provimux-refresh: the newer list is saved, and neither is registered", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			saveModelsCache(agentDir, createMappedModels({ models: [createModel("startup-cached")] }), 1, "key");

			let releaseBackground!: (response: Response) => void;
			const backgroundResponse = new Promise<Response>((resolve) => {
				releaseBackground = resolve;
			});
			let modelRequestCount = 0;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				modelRequestCount += 1;
				if (modelRequestCount === 1) return backgroundResponse;
				return new Response(JSON.stringify({ models: [createCodexModel("newer")] }), { status: 200 });
			});
			const { pi, commands } = createPiMock();

			try {
				// The start waits its few seconds on the real clock; the fake one from then on.
				const startup = providerExtension(pi);
				const started = Date.now();
				await startup;
				expect(Date.now() - started).toBeGreaterThanOrEqual(START_LIST_WAIT_MS - 50);
				vi.useFakeTimers();
				const refresh = commands.get("provimux-refresh")!;
				const notify = vi.fn();
				await refresh.handler("", { ui: { notify } } as unknown as ExtensionCommandContext);

				const diskCacheAfterNewerRefresh = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCacheAfterNewerRefresh?.models[0]?.id).toBe("newer");

				releaseBackground(new Response(JSON.stringify({ models: [createCodexModel("older")] }), { status: 200 }));
				await vi.advanceTimersByTimeAsync(100);

				const diskCacheAfterOlderRefresh = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCacheAfterOlderRefresh?.models[0]?.id).toBe("newer");
				const callsWithModels = (
					(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
						[string, { models?: PiProviderModel[] }]
					>
				).filter(([, config]) => config.models && config.models.length > 0);
				expect(callsWithModels.map(([, config]) => config.models?.[0]?.id)).toEqual(["startup-cached"]);
			} finally {
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	}, 15_000);

	it("keeps the cache when the background refresh fails", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const cached = createMappedModels({ models: [createModel("startup-fallback")] });
			saveModelsCache(agentDir, cached, 1, "key");

			const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
			const warnMock = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { pi } = createPiMock();

			try {
				await expect(providerExtension(pi)).resolves.toBeUndefined();
				await waitForAsyncRefresh();
				expect(fetchMock).toHaveBeenCalledTimes(2);
				expect(warnMock).not.toHaveBeenCalledWith(expect.stringContaining("failed to refresh cached models"));

				const callsWithModels = (
					(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
						[string, { models?: PiProviderModel[] }]
					>
				).filter(([, config]) => config.models && config.models.length > 0);
				expect(callsWithModels[0]?.[1].models?.[0].id).toBe("startup-fallback");
				const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCache?.models[0].id).toBe("startup-fallback");
			} finally {
				fetchMock.mockRestore();
				warnMock.mockRestore();
			}
		});
	});

	it("the start's list replaces the saved one: a model the server no longer lists is neither registered nor kept", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultModel: "provimux/gemini-3.8-flash-high" }),
				"utf8",
			);
			const cached = createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				// The server lists only gpt-4o now.
				return new Response(JSON.stringify({ models: [createCodexModel("gpt-4o")] }), { status: 200 });
			});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			const ctx = { ui: { notify }, model: { id: "gemini-3.8-flash-high", provider: "provimux" } };

			try {
				await providerExtension(pi);
				await emit("session_start", { reason: "startup" }, ctx);

				const callsWithModels = (
					(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
						[string, { models?: PiProviderModel[] }]
					>
				).filter(([, config]) => config.models && config.models.length > 0);
				expect(callsWithModels.map(([, config]) => config.models?.map((m) => m.id))).toEqual([["gpt-4o"]]);
				const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCache?.models.map((m) => m.id)).toEqual(["gpt-4o"]);

				// Nothing is kept, so there is no missing model to warn about
				expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("gemini-3.8-flash-high"), "warning");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("replays missing model warning on session_start if background refresh finishes before session_start", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultModel: "provimux/gemini-3.8-flash-high" }),
				"utf8",
			);
			const cached = createMappedModels({
				models: [
					{ ...createModel("gemini-3.8-flash-high"), stale: true, staleSince: Date.now() - 1000 },
					createModel("gpt-4o"),
				],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			// Remote returns immediately with only gpt-4o
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				// The background refresh fails: the saved list, with its missing model, stays
				return new Response("{}", { status: 503 });
			});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			const ctx = { ui: { notify }, model: { id: "gemini-3.8-flash-high", provider: "provimux" } };

			try {
				await providerExtension(pi);
				// Wait for background refresh to finish BEFORE session_start is emitted
				await waitForAsyncRefresh();

				// Notice notify was NOT called yet because activeContext was not set
				expect(notify).not.toHaveBeenCalled();

				// Now session_start fires
				await emit("session_start", { reason: "startup" }, ctx);

				// Warning must be delivered upon session_start
				expect(notify).toHaveBeenCalledWith(expect.stringContaining("gemini-3.8-flash-high"), "warning");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("replays missing model warning on session_start for non-default active model if refresh finishes first", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			// settings.json does not configure custom-model
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultModel: "provimux/other-model" }),
				"utf8",
			);
			const cached = createMappedModels({
				models: [
					{ ...createModel("custom-model"), stale: true, staleSince: Date.now() - 1000 },
					createModel("gpt-4o"),
				],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				// The background refresh fails: the saved list, with its missing model, stays
				return new Response("{}", { status: 503 });
			});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			const ctx = { ui: { notify }, model: { id: "custom-model", provider: "provimux" } };

			try {
				await providerExtension(pi);
				await waitForAsyncRefresh();
				expect(notify).not.toHaveBeenCalled();

				await emit("session_start", { reason: "startup" }, ctx);
				expect(notify).toHaveBeenCalledWith(expect.stringContaining("custom-model"), "warning");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("warns on session_start when configured default model is stale even if active model is different", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultModel: "provimux/stale-default-model" }),
				"utf8",
			);
			const cached = createMappedModels({
				models: [
					{ ...createModel("stale-default-model"), stale: true, staleSince: Date.now() - 1000 },
					createModel("active-model"),
				],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				// Remote drops stale-default-model, keeps active-model
				// The background refresh fails: the saved list, with its missing model, stays
				return new Response("{}", { status: 503 });
			});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			// Active model is active-model (not the stale one)
			const ctx = { ui: { notify }, model: { id: "active-model", provider: "provimux" } };

			try {
				await providerExtension(pi);
				await waitForAsyncRefresh();

				await emit("session_start", { reason: "startup" }, ctx);

				// Warning must be emitted for the configured default model
				expect(notify).toHaveBeenCalledWith(expect.stringContaining("stale-default-model"), "warning");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("does not log to console.warn when upstream catalog omits cached models", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const cached = createMappedModels({
				models: [createModel("omitted-model"), createModel("active-model")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				return new Response(JSON.stringify({ models: [createCodexModel("active-model")] }), { status: 200 });
			});
			const warnMock = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			const ctx = { ui: { notify }, model: { id: "active-model", provider: "provimux" } };

			try {
				await providerExtension(pi);
				await waitForAsyncRefresh();

				await emit("session_start", { reason: "startup" }, ctx);

				expect(warnMock).not.toHaveBeenCalledWith(expect.stringContaining("upstream catalog omitted"));
			} finally {
				fetchMock.mockRestore();
				warnMock.mockRestore();
			}
		});
	});

	it("aborts the pending start read when the last session quits", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const cached = createMappedModels({
				models: [createModel("initial-model")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			let releaseRemote!: (response: Response) => void;
			const remoteResponse = new Promise<Response>((resolve) => {
				releaseRemote = resolve;
			});
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				return remoteResponse;
			});
			const { pi, emit } = createPiMock();

			try {
				await providerExtension(pi);
				// Session shuts down while background refresh is in flight
				await emit("session_shutdown", { reason: "quit" });

				// Background refresh eventually resolves
				releaseRemote(new Response(JSON.stringify({ models: [createCodexModel("late-model")] }), { status: 200 }));
				await waitForAsyncRefresh();

				// Disk cache must not have been overwritten by the aborted late refresh
				const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCache?.models.find((m) => m.id === "late-model")).toBeUndefined();
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("a start whose read fails takes the saved list, and nothing reads the list later: no timer", async () => {
		vi.useFakeTimers();
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const cached = createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			let fetchCount = 0;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				fetchCount += 1;
				throw new Error("503 Service Unavailable");
			});
			const { pi, emit } = createPiMock();

			try {
				await providerExtension(pi);
				await emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
				await vi.advanceTimersByTimeAsync(100);
				expect(fetchCount).toBe(1);
				expect(
					(
						(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
							[string, { models?: PiProviderModel[] }]
						>
					)
						.filter(([, config]) => config.models && config.models.length > 0)
						.map(([, config]) => config.models?.map((m) => m.id)),
				).toEqual([["gemini-3.8-flash-high", "gpt-4o"]]);

				await vi.advanceTimersByTimeAsync(3_600_000);
				expect(fetchCount).toBe(1);
				expect(
					(
						(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
							[string, { models?: PiProviderModel[] }]
						>
					).filter(([, config]) => config.models && config.models.length > 0),
				).toHaveLength(1);
			} finally {
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	});

	it("a saved list of another Fast mode serves the start, and the start's background load replaces it, not merged", async () => {
		vi.useFakeTimers();
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultModel: "provimux/gemini-3.8-flash-high" }),
				"utf8",
			);
			process.env.PROVIMUX_FAST = "true";

			// Existing disk cache was generated with fastMode: false
			const cached = createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
				fastMode: false,
			});
			saveModelsCache(agentDir, cached, Date.now(), "key");

			let fetchCount = 0;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				fetchCount += 1;
				if (fetchCount === 1) {
					// Startup fetch drops gemini
					return new Response(JSON.stringify({ models: [createCodexModel("gpt-4o")] }), { status: 200 });
				}
				// Auto-recovery refresh recovers gemini
				return new Response(
					JSON.stringify({
						models: [createCodexModel("gemini-3.8-flash-high"), createCodexModel("gpt-4o")],
					}),
					{ status: 200 },
				);
			});
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			const ctx = { ui: { notify }, model: { id: "gemini-3.8-flash-high", provider: "provimux" } };

			try {
				await providerExtension(pi);
				await vi.advanceTimersByTimeAsync(100);
				await emit("session_start", { reason: "startup" }, ctx);

				// The saved list is replaced, not merged: nothing missing to warn about, nothing to recover
				expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("gemini-3.8-flash-high"), "warning");
				expect(fetchCount).toBe(1);
				const diskCache = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCache?.models.map((m) => m.id)).toEqual(["gpt-4o"]);
				expect(diskCache?.fastMode).toBe(true);

				await vi.advanceTimersByTimeAsync(65_000);
				expect(fetchCount).toBe(1);
			} finally {
				delete process.env.PROVIMUX_FAST;
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	});
});

describe("what providers.dev does not publish of the effort: in /provimux-refresh's report, never at start", () => {
	it("models whose effort switch or default effort is unknown: nothing in the log, one line per model in the report", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			// acme/acme-large's values, with levels; its summary states no effort (null), so neither is known.
			const data = withEntry(exampleDataset(), "openai/gpt-reasoner");
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const answer = providersDevAnswer(data, url, undefined, 200, init);
				if (answer) return answer;
				if (url.includes("client_version")) return Response.json({ models: [createCodexModel("gpt-reasoner")] });
				return Response.json(
					served({
						data: [{ id: "gpt-reasoner", accounts: named("openai/gpt-reasoner") }],
					}),
				);
			});
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const { pi, commands } = createPiMock();
			try {
				// The start's load.
				await providerExtension(pi);
				await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
				const notify = vi.fn();
				const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;
				await commands.get("provimux-refresh")!.handler("", ctx);
				const logged = [...warn.mock.calls, ...error.mock.calls]
					.map((call) => call.map(String).join(" "))
					.filter((line) => line.includes("effort"));
				expect(logged).toEqual([]);
				const [report, level] = notify.mock.calls.at(-1) as [string, string];
				expect(level).toBe("info");
				expect(report).toContain("Read 1 Provimux models");
				expect(report.split("\n").slice(1)).toEqual([
					"Effort: providers.dev publishes no effort switch or no default effort for 1 model (nothing is wrong: Pi behaves there as it always did):",
					"• gpt-reasoner: no mid-conversation effort switch and no default effort published. Pi: a change of thinking level is sent as Pi always sends it, not as a mid-conversation switch; each request carries the effort of the level you pick, as Pi builds it, and none is filled in.",
				]);
			} finally {
				fetchMock.mockRestore();
				warn.mockRestore();
				error.mockRestore();
			}
		});
	});

	it("both published: the report has no effort paragraph", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const data = withEntry(exampleDataset(), "openai/gpt-reasoner");
			const rd = readingOf(data, "openai/gpt-reasoner") as unknown as {
				apis: Record<string, { effort_updates: boolean | null; effort_default: string | null }>;
			};
			for (const spec of Object.values(rd.apis)) {
				spec.effort_updates = true;
				spec.effort_default = "medium";
			}
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				const answer = providersDevAnswer(data, url, undefined, 200, init);
				if (answer) return answer;
				if (url.includes("client_version")) return Response.json({ models: [createCodexModel("gpt-reasoner")] });
				return Response.json(
					served({
						data: [{ id: "gpt-reasoner", accounts: named("openai/gpt-reasoner") }],
					}),
				);
			});
			const { pi, commands } = createPiMock();
			try {
				await providerExtension(pi);
				const notify = vi.fn();
				await commands
					.get("provimux-refresh")!
					.handler("", { ui: { notify } } as unknown as ExtensionCommandContext);
				const [report] = notify.mock.calls.at(-1) as [string];
				expect(report).toContain("Read 1 Provimux models");
				expect(report).not.toContain("Effort");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});
});

describe("/provimux-refresh command", () => {
	it("is registered by the provider extension", async () => {
		await withTempAgentDir(async () => {
			const { pi, commands } = createPiMock();
			await expect(providerExtension(pi)).resolves.toBeUndefined();
			const refresh = commands.get("provimux-refresh");
			expect(refresh).toBeDefined();
			expect(refresh?.description).toContain("Read");
			expect(refresh?.description).toContain("Provimux");
		});
	});

	it("is the only refresh command: /provimux-refresh", async () => {
		await withTempAgentDir(async () => {
			const { pi, commands } = createPiMock();
			await providerExtension(pi);
			expect([...commands.keys()].filter((name) => name.endsWith("-refresh"))).toEqual(["provimux-refresh"]);
			const notify = vi.fn();
			const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;

			await commands.get("provimux-refresh")!.handler("", ctx);
			expect(notify).toHaveBeenCalledWith(
				"Provimux has no key set up (no apiKey in provimux.json, no PROVIMUX_API_KEY), so there is no model list to read. Type /login Provimux (or /login provimux) and enter your server's address and key.",
				"error",
			);
		});
	});

	it("refuses arguments and notifies usage", async () => {
		await withTempAgentDir(async () => {
			const { pi, commands } = createPiMock();
			await providerExtension(pi);
			const refresh = commands.get("provimux-refresh")!;
			const notify = vi.fn();
			const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;

			await refresh.handler("now", ctx);
			expect(notify).toHaveBeenCalledWith(
				"/provimux-refresh takes no arguments, so it did not run. Type /provimux-refresh on its own.",
				"error",
			);
		});
	});

	it("notifies an error when the provider is not configured", async () => {
		await withTempAgentDir(async () => {
			const { pi, commands } = createPiMock();
			await providerExtension(pi);
			const refresh = commands.get("provimux-refresh")!;
			const notify = vi.fn();
			const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;

			await refresh.handler("", ctx);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("has no key set up"), "error");
		});
	});

	it("reads and saves the list, says what changed against the models in use, and registers nothing", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			let catalog = [createCodexModel("kept"), createCodexModel("dropped")];
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) return new Response("{}", { status: 200 });
				return new Response(JSON.stringify({ models: catalog }), { status: 200 });
			});
			const { pi, commands } = createPiMock();

			try {
				await providerExtension(pi);
				const refresh = commands.get("provimux-refresh")!;
				const notify = vi.fn();
				const ctx = {
					model: { id: "kept", provider: "provimux" },
					ui: { notify },
				} as unknown as ExtensionCommandContext;

				// Nothing changed: said so, with no restart.
				await refresh.handler("", ctx);
				expect(notify).toHaveBeenLastCalledWith(
					"Read 2 Provimux models from http://127.0.0.1:8317/v1/models?client_version=pi and saved them for the next start. They are the models in use here, with the same values.",
					"info",
				);

				catalog = [{ ...createCodexModel("kept"), display_name: "Kept, renamed" }, createCodexModel("added")];
				await refresh.handler("", ctx);
				expect(notify).toHaveBeenLastCalledWith(
					[
						"Read 2 Provimux models from http://127.0.0.1:8317/v1/models?client_version=pi and saved them for the next start. Against the models in use here:",
						"Added: added.",
						"Removed: dropped.",
						"Changed: kept: name kept → Kept, renamed.",
						RESTART_TO_USE,
					].join("\n"),
					"info",
				);
				expect(loadModelsCache(agentDir, "http://127.0.0.1:8317")?.models.map((model) => model.id)).toEqual([
					"kept",
					"added",
				]);
				// One registration with models: the start's.
				expect(
					(
						(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
							[string, { models?: PiProviderModel[] }]
						>
					)
						.filter(([, config]) => config.models && config.models.length > 0)
						.map(([, config]) => config.models?.map((m) => m.id)),
				).toEqual([["kept", "dropped"]]);
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("notifies an error when the remote refresh fails", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });

			const fetchMock = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
			const { pi, commands } = createPiMock();

			try {
				await providerExtension(pi);
				const refresh = commands.get("provimux-refresh")!;
				const notify = vi.fn();
				const model = { id: "any", provider: "provimux" } as Model<Api>;
				const ctx = { model, ui: { notify } } as unknown as ExtensionCommandContext;

				await refresh.handler("", ctx);

				expect(notify).toHaveBeenCalledWith(expect.stringContaining("Could not read the Provimux models"), "error");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("a login replaces the saved list: a model its list lacks is not kept, and no recovery is scheduled", async () => {
		vi.useFakeTimers();
		await withTempAgentDir(async (agentDir) => {
			// Counts model-list requests; the default Claude Messages mode would add the owner list.
			process.env.PROVIMUX_CLAUDE_MESSAGES = "off";
			const cached = createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "sk-test");

			let fetchCount = 0;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				fetchCount += 1;
				if (fetchCount === 1) {
					// Login validates and fetches models, missing gemini
					return new Response(JSON.stringify({ models: [createCodexModel("gpt-4o")] }), { status: 200 });
				}
				// Auto-recovery refresh recovers gemini
				return new Response(
					JSON.stringify({
						models: [createCodexModel("gemini-3.8-flash-high"), createCodexModel("gpt-4o")],
					}),
					{ status: 200 },
				);
			});
			const { pi } = createPiMock();

			try {
				await providerExtension(pi);
				const registerCalls = (pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls;
				const registerCall = registerCalls.find(([name, config]) => name === "provimux" && config.oauth?.login);
				expect(registerCall).toBeDefined();
				const oauth = registerCall![1].oauth;

				await oauth.login({
					onPrompt: async ({ message }: { message: string }) =>
						message.includes("URL") ? "http://127.0.0.1:8317" : "sk-test",
				});

				expect(fetchCount).toBe(1);
				const diskCacheAfterLogin = loadModelsCache(agentDir, "http://127.0.0.1:8317");
				expect(diskCacheAfterLogin?.models.map((m) => m.id)).toEqual(["gpt-4o"]);
				// The running Pi had no Provimux model: the login's list is registered now (start.ts).
				expect(
					(
						(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
							[string, { models?: PiProviderModel[] }]
						>
					).filter(([, config]) => config.models && config.models.length > 0),
				).toHaveLength(1);

				// Nothing was kept, so nothing is recovered
				await vi.advanceTimersByTimeAsync(65_000);
				expect(fetchCount).toBe(1);
			} finally {
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	});

	it("emits stale model warning on session_start when loading existing stale cache and background refresh fails", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "key" });
			const cached = createMappedModels({
				models: [
					{ ...createModel("gemini-3.8-flash-high"), stale: true, staleSince: Date.now() - 1000 },
					createModel("gpt-4o"),
				],
			});
			saveModelsCache(agentDir, cached, Date.now() - 1000, "key");

			// Background refresh fails with network error
			const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
			const { pi, emit } = createPiMock();
			const notify = vi.fn();
			const ctx = { ui: { notify }, model: { id: "gemini-3.8-flash-high", provider: "provimux" } };

			try {
				await providerExtension(pi);
				await waitForAsyncRefresh();

				// Session starts after background refresh has already failed
				await emit("session_start", { reason: "startup" }, ctx);

				// Warning must still be emitted from the cached stale state
				expect(notify).toHaveBeenCalledWith(expect.stringContaining("gemini-3.8-flash-high"), "warning");
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("stops recovery and does not reuse deleted credentials when credentials are removed before timer fires", async () => {
		vi.useFakeTimers();
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "secret-to-be-deleted" });
			const cached = createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "secret-to-be-deleted");

			let fetchCount = 0;
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				fetchCount += 1;
				// The start's background refresh fails: recovery is scheduled
				throw new Error("503 Service Unavailable");
			});
			const { pi, emit } = createPiMock();

			try {
				await providerExtension(pi);
				await emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
				await vi.advanceTimersByTimeAsync(100);

				// Background refresh failed (fetchCount: 1), recovery scheduled
				expect(fetchCount).toBe(1);

				// User logs out / credentials deleted
				rmSync(join(agentDir, CONFIG_FILE_NAME), { force: true });

				// Advance past recovery delay (60s)
				await vi.advanceTimersByTimeAsync(65_000);

				// Recovery should have stopped without sending requests with deleted credentials
				expect(fetchCount).toBe(1);

				// Ensure registerProvider was not called again after credentials were deleted
				const callsWithDeletedKey = (
					(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<[string, { apiKey?: string }]>
				).filter(([, config]) => config.apiKey === "secret-to-be-deleted");
				// Exactly 1 call occurred during startup (the saved list; the background refresh failed)
				expect(callsWithDeletedKey.length).toBe(1);
			} finally {
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	});

	it("does not restore recovery if session_shutdown occurred while login was in-flight", async () => {
		vi.useFakeTimers();
		await withTempAgentDir(async (agentDir) => {
			writeConfig(agentDir, { baseUrl: "http://127.0.0.1:8317", apiKey: "valid-key" });
			const cached = createMappedModels({
				models: [createModel("gemini-3.8-flash-high"), createModel("gpt-4o")],
			});
			saveModelsCache(agentDir, cached, Date.now(), "valid-key");

			let fetchCount = 0;
			let releaseLogin!: (response: Response) => void;
			const loginPromise = new Promise<Response>((resolve) => {
				releaseLogin = resolve;
			});

			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				if (isSideRequest(input)) {
					return new Response("{}", { status: 200 });
				}
				fetchCount += 1;
				if (fetchCount === 1) {
					// The start's background refresh fails: recovery is scheduled
					throw new Error("503 Service Unavailable");
				}
				if (fetchCount === 2) {
					// Login fetch hangs in-flight
					return loginPromise;
				}
				return new Response("{}", { status: 200 });
			});
			const { pi, emit } = createPiMock();

			try {
				await providerExtension(pi);
				await emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
				await vi.advanceTimersByTimeAsync(100);

				// Background refresh ran, recovery scheduled
				expect(fetchCount).toBe(1);

				const registerCalls = (pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls;
				const registerCall = registerCalls.find(([name, config]) => name === "provimux" && config.oauth?.login);
				expect(registerCall).toBeDefined();
				const oauth = registerCall![1].oauth;

				let promptCount = 0;
				const loginCall = oauth.login({
					onPrompt: async () => {
						promptCount += 1;
						if (promptCount === 1) return "http://127.0.0.1:8317";
						if (promptCount === 2) return "sk-test";
						throw new Error("Cancelled");
					},
					onProgress: vi.fn(),
				});

				// Let login initiate fetch (fetchCount 2)
				await vi.advanceTimersByTimeAsync(10);
				expect(fetchCount).toBe(2);

				// Session shuts down while login is in-flight
				await emit("session_shutdown");

				// Release login request (fails with 401)
				releaseLogin(new Response("{}", { status: 401 }));
				await expect(loginCall).rejects.toThrow();

				// Advance past recovery timer
				await vi.advanceTimersByTimeAsync(100_000);

				// No new recovery request should be made because session was shut down
				expect(fetchCount).toBe(2);
			} finally {
				vi.useRealTimers();
				fetchMock.mockRestore();
			}
		});
	});
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
	type Api,
	type AssistantMessageEventStream,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getApiProvider, stream, streamSimple, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROACTIVE_COMPACTION_ERROR_PREFIX } from "../extensions/auto-compact.ts";
import type { ProvimuxCodexStreamSimple } from "../extensions/codex-stream.ts";
import * as codexStream from "../extensions/codex-stream.ts";
import providerExtension, { COMPAT_SOURCE_ID, resetCompatCoordinator } from "../extensions/index.ts";
import { AUTH_FILE_NAME } from "../extensions/lib.ts";
import { resetStartRecords } from "../extensions/start.ts";
import { exampleDataset, providersDevAnswer, withServiceTiers } from "./providers-dev-fixture.ts";
import { served } from "./provimux-fixture.ts";

const PROVIMUX_ENV_NAMES = [
	"PROVIMUX_API_KEY",
	"PROVIMUX_BASE_URL",
	"PROVIMUX_FAST",
	"PROVIMUX_PROVIDER_ID",
	"PROVIMUX_PROVIDER_NAME",
	"PROVIMUX_TRANSPORT",
] as const;

async function withTempAgentDir(run: (agentDir: string) => Promise<void>): Promise<void> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-extension-test-"));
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
		rmSync(agentDir, { recursive: true, force: true });
	}
}

function createPiMock(commands: Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>) {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const registeredModels = new Map<string, Model<Api>>();
	const pi = {
		registerCommand: vi.fn((name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
			commands.set(name, options);
		}),
		unregisterProvider: vi.fn((providerId: string) => {
			for (const key of registeredModels.keys()) {
				if (key.startsWith(`${providerId}/`)) registeredModels.delete(key);
			}
		}),
		registerProvider: vi.fn((providerId: string, config: Record<string, unknown>) => {
			const models = Array.isArray(config.models) ? config.models : [];
			for (const model of models) {
				const entry = model as Model<Api>;
				registeredModels.set(`${providerId}/${entry.id}`, {
					...entry,
					provider: providerId,
					api: config.api as Api,
					baseUrl: config.baseUrl as string,
				});
			}
		}),
		setModel: vi.fn(async () => true),
		on: vi.fn((event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		}),
	} as unknown as ExtensionAPI;
	const modelRegistry = {
		find: (providerId: string, modelId: string) => registeredModels.get(`${providerId}/${modelId}`),
	};
	return { pi, handlers, modelRegistry, registeredModels };
}

describe("pi 0.82.0 compatibility", () => {
	afterEach(() => {
		resetCompatCoordinator();
		unregisterApiProviders(COMPAT_SOURCE_ID);
		vi.restoreAllMocks();
	});

	it("registers oauth login and both speed commands, and no provider command", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi } = createPiMock(commands);
			const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify({ models: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			try {
				await expect(providerExtension(pi)).resolves.toBeUndefined();
				expect(fetchMock).not.toHaveBeenCalled();

				expect(commands.size).toBe(6);
				expect(commands.has("fast")).toBe(true);
				expect(commands.has("ultrafast")).toBe(true);
				expect(commands.has("pause")).toBe(true);
				expect(commands.has("continue")).toBe(true);
				expect(commands.has("provimux-refresh")).toBe(true);

				expect(commands.has("provimux-route")).toBe(true);
				expect(pi.unregisterProvider).toHaveBeenCalledWith("provimux");
				expect(pi.registerProvider).toHaveBeenCalledWith(
					"provimux",
					expect.objectContaining({
						name: "Provimux",
						oauth: expect.any(Object),
					}),
				);
				// OAuth-only registration keeps `/login provimux` off the API-key selector.
				for (const [, config] of (pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls) {
					expect(config).not.toHaveProperty("apiKey");
				}
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it.each([
		["fast", "priority"],
		["ultrafast", "ultrafast"],
	] as const)("/%s switches the tier sent at once, with nothing registered again (the start's prices); the next start registers the tier's own price", async (name, tier) => {
		const prices = {
			priority: { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
			ultrafast: { input: 12, output: 60, cacheRead: 1.2, cacheWrite: 15 },
		};
		const data = withServiceTiers(exampleDataset(), "openai/gpt-5.6-sol");
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, "provimux.json"),
				JSON.stringify({
					baseUrl: "http://127.0.0.1:8317",
					apiKey: "stored-key",
					apiKeyFor: "http://127.0.0.1:8317",
				}),
				"utf8",
			);

			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, modelRegistry, registeredModels } = createPiMock(commands);
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const answer = providersDevAnswer(data, String(input));
				if (answer) return answer;
				if (String(input).endsWith("include=entries")) {
					const answered = [{ entry: "openai/gpt-5.6-sol", on: "2026-12-01" }];
					return Response.json(
						served({
							data: [
								{ id: "gpt-5.6-sol", accounts: [{ provider: "codex", kind: "oauth", answered }] },
								{ id: "custom-model" },
							],
						}),
					);
				}
				return new Response(
					JSON.stringify({
						models: [
							{ slug: "gpt-5.6-sol", service_tiers: [{ id: "flex" }] },
							{ slug: "custom-model", service_tiers: [], additional_speed_tiers: ["FAST"] },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			});

			try {
				await providerExtension(pi);
				const currentModel = registeredModels.get("provimux/gpt-5.6-sol");
				expect(currentModel?.cost.input).toBe(2);
				const command = commands.get(name);
				if (!command || !currentModel) throw new Error(`/${name} or active model is unavailable`);
				const [, provider] = vi.mocked(pi.registerProvider).mock.calls.at(-1)!;
				const foregroundStream = provider.streamSimple!;
				const captureTier = async (
					send: (
						model: Model<Api>,
						context: TranscriptContext,
						options: SimpleStreamOptions & Record<string, unknown>,
					) => AssistantMessageEventStream,
					model: Model<Api>,
					options: SimpleStreamOptions & { fast?: boolean; serviceTier?: string } = {},
				) => {
					const request = vi.fn<typeof fetch>(
						async () =>
							new Response(
								'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
								{ headers: { "Content-Type": "text/event-stream" } },
							),
					);
					const result = await send(model, normalizeContext({ messages: [] }), {
						apiKey: "stored-key",
						transport: "sse",
						fetch: request,
						maxRetries: 0,
						...options,
					}).result();
					expect(result.errorMessage).toBeUndefined();
					expect(request).toHaveBeenCalledTimes(1);
					const body = request.mock.calls[0][1]?.body;
					const json = typeof body === "string" ? body : zstdDecompressSync(body as Uint8Array).toString("utf8");
					return (JSON.parse(json) as Record<string, unknown>).service_tier;
				};
				expect(await captureTier(foregroundStream, currentModel)).toBeUndefined();

				const ctx = {
					model: currentModel,
					modelRegistry,
					ui: { notify: vi.fn() },
				} as unknown as ExtensionCommandContext;
				const registrations = vi.mocked(pi.registerProvider).mock.calls.length;
				await command.handler("", ctx);

				// The tier sent switches at once; the models stay as registered at the start, prices included.
				expect(pi.setModel).not.toHaveBeenCalled();
				expect(vi.mocked(pi.registerProvider).mock.calls.length).toBe(registrations);
				expect(registeredModels.get("provimux/gpt-5.6-sol")?.cost.input).toBe(2);
				expect(await captureTier(foregroundStream, currentModel)).toBe(tier);
				const unsupported = registeredModels.get("provimux/custom-model")!;
				expect(await captureTier(foregroundStream, unsupported)).toBeUndefined();
				// Compat calls use only their own options, never the foreground mode.
				for (const dispatch of [stream, streamSimple]) {
					expect(await captureTier(dispatch, currentModel)).toBeUndefined();
					expect(await captureTier(dispatch, currentModel, { fast: true })).toBe("priority");
					expect(await captureTier(dispatch, currentModel, { serviceTier: "priority" })).toBe("priority");
					expect(await captureTier(dispatch, currentModel, { serviceTier: "ultrafast", fast: true })).toBe(
						"ultrafast",
					);
				}

				await command.handler("", ctx);
				expect(await captureTier(foregroundStream, currentModel)).toBeUndefined();
				await command.handler("", ctx);

				// The next start: the tier's own price, and the tier sent.
				resetStartRecords();
				const restarted = createPiMock(new Map());
				await providerExtension(restarted.pi);
				const fastModel = restarted.registeredModels.get("provimux/gpt-5.6-sol")!;
				expect(fastModel.cost).toEqual(prices[tier]);
				const [, restartedProvider] = vi.mocked(restarted.pi.registerProvider).mock.calls.at(-1)!;
				const restartedStream = restartedProvider.streamSimple!;
				expect(await captureTier(restartedStream, fastModel)).toBe(tier);
				const unsupportedModel = restarted.registeredModels.get("provimux/custom-model")!;
				expect(await captureTier(restartedStream, unsupportedModel)).toBeUndefined();
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("loads configured models", async () => {
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, AUTH_FILE_NAME),
				JSON.stringify({
					provimux: {
						type: "oauth",
						access: "stored-key",
						refresh: JSON.stringify({ baseUrl: "http://127.0.0.1:8317" }),
						expires: Date.now() + 60_000,
					},
				}),
				"utf8",
			);
			writeFileSync(
				join(agentDir, "provimux.json"),
				JSON.stringify({
					baseUrl: "http://127.0.0.1:8317",
					apiKey: "stored-key",
					apiKeyFor: "http://127.0.0.1:8317",
				}),
				"utf8",
			);

			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi } = createPiMock(commands);
			const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify({ models: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);

			try {
				await expect(providerExtension(pi)).resolves.toBeUndefined();
				expect(fetchMock).toHaveBeenCalled();
				expect(commands.size).toBe(6);
				expect(commands.has("fast")).toBe(true);
				expect(commands.has("ultrafast")).toBe(true);
				expect(commands.has("pause")).toBe(true);
				expect(commands.has("continue")).toBe(true);
				expect(commands.has("provimux-refresh")).toBe(true);

				expect(commands.has("provimux-route")).toBe(true);
				expect(pi.registerProvider).toHaveBeenCalledWith(
					"provimux",
					expect.objectContaining({
						oauth: expect.any(Object),
					}),
				);
			} finally {
				fetchMock.mockRestore();
			}
		});
	});

	it("registers and unregisters provimux-codex-responses with the pi-ai compat dispatcher", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			await providerExtension(pi);

			const provider = getApiProvider("provimux-codex-responses" as Api);
			expect(provider).toBeDefined();

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "provimux",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: provimux-codex-responses/,
			);
			expect(() => stream(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: provimux-codex-responses/,
			);

			const shutdownHandlers = handlers.get("session_shutdown") ?? [];
			for (const handler of shutdownHandlers) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("keeps compat dispatcher isolated from foreground proactive compaction state", async () => {
		// The gateway and providers.dev are not reached: the model list does not matter here.
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("offline", { status: 503 }));
		await withTempAgentDir(async (agentDir) => {
			writeFileSync(
				join(agentDir, "provimux.json"),
				JSON.stringify({
					baseUrl: "http://127.0.0.1:8317",
					apiKey: "stored-key",
					apiKeyFor: "http://127.0.0.1:8317",
				}),
				"utf8",
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ compaction: { enabled: true, reserveTokens: 65536 } }),
				"utf8",
			);
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			await providerExtension(pi);

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "provimux",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				contextWindow: 372000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			const mockCtx = {
				agentDir,
				cwd: agentDir,
				model: testModel,
				isProjectTrusted: () => false,
				getContextUsage: () => ({ tokens: 372000 - 65536 + 10 }),
			} as unknown as ExtensionContext;

			// Trigger session_start to initialize settingsManager
			const sessionStartHandlers = handlers.get("session_start") ?? [];
			for (const handler of sessionStartHandlers) {
				handler({}, mockCtx);
			}

			const turnEndHandlers = handlers.get("turn_end") ?? [];
			const overThresholdMessage = {
				role: "assistant",
				provider: "provimux",
				model: "gpt-5.6-terra",
				content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
				stopReason: "toolUse",
			};

			for (const handler of turnEndHandlers) {
				await handler({ message: overThresholdMessage }, mockCtx);
			}

			// Background compat dispatcher should not be intercepted by foreground proactive compaction
			const compatStream = streamSimple(testModel, { messages: [] }, { apiKey: "test-key" });
			expect(compatStream).toBeDefined();
			const compatResult = await compatStream.result().catch((err) => ({ errorMessage: String(err) }));
			expect(compatResult.errorMessage).not.toContain(PROACTIVE_COMPACTION_ERROR_PREFIX);

			// Foreground provider's streamSimple produces the proactive compaction overflow stream
			const foregroundConfig = (pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as {
				streamSimple: ProvimuxCodexStreamSimple;
			};
			const foregroundStream = foregroundConfig.streamSimple(testModel, { messages: [] }, { apiKey: "test-key" });
			const foregroundMessage = await foregroundStream.result();
			expect(foregroundMessage.errorMessage).toContain(PROACTIVE_COMPACTION_ERROR_PREFIX);

			for (const handler of handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}
			expect(getApiProvider("provimux-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("manages shared compat registration across multiple interleaved instances", async () => {
		await withTempAgentDir(async () => {
			const commands1 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock1 = createPiMock(commands1);
			await providerExtension(mock1.pi);

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();

			const commands2 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock2 = createPiMock(commands2);
			await providerExtension(mock2.pi);

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();

			// Instance 1 shuts down, but Instance 2 is still active
			for (const handler of mock1.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			// Compat provider must still remain registered for Instance 2
			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "provimux",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: provimux-codex-responses/,
			);

			// Instance 2 shuts down -> all instances are gone, provider is cleanly unregistered
			for (const handler of mock2.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("maintains registration when newer instance shuts down before older instance", async () => {
		await withTempAgentDir(async () => {
			const commands1 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock1 = createPiMock(commands1);
			await providerExtension(mock1.pi);

			const commands2 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock2 = createPiMock(commands2);
			await providerExtension(mock2.pi);

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();

			// Newer instance (Instance 2) shuts down first
			for (const handler of mock2.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			// Compat provider must still remain registered because Instance 1 is still active
			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();

			const testModel = {
				id: "gpt-5.6-terra",
				provider: "provimux",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(testModel, { messages: [] })).not.toThrow(
				/No API provider registered for api: provimux-codex-responses/,
			);

			// Instance 1 shuts down -> now all instances are gone, cleanly unregisters
			for (const handler of mock1.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("manages compat registration across different provider IDs", async () => {
		await withTempAgentDir(async () => {
			const commands1 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock1 = createPiMock(commands1);
			await providerExtension(mock1.pi);

			const commands2 = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const mock2 = createPiMock(commands2);
			// A second agent directory has its own start and can use a different provider ID.
			await withTempAgentDir(async () => {
				process.env.PROVIMUX_PROVIDER_ID = "acme-custom";
				await providerExtension(mock2.pi);
			});

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();

			const modelCustom = {
				id: "gpt-5.6-terra",
				provider: "acme-custom",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			const modelDefault = {
				id: "gpt-5.6-terra",
				provider: "provimux",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;

			expect(() => streamSimple(modelCustom, { messages: [] }, { apiKey: "stored-key" })).not.toThrow();
			expect(() => streamSimple(modelDefault, { messages: [] }, { apiKey: "stored-key" })).not.toThrow();

			// Shut down custom provider instance
			for (const handler of mock2.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			// Custom provider calls now fail with provider-specific error
			expect(() => streamSimple(modelCustom, { messages: [] }, { apiKey: "stored-key" })).toThrow(
				/No active provider streamSimple handler registered for provider: acme-custom/,
			);

			// Default provider still active
			expect(getApiProvider("provimux-codex-responses" as Api)).toBeDefined();
			expect(() => streamSimple(modelDefault, { messages: [] }, { apiKey: "stored-key" })).not.toThrow();

			// Unknown provider throws immediately
			const modelUnknown = {
				id: "gpt-5.6-terra",
				provider: "unknown-provider",
				api: "provimux-codex-responses" as Api,
				baseUrl: "http://127.0.0.1:8317",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			} as Model<Api>;
			expect(() => streamSimple(modelUnknown, { messages: [] }, { apiKey: "stored-key" })).toThrow(
				/No active provider streamSimple handler registered for provider: unknown-provider/,
			);

			// Shut down default provider instance
			for (const handler of mock1.handlers.get("session_shutdown") ?? []) {
				handler({}, {} as ExtensionContext);
			}

			expect(getApiProvider("provimux-codex-responses" as Api)).toBeUndefined();
		});
	});

	it("closes Codex WebSocket sessions on session_shutdown to allow clean process exit (Issue #26)", async () => {
		await withTempAgentDir(async () => {
			const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
			const { pi, handlers } = createPiMock(commands);

			const closeWebSocketSessionsMock = vi.fn();
			const originalLoadProvimuxCodexStreams = codexStream.loadProvimuxCodexStreams;
			const spy = vi.spyOn(codexStream, "loadProvimuxCodexStreams").mockImplementation(async (...args) => {
				const real = await originalLoadProvimuxCodexStreams(...args);
				return {
					...real,
					closeOpenAICodexWebSocketSessions: closeWebSocketSessionsMock,
				};
			});

			try {
				await providerExtension(pi);

				const shutdownHandlers = handlers.get("session_shutdown") ?? [];
				expect(shutdownHandlers.length).toBeGreaterThan(0);

				for (const handler of shutdownHandlers) {
					handler({ type: "session_shutdown", reason: "quit" }, {} as ExtensionContext);
				}

				expect(closeWebSocketSessionsMock).toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
		});
	});
});

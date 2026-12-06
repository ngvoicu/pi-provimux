import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, FooterComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
	applyServiceTierPayloadHook,
	loadProvimuxCodexStreams,
	type ProvimuxCodexStreamSimple,
	patchCodexSource,
	resolveCodexModuleFromNodeEntry,
	withServiceTier,
	wrapStreamForServiceTier,
} from "../extensions/codex-stream.ts";
import { FastModeController } from "../extensions/fast.ts";
import { FastFooterController, formatFastModelStatus, showUnknownWindow } from "../extensions/fast-footer.ts";
import { loadMappedModels } from "../extensions/model-map.ts";
import { PauseController } from "../extensions/pause.ts";
import { exampleDataset, providersDevAnswer, withEntry, withServiceTiers } from "./providers-dev-fixture.ts";
import { hasProtocol3Header, served } from "./provimux-fixture.ts";

const model = {
	id: "gpt-5.4",
	provider: "provimux",
} as Model<Api>;

describe("Codex protocol module resolution", () => {
	it("finds pi-ai nested beneath pi's bundled Node package", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-provimux-codex-resolution-test-")));
		const cliEntry = join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
		const codexModule = join(
			root,
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
			"node_modules",
			"@earendil-works",
			"pi-ai",
			"dist",
			"api",
			"openai-codex-responses.js",
		);

		try {
			mkdirSync(dirname(cliEntry), { recursive: true });
			mkdirSync(dirname(codexModule), { recursive: true });
			writeFileSync(cliEntry, "", "utf8");
			writeFileSync(codexModule, "", "utf8");

			expect(resolveCodexModuleFromNodeEntry(cliEntry)).toBe(codexModule);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Codex WebSocket transport patch", () => {
	it("falls back to SSE after exhausting WebSocket retries before stream start (Issue #33)", () => {
		const source = readFileSync(
			new URL("../node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js", import.meta.url),
			"utf8",
		);
		const patched = patchCodexSource(source, ["provimux"]);

		// WebSocket retries are still attempted before message stream start
		expect(patched).toContain("let websocketRetries = 0;");
		expect(patched).toContain("const maxWebSocketRetries = Number.isFinite(options?.maxRetries)");
		expect(patched).toContain("? Math.min(Math.max(0, Math.floor(options.maxRetries)), 5)");
		expect(patched).toContain(": 3;");

		// When retries are exhausted before start, it must fall back to SSE instead of throwing
		expect(patched).toContain('fallbackTransport: websocketStarted ? undefined : "sse"');
		expect(patched).toContain("websocketSseFallbackSessions.add(sessionId);");
		expect(patched).toMatch(/recordWebSocketSseFallback\([^)]*\);\s*break;/);
		expect(patched).not.toContain("const websocketDisabledForSession = false;");
		expect(patched).toContain("isWebSocketSseFallbackActive(");
		expect(patched).toContain('(process.env.PROVIMUX_TRANSPORT || options?.transport || "auto")');
		expect(patched).toContain("export function closeOpenAICodexWebSocketSessions(sessionId)");
	});

	it("extends WebSocket idle TTL to 30 minutes to preserve implicit cache (Issue #33)", () => {
		const source = readFileSync(
			new URL("../node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js", import.meta.url),
			"utf8",
		);
		const patched = patchCodexSource(source, ["provimux"]);

		expect(patched).not.toContain("const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;");
		expect(patched).toMatch(/SESSION_WEBSOCKET_CACHE_TTL_MS\s*=.*30\s*\*\s*60\s*\*\s*1000/);
	});

	it("falls back to SSE fetch when WebSocket connect fails before start (Issue #33)", async () => {
		const streams = await loadProvimuxCodexStreams(["provimux"]);
		let fetchCalls = 0;
		const customFetch = async () => {
			fetchCalls++;
			return new Response("", { status: 500, statusText: "Server Error" });
		};

		const testModel = {
			id: "gpt-5.4",
			provider: "provimux",
			baseUrl: "http://127.0.0.1:19999",
			input: ["text"],
		} as unknown as Model<Api>;

		const stream1 = streams.streamSimple(
			testModel,
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{
				apiKey: "test-api-key",
				sessionId: "test-ws-fallback-sess",
				websocketConnectTimeoutMs: 50,
				fetch: customFetch as unknown as typeof fetch,
				maxRetries: 0,
			},
		);

		await stream1.result();
		expect(fetchCalls).toBe(1);

		// Subsequent request in same session uses sticky SSE and calls fetch directly
		const stream2 = streams.streamSimple(
			testModel,
			{ messages: [{ role: "user", content: "turn 2", timestamp: Date.now() }] },
			{
				apiKey: "test-api-key",
				sessionId: "test-ws-fallback-sess",
				fetch: customFetch as unknown as typeof fetch,
				maxRetries: 0,
			},
		);

		await stream2.result();
		expect(fetchCalls).toBe(2);
	});

	it("exports closeOpenAICodexWebSocketSessions from the patched module instance", async () => {
		const streams = await loadProvimuxCodexStreams(["provimux"]);
		expect(typeof (streams as any).closeOpenAICodexWebSocketSessions).toBe("function");
		expect(() => (streams as any).closeOpenAICodexWebSocketSessions("missing-session")).not.toThrow();
	});
});

describe("FastModeController", () => {
	it("combines the global preference with model capability", () => {
		const mode = new FastModeController(false);
		mode.setSupportedModelIds(["gpt-5.4", " gpt-5.5 ", ""]);

		expect(mode.isEnabled()).toBe(false);
		expect(mode.isModelSupported("gpt-5.4")).toBe(true);
		expect(mode.isModelSupported("gpt-5.5")).toBe(true);
		expect(mode.getServiceTierFor("gpt-5.4")).toBeUndefined();
		expect(mode.getServiceTierFor("custom-model")).toBeUndefined();

		mode.setPreference(true);
		expect(mode.getServiceTierFor("gpt-5.4")).toBe("priority");
		expect(mode.getServiceTierFor("custom-model")).toBeUndefined();

		mode.setPreference(false);
		expect(mode.getServiceTierFor("gpt-5.4")).toBeUndefined();
	});

	it("updates the global preference", () => {
		const mode = new FastModeController(false);

		mode.setPreference(true);
		expect(mode.isEnabled()).toBe(true);
		mode.setPreference(false);
		expect(mode.isEnabled()).toBe(false);
	});
});

describe("Fast footer model status", () => {
	it("appends Fast and paused labels at the right side of model status", () => {
		expect(formatFastModelStatus("gpt-5.6-sol", true, "xhigh", "fast")).toBe("gpt-5.6-sol • xhigh • fast");
		expect(formatFastModelStatus("gpt-5.6-sol", true, "xhigh", "fast", "paused")).toBe(
			"gpt-5.6-sol • xhigh • fast • paused",
		);
		expect(formatFastModelStatus("gpt-5.6-sol", true, "xhigh")).toBe("gpt-5.6-sol • xhigh");
	});

	it("refreshes pi's built-in footer without replacing it", () => {
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([model.id]);
		const setFooter = vi.fn();
		const setStatus = vi.fn();
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const ctx = {
			mode: "tui",
			model,
			ui: { setFooter, setStatus },
		} as unknown as ExtensionContext;
		const footer = new FastFooterController(model.provider, fastMode);
		footer.register(pi);

		handlers.get("session_start")?.({}, ctx);
		footer.refresh(ctx);

		expect(setFooter).not.toHaveBeenCalled();
		expect(setStatus).toHaveBeenCalledWith("provimux-fast-refresh", undefined);
		handlers.get("session_shutdown")?.({}, ctx);
	});

	it('says "price unknown" beside a tier the model\'s entry offers with no published price, and not beside a priced one', () => {
		const fastMode = new FastModeController("ultrafast");
		const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		fastMode.setServiceTiers([
			{ id: "unpriced", serviceTiers: ["priority", "ultrafast"], tierCosts: { priority: free, ultrafast: null } },
			{ id: "priced", serviceTiers: ["ultrafast"], tierCosts: { ultrafast: free } },
		]);
		const footer = new FastFooterController("provimux", fastMode, () => undefined, new PauseController(false));
		expect(footer.formatModelStatus("unpriced", false, "off", "ultrafast")).toBe(
			"unpriced • Ultra Fast · price unknown",
		);
		expect(footer.formatModelStatus("priced", false, "off", "ultrafast")).toBe("priced • Ultra Fast");
		// Fast on the same model: its priority price is published.
		expect(footer.formatModelStatus("unpriced", false, "off", "priority")).toBe("unpriced • fast");
	});

	it('says "price unknown" after an answer whose entry is not in the data held, until an answer is priced again', () => {
		const fastMode = new FastModeController(false);
		const footer = new FastFooterController("provimux", fastMode, () => undefined, new PauseController(false));
		const shown = { id: "gpt-6.1-sol", provider: "provimux", reasoning: false, contextWindow: 0 };
		expect(footer.isAnswerPriceUnknown(shown)).toBe(false);
		fastMode.setAnswerPriceUnknown("gpt-6.1-sol", true);
		expect(footer.isAnswerPriceUnknown(shown)).toBe(true);
		expect(footer.formatModelStatus("gpt-6.1-sol", false, "off")).toBe("gpt-6.1-sol • price unknown");
		fastMode.setAnswerPriceUnknown("gpt-6.1-sol", false);
		expect(footer.formatModelStatus("gpt-6.1-sol", false, "off")).toBe("gpt-6.1-sol");
	});

	it("patches and restores the built-in footer across session reloads", () => {
		const originalRender = FooterComponent.prototype.render;
		const displayModel = { id: model.id, provider: model.provider, reasoning: true, contextWindow: 372000 };
		const stubRender = function stubRender(this: FooterComponent, width: number): string[] {
			const session = (this as unknown as { session: { state: { model: typeof displayModel } } }).session;
			if (width < 0) throw new Error("render failed");
			return [`${session.state.model.id}|${session.state.model.reasoning}`];
		};
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([model.id]);
		fastMode.setPreference(true);
		const pauseMode = new PauseController(false);
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const ctx = {
			mode: "tui",
			ui: {
				theme: {
					fg: (color: string, text: string) => (color === "warning" ? `<yellow>${text}</yellow>` : text),
					getColorMode: () => "256color",
				},
			},
		} as unknown as ExtensionContext;
		const footer = new FastFooterController(model.provider, fastMode, () => undefined, pauseMode);
		const component = Object.create(FooterComponent.prototype) as FooterComponent;
		Object.defineProperty(component, "session", {
			value: { state: { model: displayModel, thinkingLevel: "xhigh" } },
		});

		try {
			FooterComponent.prototype.render = stubRender;
			footer.register(pi);
			handlers.get("session_start")?.({}, ctx);

			expect(component.render(80)).toEqual(["gpt-5.4 • xhigh • <yellow>fast</yellow>|false"]);
			expect(displayModel).toEqual({
				id: "gpt-5.4",
				provider: "provimux",
				reasoning: true,
				contextWindow: 372000,
			});

			const orangePaused = "\x1b[38;5;214mpaused\x1b[39m";
			pauseMode.setEnabled(true);
			expect(component.render(80)).toEqual([`gpt-5.4 • xhigh • <yellow>fast</yellow> • ${orangePaused}|false`]);
			pauseMode.setEnabled(false);
			fastMode.setPreference("ultrafast");
			expect(component.render(80)).toEqual(["gpt-5.4 • xhigh • <yellow>Ultra Fast</yellow>|false"]);
			fastMode.setSupportedModelIds([]);
			expect(component.render(80)).toEqual(["gpt-5.4|true"]);
			fastMode.setSupportedModelIds([model.id]);
			fastMode.setPreference(false);
			expect(component.render(80)).toEqual(["gpt-5.4|true"]);

			pauseMode.setEnabled(true);
			expect(component.render(80)).toEqual([`gpt-5.4 • xhigh • ${orangePaused}|false`]);
			pauseMode.setEnabled(false);
			fastMode.setPreference(true);
			fastMode.setSupportedModelIds([]);
			expect(component.render(80)).toEqual(["gpt-5.4|true"]);

			pauseMode.setEnabled(true);
			expect(component.render(80)).toEqual([`gpt-5.4 • xhigh • ${orangePaused}|false`]);
			pauseMode.setEnabled(false);
			fastMode.setSupportedModelIds([model.id]);

			expect(() => component.render(-1)).toThrow("render failed");
			expect(displayModel.contextWindow).toBe(372000);

			handlers.get("session_shutdown")?.({}, ctx);
			expect(FooterComponent.prototype.render).toBe(stubRender);

			handlers.get("session_start")?.({}, ctx);
			expect(component.render(80)).toEqual(["gpt-5.4 • xhigh • <yellow>fast</yellow>|false"]);
		} finally {
			handlers.get("session_shutdown")?.({}, ctx);
			FooterComponent.prototype.render = originalRender;
		}
	});

	it("uses the compaction threshold for the footer percentage and denominator", () => {
		const originalRender = FooterComponent.prototype.render;
		const displayModel = { id: model.id, provider: model.provider, reasoning: true, contextWindow: 372000 };
		const stubRender = function stubRender(this: FooterComponent): string[] {
			const session = (this as unknown as { session: { state: { model: typeof displayModel } } }).session;
			const contextWindow = session.state.model.contextWindow;
			return [`${((100000 / contextWindow) * 100).toFixed(1)}%/${Math.round(contextWindow / 1000)}k`];
		};
		const fastMode = new FastModeController(false);
		const footer = new FastFooterController(model.provider, fastMode, () => ({
			enabled: true,
			reserveTokens: 65536,
		}));
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const ctx = { mode: "tui" } as ExtensionContext;
		const component = Object.create(FooterComponent.prototype) as FooterComponent;
		Object.defineProperty(component, "session", { value: { state: { model: displayModel } } });
		Object.defineProperty(component, "autoCompactEnabled", { value: true, writable: true });

		try {
			FooterComponent.prototype.render = stubRender;
			footer.register(pi);
			handlers.get("session_start")?.({}, ctx);

			expect(component.render(80)).toEqual(["32.6%/306k"]);
			expect(displayModel.contextWindow).toBe(372000);

			(component as unknown as { autoCompactEnabled: boolean }).autoCompactEnabled = false;
			expect(component.render(80)).toEqual(["26.9%/372k"]);
		} finally {
			handlers.get("session_shutdown")?.({}, ctx);
			FooterComponent.prototype.render = originalRender;
		}
	});
});

describe("Fast catalog mapping", () => {
	it("returns the model ids whose providers.dev entry offers a tier Fast or Ultra Fast sends; the gateway's list offers none", async () => {
		// gpt-5.4's entry offers priority and ultrafast; gpt-5.5's entry offers none (acme/acme-large's control), though the
		// gateway lists a tier for it; the other two name no entry.
		const data = withEntry(withServiceTiers(exampleDataset(), "openai/gpt-5.4"), "openai/gpt-5.5");
		const named = (entry: string) => [{ provider: "codex", kind: "oauth", answered: [{ entry, on: "2026-12-01" }] }];
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const answer = providersDevAnswer(data, String(input), undefined, 200, init);
			if (answer) return answer;
			if (hasProtocol3Header(init?.headers)) {
				return Response.json(
					served({
						data: [
							{ id: "gpt-5.4", accounts: named("openai/gpt-5.4") },
							{ id: "gpt-5.5", accounts: named("openai/gpt-5.5") },
						],
					}),
				);
			}
			return new Response(
				JSON.stringify({
					models: [
						{ slug: "gpt-5.4" },
						{ slug: "gpt-5.5", service_tiers: [{ id: "priority", name: "Fast" }] },
						{ slug: "speed-tier-only", additional_speed_tiers: ["fast"] },
						{ slug: "custom-model", service_tiers: [{ id: "priority" }] },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-fast-test-"));
		try {
			const loaded = await loadMappedModels("http://127.0.0.1:8317", "test-key", false, agentDir);
			expect(loaded.fastModelIds).toEqual(["gpt-5.4"]);
			expect(loaded.models.find((model) => model.id === "gpt-5.4")?.serviceTiers).toEqual(["priority", "ultrafast"]);
			expect(loaded.models.map((entry) => entry.id)).toEqual([
				"gpt-5.4",
				"gpt-5.5",
				"speed-tier-only",
				"custom-model",
			]);
			expect(fetchMock).toHaveBeenCalledWith(
				"http://127.0.0.1:8317/v1/models?client_version=pi",
				expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer test-key" }) }),
			);
		} finally {
			fetchMock.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});

describe("Fast pricing mapping", () => {
	it("uses providers.dev's price, and the price it publishes for each tier in Fast and Ultra Fast mode", async () => {
		const data = withServiceTiers(exampleDataset(), "openai/gpt-5.6-sol");
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const answer = providersDevAnswer(data, String(input), undefined, 200, init);
			if (answer) return answer;
			if (hasProtocol3Header(init?.headers)) {
				const answered = [{ entry: "openai/gpt-5.6-sol", on: "2026-12-01" }];
				return Response.json(
					served({ data: [{ id: "gpt-5.6-sol", accounts: [{ provider: "codex", kind: "oauth", answered }] }] }),
				);
			}
			return new Response(
				JSON.stringify({
					models: [{ slug: "gpt-5.6-sol", service_tiers: [{ id: "priority" }] }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-fast-test-"));
		try {
			const standard = await loadMappedModels("http://127.0.0.1:8317", "test-key", false, agentDir);
			const fast = await loadMappedModels("http://127.0.0.1:8317", "test-key", true, agentDir);
			const ultra = await loadMappedModels("http://127.0.0.1:8317", "test-key", "ultrafast", agentDir);
			expect(standard.models[0]?.cost).toEqual({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 });
			expect(fast.models[0]?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 });
			// Ultra Fast at its own published price, not Fast's.
			expect(ultra.models[0]?.cost).toEqual({ input: 12, output: 60, cacheRead: 1.2, cacheWrite: 15 });
		} finally {
			fetchMock.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});

describe("Fast stream wrapper", () => {
	it("passes options through unchanged when Fast is not effective", () => {
		let captured: SimpleStreamOptions | undefined;
		const streamResult = {} as ReturnType<ProvimuxCodexStreamSimple>;
		const baseStream: ProvimuxCodexStreamSimple = (_model, _context, options) => {
			captured = options;
			return streamResult;
		};
		const wrapped = wrapStreamForServiceTier(baseStream, () => undefined);
		const options: SimpleStreamOptions = { timeoutMs: 1234 };

		expect(wrapped(model, { messages: [] }, options)).toBe(streamResult);
		expect(captured).toBe(options);
	});

	it("preserves stream options and composes the Fast payload hook when enabled", async () => {
		let captured: SimpleStreamOptions | undefined;
		let observed: unknown;
		const streamResult = {} as ReturnType<ProvimuxCodexStreamSimple>;
		const baseStream: ProvimuxCodexStreamSimple = (_model, _context, options) => {
			captured = options;
			return streamResult;
		};
		const wrapped = wrapStreamForServiceTier(baseStream, () => "priority");
		const options: SimpleStreamOptions = {
			timeoutMs: 1234,
			onPayload: (payload) => {
				observed = payload;
				return undefined;
			},
		};

		expect(wrapped(model, { messages: [] }, options)).toBe(streamResult);
		expect(captured?.timeoutMs).toBe(1234);
		expect(captured).not.toBe(options);
		const shaped = await captured?.onPayload?.({ model: "gpt-5.4" }, model);
		expect(observed).toEqual({ model: "gpt-5.4", service_tier: "priority" });
		expect(shaped).toEqual({ model: "gpt-5.4", service_tier: "priority" });
	});
});

describe("Fast payload shaping", () => {
	it("adds priority without mutating the original payload", () => {
		const original = { model: "gpt-5.4", service_tier: "default" };
		const shaped = withServiceTier(original, "priority");

		expect(shaped).toEqual({ model: "gpt-5.4", service_tier: "priority" });
		expect(original).toEqual({ model: "gpt-5.4", service_tier: "default" });
	});

	it("leaves non-object payloads unchanged", () => {
		const arrayPayload: unknown[] = [];
		expect(withServiceTier(null, "priority")).toBeNull();
		expect(withServiceTier("payload", "priority")).toBe("payload");
		expect(withServiceTier(arrayPayload, "priority")).toBe(arrayPayload);
	});

	it("lets pi payload hooks inspect and override the injected tier", async () => {
		let observed: unknown;
		const result = await applyServiceTierPayloadHook({ model: "gpt-5.4" }, model, "priority", (payload) => {
			observed = payload;
			return { ...(payload as Record<string, unknown>), service_tier: "default" };
		});

		expect(observed).toEqual({ model: "gpt-5.4", service_tier: "priority" });
		expect(result).toEqual({ model: "gpt-5.4", service_tier: "default" });
	});

	it("keeps priority when later payload hooks return undefined", async () => {
		const result = await applyServiceTierPayloadHook({ model: "gpt-5.4" }, model, "priority", () => undefined);
		expect(result).toEqual({ model: "gpt-5.4", service_tier: "priority" });
	});
});

// Pi's own footer (its FooterComponent, rendered for real), on a model whose window is unknown (0): Pi prints `0.0%/0`,
// as if the window were 0 tokens; pi-provimux shows it as unknown, and the line keeps its width.
describe("the footer on a model whose window is unknown", () => {
	const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

	it("showUnknownWindow: ?/unknown out of the padding, ?/? where there is none, anything else untouched", () => {
		const line = "↑1.2k ↓300 $0.000 0.0%/0 (auto)          gpt-6.2-sol • high";
		expect(showUnknownWindow([line])).toEqual(["↑1.2k ↓300 $0.000 ?/unknown (auto)       gpt-6.2-sol • high"]);
		expect(showUnknownWindow([line])[0]!.length).toBe(line.length);
		expect(showUnknownWindow(["0.0%/0  m"])).toEqual(["?/?     m"]);
		for (const other of ["10.0%/0 x", "0.0%/0k x", "0.0%/272k        m", "$0.000 ↑0.0%/01"]) {
			expect(showUnknownWindow([other])).toEqual([other]);
		}
	});

	it("Pi's footer, rendered: 0.0%/0 for a window of 0, ?/unknown with pi-provimux, the same width; a known window untouched", () => {
		initTheme("dark");
		const displayModel = { id: "gpt-6.2-sol", provider: "provimux", reasoning: false, contextWindow: 0 };
		const session = {
			state: { model: displayModel, thinkingLevel: "off" },
			model: displayModel,
			sessionManager: {
				getEntryCount: () => 0,
				getSessionId: () => "s",
				getLeafId: () => null,
				getEntries: () => [],
				getCwd: () => "/work",
				getSessionName: () => undefined,
			},
			// Pi's getContextUsage gives none for a window of 0 or less.
			getContextUsage: () => undefined,
			modelRuntime: { isUsingSubscription: () => false },
		};
		const footerData = {
			getGitBranch: () => null,
			getAvailableProviderCount: () => 1,
			getExtensionStatuses: () => new Map(),
		};
		const component = new FooterComponent(session as never, footerData as never);
		const piOwn = component.render(80).map(strip);
		expect(piOwn[1]).toMatch(/^0\.0%\/0 \(auto\) +gpt-6\.2-sol$/);

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, handler),
		} as unknown as ExtensionAPI;
		const ctx = { mode: "tui" } as ExtensionContext;
		const footer = new FastFooterController("provimux", new FastModeController(false), () => undefined);
		footer.register(pi);
		handlers.get("session_start")?.({}, ctx);
		try {
			(component as unknown as { sessionStats?: unknown }).sessionStats = undefined;
			const shown = component.render(80);
			expect(strip(shown[1]!)).toMatch(/^\?\/unknown \(auto\) +gpt-6\.2-sol$/);
			expect(visibleWidth(shown[1]!)).toBe(visibleWidth(component.render(80)[1]!));
			expect(strip(shown[1]!).length).toBe(piOwn[1]!.length);
			displayModel.contextWindow = 272_000;
			expect(strip(component.render(80)[1]!)).toMatch(/^0\.0%\/272k \(auto\) +gpt-6\.2-sol$/);
		} finally {
			handlers.get("session_shutdown")?.({}, ctx);
		}
	});
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_MESSAGES_API, claudeMessagesMode, resolveClaudeMessagesDefault } from "../extensions/config.ts";
import { fetchGatewaySources as fetchModelSources, type GatewayAccount } from "../extensions/gateway.ts";
import {
	buildClaudeFormatCatalog,
	type CodexClientModel,
	claudeFormatFor,
	loadBuiltinClaudeFormatCatalog,
	loadMappedModels,
	toPiModel,
	UNKNOWN_VALUES,
} from "../extensions/model-map.ts";
import type { Ref, RouteEstimate } from "../extensions/readings/index.ts";
import { exampleDataset, providersDevAnswer, readingOf, withEntry } from "./providers-dev-fixture.ts";
import { hasProtocol3Header, served } from "./provimux-fixture.ts";

const CATALOG = buildClaudeFormatCatalog([
	{
		id: "claude-opus-5-5",
		compat: { forceAdaptiveThinking: true, supportsTemperature: false },
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		},
	},
]);

const tempDirs: string[] = [];
function agentDir(config?: object): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-cm-"));
	tempDirs.push(dir);
	if (config) writeFileSync(join(dir, "provimux.json"), JSON.stringify(config));
	return dir;
}
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
	delete process.env.PROVIMUX_CLAUDE_MESSAGES;
});

describe("resolveClaudeMessagesDefault", () => {
	it("defaults to auto and reads provimux.json", () => {
		expect(resolveClaudeMessagesDefault(agentDir())).toBe("auto");
		expect(resolveClaudeMessagesDefault(agentDir({ claudeMessages: "auto" }))).toBe("auto");
		expect(resolveClaudeMessagesDefault(agentDir({ claudeMessages: true }))).toBe("on");
		expect(resolveClaudeMessagesDefault(agentDir({ claudeMessages: false }))).toBe("off");
	});

	it("lets the environment win and rejects bad values", () => {
		process.env.PROVIMUX_CLAUDE_MESSAGES = "off";
		expect(resolveClaudeMessagesDefault(agentDir({ claudeMessages: true }))).toBe("off");
		process.env.PROVIMUX_CLAUDE_MESSAGES = "1";
		expect(resolveClaudeMessagesDefault(agentDir({ claudeMessages: false }))).toBe("on");
		process.env.PROVIMUX_CLAUDE_MESSAGES = "Auto";
		expect(resolveClaudeMessagesDefault(agentDir({ claudeMessages: false }))).toBe("auto");
		process.env.PROVIMUX_CLAUDE_MESSAGES = "maybe";
		expect(() => resolveClaudeMessagesDefault(agentDir())).toThrow(/PROVIMUX_CLAUDE_MESSAGES/);
		delete process.env.PROVIMUX_CLAUDE_MESSAGES;
		expect(() => resolveClaudeMessagesDefault(agentDir({ claudeMessages: "yes" }))).toThrow(/claudeMessages/);
	});
});

describe("claudeMessagesMode", () => {
	it("reads the stored modes; anything else is off", () => {
		expect(claudeMessagesMode("on")).toBe("on");
		expect(claudeMessagesMode("auto")).toBe("auto");
		expect(claudeMessagesMode(false)).toBe("off");
		expect(claudeMessagesMode(undefined)).toBe("off");
		expect(claudeMessagesMode(true)).toBe("off");
	});
});

describe("claudeFormatFor", () => {
	const owners = new Map([
		["claude-opus-5-5", "anthropic"],
		["anthropic/claude-opus-5.5", "anthropic"],
		["gpt-6.1-sol", "openai"],
		["claude-unknown-9", "anthropic"],
	]);

	it("selects models the gateway lists as Anthropic and Pi's catalog has by their exact id", () => {
		expect(claudeFormatFor("claude-opus-5-5", owners, CATALOG)?.compat?.forceAdaptiveThinking).toBe(true);
	});

	it("keeps other owners, unknown Claude models and another spelling of a known id on the Codex format", () => {
		expect(claudeFormatFor("gpt-6.1-sol", owners, CATALOG)).toBeUndefined();
		expect(claudeFormatFor("claude-unknown-9", owners, CATALOG)).toBeUndefined();
		expect(claudeFormatFor("claude-opus-5-5", new Map(), CATALOG)).toBeUndefined();
		// No namespace taken off, no name normalised: an exact id only.
		expect(claudeFormatFor("anthropic/claude-opus-5.5", owners, CATALOG)).toBeUndefined();
	});

	it("keeps a Claude model Pi does not list on the Codex format even where its Claude logins name it: only Pi's entry says how it thinks", () => {
		const login = (entry: Ref): GatewayAccount => ({
			provider: "claude",
			kind: "oauth",
			priority: 0,
			host: "api.anthropic.com",
			forecast: {
				gateway_protocol: 3,
				account: "acct-1",
				model: "m",
				answered: [entry],
				expected: null,
				adds: null,
				billing_mode: null,
			},
		});
		const named = new Map([
			["claude-opus-6", "anthropic"],
			["opus", "anthropic"],
		]);
		expect(
			claudeFormatFor("claude-opus-6", named, CATALOG, [login("claude-subscription/claude-opus-6")]),
		).toBeUndefined();
		// The same rows naming a model Pi lists select it, with its switches.
		expect(
			claudeFormatFor("opus", named, CATALOG, [login("claude-subscription/claude-opus-5-5")])?.compat,
		).toMatchObject({ forceAdaptiveThinking: true });
	});
});

describe("toPiModel with the Claude format", () => {
	const model: CodexClientModel = {
		slug: "claude-opus-5-5",
		display_name: "Claude Opus 5.5",
		context_window: 1_000_000,
		supported_reasoning_levels: ["low", "medium", "high"],
		supports_reasoning_effort_updates: true,
	};
	const entry = claudeFormatFor("claude-opus-5-5", new Map([["claude-opus-5-5", "anthropic"]]), CATALOG);
	const values: RouteEstimate = {
		...UNKNOWN_VALUES,
		entries: ["claude-subscription/claude-opus-5-5"],
		input_window: 200_000,
		max_output: 64_000,
		effort_levels: ["low", "medium", "high", "max"],
		effort_updates: true,
	};

	it("uses anthropic-messages with Pi's compat and its value for each level providers.dev lists", () => {
		const mapped = toPiModel(model, values, undefined, entry);
		expect(mapped).toMatchObject({
			id: "claude-opus-5-5",
			api: ANTHROPIC_MESSAGES_API,
			reasoning: true,
			contextWindow: 200_000,
			maxTokens: 64_000,
			compat: { forceAdaptiveThinking: true, supportsTemperature: false },
		});
		expect(mapped?.thinkingLevelMap?.max).toBe("max");
		// xhigh: Pi has a value for it, providers.dev lists no such level: not offered.
		expect(mapped?.thinkingLevelMap?.xhigh).toBeNull();
	});

	it("the effort switch is providers.dev's for the format, over Pi's catalog's", () => {
		const off = toPiModel(model, { ...values, effort_updates: false }, undefined, entry);
		expect(off?.compat).toEqual({
			forceAdaptiveThinking: true,
			supportsTemperature: false,
			supportsMidConvoEffort: false,
		});
		const unknown = toPiModel(model, { ...values, effort_updates: null }, undefined, entry);
		expect(unknown?.compat).toEqual({ forceAdaptiveThinking: true, supportsTemperature: false });
	});

	it("stays on the Codex format without an entry", () => {
		const mapped = toPiModel(model, values);
		expect(mapped?.api).toBeUndefined();
		expect(mapped?.compat).toEqual({ supportsMidConvoEffort: true });
	});
});

describe("fetchModelSources owners", () => {
	it("maps id to owned_by and survives failures", async () => {
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ data: [{ id: "claude-opus-5-5", owned_by: "Anthropic" }, { id: "x" }] })),
			)
			// The plain list answers include=entries; the second read fails.
			.mockRejectedValue(new Error("offline"));
		const { owners } = await fetchModelSources("http://cpa/v1/models", "key");
		expect(owners.get("claude-opus-5-5")).toBe("anthropic");
		expect(owners.has("x")).toBe(false);
		expect((await fetchModelSources("http://cpa/v1/models", "key")).owners.size).toBe(0);
	});
});

describe("loadMappedModels with claudeMessages", () => {
	/** providers.dev: claude-opus-5-5's entry with an output limit (acme/acme-large's values); gpt-6.1-sol's likewise. */
	const dataset = (withOutputLimit: boolean) => {
		// gpt-6.1-sol's entry offers the priority tier (acme/acme-fast's control); claude-opus-5-5's none.
		const data = withEntry(
			withEntry(exampleDataset(), "anthropic/claude-opus-5-5"),
			"openai/gpt-6.1-sol",
			"acme/acme-fast",
		);
		if (!withOutputLimit) {
			delete (readingOf(data, "anthropic/claude-opus-5-5") as { limits: { max_output?: unknown } }).limits
				.max_output;
		}
		return data;
	};
	function mockCpa(withOutputLimit = true) {
		const data = dataset(withOutputLimit);
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const answer = providersDevAnswer(data, url, undefined, 200, init);
			if (answer) return answer;
			if (url.includes("client_version")) {
				return new Response(
					JSON.stringify({
						models: [
							{ slug: "claude-opus-5-5", service_tiers: ["priority"], max_tokens: 64_000 },
							{ slug: "gpt-6.1-sol", service_tiers: ["priority"] },
						],
					}),
				);
			}
			if (hasProtocol3Header(init?.headers)) {
				const account = (entry: string) => [{ provider: "x", kind: "apikey", answered: [entry] }];
				return new Response(
					JSON.stringify(
						served({
							data: [
								{
									id: "claude-opus-5-5",
									owned_by: "anthropic",
									accounts: account("anthropic/claude-opus-5-5"),
								},
								{ id: "gpt-6.1-sol", owned_by: "openai", accounts: account("openai/gpt-6.1-sol") },
							],
						}),
					),
				);
			}
			return new Response("{}");
		});
	}

	it("switches Claude models only, drops them from Fast, and marks the result", async () => {
		mockCpa();
		const loaded = await loadMappedModels("http://cpa.invalid", "key", false, agentDir(), undefined, "on");
		const claude = loaded.models.find((m) => m.id === "claude-opus-5-5");
		const gpt = loaded.models.find((m) => m.id === "gpt-6.1-sol");
		expect(claude?.api).toBe(ANTHROPIC_MESSAGES_API);
		expect(gpt?.api).toBeUndefined();
		expect(loaded.fastModelIds).toEqual(["gpt-6.1-sol"]);
		expect(loaded.claudeMessages).toBe("on");
	});

	it("in auto and on, switches a Claude model only when providers.dev gives its output limit (the gateway's is not read)", async () => {
		mockCpa(true);
		const withLimit = await loadMappedModels("http://cpa.invalid", "key", false, agentDir(), undefined, "auto");
		expect(withLimit.models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({
			api: ANTHROPIC_MESSAGES_API,
			maxTokens: 64_000,
		});
		expect(withLimit.claudeMessages).toBe("auto");
		vi.restoreAllMocks();

		for (const mode of ["auto", "on"] as const) {
			mockCpa(false);
			const withoutLimit = await loadMappedModels("http://cpa.invalid", "key", false, agentDir(), undefined, mode);
			expect(withoutLimit.models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({
				maxTokens: 0,
				compat: { supportsMaxOutputTokens: false },
			});
			expect(withoutLimit.models.find((m) => m.id === "claude-opus-5-5")?.api).toBeUndefined();
			// On the Codex format, and still sent with no tier: its entry offers none (the gateway lists one).
			expect(withoutLimit.fastModelIds).not.toContain("claude-opus-5-5");
			vi.restoreAllMocks();
		}
	});

	it("changes no format when off, though the list is still read for the entries and where models come from", async () => {
		const fetchMock = mockCpa();
		const loaded = await loadMappedModels("http://cpa.invalid", "key", false, agentDir());
		expect(loaded.models.every((m) => m.api === undefined)).toBe(true);
		expect(fetchMock.mock.calls.filter(([, init]) => hasProtocol3Header(init?.headers))).toHaveLength(1);
		expect(loaded).not.toHaveProperty("claudeMessages");
	});
});

describe("Claude Fable 5.2 with Pi's own catalog (the review's case)", () => {
	it("offers only the levels providers.dev lists (low to max), never minimal; copies no price of Pi's", async () => {
		const catalog = await loadBuiltinClaudeFormatCatalog();
		const entry = claudeFormatFor("claude-fable-5-2", new Map([["claude-fable-5-2", "anthropic"]]), catalog);
		expect(entry).toBeDefined();
		// The live listing of claude-subscription/claude-fable-5-2 on 2026-12-01.
		const values: RouteEstimate = {
			...UNKNOWN_VALUES,
			entries: ["claude-subscription/claude-fable-5-2"],
			input_window: 1_000_000,
			max_output: 128_000,
			effort_levels: ["low", "medium", "high", "xhigh", "max"],
		};
		const model = toPiModel({ slug: "claude-fable-5-2" }, values, undefined, entry)!;
		expect(getSupportedThinkingLevels(model as never)).toEqual(["low", "medium", "high", "xhigh", "max"]);
		expect(model.thinkingLevelMap?.minimal).toBeNull();
		// Pi's server-side fallback stays (it shapes Pi's request); its price, $5/$25 in Pi's catalog, does not.
		const fallbacks = (model.compat as { allowedFallbackModels?: Array<Record<string, unknown>> })
			.allowedFallbackModels;
		expect(fallbacks?.length).toBeGreaterThan(0);
		for (const fallback of fallbacks ?? []) expect(fallback).not.toHaveProperty("cost");
		expect(JSON.stringify(model.compat)).not.toContain('"cost"');
	});
});

describe("loadBuiltinClaudeFormatCatalog", () => {
	it("reads pi's built-in Anthropic models", async () => {
		const catalog = await loadBuiltinClaudeFormatCatalog();
		const owners = new Map([["claude-haiku-4-5", "anthropic"]]);
		expect(claudeFormatFor("claude-haiku-4-5", owners, catalog)?.compat).toBeDefined();
	});
});

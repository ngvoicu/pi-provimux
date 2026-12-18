import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CONFIG_FILE_NAME,
	DEFAULT_BASE_URL,
	encodeRefreshMeta,
	firstNonEmpty,
	isModelReferencedAsDefault,
	loadConfigFile,
	loadConfiguredDefaultSettings,
	parseBooleanSetting,
	resolveEndpoints,
	resolveFastDefault,
	saveConfigFile,
	UNKNOWN_OUTPUT,
	UNKNOWN_WINDOW,
	ZERO_COST,
} from "../extensions/config.ts";
import {
	type CodexClientModel,
	inputKindsOf,
	isUnauthorizedModelsError,
	ModelsHttpError,
	supportsFastServiceTier,
	toPiModel,
	UNKNOWN_VALUES,
} from "../extensions/model-map.ts";
import { buildThinkingLevelMap } from "../extensions/pi-switches.ts";
import type { RouteEstimate } from "../extensions/readings/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function tempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-test-"));
	tempDirs.push(dir);
	return dir;
}

/** providers.dev route estimate; unknown where not given. */
const values = (given: Partial<RouteEstimate>): RouteEstimate => ({ ...UNKNOWN_VALUES, ...given });

describe("firstNonEmpty", () => {
	it("returns the first non-empty trimmed string", () => {
		expect(firstNonEmpty("  ", undefined, null, " alpha ", "beta")).toBe("alpha");
	});

	it("returns undefined when all values are empty", () => {
		expect(firstNonEmpty("", "   ", undefined, null)).toBeUndefined();
	});
});

describe("resolveEndpoints", () => {
	it("normalizes host:port input", () => {
		const result = resolveEndpoints("http://127.0.0.1:8317");
		expect(result).toEqual({
			inferenceBaseUrl: "http://127.0.0.1:8317/backend-api/",
			modelsUrl: "http://127.0.0.1:8317/v1/models?client_version=pi",
			rootOrigin: "http://127.0.0.1:8317",
			messagesBaseUrl: "http://127.0.0.1:8317",
			responsesBaseUrl: "http://127.0.0.1:8317/v1",
			plainModelsUrl: "http://127.0.0.1:8317/v1/models",
		});
	});

	it("derives the Claude Messages base and plain model list under a path prefix", () => {
		const result = resolveEndpoints("https://proxy.example.com/cpa/v1");
		expect(result.messagesBaseUrl).toBe("https://proxy.example.com/cpa");
		expect(result.responsesBaseUrl).toBe("https://proxy.example.com/cpa/v1");
		expect(result.plainModelsUrl).toBe("https://proxy.example.com/cpa/v1/models");
	});

	it("keeps /backend-api for inference", () => {
		const result = resolveEndpoints("http://127.0.0.1:8317/backend-api");
		expect(result.inferenceBaseUrl).toBe("http://127.0.0.1:8317/backend-api/");
		expect(result.modelsUrl).toBe("http://127.0.0.1:8317/v1/models?client_version=pi");
	});

	it("rewrites /v1 to /backend-api for inference", () => {
		const result = resolveEndpoints("http://127.0.0.1:8317/v1");
		expect(result.inferenceBaseUrl).toBe("http://127.0.0.1:8317/backend-api/");
		expect(result.modelsUrl).toBe("http://127.0.0.1:8317/v1/models?client_version=pi");
	});

	it("adds http scheme when missing", () => {
		const result = resolveEndpoints("127.0.0.1:8317");
		expect(result.inferenceBaseUrl).toBe("http://127.0.0.1:8317/backend-api/");
		expect(result.modelsUrl).toBe("http://127.0.0.1:8317/v1/models?client_version=pi");
	});

	it("throws on empty baseUrl", () => {
		expect(() => resolveEndpoints("   ")).toThrow(/baseUrl is empty/);
	});
});

it("encodes login metadata for Pi", () => {
	expect(JSON.parse(encodeRefreshMeta(DEFAULT_BASE_URL))).toEqual({ baseUrl: DEFAULT_BASE_URL });
});

describe("model mapping helpers", () => {
	it("builds Pi's level map from providers.dev's levels: none is off, a level Pi has and the list lacks is not offered", () => {
		expect(buildThinkingLevelMap([])).toBeUndefined();
		expect(buildThinkingLevelMap(["none", "medium", "high", "ultra"])).toEqual({
			off: "none",
			minimal: null,
			low: null,
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
	});

	it("takes providers.dev's kinds of input that Pi has; none listed is text only", () => {
		expect(inputKindsOf(["text", "image", "audio"])).toEqual(["text", "image"]);
		expect(inputKindsOf(null)).toEqual(["text"]);
		expect(inputKindsOf([])).toEqual(["text"]);
	});

	it("detects Fast support from any non-empty service_tiers array", () => {
		expect(supportsFastServiceTier({ service_tiers: [{ id: "priority", name: "Fast" }] })).toBe(true);
		expect(supportsFastServiceTier({ service_tiers: ["PRIORITY"] })).toBe(true);
		expect(supportsFastServiceTier({ service_tiers: [{ id: "flex" }] })).toBe(true);
		expect(supportsFastServiceTier({ service_tiers: [null] } as unknown as CodexClientModel)).toBe(true);
		expect(supportsFastServiceTier({ service_tiers: [] })).toBe(false);
	});

	it("ignores additional_speed_tiers and malformed service_tiers values", () => {
		expect(supportsFastServiceTier({ additional_speed_tiers: ["FAST"] })).toBe(false);
		expect(supportsFastServiceTier({ service_tiers: [], additional_speed_tiers: ["FAST"] })).toBe(false);
		expect(supportsFastServiceTier({ service_tiers: {} } as unknown as CodexClientModel)).toBe(false);
	});

	it("maps a gateway's model to Pi's: its id and name from the gateway, every value from providers.dev", () => {
		const model = toPiModel(
			{
				slug: "gpt-5",
				display_name: "GPT-5",
				context_window: 200000,
				max_tokens: 16384,
				input_modalities: ["text"],
				supported_reasoning_levels: [{ effort: "minimal" }],
			},
			values({
				entries: ["openai/gpt-5"],
				price: [1.25, 10, 0.125, null],
				input_window: 272000,
				max_output: 128000,
				effort_levels: ["none", "high"],
				input_kinds: ["text", "image"],
			}),
		);

		expect(model).toEqual({
			id: "gpt-5",
			name: "GPT-5",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
			contextWindow: 272000,
			maxTokens: 128000,
			thinkingLevelMap: buildThinkingLevelMap(["high", "none"]),
			entries: ["openai/gpt-5"],
		});
	});

	it("unknown stays unknown: the window and the output limit are 0 (Pi's own mark), and no output limit is sent; the gateway's are not read", () => {
		const model = toPiModel({ id: "m1", context_window: 400000, max_tokens: 128000 });
		expect(model?.contextWindow).toBe(UNKNOWN_WINDOW);
		expect(UNKNOWN_WINDOW).toBe(0);
		expect(model?.maxTokens).toBe(UNKNOWN_OUTPUT);
		expect(UNKNOWN_OUTPUT).toBe(0);
		// Pi's switch, read by its Codex and Responses adapters: no max_output_tokens (Pi would send 16 for 0).
		expect(model?.compat).toEqual({ supportsMaxOutputTokens: false });
		expect(model?.cost).toEqual({ ...ZERO_COST });
		expect(model?.reasoning).toBe(false);
		expect(model?.input).toEqual(["text"]);
	});

	it("compat.supportsMidConvoEffort is providers.dev's effort_updates; unknown: Pi's own (no switch); the gateway's flag is not read", () => {
		const levels = (effort_updates: boolean | null) =>
			values({ effort_levels: ["high"], effort_updates, max_output: 128_000 });
		expect(toPiModel({ slug: "gpt-6-sol" }, levels(true))?.compat).toEqual({ supportsMidConvoEffort: true });
		expect(toPiModel({ slug: "gpt-6-sol" }, levels(false))?.compat).toEqual({ supportsMidConvoEffort: false });
		expect(
			toPiModel({ slug: "gpt-6-sol", supports_reasoning_effort_updates: true }, levels(null))?.compat,
		).toBeUndefined();
		// A model with no levels has no switch.
		expect(
			toPiModel({ slug: "plain-model" }, values({ effort_updates: true, max_output: 128_000 }))?.compat,
		).toBeUndefined();
	});

	it("the default effort is providers.dev's, on a model with levels; unknown: left out", () => {
		expect(
			toPiModel({ slug: "m" }, values({ effort_levels: ["low", "high"], effort_default: "high" }))?.reasoningDefault,
		).toBe("high");
		expect(toPiModel({ slug: "m" }, values({ effort_levels: ["low"] }))).not.toHaveProperty("reasoningDefault");
		expect(toPiModel({ slug: "m" }, values({ effort_default: "high" }))).not.toHaveProperty("reasoningDefault");
	});

	it("skips hide visibility and missing ids", () => {
		expect(toPiModel({ slug: "x", visibility: "hide" })).toBeNull();
		expect(toPiModel({ display_name: "no-id" })).toBeNull();
	});
});

describe("ModelsHttpError", () => {
	it("detects unauthorized status", () => {
		const unauthorized = new ModelsHttpError(401, "Unauthorized", "nope");
		const forbidden = new ModelsHttpError(403, "Forbidden", "");
		expect(isUnauthorizedModelsError(unauthorized)).toBe(true);
		expect(isUnauthorizedModelsError(forbidden)).toBe(false);
		expect(isUnauthorizedModelsError(new Error("401"))).toBe(false);
		expect(unauthorized.message).toContain("401");
	});
});

describe("config file helpers", () => {
	it("loads empty config when file is missing", () => {
		const agentDir = tempAgentDir();
		expect(loadConfigFile(agentDir)).toEqual({});
	});

	it("saves and merges config file", () => {
		const agentDir = tempAgentDir();
		saveConfigFile(agentDir, { baseUrl: "http://a", apiKey: "k1", fast: true });
		saveConfigFile(agentDir, { apiKey: "k2", tps: false });

		const loaded = loadConfigFile(agentDir);
		expect(loaded).toEqual({
			baseUrl: "http://a",
			apiKey: "k2",
			tps: false,
			fast: true,
		});

		const raw = readFileSync(join(agentDir, CONFIG_FILE_NAME), "utf8");
		expect(raw.endsWith("\n")).toBe(true);
	});

	it("does not overwrite malformed or structurally invalid config files", () => {
		const agentDir = tempAgentDir();
		const configPath = join(agentDir, CONFIG_FILE_NAME);

		for (const invalid of ["{not-json\n", "null\n", "[]\n", '"invalid"\n']) {
			writeFileSync(configPath, invalid, "utf8");
			expect(() => saveConfigFile(agentDir, { fast: true })).toThrow();
			expect(readFileSync(configPath, "utf8")).toBe(invalid);
		}
	});

	it("parses Fast boolean settings", () => {
		for (const value of ["true", "1", "yes", "ON"]) {
			expect(parseBooleanSetting(value)).toBe(true);
		}
		for (const value of ["false", "0", "no", "OFF"]) {
			expect(parseBooleanSetting(value)).toBe(false);
		}
		expect(parseBooleanSetting("sometimes")).toBeUndefined();
	});

	it("resolves Fast default from config with env precedence", () => {
		const agentDir = tempAgentDir();
		saveConfigFile(agentDir, { fast: true });
		const previous = process.env.PROVIMUX_FAST;
		try {
			delete process.env.PROVIMUX_FAST;
			expect(resolveFastDefault(agentDir)).toBe(true);
			saveConfigFile(agentDir, { fast: "ultrafast" });
			expect(resolveFastDefault(agentDir)).toBe("ultrafast");
			process.env.PROVIMUX_FAST = "on";
			expect(resolveFastDefault(agentDir)).toBe(true);
			process.env.PROVIMUX_FAST = "off";
			expect(resolveFastDefault(agentDir)).toBe(false);
			process.env.PROVIMUX_FAST = "ultrafast";
			expect(() => resolveFastDefault(agentDir)).toThrow(/PROVIMUX_FAST/);
		} finally {
			if (previous === undefined) {
				delete process.env.PROVIMUX_FAST;
			} else {
				process.env.PROVIMUX_FAST = previous;
			}
		}
	});

	it("loads configured default settings from settings.json", () => {
		const agentDir = tempAgentDir();
		expect(loadConfiguredDefaultSettings(agentDir)).toEqual({});

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "google", defaultModel: "gemini-3.8-flash-high" }),
			"utf8",
		);
		expect(loadConfiguredDefaultSettings(agentDir)).toEqual({
			defaultProvider: "google",
			defaultModel: "gemini-3.8-flash-high",
		});
	});

	it("checks if a model is referenced as default", () => {
		expect(isModelReferencedAsDefault(undefined, "model-a", "provimux")).toBe(false);
		expect(
			isModelReferencedAsDefault({ defaultModel: "model-a", defaultProvider: "provimux" }, "model-a", "provimux"),
		).toBe(true);
		expect(
			isModelReferencedAsDefault({ defaultModel: "model-a", defaultProvider: "google" }, "model-a", "provimux"),
		).toBe(false);
		expect(isModelReferencedAsDefault({ defaultModel: "provimux/model-a" }, "model-a", "provimux")).toBe(true);
		expect(isModelReferencedAsDefault({ defaultModel: "provimux:model-a" }, "model-a", "provimux")).toBe(true);
		expect(isModelReferencedAsDefault({ defaultModel: "other/model-a" }, "model-a", "provimux")).toBe(false);
	});
});

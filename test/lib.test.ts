import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AUTH_FILE_NAME,
	buildInputModalities,
	buildThinkingLevelMap,
	CONFIG_FILE_NAME,
	type CodexClientModel,
	DEFAULT_BASE_URL,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	DEFAULT_PROVIDER_ID,
	DEFAULT_PROVIDER_NAME,
	decodeRefreshMeta,
	encodeRefreshMeta,
	extractReasoningEfforts,
	firstNonEmpty,
	isModelReferencedAsDefault,
	isUnauthorizedModelsError,
	loadAuthConnection,
	loadConfigFile,
	loadConfiguredDefaultSettings,
	ModelsHttpError,
	parseBooleanSetting,
	resolveConnection,
	resolveConnectionStatus,
	resolveEndpoints,
	resolveFastDefault,
	resolveIdentity,
	saveConfigFile,
	supportsFastServiceTier,
	supportsReasoningEffortUpdates,
	toPiModel,
	ZERO_COST,
} from "../extensions/lib.ts";
import { fetchPriceCatalog, matchModelPrice } from "../extensions/prices.ts";
import { providersDevCatalog } from "./providers-dev-catalog.ts";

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
			plainModelsUrl: "http://127.0.0.1:8317/v1/models",
		});
	});

	it("derives the Claude Messages base and plain model list under a path prefix", () => {
		const result = resolveEndpoints("https://proxy.example.com/cpa/v1");
		expect(result.messagesBaseUrl).toBe("https://proxy.example.com/cpa");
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

describe("refresh meta codec", () => {
	it("round-trips baseUrl metadata", () => {
		const encoded = encodeRefreshMeta("http://127.0.0.1:8317");
		expect(decodeRefreshMeta(encoded)).toEqual({ baseUrl: "http://127.0.0.1:8317" });
	});

	it("returns null for invalid or empty refresh tokens", () => {
		expect(decodeRefreshMeta(undefined)).toBeNull();
		expect(decodeRefreshMeta("")).toBeNull();
		expect(decodeRefreshMeta("not-json")).toBeNull();
		expect(decodeRefreshMeta(JSON.stringify({ foo: 1 }))).toBeNull();
	});
});

describe("model mapping helpers", () => {
	it("extracts unique reasoning efforts from objects and strings", () => {
		expect(
			extractReasoningEfforts({
				supported_reasoning_levels: [{ effort: "High" }, { effort: "high" }, { effort: "" }],
			}),
		).toEqual(["high"]);
		expect(
			extractReasoningEfforts({
				supported_reasoning_levels: ["Low", "low", ""],
			}),
		).toEqual(["low"]);
	});

	it("builds thinking level map with unsupported levels as null", () => {
		expect(buildThinkingLevelMap([])).toBeUndefined();
		expect(buildThinkingLevelMap(["none", "medium", "high"])).toMatchObject({
			off: "none",
			minimal: null,
			low: null,
			medium: "medium",
			high: "high",
			xhigh: null,
		});
	});

	it("builds input modalities and always includes text", () => {
		expect(buildInputModalities({ input_modalities: ["image", "IMAGE", "audio"] })).toEqual(["text", "image"]);
		expect(buildInputModalities({})).toEqual(["text"]);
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

	it("maps codex catalog entries to pi models", () => {
		const model = toPiModel({
			slug: "gpt-5",
			display_name: "GPT-5",
			context_window: 200000,
			input_modalities: ["text", "image"],
			supported_reasoning_levels: [{ effort: "high" }, { effort: "none" }],
		});

		expect(model).toEqual({
			id: "gpt-5",
			name: "GPT-5",
			reasoning: true,
			input: ["text", "image"],
			cost: { ...ZERO_COST },
			contextWindow: 200000,
			maxTokens: DEFAULT_MAX_TOKENS,
			thinkingLevelMap: buildThinkingLevelMap(["high", "none"]),
		});
	});

	it("maps supports_reasoning_effort_updates to compat.supportsMidConvoEffort", () => {
		expect(supportsReasoningEffortUpdates({ supports_reasoning_effort_updates: true })).toBe(true);
		expect(supportsReasoningEffortUpdates({ supports_reasoning_effort_updates: false })).toBe(false);
		expect(supportsReasoningEffortUpdates({})).toBe(false);

		const capable = toPiModel({
			slug: "gpt-6-sol",
			supported_reasoning_levels: [{ effort: "high" }],
			supports_reasoning_effort_updates: true,
		});
		expect(capable?.compat).toEqual({ supportsMidConvoEffort: true });

		const flagged = toPiModel({
			slug: "gpt-5.6-sol",
			supported_reasoning_levels: [{ effort: "high" }],
			supports_reasoning_effort_updates: false,
		});
		expect(flagged?.compat).toBeUndefined();

		const unflagged = toPiModel({
			slug: "gpt-5.5",
			supported_reasoning_levels: [{ effort: "high" }],
		});
		expect(unflagged?.compat).toBeUndefined();

		const nonReasoning = toPiModel({
			slug: "plain-model",
			supports_reasoning_effort_updates: true,
		});
		expect(nonReasoning?.compat).toBeUndefined();
	});

	it("skips hide visibility and missing ids", () => {
		expect(toPiModel({ slug: "x", visibility: "hide" })).toBeNull();
		expect(toPiModel({ display_name: "no-id" })).toBeNull();
	});

	it("falls back to default context window", () => {
		const model = toPiModel({ id: "m1" });
		expect(model?.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
		expect(model?.reasoning).toBe(false);
	});

	it("derives maxTokens from max_tokens, max_output_tokens, max_completion_tokens or defaults", () => {
		expect(toPiModel({ id: "m-max-tokens", max_tokens: 128000 })?.maxTokens).toBe(128000);
		expect(toPiModel({ id: "m-max-output", max_output_tokens: 64000 })?.maxTokens).toBe(64000);
		expect(toPiModel({ id: "m-max-completion", max_completion_tokens: 32000 })?.maxTokens).toBe(32000);
		expect(toPiModel({ id: "m-precedence", max_tokens: 128000, max_output_tokens: 64000 })?.maxTokens).toBe(128000);
		expect(
			toPiModel({ id: "m-precedence-2", max_output_tokens: 64000, max_completion_tokens: 32000 })?.maxTokens,
		).toBe(64000);
		expect(toPiModel({ id: "m-fallback-from-invalid", max_tokens: 0, max_output_tokens: 64000 })?.maxTokens).toBe(
			64000,
		);
		expect(toPiModel({ id: "m-invalid", max_tokens: 0 })?.maxTokens).toBe(DEFAULT_MAX_TOKENS);
		expect(toPiModel({ id: "m-negative", max_tokens: -100 })?.maxTokens).toBe(DEFAULT_MAX_TOKENS);
		expect(toPiModel({ id: "m-nan", max_tokens: Number.NaN })?.maxTokens).toBe(DEFAULT_MAX_TOKENS);
		expect(toPiModel({ id: "m-infinity", max_tokens: Number.POSITIVE_INFINITY })?.maxTokens).toBe(DEFAULT_MAX_TOKENS);
		expect(toPiModel({ id: "m-default" })?.maxTokens).toBe(DEFAULT_MAX_TOKENS);
		expect(
			toPiModel({
				slug: "claude-sonnet-5",
				display_name: "Claude Sonnet 5",
				context_window: 1000000,
				max_tokens: 128000,
			})?.maxTokens,
		).toBe(128000);
	});
});

describe("providers.dev price mapping", () => {
	const answer = (catalog: unknown) =>
		new Response(JSON.stringify(catalog), { status: 200, headers: { "Content-Type": "application/json" } });

	it("uses the model's own provider's price, its tiers as published, and its priority tier for Fast mode", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			expect(String(input)).toBe("https://providers.dev/api.json");
			return answer(
				providersDevCatalog({
					"openai/gpt-5.6-sol": {
						price: {
							input: 5,
							output: 30,
							cache_read: 0.5,
							cache_write_lifetimes: [
								{ lifetime_s: 43200, price: 12.5 },
								{ lifetime_s: 1800, price: 6.25 },
							],
							tiers: [{ input_tokens_above: 272000, input: 10, output: 45, cache_read: 1, cache_write: 12.5 }],
						},
						priority: 2,
					},
					// A reseller at another price: not the model's own provider.
					"xpersona/gpt-5.6-sol": { price: { input: 1.5, output: 12, cache_read: 0.15 } },
				}),
			);
		});

		try {
			const catalog = await fetchPriceCatalog(tempAgentDir(), true);
			expect(matchModelPrice("gpt-5.6-sol", catalog)).toEqual({
				input: 5,
				output: 30,
				cacheRead: 0.5,
				cacheWrite: 6.25,
				tiers: [{ input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5, inputTokensAbove: 272000 }],
			});
			expect(matchModelPrice("gpt-5.6-sol", catalog, true)).toEqual({
				input: 10,
				output: 60,
				cacheRead: 1,
				cacheWrite: 12.5,
				tiers: [{ input: 20, output: 90, cacheRead: 2, cacheWrite: 25, inputTokensAbove: 272000 }],
			});
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("resolves confirmed proxy aliases to canonical model prices", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			answer(
				providersDevCatalog({
					"google/gemini-3.1-pro-preview": {
						price: {
							input: 2,
							output: 12,
							cache_read: 0.2,
							tiers: [{ input_tokens_above: 200000, input: 4, output: 18 }],
						},
						priority: 2,
					},
					"google/gemini-3.5-flash": { price: { input: 1.5, output: 9, cache_read: 0.15 } },
					"google/gemini-3.6-flash": { price: { input: 1.5, output: 7.5, cache_read: 0.15 } },
					"xai/grok-4.3": {
						price: { input: 1.25, output: 2.5, tiers: [{ input_tokens_above: 200000, input: 2.5, output: 5 }] },
					},
					"xai/xai/grok-3-mini": { price: { input: 0.3, output: 0.5 } },
				}),
			),
		);

		try {
			const catalog = await fetchPriceCatalog(tempAgentDir(), true);
			expect(matchModelPrice("gemini-pro-agent", catalog)).toMatchObject({ input: 2, output: 12 });
			expect(matchModelPrice("gemini-pro-agent", catalog, true)).toMatchObject({ input: 4, output: 24 });
			expect(matchModelPrice("gemini-3.1-pro-low", catalog).input).toBe(2);
			expect(matchModelPrice("gemini-3.6-flash-high", catalog).output).toBe(7.5);
			expect(matchModelPrice("gemini-3-flash-agent", catalog).output).toBe(9);
			expect(matchModelPrice("grok-composer-2.5-fast", catalog).tiers?.[0]?.inputTokensAbove).toBe(200000);
			expect(matchModelPrice("grok-3-mini", catalog)).toEqual({
				input: 0.3,
				output: 0.5,
				cacheRead: 0,
				cacheWrite: 0,
			});
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("keeps providers.dev's prices on disk and serves later calls from there", async () => {
		const tempDir = tempAgentDir();
		let fetchCount = 0;
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			fetchCount++;
			return answer(providersDevCatalog({ "openai/gpt-5.6-sol": { price: { input: 5, output: 30 } } }));
		});

		try {
			const catalog1 = await fetchPriceCatalog(tempDir);
			expect(fetchCount).toBe(1);
			expect(matchModelPrice("gpt-5.6-sol", catalog1).input).toBe(5);
			expect(readFileSync(join(tempDir, "tmp", "providers-dev-prices.json"), "utf8")).toContain('"gpt-5.6-sol"');

			// Within 24 hours the copy on disk serves, without a request.
			const catalog2 = await fetchPriceCatalog(tempDir);
			expect(fetchCount).toBe(1);
			expect(matchModelPrice("gpt-5.6-sol", catalog2).input).toBe(5);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("falls back to the copy on disk, however old, when providers.dev cannot be reached; else 0", async () => {
		const tempDir = tempAgentDir();
		let shouldFail = false;
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			if (shouldFail) throw new Error("Network offline");
			return answer(providersDevCatalog({ "openai/gpt-5.6-sol": { price: { input: 5, output: 30 } } }));
		});

		try {
			await fetchPriceCatalog(tempDir);
			shouldFail = true;
			const catalog = await fetchPriceCatalog(tempDir, true);
			expect(matchModelPrice("gpt-5.6-sol", catalog).input).toBe(5);
			const none = await fetchPriceCatalog(tempAgentDir(), true);
			expect(matchModelPrice("gpt-5.6-sol", none)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		} finally {
			fetchMock.mockRestore();
		}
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

describe("config and auth file helpers", () => {
	it("loads empty config when file is missing", () => {
		const agentDir = tempAgentDir();
		expect(loadConfigFile(agentDir)).toEqual({});
	});

	it("saves and merges config file", () => {
		const agentDir = tempAgentDir();
		saveConfigFile(agentDir, { baseUrl: "http://a", apiKey: "k1", fast: true });
		saveConfigFile(agentDir, { apiKey: "k2", providerName: "CPA" });

		const loaded = loadConfigFile(agentDir);
		expect(loaded).toEqual({
			baseUrl: "http://a",
			apiKey: "k2",
			providerName: "CPA",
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

	it("loads oauth auth connection metadata", () => {
		const agentDir = tempAgentDir();
		writeFileSync(
			join(agentDir, AUTH_FILE_NAME),
			JSON.stringify({
				provimux: {
					type: "oauth",
					access: "sk-test",
					refresh: encodeRefreshMeta("http://127.0.0.1:8317"),
				},
			}),
			"utf8",
		);

		expect(loadAuthConnection(agentDir, "provimux")).toEqual({
			apiKey: "sk-test",
			baseUrl: "http://127.0.0.1:8317",
		});
	});

	it("loads api_key auth connection", () => {
		const agentDir = tempAgentDir();
		writeFileSync(
			join(agentDir, AUTH_FILE_NAME),
			JSON.stringify({
				provimux: {
					type: "api_key",
					key: "plain-key",
				},
			}),
			"utf8",
		);

		expect(loadAuthConnection(agentDir, "provimux")).toEqual({
			apiKey: "plain-key",
		});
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

	it("resolves identity defaults", () => {
		const agentDir = tempAgentDir();
		const identity = resolveIdentity(agentDir);
		expect(identity).toEqual({
			providerId: DEFAULT_PROVIDER_ID,
			providerName: DEFAULT_PROVIDER_NAME,
		});
		expect(DEFAULT_BASE_URL).toBe("http://127.0.0.1:8317");
	});

	it("shows the provider as Provimux by default; a name in the file or PROVIMUX_PROVIDER_NAME is kept", () => {
		const previous = process.env.PROVIMUX_PROVIDER_NAME;
		delete process.env.PROVIMUX_PROVIDER_NAME;
		try {
			expect(DEFAULT_PROVIDER_NAME).toBe("Provimux");
			const agentDir = tempAgentDir();
			expect(resolveIdentity(agentDir).providerName).toBe("Provimux");
			saveConfigFile(agentDir, { providerName: "CLIProxyAPI" });
			expect(resolveIdentity(agentDir).providerName).toBe("CLIProxyAPI");
			saveConfigFile(agentDir, { providerName: "CPA" });
			expect(resolveIdentity(agentDir).providerName).toBe("CPA");
			process.env.PROVIMUX_PROVIDER_NAME = "Acme";
			expect(resolveIdentity(agentDir).providerName).toBe("Acme");
		} finally {
			if (previous === undefined) {
				delete process.env.PROVIMUX_PROVIDER_NAME;
			} else {
				process.env.PROVIMUX_PROVIDER_NAME = previous;
			}
		}
	});

	describe("the provider id", () => {
		const ENV_VALUES: Array<string | undefined> = [undefined, "", "   ", "provimux", " provimux ", "acme", " acme "];
		/** `absent`: no provimux.json; `broken`: not JSON; `none`: a file without providerId; anything else: the value. */
		const FILE_VALUES: unknown[] = [
			"absent",
			"broken",
			"none",
			"",
			"  ",
			"provimux",
			" provimux ",
			"Acme",
			"acme",
			123,
			null,
		];
		const AUTH_ENTRIES = [undefined, "provimux", "acme"];

		/** The rule: a non-blank PROVIMUX_PROVIDER_ID; else a non-blank file value; else provimux. */
		function expected(env: string | undefined, file: unknown): string {
			if (env?.trim()) return env.trim();
			if (!["absent", "broken", "none"].includes(file as string) && typeof file === "string" && file.trim()) {
				return file.trim();
			}
			return "provimux";
		}

		function withEnv<T>(name: string, value: string | undefined, run: () => T): T {
			const previous = process.env[name];
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
			try {
				return run();
			} finally {
				if (previous === undefined) delete process.env[name];
				else process.env[name] = previous;
			}
		}

		it("is provimux by default", () => {
			expect(DEFAULT_PROVIDER_ID).toBe("provimux");
		});

		it("every combination of PROVIMUX_PROVIDER_ID, the file's providerId and a stored login", () => {
			let cases = 0;
			for (const env of ENV_VALUES) {
				for (const file of FILE_VALUES) {
					for (const authEntry of AUTH_ENTRIES) {
						const agentDir = tempAgentDir();
						const configPath = join(agentDir, CONFIG_FILE_NAME);
						if (file === "broken") writeFileSync(configPath, "{not-json\n", "utf8");
						else if (file === "none") writeFileSync(configPath, '{ "apiKey": "k" }\n', "utf8");
						else if (file !== "absent")
							writeFileSync(configPath, JSON.stringify({ providerId: file, apiKey: "k" }), "utf8");
						if (authEntry) {
							writeFileSync(
								join(agentDir, AUTH_FILE_NAME),
								JSON.stringify({ [authEntry]: { type: "api_key", key: "stored" } }),
								"utf8",
							);
						}
						const identity = withEnv("PROVIMUX_PROVIDER_ID", env, () => resolveIdentity(agentDir));
						expect(identity.providerId, JSON.stringify({ env, file, authEntry })).toBe(expected(env, file));
						cases++;
					}
				}
			}
			expect(cases).toBe(ENV_VALUES.length * FILE_VALUES.length * AUTH_ENTRIES.length);
		});

		it("the owner's setup: providerId provimux, apiKey and baseUrl in the file, no login: provimux, from the file", () => {
			const unset = <T>(run: () => T) =>
				withEnv("PROVIMUX_BASE_URL", undefined, () => withEnv("PROVIMUX_API_KEY", undefined, run));
			unset(() =>
				withEnv("PROVIMUX_PROVIDER_ID", undefined, () => {
					const agentDir = tempAgentDir();
					writeFileSync(
						join(agentDir, CONFIG_FILE_NAME),
						JSON.stringify({
							baseUrl: "http://127.0.0.1:9",
							apiKey: "file-key",
							apiKeyFor: "http://127.0.0.1:9",
							providerId: "provimux",
						}),
						"utf8",
					);
					const { providerId } = resolveIdentity(agentDir);
					expect(providerId).toBe("provimux");
					expect(resolveConnection(agentDir, providerId)).toMatchObject({
						baseUrlInput: "http://127.0.0.1:9",
						apiKey: "file-key",
					});
				}),
			);
		});

		it("a login stored only under another id is not read for provimux; PROVIMUX_PROVIDER_ID naming it reads it (unbound until /login)", () => {
			const agentDir = tempAgentDir();
			writeFileSync(
				join(agentDir, AUTH_FILE_NAME),
				JSON.stringify({
					acme: { type: "oauth", access: "acme-key", refresh: encodeRefreshMeta("http://127.0.0.1:9") },
				}),
				"utf8",
			);
			withEnv("PROVIMUX_API_KEY", undefined, () => {
				withEnv("PROVIMUX_PROVIDER_ID", undefined, () => {
					const { providerId } = resolveIdentity(agentDir);
					expect(providerId).toBe("provimux");
					expect(resolveConnectionStatus(agentDir, providerId)).toMatchObject({ connection: null });
					expect(resolveConnectionStatus(agentDir, providerId).unboundKey).toBeUndefined();
				});
				withEnv("PROVIMUX_PROVIDER_ID", "acme", () => {
					const { providerId } = resolveIdentity(agentDir);
					expect(providerId).toBe("acme");
					// Read for acme: a login key with no apiKeyFor is unbound, sent nowhere until /login binds it.
					expect(resolveConnectionStatus(agentDir, providerId)).toMatchObject({
						connection: null,
						unboundKey: true,
					});
				});
			});
		});

		it("the id and name /login writes to the file are read as written", () => {
			withEnv("PROVIMUX_PROVIDER_ID", undefined, () => {
				const agentDir = tempAgentDir();
				saveConfigFile(agentDir, { providerId: "provimux", providerName: "Provimux" });
				expect(resolveIdentity(agentDir)).toEqual({ providerId: "provimux", providerName: "Provimux" });
				saveConfigFile(agentDir, { providerId: "provimux", providerName: "CLIProxyAPI" });
				expect(resolveIdentity(agentDir)).toEqual({ providerId: "provimux", providerName: "CLIProxyAPI" });
				saveConfigFile(agentDir, { providerId: "acme" });
				expect(resolveIdentity(agentDir).providerId).toBe("acme");
			});
		});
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

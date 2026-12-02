import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AUTH_FILE_NAME,
	buildThinkingLevelMap,
	CONFIG_FILE_NAME,
	type CodexClientModel,
	DEFAULT_BASE_URL,
	DEFAULT_PROVIDER_ID,
	DEFAULT_PROVIDER_NAME,
	decodeRefreshMeta,
	encodeRefreshMeta,
	firstNonEmpty,
	inputKindsOf,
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
	toPiModel,
	UNKNOWN_OUTPUT,
	UNKNOWN_VALUES,
	UNKNOWN_WINDOW,
	ZERO_COST,
} from "../extensions/lib.ts";
import type { RegisteredValues } from "../extensions/registered.ts";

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

/** providers.dev's values for a model, as registered.ts gives them; unknown where not given. */
const values = (given: Partial<RegisteredValues>): RegisteredValues => ({ ...UNKNOWN_VALUES, ...given });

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
				price: { input: 1.25, output: 10, cache_read: 0.125, cache_write: null },
				window: 272000,
				max_output: 128000,
				reasoning_levels: ["none", "high"],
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
		// Levels not known: reasoning with every level offered, and the mark; no effort is sent (levels-unknown.ts).
		expect(model).toMatchObject({ reasoning: true, levelsUnknown: true });
		expect(model?.input).toEqual(["text"]);
	});

	it("compat.supportsMidConvoEffort is providers.dev's effort_updates; unknown: Pi's own (no switch); the gateway's flag is not read", () => {
		const levels = (effort_updates: boolean | null) =>
			values({ reasoning_levels: ["high"], effort_updates, max_output: 128_000 });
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
			toPiModel({ slug: "m" }, values({ reasoning_levels: ["low", "high"], default_effort: "high" }))
				?.reasoningDefault,
		).toBe("high");
		expect(toPiModel({ slug: "m" }, values({ reasoning_levels: ["low"] }))).not.toHaveProperty("reasoningDefault");
		expect(toPiModel({ slug: "m" }, values({ default_effort: "high" }))).not.toHaveProperty("reasoningDefault");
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

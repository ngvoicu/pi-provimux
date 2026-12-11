/** Primary-group virtual-model registration, upstream Pi wire-format selection, cache repricing, and null-entry settlement. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachConfirmedAttempt, type ConfirmedAttempt } from "../extensions/attempt-tracker.ts";
import { ProactiveCompactionController } from "../extensions/auto-compact.ts";
import {
	ANTHROPIC_MESSAGES_API,
	type ClaudeMessagesMode,
	OPENAI_RESPONSES_API,
	PROVIDER_ID,
} from "../extensions/config.ts";
import { type GatewayAccount, parseGatewayAccounts } from "../extensions/gateway.ts";
import {
	buildClaudeFormatCatalog,
	claudeFormatFor,
	loadMappedModels,
	openaiFormatFor,
	uniqueExpectedModel,
} from "../extensions/model-map.ts";
import { repriceAt } from "../extensions/models-cache.ts";
import type { ReadingsCatalog, Ref } from "../extensions/readings/index.ts";
import { registerAnswerSettlement, settleConfirmedAttempt, UNKNOWN_COST } from "../extensions/settle.ts";
import { catalogOf, exampleDataset, readingOf } from "./providers-dev-fixture.ts";
import { answeredAttempt, marker, servedRow } from "./provimux-fixture.ts";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const FABLE_SUB = "claude-subscription/claude-fable-5-2" as Ref;
const FABLE_API = "anthropic/claude-fable-5-2" as Ref;
const OPUS_SUB = "claude-subscription/claude-opus-5-5" as Ref;
const SONNET_SUB = "claude-subscription/claude-sonnet-5-5" as Ref;
const SOL_API = "openai/gpt-6.2-sol" as Ref;
const SOL_61_API = "openai/gpt-6.1-sol" as Ref;
const HOUR = { "cache.retention": "1h" };

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function liveCatalog(): ReadingsCatalog {
	const data = exampleDataset();
	for (const ref of [FABLE_SUB, FABLE_API, OPUS_SUB, SONNET_SUB]) {
		const rd = readingOf(data, ref) as unknown as {
			apis: Record<
				string,
				{ effort_levels: string[] | null; effort_default: string | null; effort_updates: boolean | null }
			>;
			cache: {
				profiles: Record<string, { retention_s: number; rely_on_s: number; through: Record<string, number> }>;
			};
		};
		for (const api of Object.keys(rd.apis)) {
			rd.apis[api] = { ...rd.apis[api]!, effort_levels: [...LEVELS], effort_default: "high", effort_updates: true };
		}
		if (rd.cache.profiles["1h"]) {
			rd.cache.profiles["1h"] = { ...rd.cache.profiles["1h"], retention_s: 3600, rely_on_s: 3600, through: {} };
		}
	}
	const sol = readingOf(data, SOL_API) as unknown as {
		limits: { input_window: number | null; max_output: number | null };
	};
	sol.limits.input_window = 921_511;
	return catalogOf(data);
}

function acct(spec: {
	model?: string;
	seed: string;
	provider: string;
	kind: "oauth" | "apikey";
	priority: number;
	host?: string | null;
	expected?: string | null;
	answered?: string[];
	adds?: Record<string, string> | null;
}): GatewayAccount {
	const model = spec.model ?? "m";
	return parseGatewayAccounts(
		[
			servedRow(
				{
					provider: spec.provider,
					kind: spec.kind,
					priority: spec.priority,
					host: spec.host ?? null,
					account: marker(spec.seed),
					answered: spec.answered ?? [],
					expected: spec.expected ?? null,
					adds: spec.adds === undefined ? {} : spec.adds,
				},
				spec.seed,
				model,
			),
		],
		model,
	)[0]!;
}

async function loadModels(
	entries: Array<{ id: string; owned_by?: string; accounts: GatewayAccount[] }>,
	opts: { claudeMode?: ClaudeMessagesMode; catalog?: ReadingsCatalog; seenRefs?: string[] } = {},
) {
	const cat = opts.catalog ?? liveCatalog();
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		if (url.includes("client_version")) return Response.json({ models: entries.map((e) => ({ slug: e.id })) });
		throw new Error(`unexpected fetch: ${url}`);
	});
	return loadMappedModels(
		"http://127.0.0.1:18531",
		"sk-test",
		false,
		undefined,
		undefined,
		opts.claudeMode ?? "auto",
		{
			readSources: async () => ({
				protocol: { supported: true, version: 3 },
				read: true,
				keeperPinSupported: true,
				owners: new Map(entries.flatMap((e) => (e.owned_by ? [[e.id, e.owned_by] as const] : []))),
				accounts: new Map(entries.map((e) => [e.id, e.accounts])),
			}),
			catalog: async (refs) => {
				opts.seenRefs?.push(...refs);
				return cat;
			},
		},
	);
}

describe("primary-group registration for multi-priority routes", () => {
	it("registers 2x claude at -13 cleanly despite unknown devin (-14) and antigravity (-16) fallbacks", async () => {
		const id = "claude-fable-5-2";
		const accounts = [
			acct({
				model: id,
				seed: "c1",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: FABLE_SUB,
				adds: HOUR,
			}),
			acct({
				model: id,
				seed: "c2",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: FABLE_SUB,
				adds: HOUR,
			}),
			acct({ model: id, seed: "d1", provider: "devin", kind: "oauth", priority: -14, expected: null }),
			acct({ model: id, seed: "a1", provider: "antigravity", kind: "oauth", priority: -16, expected: null }),
		];
		const loaded = await loadModels([{ id, owned_by: "anthropic", accounts }]);
		const model = loaded.models[0]!;
		expect(model).toMatchObject({
			id,
			api: ANTHROPIC_MESSAGES_API,
			reasoning: true,
			reasoningDefault: "high",
			promptCache: { short: 3600, long: 3600 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			entries: [FABLE_SUB],
		});
		expect(getSupportedThinkingLevels(model as never)).toEqual(LEVELS);
		expect(model.route).toHaveLength(4);
		expect(model.route).toEqual(accounts);
		expect(model.name).toContain("fallback");
	});

	it("still prefetches lower-priority fallback refs for catalog readiness", async () => {
		const id = "claude-fable-5-2";
		const seenRefs: string[] = [];
		const accounts = [
			acct({
				model: id,
				seed: "c1",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: FABLE_SUB,
				adds: HOUR,
			}),
			acct({ model: id, seed: "k1", provider: "claude", kind: "apikey", priority: -14, expected: FABLE_API }),
		];
		await loadModels([{ id, owned_by: "anthropic", accounts }], { seenRefs });
		expect(seenRefs.sort()).toEqual([FABLE_API, FABLE_SUB]);
	});

	it("fails closed when an unknown account ties at the highest priority (-13)", async () => {
		const id = "claude-fable-5-2";
		const accounts = [
			acct({
				model: id,
				seed: "c1",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: FABLE_SUB,
				adds: HOUR,
			}),
			acct({ model: id, seed: "a1", provider: "antigravity", kind: "oauth", priority: -13, expected: null }),
		];
		const model = (await loadModels([{ id, owned_by: "anthropic", accounts }])).models[0]!;
		expect(model.api).toBeUndefined();
		expect(model.reasoning).toBe(false);
		expect(model.contextWindow).toBe(0);
		expect(model.maxTokens).toBe(0);
		expect(model.promptCache).toBeUndefined();
	});
});

describe("renamed virtual model wire-format detection", () => {
	it("upgrades renamed Claude alias 'fable' to anthropic-messages for claude-subscription (including mixed owner and lower-priority fallbacks)", async () => {
		for (const owned_by of ["anthropic", "provimux", undefined]) {
			const accounts = [
				acct({
					model: "fable",
					seed: "c1",
					provider: "claude",
					kind: "oauth",
					priority: -13,
					expected: FABLE_SUB,
					adds: HOUR,
				}),
				acct({ model: "fable", seed: "d1", provider: "devin", kind: "oauth", priority: -14, expected: null }),
			];
			const model = (await loadModels([{ id: "fable", owned_by, accounts }])).models[0]!;
			expect(model).toMatchObject({
				id: "fable",
				api: ANTHROPIC_MESSAGES_API,
				promptCache: { short: 3600, long: 3600 },
				reasoning: true,
				reasoningDefault: "high",
				compat: { supportsMidConvoEffort: true },
			});
			expect(model.route).toHaveLength(2);
		}
	});

	it("upgrades renamed Claude alias 'fable' when tied across claude-subscription and anthropic refs for the same model", async () => {
		const accounts = [
			acct({
				model: "fable",
				seed: "c1",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: FABLE_SUB,
				adds: HOUR,
			}),
			acct({
				model: "fable",
				seed: "k1",
				provider: "claude",
				kind: "apikey",
				priority: -13,
				expected: FABLE_API,
				adds: HOUR,
			}),
		];
		const model = (await loadModels([{ id: "fable", owned_by: "anthropic", accounts }])).models[0]!;
		expect(model).toMatchObject({
			id: "fable",
			api: ANTHROPIC_MESSAGES_API,
			promptCache: { short: 3600, long: 3600 },
			reasoning: true,
			reasoningDefault: "high",
			compat: { supportsMidConvoEffort: true },
		});
	});

	it("respects claudeMessages=off for renamed Claude aliases", async () => {
		const accounts = [
			acct({
				model: "fable",
				seed: "c1",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: FABLE_SUB,
				adds: HOUR,
			}),
		];
		const model = (await loadModels([{ id: "fable", owned_by: "anthropic", accounts }], { claudeMode: "off" }))
			.models[0]!;
		expect(model.api).toBeUndefined();
		expect(model.promptCache).toBeUndefined();
	});

	it("keeps a renamed Claude alias off anthropic-messages when tied top-priority accounts mix upstream models", async () => {
		const accounts = [
			acct({
				model: "mix",
				seed: "c1",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: OPUS_SUB,
				adds: HOUR,
			}),
			acct({
				model: "mix",
				seed: "c2",
				provider: "claude",
				kind: "oauth",
				priority: -13,
				expected: SONNET_SUB,
				adds: HOUR,
			}),
		];
		const model = (await loadModels([{ id: "mix", owned_by: "anthropic", accounts }])).models[0]!;
		expect(model.api).toBeUndefined();
		expect(model.promptCache).toBeUndefined();
	});

	it("keeps vendor-prefixed ids on the Codex format", async () => {
		const devinId = "devin/claude-fable-5-2";
		const devinAcct = acct({
			model: devinId,
			seed: "d1",
			provider: "devin",
			kind: "oauth",
			priority: -13,
			expected: "devin/claude-fable-5-2",
		});
		const claudeCatalog = buildClaudeFormatCatalog([
			{ id: "claude-fable-5-2", compat: { forceAdaptiveThinking: true } },
		]);
		const openaiCatalog = buildClaudeFormatCatalog([{ id: "gpt-6.2-sol", compat: { supportsStrictMode: true } }]);
		expect(claudeFormatFor(devinId, new Map([[devinId, "devin"]]), claudeCatalog, [devinAcct])).toBeUndefined();
		expect(claudeFormatFor(devinId, new Map([[devinId, "anthropic"]]), claudeCatalog, [devinAcct])).toBeUndefined();
		const claudeAcctOnPrefixed = acct({
			model: devinId,
			seed: "c1",
			provider: "claude",
			kind: "oauth",
			priority: -13,
			expected: FABLE_SUB,
		});
		expect(
			claudeFormatFor(devinId, new Map([[devinId, "anthropic"]]), claudeCatalog, [claudeAcctOnPrefixed]),
		).toBeUndefined();
		const openaiKeyOnPrefixed = acct({
			model: "openai/gpt-6.2-sol",
			seed: "o1",
			provider: "codex",
			kind: "apikey",
			priority: -13,
			host: "api.openai.com",
			expected: SOL_API,
		});
		expect(openaiFormatFor("openai/gpt-6.2-sol", [openaiKeyOnPrefixed], openaiCatalog)).toBeUndefined();
	});

	it("handles renamed OpenAI alias 'sol' across API-key primary, mixed top priority, and Codex OAuth primary with fallback", async () => {
		const apiKey = acct({
			model: "sol",
			seed: "k1",
			provider: "codex",
			kind: "apikey",
			priority: -13,
			host: "api.openai.com",
			expected: SOL_API,
		});
		const apiKey61 = acct({
			model: "sol",
			seed: "k2",
			provider: "codex",
			kind: "apikey",
			priority: -13,
			host: "api.openai.com",
			expected: SOL_61_API,
		});
		const oauthTied = acct({
			model: "sol",
			seed: "o1",
			provider: "codex",
			kind: "oauth",
			priority: -13,
			expected: SOL_API,
		});
		const oauthFallback = acct({
			model: "sol",
			seed: "o2",
			provider: "codex",
			kind: "oauth",
			priority: -14,
			expected: SOL_API,
		});
		const devinFallback = acct({
			model: "sol",
			seed: "d1",
			provider: "devin",
			kind: "oauth",
			priority: -14,
			expected: null,
		});

		const keyOnly = (await loadModels([{ id: "sol", owned_by: "openai", accounts: [apiKey, oauthFallback] }]))
			.models[0]!;
		expect(keyOnly.api).toBe(OPENAI_RESPONSES_API);
		expect(keyOnly.route).toHaveLength(2);

		const mixedAuth = (await loadModels([{ id: "sol", owned_by: "openai", accounts: [apiKey, oauthTied] }]))
			.models[0]!;
		expect(mixedAuth.api).toBeUndefined();

		const mixedModels = (await loadModels([{ id: "sol", owned_by: "openai", accounts: [apiKey, apiKey61] }]))
			.models[0]!;
		expect(mixedModels.api).toBeUndefined();

		const oauthPrimary = (await loadModels([{ id: "sol", owned_by: "openai", accounts: [oauthTied, devinFallback] }]))
			.models[0]!;
		expect(oauthPrimary.api).toBeUndefined();
		expect(oauthPrimary.reasoning).toBe(true);
		expect(getSupportedThinkingLevels(oauthPrimary as never)).toEqual(LEVELS);
		expect(oauthPrimary.contextWindow).toBe(921_511);
	});

	it("uniqueExpectedModel fails closed on empty rows, missing entries, disallowed providers, and mixed answered refs", () => {
		const allowed = new Set(["claude-subscription", "anthropic"]);
		const good = acct({ seed: "g", provider: "claude", kind: "oauth", priority: 0, expected: FABLE_SUB });
		const unknown: GatewayAccount = { provider: "claude", kind: "oauth", priority: 0, host: null, forecast: null };
		const devin = acct({
			seed: "d",
			provider: "devin",
			kind: "oauth",
			priority: 0,
			expected: "devin/claude-fable-5-2",
		});
		const mixed = acct({
			seed: "m",
			provider: "claude",
			kind: "oauth",
			priority: 0,
			answered: [OPUS_SUB, SONNET_SUB],
		});
		expect(uniqueExpectedModel(undefined, allowed)).toBeUndefined();
		expect(uniqueExpectedModel([], allowed)).toBeUndefined();
		expect(uniqueExpectedModel([good, unknown], allowed)).toBeUndefined();
		expect(uniqueExpectedModel([devin], allowed)).toBeUndefined();
		expect(uniqueExpectedModel([mixed], allowed)).toBeUndefined();
		expect(uniqueExpectedModel([good], allowed)).toBe("claude-fable-5-2");
	});
});

describe("repriceAt matches primary-group registration", () => {
	it("reprices a multi-priority cached model from forecastAccounts(model.route) and keeps tied unknowns at zero", async () => {
		const data = exampleDataset();
		const cat = catalogOf(data);
		const at = "2027-01-10T06:00:00.000Z";
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(at));
		const primary = acct({
			model: "alias-large",
			seed: "p1",
			provider: "codex",
			kind: "apikey",
			priority: -13,
			expected: "acme/acme-large",
		});
		const unheldFallback = acct({
			model: "alias-large",
			seed: "f1",
			provider: "other",
			kind: "apikey",
			priority: -14,
			expected: "other/unheld-model",
		});
		const tiedUnknown = acct({
			model: "alias-tied",
			seed: "u1",
			provider: "devin",
			kind: "oauth",
			priority: -13,
			expected: null,
		});
		const loaded = await loadModels(
			[
				{ id: "alias-large", accounts: [primary, unheldFallback] },
				{ id: "alias-tied", accounts: [{ ...primary }, tiedUnknown] },
				{ id: "alias-unnamed-primary", accounts: [tiedUnknown, { ...primary, priority: -14 }] },
			],
			{ catalog: cat },
		);
		const staleCost = { input: 99, output: 199, cacheRead: 9, cacheWrite: 19 };
		const cached = {
			...loaded,
			models: loaded.models.map((m) => (m.id === "alias-unnamed-primary" ? m : { ...m, cost: staleCost })),
		};
		const repriced = repriceAt(cached, cat, at);
		expect(repriced.models[0]!.cost).toEqual(loaded.models[0]!.cost);
		expect(repriced.models[0]!.cost.input).toBeGreaterThan(0);
		expect(repriced.models[1]!.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(repriced.models[2]!.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});
});

describe("settlement fails closed when a confirmed Protocol-3 failover receipt has entry: null", () => {
	it("overwrites Pi's registered primary estimate with UNKNOWN_COST and reports priceUnknown=true", () => {
		const cat = liveCatalog();
		const attempt: ConfirmedAttempt = {
			version: 3,
			providerId: "provimux",
			modelId: "claude-fable-5-2",
			registeredApi: ANTHROPIC_MESSAGES_API,
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-09T12:00:00.000Z",
			completedAt: "2026-12-09T12:00:01.000Z",
			receipt: answeredAttempt({ account: marker("devin-fallback"), entry: null, api: "messages" }),
			auth: { provider: "devin", kind: "oauth" },
			sentBody: undefined,
			sentServiceTier: null,
			usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		};
		expect(settleConfirmedAttempt(cat, { ...attempt, receipt: null })).toBeUndefined();
		const settled = settleConfirmedAttempt(cat, attempt)!;
		expect(settled.priceUnknown).toBe(true);
		expect(settled.cost).toEqual(UNKNOWN_COST);

		let handler: ((event: unknown) => unknown) | undefined;
		const pi = { on: (_name: string, fn: (event: unknown) => unknown) => (handler = fn) } as unknown as ExtensionAPI;
		const seen: Array<[string, boolean]> = [];
		registerAnswerSettlement(pi, {
			providerId: "provimux",
			catalog: () => cat,
			adds: () => null,
			onSettled: (id, unknown) => seen.push([id, unknown]),
		});
		const message: Record<string, unknown> = {
			role: "assistant",
			provider: "provimux",
			model: "claude-fable-5-2",
			usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { input: 5, output: 25, total: 30 } },
		};
		attachConfirmedAttempt(message, attempt);
		const out = handler!({ message }) as { message: { usage: { cost: typeof UNKNOWN_COST } } };
		expect(out.message.usage.cost).toEqual(UNKNOWN_COST);
		expect(seen).toEqual([["claude-fable-5-2", true]]);
	});
});

describe("auto-compact under a pi-virtual model", () => {
	const tempDirs: string[] = [];
	function makeTempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop()!;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves the physical model through modelRegistry.find and compacts before its next request", async () => {
		// auto-compact resolves physical model via modelRegistry.find when ctx.model is pi-virtual.
		const dir = makeTempDir("pipmx-virtual-compact-");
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
	});
});

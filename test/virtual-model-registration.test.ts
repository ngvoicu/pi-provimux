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
import { type ListedAccount, parseGatewayAccounts } from "../extensions/gateway.ts";
import { loadMappedModels } from "../extensions/model-map.ts";
import { repriceAt } from "../extensions/models-cache.ts";
import type { Profile, ReadingsCatalog, Ref } from "../extensions/readings/index.ts";
import { registerAnswerSettlement, settleConfirmedAttempt, UNKNOWN_COST } from "../extensions/settle.ts";
import {
	catalogOf,
	exampleDataset,
	type ReadingsDataset,
	readingOf,
	setEffort,
	setRequest,
} from "./providers-dev-fixture.ts";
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

function liveCatalog(edit?: (data: ReadingsDataset) => void): ReadingsCatalog {
	const data = exampleDataset();
	for (const ref of [FABLE_SUB, FABLE_API, OPUS_SUB, SONNET_SUB]) {
		const rd = readingOf(data, ref)!;
		setEffort(rd, { levels: [...LEVELS], default: "high", updates: true });
		const profiles = rd.cache?.profiles as Record<string, Profile> | undefined;
		if (profiles?.["1h"]) {
			const { through: _through, ...measured } = profiles["1h"];
			profiles["1h"] = { ...measured, retention_s: 3600, rely_on_s: 3600 };
		}
	}
	const sol = readingOf(data, SOL_API) as { limits: Record<string, unknown> };
	sol.limits.input_window = { value: 921_511, source: "providers.dev" };
	edit?.(data);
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
}): ListedAccount {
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
	entries: Array<{ id: string; owned_by?: string; accounts: ListedAccount[] }>,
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
				keeperPinFormats: ["messages"],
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
		// The saved route keeps each account, not what the gateway pins on it.
		expect(model.route).toEqual(accounts.map(({ keeperPin: _keeperPin, ...account }) => account));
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

	it("tied top-priority accounts on two upstream models: Messages only where their request facts agree", async () => {
		const claudeOn = (seed: string, expected: Ref) =>
			acct({ model: "mix", seed, provider: "claude", kind: "oauth", priority: -13, expected, adds: HOUR });
		const accounts = [claudeOn("c1", OPUS_SUB), claudeOn("c2", SONNET_SUB)];
		const agreeing = liveCatalog((data) =>
			setRequest(readingOf(data, SONNET_SUB)!, "messages", readingOf(data, OPUS_SUB)!.request!.messages),
		);
		const agreed = (await loadModels([{ id: "mix", accounts }], { catalog: agreeing })).models[0]!;
		expect(agreed).toMatchObject({ api: ANTHROPIC_MESSAGES_API, compat: { forceAdaptiveThinking: true } });
		const differing = (facts: Record<string, unknown>) =>
			liveCatalog((data) =>
				setRequest(readingOf(data, SONNET_SUB)!, "messages", {
					...readingOf(data, OPUS_SUB)!.request!.messages,
					...facts,
				}),
			);
		// A fact they state differently is unknown, and its feature stays off: temperature is never sent.
		const temperature = (await loadModels([{ id: "mix", accounts }], { catalog: differing({ temperature: true }) }))
			.models[0]!;
		expect(temperature).toMatchObject({ api: ANTHROPIC_MESSAGES_API, compat: { supportsTemperature: false } });
		// Thinking types they state differently: no thinking both accept is known, so the Codex format.
		const thinking = differing({ thinking_types: { adaptive: false, enabled: true, disabled: true } });
		const mixed = (await loadModels([{ id: "mix", accounts }], { catalog: thinking })).models[0]!;
		expect(mixed.api).toBeUndefined();
		expect(mixed.promptCache).toBeUndefined();
	});

	it("an id's spelling decides nothing: a vendor-prefixed id goes where its accounts and their readings say", async () => {
		const prefixed = "devin/claude-fable-5-2";
		const onClaude = acct({
			model: prefixed,
			seed: "c1",
			provider: "claude",
			kind: "oauth",
			priority: -13,
			expected: FABLE_SUB,
			adds: HOUR,
		});
		const onDevin = acct({
			model: prefixed,
			seed: "d1",
			provider: "devin",
			kind: "oauth",
			priority: -13,
			expected: "devin/claude-fable-5-2",
		});
		const onKey = acct({
			model: "openai/gpt-6.2-sol",
			seed: "o1",
			provider: "codex",
			kind: "apikey",
			priority: -13,
			host: "api.openai.com",
			expected: SOL_API,
		});
		const [claude, devin, key] = await Promise.all([
			loadModels([{ id: prefixed, owned_by: "devin", accounts: [onClaude] }]),
			loadModels([{ id: prefixed, owned_by: "anthropic", accounts: [onDevin] }]),
			loadModels([{ id: "openai/gpt-6.2-sol", accounts: [onKey] }]),
		]);
		expect(claude.models[0]!.api).toBe(ANTHROPIC_MESSAGES_API);
		expect(devin.models[0]!.api).toBeUndefined();
		expect(key.models[0]!.api).toBe(OPENAI_RESPONSES_API);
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

		// Keys on two OpenAI models whose request facts agree: Responses, with what both state.
		const mixedModels = (await loadModels([{ id: "sol", owned_by: "openai", accounts: [apiKey, apiKey61] }]))
			.models[0]!;
		expect(mixedModels.api).toBe(OPENAI_RESPONSES_API);

		const oauthPrimary = (await loadModels([{ id: "sol", owned_by: "openai", accounts: [oauthTied, devinFallback] }]))
			.models[0]!;
		expect(oauthPrimary.api).toBeUndefined();
		expect(oauthPrimary.reasoning).toBe(true);
		expect(getSupportedThinkingLevels(oauthPrimary as never)).toEqual(LEVELS);
		expect(oauthPrimary.contextWindow).toBe(921_511);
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

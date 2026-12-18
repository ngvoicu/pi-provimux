/** Pi `model.name` from the providers.dev `reading.name` the primary accounts agree on (virtual and regular models). */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayAccount, ListedAccount } from "../extensions/gateway.ts";
import { loadMappedModels, resolvedModelName, toPiModel } from "../extensions/model-map.ts";
import type { Reading, ReadingsCatalog, Ref } from "../extensions/readings/index.ts";
import { catalogOf, exampleDataset, readingOf, withEntry } from "./providers-dev-fixture.ts";
import { marker } from "./provimux-fixture.ts";

const SOL = "openai-codex/gpt-6.2-sol" as Ref;
const OPUS_SUB = "claude-subscription/claude-opus-5-5" as Ref;
const OPUS_OPENROUTER = "openrouter/anthropic/claude-opus-5.5" as Ref;
const OPUS_DEVIN = "devin/claude-opus-5-5" as Ref;
const OPUS_API = "anthropic/claude-opus-5-5" as Ref;
const QWEN = "openrouter/qwen/qwen4-35b-a3b" as Ref;

afterEach(() => vi.restoreAllMocks());

/** The examples, with OpenRouter's Qwen4 and Opus 5.5 entries, which the pinned set does not hold. */
function officialCatalog(): ReadingsCatalog {
	const data = withEntry(withEntry(exampleDataset(), QWEN), OPUS_OPENROUTER, OPUS_API);
	(readingOf(data, QWEN) as { name: string }).name = "Qwen4 35B-A3B";
	(readingOf(data, OPUS_OPENROUTER) as { name: string }).name = "Claude Opus 5.5";
	return catalogOf(data);
}

type Source = "sub-claude" | "sub-codex" | "openrouter";
const SOURCES: Record<Source, Pick<GatewayAccount, "provider" | "kind" | "host">> = {
	"sub-claude": { provider: "claude", kind: "oauth", host: null },
	"sub-codex": { provider: "codex", kind: "oauth", host: null },
	openrouter: { provider: "openai-compatible-openrouter", kind: "apikey", host: "openrouter.ai" },
};

function acct(
	model: string,
	source: Source,
	opts: { expected?: Ref | null; answered?: Ref[]; priority?: number; disclosed?: boolean } = {},
): ListedAccount {
	const seed = `${model}-${source}-${opts.priority ?? 0}-${opts.expected ?? opts.answered?.join() ?? "none"}`;
	return {
		...SOURCES[source],
		priority: opts.priority ?? 0,
		forecast:
			opts.disclosed === false
				? null
				: {
						gateway_protocol: 3,
						account: marker(seed),
						model,
						answered: opts.answered ?? [],
						expected: opts.expected ?? null,
						adds: {},
						billing_mode: null,
					},
		keeperPin: [],
	};
}

type Listed = { slug: string; display_name?: string; supports_decisions?: true; accounts: ListedAccount[] };

async function namesOf(listed: Listed[], catalog = officialCatalog()): Promise<Record<string, string>> {
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		if (url.includes("client_version")) {
			return Response.json({ models: listed.map(({ accounts: _a, ...model }) => model) });
		}
		throw new Error(`unexpected fetch: ${url}`);
	});
	const loaded = await loadMappedModels("http://127.0.0.1:18531", "sk-test", false, undefined, undefined, "off", {
		readSources: async () => ({
			protocol: { supported: true, version: 3 },
			read: true,
			keeperPinFormats: ["messages"],
			owners: new Map(),
			accounts: new Map(listed.map((model) => [model.slug, model.accounts])),
		}),
		catalog: async () => catalog,
	});
	return Object.fromEntries(loaded.models.map((model) => [model.id, model.name]));
}

describe("registered names from providers.dev readings", () => {
	it("names a single-account virtual model by the entry it routes to, keeping its id", async () => {
		const names = await namesOf([
			{ slug: "sol", display_name: "sol", accounts: [acct("sol", "sub-codex", { expected: SOL })] },
			{ slug: "fast", display_name: "fast", accounts: [acct("fast", "openrouter", { expected: QWEN })] },
		]);
		expect(names).toEqual({ sol: "GPT-6.2 Sol · OpenAI sub", fast: "Qwen4 35B-A3B · OpenRouter api" });
	});

	it("names a model whose equal-priority accounts reach one model through different entries", async () => {
		const names = await namesOf([
			{
				slug: "opus",
				display_name: "opus",
				accounts: [
					acct("opus", "sub-claude", { expected: OPUS_SUB }),
					acct("opus", "openrouter", { expected: OPUS_OPENROUTER }),
				],
			},
		]);
		expect(names.opus).toBe("Claude Opus 5.5 · Anthropic sub or OpenRouter api");
	});

	it("goes by the primary accounts only: a lower-priority fallback to another model changes nothing", async () => {
		const names = await namesOf([
			{
				slug: "sol",
				display_name: "sol",
				accounts: [
					acct("sol", "sub-codex", { expected: SOL, priority: 5 }),
					acct("sol", "openrouter", { expected: QWEN, priority: 1 }),
				],
			},
		]);
		expect(names.sol).toBe("GPT-6.2 Sol · OpenAI sub, fallback OpenRouter api");
	});

	it("keeps the gateway's name when equal-priority accounts reach different models", async () => {
		const names = await namesOf([
			{
				slug: "smart",
				display_name: "smart",
				accounts: [
					acct("smart", "sub-claude", { expected: OPUS_SUB }),
					acct("smart", "sub-codex", { expected: SOL }),
				],
			},
		]);
		expect(names.smart).toBe("smart · Anthropic sub or OpenAI sub");
	});

	it("keeps the gateway's name when a primary account names no entry, an unheld one, or is withheld", async () => {
		const names = await namesOf([
			{
				slug: "nothing",
				display_name: "nothing",
				accounts: [acct("nothing", "sub-codex", { expected: null })],
			},
			{
				slug: "unheld",
				display_name: "unheld",
				accounts: [acct("unheld", "sub-codex", { expected: "openai-codex/not-in-the-catalog" as Ref })],
			},
			{
				slug: "partly",
				display_name: "partly",
				accounts: [
					acct("partly", "sub-codex", { expected: SOL }),
					acct("partly", "openrouter", { disclosed: false }),
				],
			},
			{ slug: "bare", accounts: [acct("bare", "sub-codex", { expected: null })] },
		]);
		expect(names).toEqual({
			nothing: "nothing · OpenAI sub",
			unheld: "unheld · OpenAI sub",
			partly: "partly · OpenAI sub or OpenRouter api",
			bare: "bare · OpenAI sub",
		});
	});

	it("keeps the gateway's name on a decisions model", async () => {
		const names = await namesOf([
			{
				slug: "router",
				display_name: "Router",
				supports_decisions: true,
				accounts: [acct("router", "sub-codex", { expected: SOL })],
			},
		]);
		expect(names.router).toBe("Router · OpenAI sub");
	});

	it("names a regular model too, replacing a gateway display name that differs", async () => {
		const names = await namesOf([
			{
				slug: "claude-opus-5-5",
				display_name: "claude-opus-5-5",
				accounts: [acct("claude-opus-5-5", "sub-claude", { expected: OPUS_SUB })],
			},
		]);
		expect(names["claude-opus-5-5"]).toBe("Claude Opus 5.5 · Anthropic sub");
	});
});

describe("resolvedModelName", () => {
	const catalog = officialCatalog();

	it("agrees across every entry the primary accounts name, answered before expected", () => {
		expect(
			resolvedModelName(catalog, [
				acct("m", "sub-claude", { answered: [OPUS_SUB, OPUS_API], expected: SOL }),
				acct("m", "openrouter", { expected: OPUS_OPENROUTER }),
				acct("m", "sub-codex", { expected: OPUS_DEVIN }),
			]),
		).toBe("Claude Opus 5.5");
		expect(resolvedModelName(catalog, [acct("m", "sub-claude", { answered: [OPUS_SUB, SOL] })])).toBeUndefined();
	});

	it("filters to the highest priority itself, wherever the rows are listed", () => {
		const rows = [
			acct("m", "openrouter", { expected: QWEN, priority: -2 }),
			acct("m", "sub-codex", { expected: SOL, priority: 3 }),
			acct("m", "sub-claude", { expected: null, priority: 1 }),
		];
		expect(resolvedModelName(catalog, rows)).toBe("GPT-6.2 Sol");
	});

	it("compares case-insensitively and returns the first name, trimmed", () => {
		const names: Record<string, string> = { "a/one": "  Claude Opus 5.5 ", "b/two": "claude OPUS 5.5" };
		const fake = {
			lookup: (ref: Ref) => (Object.hasOwn(names, ref) ? ({ name: names[ref] } as Reading) : undefined),
		} as unknown as ReadingsCatalog;
		const rows = [
			acct("m", "sub-claude", { expected: "a/one" as Ref }),
			acct("m", "openrouter", { expected: "b/two" as Ref }),
		];
		expect(resolvedModelName(fake, rows)).toBe("Claude Opus 5.5");
		names["b/two"] = "   ";
		expect(resolvedModelName(fake, rows)).toBeUndefined();
	});

	it("is undefined without accounts", () => {
		expect(resolvedModelName(catalog, [])).toBeUndefined();
	});
});

describe("toPiModel with a resolved name", () => {
	it("uses it before the gateway's names, and ignores it on decisions models", () => {
		expect(
			toPiModel(
				{ slug: "sol", display_name: "sol" },
				undefined,
				undefined,
				undefined,
				"OpenAI sub",
				undefined,
				"GPT-6.2 Sol",
			)?.name,
		).toBe("GPT-6.2 Sol · OpenAI sub");
		expect(
			toPiModel({ slug: "sol" }, undefined, undefined, undefined, undefined, undefined, "GPT-6.2 Sol")?.name,
		).toBe("GPT-6.2 Sol");
		expect(
			toPiModel({ slug: "sol", display_name: "sol" }, undefined, undefined, undefined, "OpenAI sub", undefined, " ")
				?.name,
		).toBe("sol · OpenAI sub");
		expect(
			toPiModel(
				{ slug: "router", display_name: "Router", supports_decisions: true },
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				"GPT-6.2 Sol",
			)?.name,
		).toBe("Router");
	});

	it("is read from the readings alone: the resolver holds no provider or model id", () => {
		const source = readFileSync(new URL("../extensions/model-map.ts", import.meta.url), "utf8");
		const body = source.slice(
			source.indexOf("export function resolvedModelName"),
			source.indexOf("export function toPiModel"),
		);
		expect(body.length).toBeGreaterThan(0);
		expect(body.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/["'`]/);
	});
});

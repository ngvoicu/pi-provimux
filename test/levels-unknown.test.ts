/**
 * What a user is told of models whose values are unknown (the load's lines, the footer's), and the options and
 * registration of a model of unknown levels. Through Pi's session: levels-unknown-pi.test.ts; Pi's own adapters:
 * levels-unknown-adapters.test.ts; the one-shot refusal and the lines through Pi's CLI: cli.test.ts.
 */
import { describe, expect, it } from "vitest";
import { answeredStatus } from "../extensions/answered-footer.ts";
import {
	asRegistered,
	levelsStatus,
	levelsUnknownOptions,
	unnamedAccountLines,
	withoutLevelOptions,
} from "../extensions/levels-unknown.ts";
import { toPiModel, UNKNOWN_VALUES, unnamedAccountsOf } from "../extensions/lib.ts";
import type { Account } from "../extensions/sources.ts";

const account = (priority: number, names: boolean, marker = `m${priority}`): Account => ({
	provider: "devin",
	kind: "oauth",
	priority,
	account: marker,
	...(names ? { answered: ["devin/x"] } : {}),
});

describe("which models have an account that names no entry", () => {
	it("one tried first; only a fallback; none; an expected entry names one", () => {
		const accounts = new Map<string, Account[]>([
			["first", [account(1, false), account(0, true)]],
			["tied", [account(1, true), account(1, false)]],
			["fallback", [account(1, true), account(0, false)]],
			["named", [account(1, true), account(0, true)]],
			["expected", [{ ...account(1, false), expected: "devin/x" }]],
			["unlisted", []],
		]);
		expect(unnamedAccountsOf([...accounts.keys()], accounts)).toEqual({
			first: ["first", "tied"],
			fallback: ["fallback"],
		});
	});
});

describe("the lines said once per load", () => {
	it("the two lines, with how many of how many and the first eight ids", () => {
		const ids = Array.from({ length: 10 }, (_, i) => `m${i}`);
		expect(unnamedAccountLines({ first: ids, fallback: ["f1"] }, 12)).toEqual([
			"10 of 12 models have an account the server tries first that names no providers.dev entry yet: m0, m1, m2, m3, m4, m5, m6, m7 and 2 more. Their window, output limit, price and thinking levels are unknown until an answer names the entry; a thinking level you set is kept, and sent from then.",
			"1 of 12 models have a fallback account that names no providers.dev entry: f1. Until an answer of that account names its entry, their values are unknown too (a thinking level you set is kept, and not sent), and Fast is not offered on them.",
		]);
		expect(unnamedAccountLines({ first: [], fallback: [] }, 3)).toEqual([]);
		expect(unnamedAccountLines(undefined, 3)).toEqual([]);
	});
});

describe("the footer", () => {
	it("while the model's levels are unknown, its level is said not to be sent; else nothing", () => {
		expect(levelsStatus(toPiModel({ slug: "swe-2-1" }))).toBe(
			"thinking level not sent: levels unknown until an answer names the model's entry",
		);
		expect(levelsStatus(toPiModel({ slug: "x" }, { ...UNKNOWN_VALUES, entries: ["devin/x"] }))).toBe(
			"thinking level not sent: providers.dev lists no levels for this model",
		);
		expect(levelsStatus(toPiModel({ slug: "x" }, { ...UNKNOWN_VALUES, reasoning_levels: ["low"] }))).toBeUndefined();
		expect(levelsStatus(toPiModel({ slug: "x" }, { ...UNKNOWN_VALUES, reasoning_levels: [] }))).toBeUndefined();
	});

	it("an answer from a fallback that names no entry: its values unknown", () => {
		// The footer's own words, with what index.ts adds when the fallback names none (answered-footer.ts).
		const status = answeredStatus({ kind: "oauth", provider: "antigravity", host: undefined }, true);
		expect(`${status}, values unknown`).toBe("answered: Antigravity sub, values unknown");
	});
});

describe("a model of unknown levels", () => {
	it("is registered as reasoning, every level offered, marked; a listing that says none is known: no reasoning", () => {
		expect(toPiModel({ slug: "x" })).toMatchObject({ reasoning: true, levelsUnknown: true });
		const none = toPiModel({ slug: "x" }, { ...UNKNOWN_VALUES, reasoning_levels: [] })!;
		expect(none.reasoning).toBe(false);
		expect(none).not.toHaveProperty("levelsUnknown");
		// No effort switch and no default effort for it: nothing is sent.
		const named = toPiModel(
			{ slug: "x" },
			{ ...UNKNOWN_VALUES, entries: ["devin/x"], effort_updates: true, default_effort: "medium" },
		)!;
		expect(named.compat?.supportsMidConvoEffort).toBeUndefined();
		expect(named).not.toHaveProperty("reasoningDefault");
	});

	it("on the Codex format, it is registered as it is whatever Pi's adapters are; elsewhere only where the wrap is in place", () => {
		const codex = toPiModel({ slug: "x" })!;
		expect(asRegistered(codex, () => false)).toBe(codex);
		const claude = { ...codex, api: "anthropic-messages" };
		expect(asRegistered(claude, () => true)).toBe(claude);
		expect(asRegistered(claude, () => false)).toEqual({
			...codex,
			api: "anthropic-messages",
			reasoning: false,
			levelsUnknown: undefined,
			thinkingLevelMap: undefined,
		});
	});

	it("its options carry no level, and its payload none after every other hook; another model's are untouched", async () => {
		expect(withoutLevelOptions({ reasoning: "high", reasoningEffort: "high", apiKey: "k" })).toEqual({ apiKey: "k" });
		const other = { reasoning: "high", onPayload: () => undefined };
		expect(levelsUnknownOptions({ levelsUnknown: undefined }, other)).toBe(other);
		const options = levelsUnknownOptions(
			{ levelsUnknown: true },
			{
				reasoning: "high",
				onPayload: (payload: Record<string, unknown>) => ({ ...payload, reasoning: { effort: "xhigh" }, other: 1 }),
			},
		) as unknown as { reasoning?: unknown; onPayload: (payload: unknown, model: never) => Promise<unknown> };
		expect(options.reasoning).toBeUndefined();
		expect(await options.onPayload({ model: "x", reasoning: { effort: "high" } }, undefined as never)).toEqual({
			model: "x",
			other: 1,
		});
	});
});

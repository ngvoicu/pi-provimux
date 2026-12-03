// What providers.dev does not publish of a model's effort, as /provimux-refresh's report says it: one line per model,
// what is unknown and what Pi does instead; nothing where both are published.
import { describe, expect, it } from "vitest";
import { effortGapLine, effortGapsReport } from "../extensions/effort-notes.ts";

describe("the effort lines of /provimux-refresh's report", () => {
	it("both unknown, the switch alone, the default alone", () => {
		expect(effortGapLine({ id: "glm-5.1", switchUnknown: true, defaultUnknown: true })).toBe(
			"• glm-5.1: no mid-conversation effort switch and no default effort published. Pi: a change of thinking level is sent as Pi always sends it, not as a mid-conversation switch; each request carries the effort of the level you pick, as Pi builds it, and none is filled in.",
		);
		expect(effortGapLine({ id: "gpt-6.2-astra", switchUnknown: true, defaultUnknown: false })).toBe(
			"• gpt-6.2-astra: no mid-conversation effort switch published. Pi: a change of thinking level is sent as Pi always sends it, not as a mid-conversation switch.",
		);
		expect(effortGapLine({ id: "minimax-m3", switchUnknown: false, defaultUnknown: true })).toBe(
			"• minimax-m3: no default effort published. Pi: each request carries the effort of the level you pick, as Pi builds it, and none is filled in.",
		);
	});

	it("a heading with the count, then every model, none cut; nothing where there is no gap", () => {
		const gaps = Array.from({ length: 12 }, (_, at) => ({
			id: `m${at}`,
			switchUnknown: true,
			defaultUnknown: at % 2 === 0,
		}));
		const lines = effortGapsReport(gaps).split("\n");
		expect(lines[0]).toBe(
			"Effort: providers.dev publishes no effort switch or no default effort for 12 models (nothing is wrong: Pi behaves there as it always did):",
		);
		expect(lines.slice(1).map((line) => line.split(":")[0])).toEqual(gaps.map((gap) => `• ${gap.id}`));
		expect(effortGapsReport([])).toBe("");
		expect(effortGapsReport(undefined)).toBe("");
	});
});

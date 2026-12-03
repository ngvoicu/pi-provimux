/**
 * What providers.dev does not publish of a reasoning model's effort, said where a user looks for it (`/provimux-refresh`'s
 * report), never at start: where the effort switch or the default effort is unknown, Pi behaves as it always did, so
 * nothing is wrong. One line per model: what is unknown, and what Pi does instead.
 */
import type { EffortGap } from "./lib.ts";

/** What Pi does where the switch is unknown: no `supportsMidConvoEffort` is set, so Pi's own way. */
const NO_SWITCH = "a change of thinking level is sent as Pi always sends it, not as a mid-conversation switch";
/** What Pi does where the default effort is unknown: no `reasoningDefault` is set, so nothing is filled in. */
const NO_DEFAULT = "each request carries the effort of the level you pick, as Pi builds it, and none is filled in";

/** One line for one model. */
export function effortGapLine(gap: EffortGap): string {
	const unknown =
		gap.switchUnknown && gap.defaultUnknown
			? "no mid-conversation effort switch and no default effort published"
			: gap.switchUnknown
				? "no mid-conversation effort switch published"
				: "no default effort published";
	const instead = [gap.switchUnknown ? NO_SWITCH : undefined, gap.defaultUnknown ? NO_DEFAULT : undefined]
		.filter((one): one is string => one !== undefined)
		.join("; ");
	return `• ${gap.id}: ${unknown}. Pi: ${instead}.`;
}

/** The report's paragraph on the models' effort; empty where providers.dev publishes both for every reasoning model. */
export function effortGapsReport(gaps: readonly EffortGap[] | undefined): string {
	if (!gaps || gaps.length === 0) return "";
	const models = gaps.length === 1 ? "1 model" : `${gaps.length} models`;
	return [
		`Effort: providers.dev publishes no effort switch or no default effort for ${models} (nothing is wrong: Pi behaves there as it always did):`,
		...gaps.map(effortGapLine),
	].join("\n");
}

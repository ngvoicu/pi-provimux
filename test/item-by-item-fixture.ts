/**
 * The shapes of a gateway model's accounts whose entries state different kinds of input or thinking levels, on
 * fictional entries of the worked examples' dataset: a login first and a key as fallback; two logins and two keys; an
 * entry that states no kinds; entries with no level in common; an account that names no entry, first or as fallback;
 * one account. Fixtures only: no real model, account or price.
 */

import { exampleDataset, type WorkedExamples, withEntry, withServiceTiers } from "./providers-dev-fixture.ts";
import type { RowSpec } from "./provimux-fixture.ts";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];

type Dataset = WorkedExamples["dataset"] & { full?: Record<string, unknown> };

/** The entry `ref`'s listing row (levels, kinds, limits) and safe limits, replacing what it had. */
function listed(
	data: Dataset,
	ref: string,
	row: { levels: string[] | null; kinds: string[] | null; window: number | null; output: number | null },
): void {
	const [provider, ...rest] = ref.split("/");
	const model = rest.join("/");
	let listing = data.listings.find((one) => one.provider === provider);
	if (!listing) {
		listing = { provider, models: [] };
		data.listings.push(listing);
	}
	listing.models = listing.models.filter((one: { id: string }) => one.id !== model);
	listing.models.push({
		id: model,
		entry: { provider, model },
		context_window: row.window,
		max_input: null,
		max_output: row.output,
		input_modalities: row.kinds,
		reasoning: row.levels === null ? null : { supported: true, levels: row.levels },
	});
	const summary = data.summaries.find((one) => one.ref === ref)!;
	summary.safe.input_window = { ...summary.safe.input_window, value: row.window };
	summary.safe.max_output = { ...summary.safe.max_output, value: row.output };
}

/** The entry `ref`'s published rates (base price, or one service tier's) multiplied by `factor`. */
function dearer(data: Dataset, ref: string, factor: number, tier?: string): void {
	const pap = data.summaries.find((one) => one.ref === ref)!.price_at_publication;
	const priced = tier ? pap.service_tiers.find((one: { value: string }) => one.value === tier) : pap;
	for (const rate of priced.rates) rate.amount *= factor;
}

/** The entries of the shapes. */
export const TERRA_LOGIN = "codex-login/terra";
export const TERRA_KEY = "openai-key/terra";
export const OPUS_LOGIN = "claude-login/opus";
export const OPUS_KEY = "anthropic-key/opus";
/** An entry whose listing row states no kinds of input. */
export const NO_KINDS_KEY = "openai-key/terra-nokinds";
/** Two entries with no thinking level in common, and two whose only level in common is off. */
export const LOW_LOGIN = "codex-login/lowonly";
export const HIGH_KEY = "openai-key/highonly";
export const OFF_LOW_LOGIN = "codex-login/offlow";
export const OFF_HIGH_KEY = "openai-key/offhigh";
/** The dropped first-route branch's regressions: a smaller fallback, a login with a small window and a fallback with
 * none published, a fallback with no output cap published. */
export const SMALL_KEY = "anthropic-key/opus-small";
export const SMALL_LOGIN = "claude-login/opus-32k";
export const NO_WINDOW_KEY = "anthropic-key/opus-nowindow";
export const NO_CAP_KEY = "anthropic-key/opus-nocap";

/**
 * The dataset of the shapes:
 * - Terra: the login's entry `low` to `max`, text and image, 920,870 / 128,000; the key's `none` and `low` to `max`,
 *   text, image and pdf, 922,000 / 128,000. Both offer Fast (priority) and Ultra Fast at one base price ($2/$10);
 *   the key's Fast is dearer ($6/$30 against $4/$20). Both summaries publish an effort switch and a default effort
 *   (`effort`, API 1.28.0; their entries in full state the same, as 105.0.15 read it), which Pi is given only for a
 *   model with levels.
 * - Opus: the login's entry (a subscription counted at a reference price) `low` to `max`, text and image, and no
 *   service tier; the key's the same levels, text, image and pdf, at $3/$15, with Fast.
 * - `NO_KINDS_KEY`: Terra's key with no kinds of input stated. `LOW_LOGIN` lists `low`, `HIGH_KEY` `none` and `high`;
 *   `OFF_LOW_LOGIN` `none` and `low`, `OFF_HIGH_KEY` `none` and `high`.
 */
export function itemByItemDataset(): Dataset {
	const data: Dataset = exampleDataset();
	withServiceTiers(data, TERRA_LOGIN);
	withServiceTiers(data, TERRA_KEY);
	listed(data, TERRA_LOGIN, { levels: LEVELS, kinds: ["text", "image"], window: 920_870, output: 128_000 });
	listed(data, TERRA_KEY, {
		levels: ["none", ...LEVELS],
		kinds: ["text", "image", "pdf"],
		window: 922_000,
		output: 128_000,
	});
	dearer(data, TERRA_KEY, 1.5, "priority");
	withEntry(data, OPUS_LOGIN, "acme-plan/acme-large");
	withServiceTiers(data, OPUS_KEY);
	dearer(data, OPUS_KEY, 1.5);
	listed(data, OPUS_LOGIN, { levels: LEVELS, kinds: ["text", "image"], window: 1_000_000, output: 128_000 });
	listed(data, OPUS_KEY, { levels: LEVELS, kinds: ["text", "image", "pdf"], window: 1_000_000, output: 128_000 });
	// The login's entry lists no service tier.
	const login = data.summaries.find((one) => one.ref === OPUS_LOGIN)!;
	const control = login.request_controls.items.find((item: { id: string }) => item.id === "service_tier");
	control.support = "unsupported";
	control.options = [];
	withEntry(data, NO_KINDS_KEY, "acme/acme-large");
	listed(data, NO_KINDS_KEY, { levels: ["none", ...LEVELS], kinds: null, window: 922_000, output: 128_000 });
	for (const [ref, levels] of [
		[LOW_LOGIN, ["low"]],
		[HIGH_KEY, ["none", "high"]],
		[OFF_LOW_LOGIN, ["none", "low"]],
		[OFF_HIGH_KEY, ["none", "high"]],
	] as const) {
		withEntry(data, ref, "acme/acme-large");
		listed(data, ref, { levels: [...levels], kinds: ["text", "image"], window: 400_000, output: 64_000 });
	}
	withServiceTiers(data, SMALL_KEY);
	listed(data, SMALL_KEY, { levels: LEVELS, kinds: ["text", "image", "pdf"], window: 850_000, output: 50_000 });
	withEntry(data, SMALL_LOGIN, "acme-plan/acme-large");
	listed(data, SMALL_LOGIN, { levels: LEVELS, kinds: ["text", "image"], window: 32_000, output: 8_192 });
	withEntry(data, NO_WINDOW_KEY, "acme/acme-large");
	listed(data, NO_WINDOW_KEY, { levels: LEVELS, kinds: ["text", "image", "pdf"], window: null, output: 8_192 });
	withServiceTiers(data, NO_CAP_KEY);
	listed(data, NO_CAP_KEY, { levels: LEVELS, kinds: ["text", "image", "pdf"], window: 1_000_000, output: null });
	const capabilities = { effort_updates: true, reasoning: { default: { type: "effort", value: "medium" } } };
	data.full = { [TERRA_LOGIN]: { capabilities }, [TERRA_KEY]: { capabilities } };
	for (const ref of [TERRA_LOGIN, TERRA_KEY]) {
		const summary = data.summaries.find((one) => one.ref === ref)!;
		summary.effort = { updates: true, default: "medium", default_from: null, apis: [] };
	}
	return data;
}

const login = (entry: string | null, priority: number, provider = "codex"): RowSpec => ({
	provider,
	kind: "oauth",
	priority,
	answered: entry ? [entry] : [],
});
const key = (entry: string | null, priority: number, host = "api.openai.com"): RowSpec => ({
	provider: "openai-compatible-key",
	kind: "apikey",
	priority,
	host,
	answered: entry ? [entry] : [],
});

/** The shapes, by model id: the gateway's rows for each, in the order its list gives them. */
export const SHAPES: Record<string, RowSpec[]> = {
	// A login first, a key as fallback: their entries differ in input kinds and levels.
	"terra-shape": [login(TERRA_LOGIN, 1), key(TERRA_KEY, 0)],
	// The same, each named by the entry the gateway expects (no answer yet).
	"terra-expected": [
		{ ...login(null, 1), expected: TERRA_LOGIN },
		{ ...key(null, 0), expected: TERRA_KEY },
	],
	// The key first, the login as fallback.
	"terra-key-first": [key(TERRA_KEY, 1), login(TERRA_LOGIN, 0)],
	// Two logins sharing the top priority with one entry, two keys under them: kinds differ (pdf), levels alike.
	"opus-shape": [
		login(OPUS_LOGIN, 2, "claude"),
		login(OPUS_LOGIN, 2, "claude"),
		key(OPUS_KEY, 1, "api.anthropic.com"),
		key(OPUS_KEY, 1, "api.anthropic.com"),
	],
	// A fallback whose entry states no kinds of input.
	"no-kinds": [login(TERRA_LOGIN, 1), key(NO_KINDS_KEY, 0)],
	// No level in common.
	"no-common-level": [login(LOW_LOGIN, 1), key(HIGH_KEY, 0)],
	// Off the only level in common.
	"only-off-common": [login(OFF_LOW_LOGIN, 1), key(OFF_HIGH_KEY, 0)],
	// An account that names no entry, tried first.
	"unnamed-first": [login(null, 1), key(TERRA_KEY, 0)],
	// An account that names no entry, as fallback.
	"unnamed-fallback": [login(TERRA_LOGIN, 1), key(null, 0)],
	// One account.
	"one-account": [login(TERRA_LOGIN, 0)],
	// One account, the key's entry (none and pdf stated).
	"one-key": [key(TERRA_KEY, 0)],
};

/**
 * Shapes on Claude ids Pi's catalog holds, so that Claude Auto sends them in the Messages format where it can: two
 * logins and two keys; a smaller fallback; a fallback with no window published; a fallback with no output cap published
 * (both entries offering Fast and Ultra Fast, the login adding the one-hour lifetime).
 */
export const CLAUDE_SHAPES: Record<string, RowSpec[]> = {
	"claude-opus-5-5": SHAPES["opus-shape"]!,
	"claude-sonnet-5-5": [login(OPUS_LOGIN, 1, "claude"), key(SMALL_KEY, 0, "api.anthropic.com")],
	"claude-haiku-5-5": [login(SMALL_LOGIN, 1, "claude"), key(NO_WINDOW_KEY, 0, "api.anthropic.com")],
	"claude-opus-4-8": [
		{ ...login(TERRA_LOGIN, 1, "claude"), adds: { "cache.retention": "1h" } },
		key(NO_CAP_KEY, 0, "api.anthropic.com"),
	],
};

/** The gateway's Codex-client list for the shapes: what it serves and how; none of its values is read. */
export const SHAPES_CODEX_LIST = {
	models: [...Object.keys(SHAPES), ...Object.keys(CLAUDE_SHAPES)].map((slug) => ({ slug, display_name: slug })),
};

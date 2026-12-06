/**
 * The shapes of a gateway model's accounts whose v2 readings state different kinds of input or thinking levels:
 * a login first and a key as fallback; two logins and two keys; an entry with no kinds; entries with no level in common;
 * an account naming no entry, first or as fallback; one account. Fixtures only.
 */
import type { Reading } from "../extensions/readings/index.ts";
import { exampleDataset, readingOf, type V2Dataset, withEntry, withServiceTiers } from "./providers-dev-fixture.ts";
import type { RowSpec } from "./provimux-fixture.ts";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];

interface MutableReading {
	limits: { context: number | null; input_cap: number | null; input_window: number | null; max_output: number | null };
	limit_notes: {
		input_window: {
			source: "providers.dev" | "listing" | "provider-docs" | null;
			date: string | null;
			at_least: boolean | null;
			reason: string | null;
		};
		max_output: {
			source: "providers.dev" | "listing" | "provider-docs" | null;
			date: string | null;
			at_least: boolean | null;
			reason: string | null;
		};
	};
	modalities: { input: string[] | null; output: string[] | null };
	apis: Record<
		string,
		{ effort_levels: string[] | null; effort_default: string | null; effort_updates: boolean | null }
	>;
	offers: Array<{
		id: string;
		position: number;
		name: string | null;
		aliases: string[];
		variants: string[];
		entry: { provider: string; model: string } | null;
		input_modalities: string[] | null;
		output_modalities: string[] | null;
		reasoning: { supported: boolean; levels: string[] | null } | null;
	}>;
	pricing: { rates: { text: Reading["pricing"]["rates"]["text"] } };
	controls: { service_tier: Reading["controls"]["service_tier"] };
}

function listed(
	data: V2Dataset,
	ref: string,
	row: { levels: string[] | null; kinds: string[] | null; window: number | null; output: number | null },
): void {
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	const rd = readingOf(data, ref) as unknown as MutableReading;
	rd.limits = { context: row.window, input_cap: null, input_window: row.window, max_output: row.output };
	rd.limit_notes = {
		input_window: {
			source: row.window !== null ? "providers.dev" : null,
			date: "2026-12-04",
			at_least: false,
			reason: null,
		},
		max_output: {
			source: row.output !== null ? "providers.dev" : null,
			date: "2026-12-04",
			at_least: false,
			reason: null,
		},
	};
	rd.modalities = { input: row.kinds, output: ["text"] };
	for (const api of Object.keys(rd.apis)) {
		rd.apis[api] = { ...rd.apis[api]!, effort_levels: row.levels };
	}
	rd.offers = [
		{
			id: model,
			position: 0,
			name: model,
			aliases: [],
			variants: [],
			entry: { provider, model },
			input_modalities: row.kinds,
			output_modalities: ["text"],
			reasoning: row.levels === null ? null : { supported: true, levels: row.levels },
		},
	];
}

function dearer(data: V2Dataset, ref: string, factor: number, tier?: string): void {
	const rd = readingOf(data, ref) as unknown as MutableReading;
	rd.pricing.rates.text = rd.pricing.rates.text.map((row) => {
		if (tier !== undefined && row.when.service_tier !== tier) return row;
		if (tier === undefined && row.when.service_tier !== undefined && row.when.service_tier !== "standard") return row;
		const v = row.value;
		if (v === null) return row;
		const cw: Record<string, number | null> = {};
		for (const [k, val] of Object.entries(v.cache_write)) cw[k] = val === null ? null : val * factor;
		return {
			...row,
			value: {
				input: v.input === null ? null : v.input * factor,
				output: v.output === null ? null : v.output * factor,
				cache_read: v.cache_read === null ? null : v.cache_read * factor,
				cache_write: cw,
			},
		};
	});
}

export const TERRA_LOGIN = "codex-login/terra";
export const TERRA_KEY = "openai-key/terra";
export const OPUS_LOGIN = "claude-login/opus";
export const OPUS_KEY = "anthropic-key/opus";
export const NO_KINDS_KEY = "openai-key/terra-nokinds";
export const LOW_LOGIN = "codex-login/lowonly";
export const HIGH_KEY = "openai-key/highonly";
export const OFF_LOW_LOGIN = "codex-login/offlow";
export const OFF_HIGH_KEY = "openai-key/offhigh";
export const SMALL_KEY = "anthropic-key/opus-small";
export const SMALL_LOGIN = "claude-login/opus-32k";
export const NO_WINDOW_KEY = "anthropic-key/opus-nowindow";
export const NO_CAP_KEY = "anthropic-key/opus-nocap";

export function itemByItemDataset(): V2Dataset {
	const data = exampleDataset();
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
	const loginRd = readingOf(data, OPUS_LOGIN) as unknown as MutableReading;
	loginRd.controls.service_tier = { support: "unsupported", default: [], options: [] };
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
	for (const ref of [TERRA_LOGIN, TERRA_KEY]) {
		const rd = readingOf(data, ref) as unknown as MutableReading;
		for (const api of Object.keys(rd.apis)) {
			rd.apis[api] = { ...rd.apis[api]!, effort_updates: true, effort_default: "medium" };
		}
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

export const SHAPES: Record<string, RowSpec[]> = {
	"terra-shape": [login(TERRA_LOGIN, 1), key(TERRA_KEY, 0)],
	"terra-expected": [
		{ ...login(null, 1), expected: TERRA_LOGIN },
		{ ...key(null, 0), expected: TERRA_KEY },
	],
	"terra-key-first": [key(TERRA_KEY, 1), login(TERRA_LOGIN, 0)],
	"opus-shape": [
		login(OPUS_LOGIN, 2, "claude"),
		login(OPUS_LOGIN, 2, "claude"),
		key(OPUS_KEY, 1, "api.anthropic.com"),
		key(OPUS_KEY, 1, "api.anthropic.com"),
	],
	"no-kinds": [login(TERRA_LOGIN, 1), key(NO_KINDS_KEY, 0)],
	"no-common-level": [login(LOW_LOGIN, 1), key(HIGH_KEY, 0)],
	"only-off-common": [login(OFF_LOW_LOGIN, 1), key(OFF_HIGH_KEY, 0)],
	"unnamed-first": [login(null, 1), key(TERRA_KEY, 0)],
	"unnamed-fallback": [login(TERRA_LOGIN, 1), key(null, 0)],
	"one-account": [login(TERRA_LOGIN, 0)],
	"one-key": [key(TERRA_KEY, 0)],
};

export const CLAUDE_SHAPES: Record<string, RowSpec[]> = {
	"claude-opus-5-5": SHAPES["opus-shape"]!,
	"claude-sonnet-5-5": [login(OPUS_LOGIN, 1, "claude"), key(SMALL_KEY, 0, "api.anthropic.com")],
	"claude-haiku-5-5": [login(SMALL_LOGIN, 1, "claude"), key(NO_WINDOW_KEY, 0, "api.anthropic.com")],
	"claude-opus-4-8": [
		{ ...login(TERRA_LOGIN, 1, "claude"), adds: { "cache.retention": "1h" } },
		key(NO_CAP_KEY, 0, "api.anthropic.com"),
	],
};

export const SHAPES_CODEX_LIST = {
	models: [...Object.keys(SHAPES), ...Object.keys(CLAUDE_SHAPES)].map((slug) => ({ slug, display_name: slug })),
};

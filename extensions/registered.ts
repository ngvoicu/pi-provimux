/**
 * What this extension registers in Pi for a model, from providers.dev alone, read by providers.dev's rules (reading.ts).
 *
 * - **Which entry.** The entries the gateway names for the model: for each account it may try, in the order its list
 *   gives them, the entries that account's answers named, else the one the gateway states it expects (R2). A gateway
 *   that names none (plain CLIProxyAPI, a Provimux before an answer named one): every value is unknown (D3). Never an
 *   entry worked out from a model's name, its owner, a credential or a host.
 * - **Several entries, not known which serves** (R8): the smallest window and output limit, the dearest whole price.
 * - **The price** (R3 to R5, rows 6 to 10): the entry's own price in effect, by size of request, for the cache lifetime
 *   the request carries (the gateway's where it states one it adds, else Pi's, else the entry's default; unknown, with
 *   no cache-write price, where the gateway says what it adds is unknown), and for a
 *   request that names a service tier (Fast, Ultra Fast), that tier's own published price; none published: unknown.
 * - **The window and the output limit** (rows 12 and 13): the entry's safe values, else the provider's listing (R7).
 * - **Reasoning and kinds of input** (rows 19 and 20): the provider's listing. Several entries behind a gateway's
 *   model whose lists differ: item by item, a kind every entry states and a level every entry lists (`itemByItem`).
 *
 * Unknown is null here, and 0 in Pi's model, which needs a number (lib.ts). `registeredValues` has no side effect:
 * lib.ts registers what it gives, and providers.dev's consistency check (`npm run check:clients`) calls it too.
 */

import { type Dataset, type GatewayAccount, type Route, read, type Situation, type Values } from "./reading.ts";
import type { Account } from "./sources.ts";

export type { Dataset, GatewayAccount, Route, Situation, Values } from "./reading.ts";

/** Pi's thinking levels other than off: a level providers.dev lists and Pi has none for is not offered. */
export const PI_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** The level name of a model's listing that is Pi's "off". */
export const OFF_LEVEL = "none";
/** Pi's kinds of input. */
const PI_INPUT_KINDS = new Set(["text", "image"]);

/** The request format a model is sent in: the Codex Responses format, or Claude's Messages format. */
export type RequestFormat = "responses" | "messages";

/** The values this extension registers for a model, by providers.dev's rules. null = unknown. */
export type RegisteredValues = ReadValues & {
	/**
	 * The service tiers a request may name (row 21): the values of the entries' `service_tier` control, stated for every
	 * request; several entries: what they all state. null: unknown, no tier is offered. An account that may answer and
	 * names no entry (an unnamed fallback): its support is unknown, so null.
	 */
	service_tiers: string[] | null;
	/** Whether the effort may change mid-conversation (row 22), for the format the model is sent in. null: unknown. */
	effort_updates: boolean | null;
	/** The effort of a request that names none (row 23). null: unknown. */
	default_effort: string | null;
};

type ReadValues = Pick<
	Values,
	| "entries"
	| "access"
	| "billing"
	| "price_from"
	| "price"
	| "window"
	| "max_output"
	| "reasoning_levels"
	| "input_kinds"
	| "from_listing"
>;

/**
 * The values pi-provimux registers in Pi for one route in one situation: providers.dev's, read by its rules, kept to
 * what Pi has a place for (its thinking levels, its kinds of input). No side effect.
 */
export function registeredValues(
	data: Dataset,
	route: Route,
	situation: Situation,
	format: RequestFormat = "responses",
): RegisteredValues {
	const values = read(data, route, situation);
	const levels =
		values.reasoning_levels === null
			? itemByItem(data, route, situation, "reasoning_levels", isPiLevel)
			: values.reasoning_levels.filter(isPiLevel);
	return {
		entries: values.entries,
		access: values.access,
		billing: values.billing,
		price_from: values.price_from,
		price: { ...values.price },
		window: values.window,
		max_output: values.max_output,
		reasoning_levels: levels,
		input_kinds:
			values.input_kinds === null
				? itemByItem(data, route, situation, "input_kinds", isPiInputKind)
				: values.input_kinds.filter(isPiInputKind),
		from_listing: [...values.from_listing],
		service_tiers: hasUnnamedAccount(route)
			? null
			: agreed(values.entries.map((ref) => serviceTiersOf(summaryOf(data, ref)))),
		effort_updates: agreed(values.entries.map((ref) => effortUpdatesOf(fullOf(data, ref), format))),
		default_effort: agreed(values.entries.map((ref) => defaultEffortOf(fullOf(data, ref), format))),
	};
}

const isPiLevel = (level: string) => level === OFF_LEVEL || (PI_LEVELS as readonly string[]).includes(level);
const isPiInputKind = (kind: string) => PI_INPUT_KINDS.has(kind);

/**
 * Kinds of input and thinking levels where the entries behind a gateway's model state different lists (the reader's
 * R8 gives unknown): the items every entry states, of those Pi has a place for, in the first entry's order. Each
 * entry's own list is the reader's for that entry alone. Unknown, as the reader gives it, where an account names no
 * entry, where an entry states no list, and where the items in common add nothing to what unknown registers (no kind
 * but text, no level but off). Only what every entry accepts is offered, so no account the gateway falls back to can
 * refuse it.
 */
function itemByItem(
	data: Dataset,
	route: Route,
	situation: Situation,
	field: "input_kinds" | "reasoning_levels",
	kept: (item: string) => boolean,
): string[] | null {
	if (route.kind !== "provimux" || hasUnnamedAccount(route)) return null;
	const lists = route.accounts.flatMap((account) =>
		[...new Set(account.answered.length > 0 ? account.answered : account.expected ? [account.expected] : [])].map(
			(ref) =>
				read(data, { ...route, accounts: [{ ...account, answered: [ref], expected: null }] }, situation)[field],
		),
	);
	if (lists.length === 0 || lists.some((list) => list === null)) return null;
	const [first, ...rest] = (lists as string[][]).map((list) => list.filter(kept));
	const common = [...new Set(first)].filter((item) => rest.every((list) => list.includes(item)));
	return common.some((item) => item !== (field === "input_kinds" ? "text" : OFF_LEVEL)) ? common : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A gateway route with an account that names no entry (no answer named one, none expected): R2's unknown candidate. */
function hasUnnamedAccount(route: Route): boolean {
	return (
		route.kind === "provimux" && route.accounts.some((account) => account.answered.length === 0 && !account.expected)
	);
}

/** What every entry states alike; unknown where one states none or two differ, and with no entry (R8). */
function agreed<T>(values: Array<T | null>): T | null {
	const [first] = values;
	if (first === undefined || first === null) return null;
	return values.every((value) => JSON.stringify(value) === JSON.stringify(first)) ? first : null;
}

function summaryOf(data: Dataset, ref: string): Record<string, unknown> | undefined {
	return (data.summaries as unknown[]).find((one): one is Record<string, unknown> => isRecord(one) && one.ref === ref);
}

/** An entry in full (`/api/v1/entries/{provider}/{model}`'s `entry`), where the dataset holds it. */
function fullOf(data: Dataset, ref: string): Record<string, unknown> | undefined {
	const full = (data as { full?: Record<string, unknown> }).full;
	const entry = full && Object.hasOwn(full, ref) ? full[ref] : undefined;
	return isRecord(entry) ? entry : undefined;
}

/** Row 21: the tiers of the entry's `service_tier` control that hold for every request; none supported: []. */
function serviceTiersOf(summary: Record<string, unknown> | undefined): string[] | null {
	const controls = isRecord(summary?.request_controls) ? summary.request_controls.items : undefined;
	const control = Array.isArray(controls)
		? controls.find((item): item is Record<string, unknown> => isRecord(item) && item.id === "service_tier")
		: undefined;
	if (!control || control.support === "unknown") return null;
	if (control.support !== "supported") return [];
	const options = Array.isArray(control.options) ? control.options : [];
	return options
		.filter((option) => isRecord(option) && typeof option.value === "string" && (option.when ?? null) === null)
		.map((option) => String((option as { value: string }).value))
		.sort();
}

/** The capabilities of an entry for a format: `api.<format>.capabilities` first, then the entry's own. */
function capabilitiesOf(
	entry: Record<string, unknown> | undefined,
	format: RequestFormat,
): Array<Record<string, unknown>> {
	const api = isRecord(entry?.api) ? entry.api[format] : undefined;
	return [isRecord(api) ? api.capabilities : undefined, entry?.capabilities].filter(isRecord);
}

/** Row 22: `effort_updates` of the format the route uses, else of the entry. */
function effortUpdatesOf(entry: Record<string, unknown> | undefined, format: RequestFormat): boolean | null {
	for (const capabilities of capabilitiesOf(entry, format)) {
		if (typeof capabilities.effort_updates === "boolean") return capabilities.effort_updates;
	}
	return null;
}

/** Row 23: `capabilities.reasoning.default.value` of the format the route uses, else of the entry. */
function defaultEffortOf(entry: Record<string, unknown> | undefined, format: RequestFormat): string | null {
	for (const capabilities of capabilitiesOf(entry, format)) {
		const reasoning = isRecord(capabilities.reasoning) ? capabilities.reasoning : undefined;
		const stated = isRecord(reasoning?.default) ? reasoning.default : undefined;
		// An effort, not a budget of tokens.
		if (
			stated &&
			(stated.type === undefined || stated.type === "effort") &&
			typeof stated.value === "string" &&
			stated.value
		)
			return stated.value;
	}
	return null;
}

/** A gateway's account as the reader takes it: what the gateway named or stated for it, and nothing else. */
export function gatewayAccount(account: Account): GatewayAccount {
	return {
		access: account.kind === "apikey" ? "key" : "login",
		answered: [...(account.answered ?? [])],
		expected: account.expected ?? null,
		adds: account.adds === null ? null : { ...(account.adds ?? {}) },
	};
}

/** The route of a gateway's model: its accounts in the order the gateway's list gives them (the order it tries them). */
export function gatewayRoute(model: string, accounts: readonly Account[]): Extract<Route, { kind: "provimux" }> {
	return { kind: "provimux", model, accounts: accounts.map(gatewayAccount) };
}

/** Every entry a route's accounts name: what the dataset must hold for it. */
export function namedEntries(route: Extract<Route, { kind: "provimux" }>): string[] {
	return [
		...new Set(
			route.accounts.flatMap((account) =>
				account.answered.length > 0 ? account.answered : account.expected ? [account.expected] : [],
			),
		),
	];
}

interface SizedTiers {
	price_at_publication?: {
		tiers?: Array<{ input_tokens_above?: unknown }>;
		next_change?: { tiers?: Array<{ input_tokens_above?: unknown }> } | null;
		service_tiers?: Array<{
			value?: unknown;
			tiers?: Array<{ input_tokens_above?: unknown }>;
			next_change?: { tiers?: Array<{ input_tokens_above?: unknown }> } | null;
		}>;
	};
	safe?: {
		price?: {
			source?: unknown;
			sources?: Array<{ source?: unknown; tiers?: Array<{ input_tokens_above?: unknown }> | null }>;
		};
	};
}

/**
 * The sizes of request at which a route's price may change: every `input_tokens_above` the reached entries publish,
 * for the base price and each service tier, now and at their next change. Pi's cost holds one price per size.
 */
export function priceSizes(data: Dataset, refs: readonly string[]): number[] {
	const wanted = new Set(refs);
	const sizes = new Set<number>();
	const add = (tiers: Array<{ input_tokens_above?: unknown }> | null | undefined) => {
		for (const tier of tiers ?? []) {
			if (typeof tier.input_tokens_above === "number" && Number.isFinite(tier.input_tokens_above))
				sizes.add(tier.input_tokens_above);
		}
	};
	for (const one of data.summaries as Array<SizedTiers & { ref?: unknown }>) {
		if (typeof one.ref !== "string" || !wanted.has(one.ref)) continue;
		const pap = one.price_at_publication;
		add(pap?.tiers);
		add(pap?.next_change?.tiers);
		for (const tier of pap?.service_tiers ?? []) {
			add(tier.tiers);
			add(tier.next_change?.tiers);
		}
		// Before price_at_publication carried tiers: those of the safe price's statement.
		const statement = one.safe?.price?.sources?.find((source) => source.source === one.safe?.price?.source);
		add(statement?.tiers);
	}
	return [...sizes].sort((a, b) => a - b);
}

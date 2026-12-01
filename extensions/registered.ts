/**
 * What this extension registers in Pi for a model, from providers.dev alone, read by providers.dev's rules (reading.ts).
 *
 * - **Which entry.** The entries the gateway names for the model: for each account it may try, in the order its list
 *   gives them, the entries that account's answers named, else the one the gateway states it expects (R2). A gateway
 *   that names none (plain CLIProxyAPI, a Provimux before an answer named one): every value is unknown (D3). Never an
 *   entry worked out from a model's name, its owner, a credential or a host.
 * - **Several entries, not known which serves** (R8): the smallest window and output limit, the dearest whole price.
 * - **The price** (R3 to R5, rows 6 to 10): the entry's own price in effect, by size of request, for the cache lifetime
 *   the request carries (the gateway's where it states one it adds, else Pi's, else the entry's default), and for a
 *   request that names a service tier (Fast, Ultra Fast), that tier's own published price; none published: unknown.
 * - **The window and the output limit** (rows 12 and 13): the entry's safe values, else the provider's listing (R7).
 * - **Reasoning and kinds of input** (rows 19 and 20): the provider's listing.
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

/** The values this extension registers for a model, by providers.dev's rules. null = unknown. */
export type RegisteredValues = Pick<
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
export function registeredValues(data: Dataset, route: Route, situation: Situation): RegisteredValues {
	const values = read(data, route, situation);
	const levels =
		values.reasoning_levels === null
			? null
			: values.reasoning_levels.filter(
					(level) => level === OFF_LEVEL || (PI_LEVELS as readonly string[]).includes(level),
				);
	return {
		entries: values.entries,
		access: values.access,
		billing: values.billing,
		price_from: values.price_from,
		price: { ...values.price },
		window: values.window,
		max_output: values.max_output,
		reasoning_levels: levels,
		input_kinds: values.input_kinds === null ? null : values.input_kinds.filter((kind) => PI_INPUT_KINDS.has(kind)),
		from_listing: [...values.from_listing],
	};
}

/** A gateway's account as the reader takes it: what the gateway named or stated for it, and nothing else. */
export function gatewayAccount(account: Account): GatewayAccount {
	return {
		access: account.kind === "apikey" ? "key" : "login",
		answered: [...(account.answered ?? [])],
		expected: account.expected ?? null,
		adds: { ...(account.adds ?? {}) },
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

/**
 * The cache lifetime Pi schedules its refreshes on, as each model this extension registers declares it.
 *
 * Pi refreshes a prompt cache during a long wait on the lifetime the model declares (`model.promptCache[retention]`,
 * pi-ai's `getPromptCacheTtlMs`) and sends nothing where none is declared. A gateway's model is answered by one of
 * several accounts, and what the cache gets is what that account's request carries: Pi's own value for the tier, or
 * what the gateway adds there (`adds`, R5). So the value declared is providers.dev's lifetime for that request on the
 * account that answers, read by the reader's one function (`read`), never a number of this file's own:
 * - before any answer, over the accounts the gateway tries first (those at the highest priority, R8 over them where
 *   there are several); a fallback is never part of the forecast;
 * - after an answer that names its account, that account's row alone.
 * Unknown declares nothing: a tier whose lifetime is unknown, 0 or none published is left out, and so Pi sends no
 * refresh on it. A model on the Codex-format transport declares nothing (a refresh there is not measured yet).
 *
 * Pure: no side effect, no file, no request.
 */
import { type Dataset, type GatewayAccount, type Route, read } from "./reading.ts";
import { gatewayRoute } from "./registered.ts";
import { type Account, likelyAccounts } from "./sources.ts";

/** Pi's adapter switches this file reads (a subset of the model's `compat`). */
export interface CacheCompat {
	supportsLongCacheRetention?: unknown;
	supportsExplicitPromptCacheMode?: unknown;
	[key: string]: unknown;
}

/**
 * The lifetime, in seconds, of the cache a request of each of Pi's tiers writes on a route. A tier is left out where
 * the lifetime is unknown, null or 0 (D4). This object is the model's `promptCache`.
 */
export interface DeclaredLifetimes {
	short?: number;
	long?: number;
}

/** Pi's two retention tiers that write a cache. */
export type Tier = "short" | "long";
export const TIERS: readonly Tier[] = ["short", "long"];

/** The two formats this extension sends on Pi's own adapters. */
const MESSAGES = "anthropic-messages";
const RESPONSES = "openai-responses";

/**
 * What Pi's request carries for a tier in a format, as a value of the entry's cache.retention control; null where it
 * carries none. Only what Pi's own adapter sends (pi-ai 1.6.0 and 1.7.0), and nothing for the short tier:
 * - anthropic-messages, long: "1h" (`cache_control.ttl`), unless `supportsLongCacheRetention` is false;
 * - openai-responses, long: "30m" (`prompt_cache_options.ttl`) where the model takes Pi's explicit prompt-cache mode
 *   (`supportsExplicitPromptCacheMode`, as Pi's catalog marks its OpenAI models), else "24h"
 *   (`prompt_cache_retention`); none where `supportsLongCacheRetention` is false.
 * undefined: a format that declares nothing, the Codex-format transport (D1).
 */
export function tierValue(api: string | undefined, tier: Tier, compat?: CacheCompat): string | null | undefined {
	const long = tier === "long" && compat?.supportsLongCacheRetention !== false;
	if (api === MESSAGES) return long ? "1h" : null;
	if (api === RESPONSES) return long ? (compat?.supportsExplicitPromptCacheMode === true ? "30m" : "24h") : null;
	return undefined;
}

/** The seconds a known lifetime is, as Pi takes it: a positive number; anything else is unknown. */
export const known = (seconds: number | null | undefined): number | null =>
	typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : null;

/** The reader's lifetime_s for one tier's request on a route; null: unknown, or a format that declares nothing. */
export function tierLifetime(
	data: Dataset,
	route: Route,
	model: { api?: string; compat?: CacheCompat },
	tier: Tier,
	at: string,
): number | null {
	const lifetime = tierValue(model.api, tier, model.compat);
	if (lifetime === undefined) return null;
	return known(read(data, route, { input_tokens: 0, lifetime, service_tier: null, at }).lifetime_s);
}

/** The lifetimes of a route (D2): the reader's lifetime_s for each tier's request, with the route's adds. */
export function declaredLifetimes(
	data: Dataset,
	route: Route,
	model: { api?: string; compat?: CacheCompat },
	at: string,
): DeclaredLifetimes {
	const declared: DeclaredLifetimes = {};
	for (const tier of TIERS) {
		const seconds = tierLifetime(data, route, model, tier, at);
		if (seconds !== null) declared[tier] = seconds;
	}
	return declared;
}

/**
 * The route before any answer (D3): the accounts the gateway tries first, those at the highest priority. A fallback is
 * never part of it. No accounts listed: a route with none, of which nothing is known.
 */
export function forecastRoute(
	model: string,
	rows: readonly Account[] | undefined,
): Extract<Route, { kind: "provimux" }> {
	return gatewayRoute(model, likelyAccounts([...(rows ?? [])]));
}

/**
 * The route of one answer (D3): the row of the list whose account is the answer's marker, alone (every such row, read
 * by R8, where the list gives one marker twice), with what that row adds. Where the answer named its entry
 * (`X-Provimux-Entry`), that entry alone counts for it (R8), whatever the row's record names. Null where the answer
 * names no account or the list has no row for it.
 */
export function answeringRoute(
	model: string,
	rows: readonly Account[] | undefined,
	marker: string | undefined,
	entry?: string,
): Extract<Route, { kind: "provimux" }> | null {
	if (!marker) return null;
	const matching = (rows ?? []).filter((row) => row.account === marker);
	if (matching.length === 0) return null;
	return gatewayRoute(
		model,
		entry ? matching.map((row) => ({ ...row, answered: [entry], expected: undefined })) : matching,
	);
}

/** The same route with the option `value` in effect on every account: what an answer that names its option reads. */
export function withOption(
	route: Extract<Route, { kind: "provimux" }>,
	value: string,
): Extract<Route, { kind: "provimux" }> {
	return {
		...route,
		accounts: route.accounts.map(
			(account): GatewayAccount => ({ ...account, adds: { ...(account.adds ?? {}), "cache.retention": value } }),
		),
	};
}

/** Whether two declarations say the same: the same tiers, the same seconds. */
export function sameLifetimes(a: DeclaredLifetimes | undefined, b: DeclaredLifetimes | undefined): boolean {
	return (a?.short ?? null) === (b?.short ?? null) && (a?.long ?? null) === (b?.long ?? null);
}

/** A declaration with nothing in it is no declaration: undefined, so Pi's model has no `promptCache`. */
export function orNone(declared: DeclaredLifetimes): DeclaredLifetimes | undefined {
	return declared.short === undefined && declared.long === undefined ? undefined : declared;
}

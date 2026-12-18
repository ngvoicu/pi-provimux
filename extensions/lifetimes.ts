/**
 * The cache lifetime Pi schedules its refreshes on, as each model this extension registers declares it.
 *
 * Evaluates providers.dev `cache.regimes` + `through["agent+cliproxyapi"].rely_on_s ?? rely_on_s` via `combineRoute` and
 * `forecastClaudeBlock` (preserving explicit `5m`/`1h` TTLs before unknown `adds: null`), never hardcoding numbers.
 * Pure: no side effect, no file, no request.
 */
import { accountEntries, type GatewayAccount, likelyAccounts } from "./gateway.ts";
import {
	type ClaudeBlock,
	combineRoute,
	match,
	type Reading,
	type ReadingsCatalog,
	type Ref,
} from "./readings/index.ts";

export const CLIENT_PATH = "agent+cliproxyapi" as const;

/** Pi's adapter switches this file reads (a subset of the model's `compat`). */
export interface CacheCompat {
	supportsLongCacheRetention?: unknown;
	supportsExplicitPromptCacheMode?: unknown;
	[key: string]: unknown;
}

/** The lifetime, in seconds, of the cache a request of each of Pi's tiers writes on a route (Pi's `model.promptCache`). */
export interface DeclaredLifetimes {
	short?: number;
	long?: number;
}

/** Pi's two retention tiers that write a cache. */
export type Tier = "short" | "long";
export const TIERS: readonly Tier[] = ["short", "long"];

const MESSAGES = "anthropic-messages";
const RESPONSES = "openai-responses";

/** The setting Pi's adapter writes for its long tier, fixed in its code: by format, and on Responses by cache mode. */
const LONG_TIER = {
	messages: { path: "/cache_control/ttl", value: "1h" },
	explicitMode: { path: "/prompt_cache_options/ttl", value: "30m" },
	retention: { path: "/prompt_cache_retention", value: "24h" },
} as const;
type LongTierSetting = (typeof LONG_TIER)[keyof typeof LONG_TIER];

/** Map a Pi adapter API id to its providers.dev reading API name. */
export function piApiToReadingsApi(api: string | undefined): string | undefined {
	if (api === MESSAGES) return "messages";
	if (api === RESPONSES || api === "provimux-codex-responses" || api === "openai-codex-responses") return "responses";
	if (api === "openai-decisions") return "decisions";
	if (api === "openai-completions") return "chat-completions";
	return undefined;
}

/**
 * What Pi's request carries for a tier in a format, as a value of the entry's `cache.retention` control; null where it
 * carries none; undefined for formats that declare no refresh lifetime (the Codex transport).
 */
export function tierValue(api: string | undefined, tier: Tier, compat?: CacheCompat): string | null | undefined {
	const long = tier === "long" && compat?.supportsLongCacheRetention !== false;
	if (api === MESSAGES) return long ? LONG_TIER.messages.value : null;
	if (api !== RESPONSES) return undefined;
	if (!long) return null;
	return compat?.supportsExplicitPromptCacheMode === true ? LONG_TIER.explicitMode.value : LONG_TIER.retention.value;
}

/** Pi's two cache switches on a native format: whether it asks the long tier, and on Responses in explicit mode. */
export interface CacheSwitches {
	long: boolean;
	explicitMode: boolean;
}

/** Whether a reading publishes, on an API, a retention option that sends exactly this setting. */
function publishes(reading: Reading | undefined, api: string, setting: LongTierSetting): boolean {
	return (
		reading?.cache.retention.options.some(
			(option) =>
				match(option.when, { api }) === true &&
				option.settings.some(
					(sent) => sent.location === "body" && sent.path === setting.path && sent.value === setting.value,
				),
		) === true
	);
}

/**
 * Pi's cache switches for a route on a native format, from the readings alone: a switch is on only when the setting
 * Pi's adapter then sends is one every entry the accounts may answer with publishes for that API. On Responses the
 * explicit mode (`ttl: "30m"`) is tried before `prompt_cache_retention: "24h"`. An account that names no entry, or an
 * entry not held, turns both off: Pi then asks no long cache.
 */
export function cacheSwitchesOf(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	api: typeof MESSAGES | typeof RESPONSES,
): CacheSwitches {
	const readingApi = piApiToReadingsApi(api)!;
	const everyEntryPublishes = (setting: LongTierSetting): boolean =>
		accounts.length > 0 &&
		accounts.every((account) => {
			const refs = accountEntries(account);
			return refs.length > 0 && refs.every((ref) => publishes(catalog.lookup(ref), readingApi, setting));
		});
	if (api === MESSAGES) return { long: everyEntryPublishes(LONG_TIER.messages), explicitMode: false };
	if (everyEntryPublishes(LONG_TIER.explicitMode)) return { long: true, explicitMode: true };
	return { long: everyEntryPublishes(LONG_TIER.retention), explicitMode: false };
}

/** Build the Claude block descriptor for Pi's Messages adapter so `forecastClaudeBlock` preserves explicit TTLs. */
export function claudeBlockForTier(api: string | undefined, tier: Tier, compat?: CacheCompat): ClaudeBlock | undefined {
	if (api !== MESSAGES) return undefined;
	const ttl = tier === "long" && compat?.supportsLongCacheRetention !== false ? "1h" : null;
	return { ttl, preserved: true, eligible: true, client_default: null };
}

/** The seconds a known lifetime is, as Pi takes it: a positive number; anything else is unknown. */
export const known = (seconds: number | null | undefined): number | null =>
	typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : null;

/** The reader's `rely_on_s` (through `agent+cliproxyapi`) for one tier's request on a set of gateway accounts. */
export function tierLifetime(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	model: { api?: string; compat?: CacheCompat },
	tier: Tier,
	at: string,
): number | null {
	const lifetime = tierValue(model.api, tier, model.compat);
	if (lifetime === undefined || accounts.length === 0) return null;
	const api = piApiToReadingsApi(model.api);
	const claudeBlock = claudeBlockForTier(model.api, tier, model.compat);
	const facts: Record<string, unknown> = {
		...(api ? { api } : {}),
		batch: false,
		service_tier: "standard",
		input_tokens: 0,
		cache_hint: lifetime ?? "none",
		at,
	};
	return known(combineRoute(catalog, accounts, { facts, client: CLIENT_PATH, claudeBlock }).rely_on_s);
}

/**
 * The cache lifetime the gateway adds on every account of a route, alike (`forecast.adds["cache.retention"]`);
 * null where any account has no forecast, adds none, has `adds: null`, or accounts differ.
 */
export function addedRetention(accounts: readonly GatewayAccount[]): string | null {
	if (accounts.length === 0) return null;
	const values = accounts.map((account) => account.forecast?.adds?.["cache.retention"]);
	const [first] = values;
	return typeof first === "string" && values.every((value) => value === first) ? first : null;
}

/**
 * The lifetimes of a gateway route (S1): declared only when the gateway adds the same cache lifetime on every
 * candidate account alike; every other route declares nothing so Pi sends no speculative refresh.
 */
export function declaredLifetimes(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	model: { api?: string; compat?: CacheCompat },
	at: string,
): DeclaredLifetimes {
	const declared: DeclaredLifetimes = {};
	if (addedRetention(accounts) === null) return declared;
	for (const tier of TIERS) {
		const seconds = tierLifetime(catalog, accounts, model, tier, at);
		if (seconds !== null) declared[tier] = seconds;
	}
	return declared;
}

/** The accounts the gateway tries first (highest priority). Fallbacks are never part of the forecast. */
export function forecastAccounts(rows: readonly GatewayAccount[] | undefined): GatewayAccount[] {
	return likelyAccounts([...(rows ?? [])]);
}

/**
 * The answering account's row(s) for a confirmed marker, pinned to the confirmed `entry` when present.
 * Returns null when the marker is absent or no listed row matches it.
 */
export function answeringAccounts(
	rows: readonly GatewayAccount[] | undefined,
	marker: string | undefined,
	entry?: Ref | null,
): GatewayAccount[] | null {
	if (!marker) return null;
	const matching = (rows ?? []).filter((row) => row.forecast?.account === marker);
	if (matching.length === 0) return null;
	if (!entry) return matching;
	return matching.map((row) => ({
		...row,
		forecast: row.forecast ? { ...row.forecast, answered: [entry], expected: null } : null,
	}));
}

/** Override `cache.retention` on every account (for evaluating an answer's explicit 5m / 1h write report). */
export function withRetentionOverride(accounts: readonly GatewayAccount[], value: "5m" | "1h"): GatewayAccount[] {
	return accounts.map((account) => ({
		...account,
		forecast: account.forecast
			? { ...account.forecast, adds: { ...(account.forecast.adds ?? {}), "cache.retention": value } }
			: null,
	}));
}

/** Evaluate a specific `cache.retention` option value (e.g. `"5m"` or `"1h"`) on accounts. */
export function optionLifetime(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[],
	model: { api?: string; compat?: CacheCompat },
	value: "5m" | "1h",
	at: string,
): number | null {
	if (accounts.length === 0) return null;
	const api = piApiToReadingsApi(model.api);
	const claudeBlock: ClaudeBlock | undefined =
		model.api === MESSAGES ? { ttl: value, preserved: true, eligible: true, client_default: null } : undefined;
	const est = combineRoute(catalog, withRetentionOverride(accounts, value), {
		facts: {
			...(api ? { api } : {}),
			batch: false,
			service_tier: "standard",
			input_tokens: 0,
			cache_hint: value,
			at,
		},
		client: CLIENT_PATH,
		claudeBlock,
	});
	return known(est.rely_on_s);
}

/** Whether two declarations say the same: the same tiers, the same seconds. */
export function sameLifetimes(a: DeclaredLifetimes | undefined, b: DeclaredLifetimes | undefined): boolean {
	return (a?.short ?? null) === (b?.short ?? null) && (a?.long ?? null) === (b?.long ?? null);
}

/** A declaration with nothing in it is no declaration: undefined, so Pi's model has no `promptCache`. */
export function orNone(declared: DeclaredLifetimes): DeclaredLifetimes | undefined {
	return declared.short === undefined && declared.long === undefined ? undefined : declared;
}

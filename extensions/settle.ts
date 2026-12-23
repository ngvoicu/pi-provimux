/**
 * Regime-aware answer settlement from confirmed Protocol-3 `ConfirmedAttempt` receipts and the `ReadingsCatalog`.
 *
 * Settles each confirmed turn at `message_end` from the catalog already held (never making a network call):
 * - Uses `attempt.dispatchAt` for instant pricing (`date_range` / `utc_window`) and snapshot floor checks.
 * - Uses `receipt.api ?? undefined` (never backfilling null `receipt.api` from `registeredApi`).
 * - Uses `receipt.billing_mode ?? undefined` (never backfilling null `receipt.billing_mode` from `AccountForecast`).
 * - Resolves billing `region` via `resolveBillingRegion`: explicit `extra.region` wins (trimmed lowercase; `null`,
 *   blank, or non-string fails closed to `undefined`); else `attempt.sentBody.inference_geo` is read only when the
 *   non-empty set of `when.region`-guarded providers (reading text rates or known `price.reference` text rates) is
 *   strictly `{"anthropic"}` (absent/`undefined`/`null` defers; blank/non-string fails closed); else defaults to
 *   `"global"` only when every region-guarded provider is in `{"anthropic", "openai"}` (all other and mixed providers
 *   stay `undefined`).
 * - Uses `observeCacheBody` on `attempt.sentBody` for non-Claude cache controls and `settleClaudeWrite` for Claude
 *   multi-bucket (`5m` / `1h`) cache writes.
 * - Prices cache writes at the input rate where the entry publishes no cache-write rate (`writesCostInput`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ConfirmedAttempt, confirmedAttemptOf } from "./attempt-tracker.ts";
import type { GatewayAccount } from "./gateway.ts";
import { CLIENT_PATH, piApiToReadingsApi } from "./lifetimes.ts";
import { resolveBillingRegion, writesCostInput } from "./model-prices.ts";
import {
	type Billing,
	evaluateReading,
	isObj,
	observeCacheBody,
	price,
	type ReadingsCatalog,
	type Reference,
	settleClaudeWrite,
} from "./readings/index.ts";

/** What an answer reported, as Pi's usage holds it. */
export interface AnsweredUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Pi's cost of an answer. */
export interface AnswerCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	totalFromProvider?: boolean;
}

/** Additional explicitly observed settlement facts (never fabricated from guesses). */
export interface ExtraSettlementFacts {
	/** Explicitly observed cloud region; trimmed lowercase, with `null`/blank failing closed to `undefined`. */
	region?: string | null;
	/** Whether the request ran in batch mode (defaults to false). */
	batch?: boolean;
	/** Answering account's `adds` map for non-Claude requests (`null` = unknown gateway rewrite). */
	adds?: Readonly<Record<string, string>> | null;
	/** Optional request block object passed to `observeCacheBody` for block-scoped controls. */
	sentBlock?: unknown;
}

/** Full regime-aware settlement result for a confirmed attempt. */
export interface SettledAttemptResult {
	cost: AnswerCost;
	billing: Billing | null;
	reference: Reference | null;
	writeUsd: number | null;
	totalUsd: number;
	priceUnknown: boolean;
}

/** An answer whose price is unknown: 0, as Pi counts a price it does not know. */
export const UNKNOWN_COST: AnswerCost = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
	totalFromProvider: false,
};

const KNOWN_TIERS = new Set(["standard", "priority", "ultrafast", "flex", "fast"]);

/** Normalize a sent `service_tier` for regime matching: absent -> `"standard"`, unknown/`"auto"` -> `undefined`. */
export function normalizeSentServiceTier(raw: string | null | undefined): string | undefined {
	if (raw === null || raw === undefined) return "standard";
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return "standard";
	return KNOWN_TIERS.has(trimmed) ? trimmed : undefined;
}

/**
 * What the gateway adds on the account that answered, from the held protocol-3 list.
 * Returns `null` (unknown) when the row says `adds: null`, has `forecast: null`, or no matching account exists.
 */
export function answeringAdds(
	accounts: readonly GatewayAccount[] | undefined,
	account: string | undefined,
): Record<string, string> | null {
	if (!account) return null;
	const row = accounts?.find((one) => one.forecast?.account === account);
	if (!row?.forecast || row.forecast.adds === null) return null;
	return { ...row.forecast.adds };
}

function unknownResult(): SettledAttemptResult {
	return {
		cost: { ...UNKNOWN_COST },
		billing: null,
		reference: null,
		writeUsd: null,
		totalUsd: 0,
		priceUnknown: true,
	};
}

/**
 * Settle a confirmed Protocol-3 attempt against the held `ReadingsCatalog`.
 * Returns `undefined` when the attempt has no receipt (caller keeps Pi's estimate),
 * and fails closed to `UNKNOWN_COST` (`priceUnknown: true`) when `receipt.entry === null`.
 */
export function settleConfirmedAttempt(
	catalog: ReadingsCatalog,
	attempt: ConfirmedAttempt,
	extra: ExtraSettlementFacts = {},
): SettledAttemptResult | undefined {
	const receipt = attempt.receipt;
	if (!receipt) return undefined;
	if (!receipt.entry) return unknownResult();
	const genAt = catalog.snapshot?.generated_at;
	const reading = genAt ? catalog.lookup(receipt.entry) : undefined;
	if (!genAt || !reading) return unknownResult();

	const usage = attempt.usage;
	const inputTokens = Math.max(0, Math.trunc(usage.input + usage.cacheRead + usage.cacheWrite));
	const serviceTier = normalizeSentServiceTier(attempt.sentServiceTier);
	const region = resolveBillingRegion(catalog, [reading], {
		explicit: extra.region,
		sentBody: attempt.sentBody,
	});
	const baseFacts: Record<string, unknown> = {
		at: attempt.dispatchAt,
		batch: extra.batch ?? false,
		input_tokens: inputTokens,
		...(receipt.api !== null ? { api: receipt.api } : {}),
		...(receipt.billing_mode !== null ? { billing_mode: receipt.billing_mode } : {}),
		...(serviceTier !== undefined ? { service_tier: serviceTier } : {}),
		...(region !== undefined ? { region } : {}),
	};

	const isClaudePath =
		receipt.block_ttls !== null ||
		receipt.write_tokens !== null ||
		receipt.api === "messages" ||
		reading.provider === "anthropic" ||
		reading.provider === "claude-subscription";

	let unknownRewrite = false;
	let evalFacts = baseFacts;
	if (!isClaudePath) {
		const observed = isObj(attempt.sentBody)
			? observeCacheBody(reading, baseFacts, attempt.sentBody, extra.sentBlock)
			: {};
		evalFacts = { ...baseFacts, ...observed };
		if (extra.adds === null) {
			unknownRewrite = true;
		} else if (
			extra.adds &&
			typeof extra.adds["cache.retention"] === "string" &&
			(evalFacts.cache_hint === undefined || evalFacts.cache_hint === "none")
		) {
			evalFacts = { ...evalFacts, cache_hint: extra.adds["cache.retention"] };
		}
	}

	const ev = evaluateReading(reading, evalFacts, genAt, CLIENT_PATH, unknownRewrite);
	const [pIn, pOut, pRead, pWrite] = ev.price;
	const writeAsInput = writesCostInput([reading], piApiToReadingsApi(attempt.registeredApi));
	const writtenAt = (rate: number | null) => (rate !== null ? (rate / 1_000_000) * usage.cacheWrite : null);

	let writeUsd: number | null;
	let billing: Billing | null = ev.billing;
	if (isClaudePath) {
		const claude = settleClaudeWrite(
			reading,
			baseFacts,
			genAt,
			{
				request_id: receipt.request_id,
				attempt_id: receipt.attempt_id,
				account: receipt.account,
				entry: receipt.entry,
			},
			receipt,
			usage.cacheWrite,
		);
		billing = claude.billing;
		writeUsd = writeAsInput ? writtenAt(pIn) : claude.write_usd;
	} else {
		writeUsd = writtenAt(writeAsInput ? pIn : pWrite);
	}
	if (usage.cacheWrite === 0) writeUsd = 0;

	const matchedCard = price(reading.price.text, evalFacts, genAt, (c) => c);
	const noCacheWriteRates =
		matchedCard === null || Object.values(matchedCard.cache_write ?? {}).every((v) => v === null);
	const allNullCard =
		pIn === null &&
		pOut === null &&
		pRead === null &&
		pWrite === null &&
		noCacheWriteRates &&
		(usage.cacheWrite === 0 || writeUsd === null);
	const missingIn = usage.input > 0 && pIn === null;
	const missingOut = usage.output > 0 && pOut === null;
	const missingRead = usage.cacheRead > 0 && pRead === null;
	const missingWrite = usage.cacheWrite > 0 && writeUsd === null;
	const priceUnknown = allNullCard || missingIn || missingOut || missingRead || missingWrite;

	const inputUsd = usage.input > 0 && pIn !== null ? (pIn / 1_000_000) * usage.input : 0;
	const outputUsd = usage.output > 0 && pOut !== null ? (pOut / 1_000_000) * usage.output : 0;
	const cacheReadUsd = usage.cacheRead > 0 && pRead !== null ? (pRead / 1_000_000) * usage.cacheRead : 0;
	const cacheWriteUsd = writeUsd ?? 0;
	const totalUsd = priceUnknown ? 0 : inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd;

	return {
		cost: {
			input: inputUsd,
			output: outputUsd,
			cacheRead: cacheReadUsd,
			cacheWrite: cacheWriteUsd,
			total: totalUsd,
			totalFromProvider: false,
		},
		billing,
		reference: ev.reference,
		writeUsd,
		totalUsd,
		priceUnknown,
	};
}

export interface SettlementOptions {
	providerId: string;
	/** Held `ReadingsCatalog` (never fetches on the answer path). */
	catalog: () => ReadingsCatalog;
	/** What the gateway adds on the answering account for non-Claude routes; `null` when unknown. */
	adds: (modelId: string, account: string | undefined) => Record<string, string> | null;
	/** Told after each settled answer whether its price was unknown (the footer says so). */
	onSettled?: (modelId: string, priceUnknown: boolean) => void;
}

/**
 * Settles each confirmed answer of this provider that carries a Protocol-3 receipt at `message_end`,
 * before the session stores it, from the catalog already held (failing closed when `receipt.entry === null`).
 */
export function registerAnswerSettlement(pi: ExtensionAPI, options: SettlementOptions): void {
	pi.on("message_end", (event) => {
		const message = event.message as unknown;
		if (!isObj(message) || message.role !== "assistant" || message.provider !== options.providerId) return undefined;
		const usage = message.usage;
		if (!isObj(usage) || typeof message.model !== "string") return undefined;
		const attempt = confirmedAttemptOf(message);
		if (!attempt?.receipt) return undefined;

		let settled: SettledAttemptResult | undefined;
		try {
			const adds = options.adds(message.model, attempt.receipt.account);
			settled = settleConfirmedAttempt(options.catalog(), attempt, { adds });
		} catch {
			settled = unknownResult();
		}
		if (!settled) return undefined;

		options.onSettled?.(message.model, settled.priceUnknown);
		return {
			message: {
				...message,
				usage: { ...usage, cost: settled.cost },
			} as unknown as typeof event.message,
		};
	});
}

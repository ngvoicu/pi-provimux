/**
 * Each answer's cost, settled from the entry that answered and what the answer reported, once it has ended.
 *
 * Before an answer Pi counts with the model's registered price: for a name several entries may answer, the dearest
 * entry's whole price (R8), and for its cache writes the lifetime the request was expected to carry (R5). Once the
 * answer names its entry (`X-Provimux-Entry`, `provimux_entry`), that entry alone counts for it (R8), at the tier its
 * request sent and the cache lifetime it asked for (R5), both read from the request's final payload. Pi lets an
 * extension replace an assistant message at `message_end`, before the session stores it (`MessageEndEventResult.message`,
 * Pi 1.6.0 and 1.7.0: `_replaceMessageInPlace`, then `SessionManager.appendMessage`), so the cost recorded, and every
 * total Pi sums from it, is the settled one.
 *
 * Settled from providers.dev's answers already held, never a request. An answer naming an entry they do not have: its
 * price is unknown, 0, and the footer says so. An answer that names no entry keeps Pi's estimate. A price
 * providers.dev leaves unknown counts 0, as at registration.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dataset, GatewayAccount, Route, Situation } from "./reading.ts";
import { registeredValues } from "./registered.ts";
import type { Account } from "./sources.ts";
import { answerOf, statedEntry } from "./upstreams.ts";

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

/** What the request carried, as far as the price reads it. */
export interface AnswerFacts {
	/** The instant of the answer (R4). */
	at: string;
	/** The service tier the request sent (its final payload's `service_tier`); null: none. */
	serviceTier: string | null;
	/** The cache ttl the request stated (its final payload's `cache_control.ttl`); null: none. */
	lifetime: string | null;
	/** What the gateway states it adds to a request on the account that answered (`cache.retention`); null: unknown. */
	adds: Record<string, string> | null;
}

/**
 * The cost of one answer at the price of the entry it named (R8), by its size (R3), its instant (R4), the tier its
 * request sent, and its cache writes at the lifetime the request asked for (R5): its stated ttl, else what the gateway
 * adds, else the entry's default; where what the gateway adds is unknown, the lifetime is unknown and so is the write
 * price (0). Pi's 5-minute and 1-hour split is not read: Pi reports a missing split as all 5 minutes. Undefined where
 * the dataset held has no summary of the entry: its price is unknown.
 */
export function settledCost(
	data: Dataset,
	entry: string,
	usage: AnsweredUsage,
	facts: AnswerFacts,
): AnswerCost | undefined {
	const route: Extract<Route, { kind: "provimux" }> = {
		kind: "provimux",
		model: entry,
		accounts: [{ access: "key", answered: [entry], expected: null, adds: facts.adds } satisfies GatewayAccount],
	};
	const situation: Situation = {
		input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
		lifetime: facts.lifetime,
		service_tier: facts.serviceTier,
		at: facts.at,
	};
	const values = registeredValues(data, route, situation);
	if (values.entries.length === 0 || !data.summaries.some((one) => isRecord(one) && one.ref === entry))
		return undefined;
	const rate = (value: number | null) => (value ?? 0) / 1_000_000;
	const cost = {
		input: rate(values.price.input) * usage.input,
		output: rate(values.price.output) * usage.output,
		cacheRead: rate(values.price.cache_read) * usage.cacheRead,
		cacheWrite: rate(values.price.cache_write) * usage.cacheWrite,
	};
	return { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite, totalFromProvider: false };
}

/**
 * What the gateway adds on the account that answered, from the list held: that account's row's `adds` ({} where the
 * row states none). null, unknown, where the row says so, and where the answer names no account or the held list has
 * no row with its marker (no list held, an account it does not list): what is added there is not known.
 */
export function answeringAdds(
	accounts: readonly Pick<Account, "account" | "adds">[] | undefined,
	account: string | undefined,
): Record<string, string> | null {
	const row = account === undefined ? undefined : accounts?.find((one) => one.account === account);
	if (!row || row.adds === null) return null;
	return { ...(row.adds ?? {}) };
}

/** An answer whose price is unknown: 0, as Pi counts a price it does not know. */
const UNKNOWN_COST: AnswerCost = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
	totalFromProvider: false,
};

export interface SettlementOptions {
	providerId: string;
	/** providers.dev's answers held for an entry, read with no request: an answer never waits on the network. */
	dataset: (entry: string) => Dataset;
	/** What the gateway adds on the account that answered a model's request; null: unknown. */
	adds: (modelId: string, account: string | undefined) => Record<string, string> | null;
	/**
	 * Told after each settled answer whether its price was unknown (the footer says so): no entry's price held, or cache
	 * writes where what the gateway adds is unknown.
	 */
	onSettled?: (modelId: string, priceUnknown: boolean) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Settles each answer of this provider that names its entry, at `message_end`, before the session stores it, from the
 * data already held. An entry that data does not have: 0, and unknown; nothing is recorded again later.
 */
export function registerAnswerSettlement(pi: ExtensionAPI, options: SettlementOptions): void {
	pi.on("message_end", (event) => {
		const message = event.message as unknown;
		if (!isRecord(message) || message.role !== "assistant" || message.provider !== options.providerId)
			return undefined;
		const said = answerOf(message);
		const entry = statedEntry(said);
		const usage = message.usage;
		if (!entry || !isRecord(usage) || typeof message.model !== "string") return undefined;
		let cost: AnswerCost | undefined;
		let writeUnknown = false;
		try {
			const account = typeof said?.account === "string" && said.account ? said.account : undefined;
			const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
			const adds = options.adds(message.model, account);
			const answered = usage as unknown as AnsweredUsage;
			// The lifetime written is unknown: its writes are counted 0, and the footer says the price is unknown.
			writeUnknown = adds === null && answered.cacheWrite > 0;
			cost = settledCost(options.dataset(entry), entry, answered, {
				serviceTier: said?.sent?.serviceTier ?? null,
				lifetime: said?.sent?.ttl ?? null,
				adds: adds === null ? null : { ...adds },
				at: new Date(timestamp).toISOString(),
			});
		} catch {
			cost = undefined;
		}
		options.onSettled?.(message.model, cost === undefined || writeUnknown);
		return {
			message: {
				...message,
				usage: { ...usage, cost: cost ?? { ...UNKNOWN_COST } },
			} as unknown as typeof event.message,
		};
	});
}

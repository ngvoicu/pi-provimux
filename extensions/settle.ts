/**
 * Each answer's cost, settled from the entry that answered and what the answer reported, once it has ended.
 *
 * Before an answer Pi counts with the model's registered price: for a name several entries may answer, the dearest
 * entry's whole price (R8), and for its cache writes the lifetime the request was expected to carry (R5). Once the
 * answer names its entry (`X-Provimux-Entry`, `provimux_entry`), that entry alone counts for it (R8), and the cache
 * writes it reports are priced by the lifetime they were written with (R5: Anthropic's 5-minute and 1-hour split,
 * `cacheWrite1h`). Pi lets an extension replace an assistant message at `message_end`, before the session stores it
 * (`MessageEndEventResult.message`, Pi 1.6.0 and 1.7.0: `_replaceMessageInPlace`, then `SessionManager.appendMessage`),
 * so the cost recorded, and every total Pi sums from it, is the settled one.
 *
 * An answer that names no entry, or one providers.dev has no summary for, keeps Pi's estimate: there is nothing else to
 * count it at. A price providers.dev leaves unknown counts 0, as at registration.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dataset, GatewayAccount, Route, Situation } from "./reading.ts";
import { registeredValues } from "./registered.ts";
import { answerOf, statedEntry } from "./upstreams.ts";

/** What an answer reported, as Pi's usage holds it. */
export interface AnsweredUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** The part of `cacheWrite` written for one hour, where the answer reports the split (Anthropic). */
	cacheWrite1h?: number;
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
	/** The service tier the request named; null: none. */
	serviceTier: string | null;
	/** The cache lifetime Pi's request carried, as a value of the entry's control; null: none. */
	lifetime: string | null;
	/** What the gateway states it adds to a request on the account that answered (`cache.retention`). */
	adds: Record<string, string>;
}

/** The control values of the lifetimes an answer's reported write split names: Anthropic's 5 minutes and 1 hour. */
const SHORT_WRITE = "5m";
const LONG_WRITE = "1h";

/**
 * The cost of one answer at the price of the entry it named (R8), by its size (R3), its instant (R4), its tier, and its
 * cache writes by the lifetime they were written with (R5). Undefined where providers.dev has no summary of the entry.
 */
export function settledCost(
	data: Dataset,
	entry: string,
	usage: AnsweredUsage,
	facts: AnswerFacts,
): AnswerCost | undefined {
	const route = (adds: Record<string, string>): Extract<Route, { kind: "provimux" }> => ({
		kind: "provimux",
		model: entry,
		accounts: [{ access: "key", answered: [entry], expected: null, adds } satisfies GatewayAccount],
	});
	const situation = (lifetime: string | null): Situation => ({
		input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
		lifetime,
		service_tier: facts.serviceTier,
		at: facts.at,
	});
	const values = registeredValues(data, route(facts.adds), situation(facts.lifetime));
	if (values.entries.length === 0) return undefined;
	const rate = (value: number | null) => (value ?? 0) / 1_000_000;
	let cacheWrite: number;
	if (usage.cacheWrite1h !== undefined) {
		// The answer says which writes were for an hour: each part at its own lifetime's write price, whatever was asked.
		const long = Math.min(Math.max(usage.cacheWrite1h, 0), usage.cacheWrite);
		const shortRate = registeredValues(data, route({}), situation(SHORT_WRITE)).price.cache_write;
		const longRate = registeredValues(data, route({}), situation(LONG_WRITE)).price.cache_write;
		cacheWrite = rate(shortRate) * (usage.cacheWrite - long) + rate(longRate) * long;
	} else {
		cacheWrite = rate(values.price.cache_write) * usage.cacheWrite;
	}
	const cost = {
		input: rate(values.price.input) * usage.input,
		output: rate(values.price.output) * usage.output,
		cacheRead: rate(values.price.cache_read) * usage.cacheRead,
		cacheWrite,
	};
	return { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite, totalFromProvider: false };
}

export interface SettlementOptions {
	providerId: string;
	/** providers.dev's answers for an entry (held, or read: at most once a day per provider). */
	dataset: (entry: string) => Promise<Dataset>;
	/** The facts of the request a model's answer came from: its tier, the lifetime Pi asked for, what the gateway adds. */
	facts: (modelId: string, account: string | undefined) => Omit<AnswerFacts, "at">;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Settles each answer of this provider that names its entry, at `message_end`, before the session stores it. */
export function registerAnswerSettlement(pi: ExtensionAPI, options: SettlementOptions): void {
	pi.on("message_end", async (event) => {
		const message = event.message as unknown;
		if (!isRecord(message) || message.role !== "assistant" || message.provider !== options.providerId)
			return undefined;
		const said = answerOf(message);
		const entry = statedEntry(said);
		const usage = message.usage;
		if (!entry || !isRecord(usage) || typeof message.model !== "string") return undefined;
		try {
			const data = await options.dataset(entry);
			const account = typeof said?.account === "string" && said.account ? said.account : undefined;
			const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
			const cost = settledCost(data, entry, usage as unknown as AnsweredUsage, {
				...options.facts(message.model, account),
				at: new Date(timestamp).toISOString(),
			});
			if (!cost) return undefined;
			return { message: { ...message, usage: { ...usage, cost } } as unknown as typeof event.message };
		} catch {
			// Nothing settled: Pi's estimate stays.
			return undefined;
		}
	});
}

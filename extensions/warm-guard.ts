/**
 * What each answer says of the cache it wrote, the declaration it brings, and the guard on Pi's cache warmer.
 *
 * Pi reads a model's lifetime once, when a real request starts, and refreshes on it for the whole run (pi-coding-agent
 * `CacheWarmer`, 1.6.0 and 1.7.0). The lifetime declared before the answer is a forecast (lifetimes.ts); the answer
 * then names its account (`X-Provimux-Account`) and reports its write (Anthropic's `message_start` usage, read from
 * the provider's own stream event: `cache_creation.ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens`). So:
 * - **the declaration follows the answer** (D3): at its settlement the model declares the lifetime of that account's
 *   row alone, with what the answer told of its own write (R5's order), and is registered again where that differs;
 *   Pi takes the new model at once and schedules on it from the next real request;
 * - **the guard** (D5) answers Pi's `cache_warming_decision` with "stop" where the answer's own lifetime is unknown or
 *   is not the one Pi scheduled on (`getPromptCacheTtlMs`, read from Pi's model when the request started, so a value
 *   `models.json` puts on top is seen). It never says "warm": where it agrees, Pi's own decision stands;
 * - **the reverse case is bounded** (D6): a refresh that wrote more than a tenth of its prompt is evidence against the
 *   lifetime on that account: unknown there (nothing declared, every refresh stopped) until an answer from it reports
 *   its whole write in one cache.
 *
 * Every number of seconds is providers.dev's (lifetimes.ts, the reader); this file has none of its own.
 */
import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	answeringRoute,
	type CacheCompat,
	type DeclaredLifetimes,
	declaredLifetimes,
	known,
	orNone,
	sameLifetimes,
	type Tier,
	tierLifetime,
	tierValue,
	withOption,
} from "./lifetimes.ts";
import type { Dataset, Route } from "./reading.ts";
import { read } from "./reading.ts";
import { namedEntries } from "./registered.ts";
import { type Account, likelyAccounts } from "./sources.ts";
import { answerOf, statedEntry, statementOfEvent } from "./upstreams.ts";

/** What an answer reports of its cache write. */
export type WriteReport = "hour" | "five" | "not told" | "split" | "nothing";

/** The provider's own split of a write, from its stream event; a field it did not give is absent. */
export interface RawSplit {
	fiveMinutes?: number;
	hour?: number;
}

/** A report that names the cache the whole write went to, or says it went to both. */
const TOLD = new Set<WriteReport>(["hour", "five", "split"]);

/**
 * What an answer reports of its cache write: from the provider's own split where the stream gave one (`raw`), else
 * from Pi's usage, which shows a missing split as 0 and so cannot tell "five" from "not told".
 */
export function writeReport(usage: { cacheWrite: number; cacheWrite1h?: number }, raw?: RawSplit): WriteReport {
	const written = Math.max(usage.cacheWrite || 0, 0);
	if (raw && (raw.fiveMinutes !== undefined || raw.hour !== undefined)) {
		const five = Math.max(raw.fiveMinutes ?? 0, 0);
		const hour = Math.max(raw.hour ?? 0, 0);
		if (five > 0 && hour > 0) return "split";
		if (hour > 0) return "hour";
		if (five > 0) return "five";
		return written > 0 ? "not told" : "nothing";
	}
	if (written === 0) return "nothing";
	const hour = Math.max(usage.cacheWrite1h ?? 0, 0);
	if (hour === 0) return "not told";
	return hour >= written ? "hour" : "split";
}

/**
 * providers.dev's lifetimes on the answering account's entry (section 4.8): for the request as it was sent, and for
 * the options "1h" and "5m", which an answer names when its whole write is in that cache. null: unknown.
 */
export interface AnswerRow {
	asked: number | null;
	hour: number | null;
	five: number | null;
}

const UNKNOWN_ROW: AnswerRow = { asked: null, hour: null, five: null };

/**
 * The answering account's lifetimes for one tier. Unknown throughout where the account is not known, where the gateway
 * says what it adds there is unknown (`adds: null`, D4), or on a format that declares nothing (D1).
 */
export function answerRow(
	data: Dataset,
	route: Route | null,
	model: { api?: string; compat?: CacheCompat },
	tier: Tier,
	at: string,
): AnswerRow {
	if (route?.kind !== "provimux" || route.accounts.length === 0) return { ...UNKNOWN_ROW };
	if (route.accounts.some((account) => account.adds === null)) return { ...UNKNOWN_ROW };
	if (tierValue(model.api, tier, model.compat) === undefined) return { ...UNKNOWN_ROW };
	const named = (value: string) =>
		known(
			read(data, withOption(route, value), { input_tokens: 0, lifetime: value, service_tier: null, at }).lifetime_s,
		);
	return { asked: tierLifetime(data, route, model, tier, at), hour: named("1h"), five: named("5m") };
}

/**
 * The lifetime of one answer's cache, in seconds, by R5's order (section 4.3): the answer's own report where it tells,
 * else the row's lifetime for the request as sent; a write split over both caches is unknown. A field of the row or
 * null, never a number of its own.
 */
export function answerLifetime(report: WriteReport, row: AnswerRow): number | null {
	if (report === "hour") return row.hour;
	if (report === "five") return row.five;
	if (report === "split") return null;
	return row.asked;
}

/**
 * The guard's whole decision (section 4.3), and the only place "stop" is written. Nothing where Pi itself stops, and
 * never "warm".
 */
export function guard(o: {
	piAction: "warm" | "stop";
	/** What Pi scheduled the run on (`getPromptCacheTtlMs` when the request started); undefined: not known. */
	scheduledMs: number | undefined;
	/** The answer's own lifetime (`answerLifetime`); null: unknown. */
	answerSeconds: number | null;
	/** The answering account has evidence against its lifetime (D6). */
	against: boolean;
	/** The request's own answer has not ended yet. */
	answering?: boolean;
	/** Several accounts share the highest priority and nothing shows the conversation stays on one (section 4.11). */
	unsettled?: boolean;
}): "stop" | undefined {
	if (o.piAction !== "warm") return undefined;
	if (o.answering || o.against || o.unsettled) return "stop";
	if (o.answerSeconds === null || o.scheduledMs === undefined) return "stop";
	return o.answerSeconds * MS_PER_SECOND === o.scheduledMs ? undefined : "stop";
}

const MS_PER_SECOND = 1000;

/** Whether a refresh's usage is evidence against the lifetime (D6): it wrote more than a tenth of its prompt. */
export function wroteAgain(usage: { input: number; cacheRead: number; cacheWrite: number }): boolean {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return usage.cacheWrite > 0 && usage.cacheWrite * 10 > prompt;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** What one provider stream event says of the request's usage; undefined where it says nothing. */
export interface StreamUsage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	raw?: RawSplit;
}

/**
 * The usage a provider's own stream event carries: Anthropic's `message_start` (`message.usage`) and `message_delta`
 * (`usage`), with the write's split where given; OpenAI Responses' `response.completed` (`response.usage`), which
 * counts no write: there the uncached part of the prompt is what the request wrote.
 */
export function usageOfEvent(data: unknown): StreamUsage | undefined {
	if (!isRecord(data)) return undefined;
	if (data.type === "message_start" || data.type === "message_delta") {
		const usage =
			data.type === "message_start" ? (isRecord(data.message) ? data.message.usage : undefined) : data.usage;
		if (!isRecord(usage)) return undefined;
		const split = isRecord(usage.cache_creation) ? usage.cache_creation : undefined;
		const fiveMinutes = count(split?.ephemeral_5m_input_tokens);
		const hour = count(split?.ephemeral_1h_input_tokens);
		const raw = fiveMinutes !== undefined || hour !== undefined ? { fiveMinutes, hour } : undefined;
		const input = count(usage.input_tokens);
		const cacheRead = count(usage.cache_read_input_tokens);
		const cacheWrite = count(usage.cache_creation_input_tokens);
		if (input === undefined && cacheRead === undefined && cacheWrite === undefined && !raw) return undefined;
		return { input: input ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0, ...(raw ? { raw } : {}) };
	}
	if (data.type === "response.completed" && isRecord(data.response) && isRecord(data.response.usage)) {
		const usage = data.response.usage;
		const total = count(usage.input_tokens);
		if (total === undefined) return undefined;
		const cached = Math.min(
			count(isRecord(usage.input_tokens_details) ? usage.input_tokens_details.cached_tokens : undefined) ?? 0,
			total,
		);
		return { input: 0, cacheRead: cached, cacheWrite: total - cached };
	}
	return undefined;
}

/** The tier Pi's request is sent with: PI_CACHE_RETENTION, as pi-ai reads it. */
export function piTier(env: NodeJS.ProcessEnv = process.env): Tier {
	return env.PI_CACHE_RETENTION === "long" ? "long" : "short";
}

/** A model as the declaration reads it. */
export interface DeclaringModel {
	id: string;
	api?: string;
	compat?: CacheCompat;
	promptCache?: DeclaredLifetimes;
}

/** One model's answers in this Pi process. */
interface ModelState {
	/** An answer of it was settled: from now on its declaration is its answering account's. */
	answered: boolean;
	/** The account the last answer named; undefined: it named none. */
	account?: string;
	/** The providers.dev entry the last answer named, where it named one. */
	entry?: string;
	/** The last answer's report. */
	report?: WriteReport;
	/** The accounts of this session's answers, the last two: one account twice running shows the conversation stays. */
	recent: Array<string | undefined>;
	/** A real request is out and its answer has not ended. */
	answering: boolean;
	/** The provider's own split of the answer in progress. */
	raw?: RawSplit;
	/** What Pi scheduled the run on, read when the request started. */
	scheduledMs?: number;
	/** The account the refresh in progress named. */
	refreshAccount?: string;
}

export interface CacheLifetimesOptions {
	/** The gateway's rows for a model, as last read; undefined: no list held. */
	rows: (modelId: string) => readonly Account[] | undefined;
	/** providers.dev's answers held for these entries, with no request. */
	dataset: (entries: string[]) => Dataset;
	/** The environment Pi reads its tier from. */
	env?: () => NodeJS.ProcessEnv;
	/** The instant of a reading. */
	now?: () => number;
}

/**
 * What this Pi process knows of each model's answers, and what it declares from them. In memory only: a restart begins
 * at the forecast again.
 */
export class CacheLifetimes {
	private models = new Map<string, ModelState>();
	/** The last report that told the cache (hour, five or split), by account. */
	private told = new Map<string, WriteReport>();
	/** The accounts with evidence against their lifetime (D6). */
	private against = new Set<string>();
	/** The list reads an answer's report brought, once per model, account and report. */
	private readFor = new Set<string>();

	constructor(private readonly options: CacheLifetimesOptions) {}

	private state(modelId: string): ModelState {
		let state = this.models.get(modelId);
		if (!state) {
			state = { answered: false, recent: [], answering: false };
			this.models.set(modelId, state);
		}
		return state;
	}

	private at(): string {
		return new Date(this.options.now?.() ?? Date.now()).toISOString();
	}

	private tier(): Tier {
		return piTier(this.options.env?.() ?? process.env);
	}

	/** The report an account's answer stands for: its own where it told; else the last one that told on that account. */
	private reportOf(account: string | undefined, report: WriteReport | undefined): WriteReport {
		if (report && TOLD.has(report)) return report;
		return (account !== undefined ? this.told.get(account) : undefined) ?? report ?? "not told";
	}

	/** The answering account's route and providers.dev's answers for it; null where it is not known. */
	private answering(
		modelId: string,
		account: string | undefined,
		entry: string | undefined,
	): { route: Route; data: Dataset } | null {
		const route = answeringRoute(modelId, this.options.rows(modelId), account, entry);
		return route ? { route, data: this.options.dataset(namedEntries(route)) } : null;
	}

	/**
	 * What a model declares: its forecast (as loaded) until an answer of it is settled; then its answering account's
	 * lifetimes, with what that account's answers told of their write for the tier Pi asks. Nothing where the account
	 * is not known or has evidence against it (D4, D6).
	 */
	declared(model: DeclaringModel): DeclaredLifetimes | undefined {
		const state = this.models.get(model.id);
		if (!state?.answered) return model.promptCache;
		const account = state.account;
		if (account === undefined || this.against.has(account)) return undefined;
		const found = this.answering(model.id, account, state.entry);
		if (!found) return undefined;
		const at = this.at();
		const declared = declaredLifetimes(found.data, found.route, model, at);
		const tier = this.tier();
		const report = this.reportOf(account, state.report);
		if (TOLD.has(report)) {
			const seconds = answerLifetime(report, answerRow(found.data, found.route, model, tier, at));
			if (seconds === null) delete declared[tier];
			else declared[tier] = seconds;
		}
		return orNone(declared);
	}

	/** Each model with its declaration (`promptCache`) as this process knows it now. */
	declare<T extends DeclaringModel>(models: readonly T[]): T[] {
		return models.map((model) => {
			const declared = this.declared(model);
			if (
				sameLifetimes(declared, model.promptCache) &&
				(declared === undefined) === (model.promptCache === undefined)
			)
				return model;
			const { promptCache: _before, ...rest } = model;
			return (declared ? { ...rest, promptCache: { ...declared } } : rest) as T;
		});
	}

	/** A session starts: what showed a conversation stays on one account was another conversation's. */
	sessionStarted(): void {
		for (const state of this.models.values()) {
			state.recent = [];
			state.answering = false;
			state.raw = undefined;
			state.refreshAccount = undefined;
		}
	}

	/** A real request of the model starts, scheduled by Pi on `scheduledMs`. */
	requestStarted(modelId: string, scheduledMs: number | undefined): void {
		const state = this.state(modelId);
		state.answering = true;
		state.raw = undefined;
		state.scheduledMs = scheduledMs;
	}

	/**
	 * A provider stream event of the model: the answer's own write split while its request is out; a refresh's usage
	 * otherwise (D6). True where it put an account in `against`.
	 */
	streamEvent(modelId: string, data: unknown, statedAccount: string | undefined): boolean {
		const state = this.state(modelId);
		const usage = usageOfEvent(data);
		if (state.answering) {
			if (usage?.raw) state.raw = { ...state.raw, ...stripUndefined(usage.raw) };
			return false;
		}
		if (statedAccount !== undefined) state.refreshAccount = statedAccount;
		if (!usage || !wroteAgain(usage)) return false;
		const account = state.refreshAccount ?? state.account;
		if (account === undefined || this.against.has(account)) return false;
		this.against.add(account);
		return true;
	}

	/**
	 * An answer of the model ended: its account, its report and what follows. `contradicts`: its report told another
	 * lifetime than its row gives for the request as sent (the list is read again, once per such report).
	 */
	settle(
		model: DeclaringModel,
		account: string | undefined,
		usage: { cacheWrite: number; cacheWrite1h?: number },
		entry?: string,
	): { report: WriteReport; contradicts: boolean } {
		const state = this.state(model.id);
		const report = writeReport(usage, state.raw);
		state.answering = false;
		state.raw = undefined;
		state.refreshAccount = undefined;
		state.answered = true;
		state.account = account;
		state.entry = entry;
		state.report = report;
		state.recent = [...state.recent, account].slice(-2);
		let contradicts = false;
		if (account !== undefined && TOLD.has(report)) {
			this.told.set(account, report);
			// An answer that reports its whole write in one cache is evidence for that lifetime again (D6).
			if (report !== "split") this.against.delete(account);
			const found = this.answering(model.id, account, entry);
			if (found && report !== "split") {
				const row = answerRow(found.data, found.route, model, this.tier(), this.at());
				const key = `${model.id}\n${account}\n${report}`;
				if (answerLifetime(report, row) !== row.asked) {
					contradicts = !this.readFor.has(key);
					this.readFor.add(key);
				} else {
					this.readFor.delete(`${model.id}\n${account}\nhour`);
					this.readFor.delete(`${model.id}\n${account}\nfive`);
				}
			}
		}
		return { report, contradicts };
	}

	/**
	 * A request of the model ended without an answer (an error, or aborted): it says nothing of an account or a write,
	 * so what the last answer said stands.
	 */
	answerFailed(modelId: string): void {
		const state = this.state(modelId);
		state.answering = false;
		state.raw = undefined;
	}

	/** The guard's answer to Pi for the model's run (section 4.3). */
	decide(model: DeclaringModel, piAction: "warm" | "stop"): "stop" | undefined {
		const state = this.models.get(model.id);
		if (!state) return guard({ piAction, scheduledMs: undefined, answerSeconds: null, against: false });
		const account = state.account;
		const found = this.answering(model.id, account, state.entry);
		const row = found ? answerRow(found.data, found.route, model, this.tier(), this.at()) : { ...UNKNOWN_ROW };
		const answerSeconds = state.answered ? answerLifetime(this.reportOf(account, state.report), row) : null;
		const shared = likelyAccounts([...(this.options.rows(model.id) ?? [])]).length > 1;
		const [before, last] = state.recent.length >= 2 ? state.recent : [undefined, undefined];
		const unsettled = shared && !(last !== undefined && before === last);
		return guard({
			piAction,
			scheduledMs: state.scheduledMs,
			answerSeconds,
			against: account !== undefined && this.against.has(account),
			answering: state.answering,
			unsettled,
		});
	}

	/** Whether an account has evidence against its lifetime (D6). */
	isAgainst(account: string): boolean {
		return this.against.has(account);
	}
}

function stripUndefined(raw: RawSplit): RawSplit {
	return {
		...(raw.fiveMinutes !== undefined ? { fiveMinutes: raw.fiveMinutes } : {}),
		...(raw.hour !== undefined ? { hour: raw.hour } : {}),
	};
}

export interface WarmGuardOptions {
	providerId: string;
	lifetimes: CacheLifetimes;
	/** The model as this extension registered it last; undefined: not one of its models. */
	registered: (modelId: string) => DeclaringModel | undefined;
	/** Registers the provider again, each model with its declaration now (`CacheLifetimes.declare`). */
	declareAgain: () => void;
	/** Reads the gateway's list once more (an answer's report contradicted its row). */
	readList: () => void;
}

/**
 * Pi's events, for the declaration and the guard. Its `provider_stream_event` handler must be registered before
 * `UpstreamsAnnouncer`'s, which takes each answer's statement off its event once read.
 */
export function registerWarmGuard(pi: ExtensionAPI, options: WarmGuardOptions): void {
	const { providerId, lifetimes } = options;
	const ours = (model: { provider?: string } | undefined): model is { provider: string; id: string } =>
		model?.provider === providerId;
	/** Registers again where a model's declaration is no longer what was registered. */
	const declareAgainWhereChanged = (modelId: string) => {
		const model = options.registered(modelId);
		if (!model) return;
		const now = lifetimes.declared(model);
		if (!sameLifetimes(now, model.promptCache) || (now === undefined) !== (model.promptCache === undefined))
			options.declareAgain();
	};

	pi.on("session_start", () => lifetimes.sessionStarted());

	pi.on("turn_start", (_event, ctx) => {
		const model = ctx.model;
		if (!ours(model)) return;
		lifetimes.requestStarted(model.id, getPromptCacheTtlMs(model, undefined));
	});

	pi.on("provider_stream_event", (event) => {
		if (event.provider !== providerId) return;
		const stated = statementOfEvent(event.data);
		const account = typeof stated?.account === "string" && stated.account ? stated.account : undefined;
		if (lifetimes.streamEvent(event.model, event.data, account)) declareAgainWhereChanged(event.model);
	});

	pi.on("message_end", (event) => {
		const message = event.message as unknown;
		if (!isRecord(message) || message.role !== "assistant" || message.provider !== providerId) return undefined;
		if (typeof message.model !== "string" || !isRecord(message.usage)) return undefined;
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			lifetimes.answerFailed(message.model);
			return undefined;
		}
		const model = options.registered(message.model) ?? { id: message.model };
		const said = answerOf(message);
		const account = typeof said?.account === "string" && said.account ? said.account : undefined;
		const entry = statedEntry(said) ?? undefined;
		const usage = message.usage as { cacheWrite?: unknown; cacheWrite1h?: unknown };
		const { contradicts } = lifetimes.settle(
			model,
			account,
			{
				cacheWrite: typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0,
				...(typeof usage.cacheWrite1h === "number" ? { cacheWrite1h: usage.cacheWrite1h } : {}),
			},
			entry,
		);
		if (contradicts) options.readList();
		declareAgainWhereChanged(message.model);
		return undefined;
	});

	pi.on("cache_warming_decision", (event, ctx) => {
		const model = ctx.model;
		if (!ours(model)) return undefined;
		const decision = lifetimes.decide(model as DeclaringModel, event.action);
		return decision ? { action: decision } : undefined;
	});
}

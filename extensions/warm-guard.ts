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
import { type Api, getPromptCacheTtlMs, type Model } from "@earendil-works/pi-ai";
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
import { answerOf, observeRequests, requestOf, type SentRequest, statedEntry } from "./upstreams.ts";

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
 * The guard's whole decision (section 4.3), and the only place "stop" is written. It stops unless the run's own
 * request proves the lifetime Pi timed it on: anything not known costs an unprotected wait, never a paid request.
 * Silent (Pi's own decision stands) only where all of this holds for the one request that started the run:
 * 1. it settled without an error, and no newer request of the session is out (`answering`);
 * 2. its answer named its account and its entry itself, and that account is in the current list (`named`);
 * 3. the lifetime Pi scheduled on, from the model and tier of the request as it was sent, equals what the current row
 *    of that account declares for that tier (`scheduledMs`, `rowSeconds`);
 * 4. that answer's own write report does not contradict it (`reportSeconds`: undefined where it tells nothing);
 * 5. no refresh of the run was answered by another account, failed, or wrote more than a tenth of its prompt
 *    (`spoiled`);
 * and the account has no evidence against it (D6) and the conversation is shown to stay on it (`unsettled`).
 * Where Pi itself stops, nothing; never "warm".
 */
export function guard(o: {
	piAction: "warm" | "stop";
	answering?: boolean;
	settled: boolean;
	named: boolean;
	scheduledMs: number | undefined;
	rowSeconds: number | null;
	reportSeconds?: number | null;
	spoiled: boolean;
	against: boolean;
	unsettled: boolean;
}): "stop" | undefined {
	if (o.piAction !== "warm") return undefined;
	const proven =
		o.answering !== true &&
		o.settled &&
		o.named &&
		o.rowSeconds !== null &&
		o.scheduledMs !== undefined &&
		o.rowSeconds * MS_PER_SECOND === o.scheduledMs &&
		(o.reportSeconds === undefined || o.reportSeconds === o.rowSeconds) &&
		!o.spoiled &&
		!o.against &&
		!o.unsettled;
	return proven ? undefined : "stop";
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

/** The tier a request was sent with: its `cacheRetention`, else PI_CACHE_RETENTION as pi-ai reads it; none: "none". */
export function requestTier(options: SentRequest["options"]): Tier | undefined {
	const stated = options?.cacheRetention;
	if (stated === "none") return undefined;
	if (stated === "long" || stated === "short") return stated;
	const env = isRecord(options?.env) ? (options.env as NodeJS.ProcessEnv) : undefined;
	return (env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === "long" ? "long" : "short";
}

/** Pi's refresh: the request replayed with one output token and no continuation (`getCacheWarmingRequestOptions`). */
export function isRefresh(options: SentRequest["options"]): boolean {
	return options?.maxTokens === 1 && options?.disableContinuation === true;
}

/** The provider's own split of a request's write, from that request's own stream events; the last stated wins. */
export function splitOf(events: readonly unknown[]): RawSplit | undefined {
	let raw: RawSplit | undefined;
	for (const event of events) {
		const stated = usageOfEvent(event)?.raw;
		if (stated) raw = { ...raw, ...stripUndefined(stated) };
	}
	return raw;
}

function stripUndefined(raw: RawSplit): RawSplit {
	return {
		...(raw.fiveMinutes !== undefined ? { fiveMinutes: raw.fiveMinutes } : {}),
		...(raw.hour !== undefined ? { hour: raw.hour } : {}),
	};
}

const FAILED = new Set(["error", "aborted"]);
const counted = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Pi's usage of a settled request, as the report and D6 read it; OpenAI counts no write: its uncached input is one. */
function usageOf(request: SentRequest): {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
} {
	const usage = isRecord(request.settled?.usage) ? request.settled.usage : {};
	const input = counted(usage.input);
	const cacheRead = counted(usage.cacheRead);
	const cacheWrite = counted(usage.cacheWrite);
	if (request.model.api === "openai-responses") return { input: 0, cacheRead, cacheWrite: cacheWrite + input };
	return {
		input,
		cacheRead,
		cacheWrite,
		...(typeof usage.cacheWrite1h === "number" ? { cacheWrite1h: usage.cacheWrite1h } : {}),
	};
}

/** A model as the declaration reads it. */
export interface DeclaringModel {
	id: string;
	api?: string;
	compat?: CacheCompat;
	promptCache?: DeclaredLifetimes;
}

/** A model's last settled answer, for its declaration: only that answer's own facts. */
interface Answer {
	account?: string;
	entry?: string;
	report: WriteReport;
	tier?: Tier;
	/** The model's rows when it was settled: its report counts only while the list says the same. */
	rows: string;
}

/** Pi's warming run: the session's request that started it, and what its refreshes showed. */
interface Run {
	/** A request of the session is out and its answer has not ended. */
	answering: boolean;
	/** The request whose answer ended last, with its model; undefined: not one of this provider's own adapters. */
	request?: SentRequest;
	modelId?: string;
	/** A refresh of the run was answered by another account, failed, or wrote again: no more warming in it. */
	spoiled: boolean;
}

export interface CacheLifetimesOptions {
	/** The gateway's rows for a model, as last read; undefined: no list held. */
	rows: (modelId: string) => readonly Account[] | undefined;
	/** providers.dev's answers held for these entries, with no request. */
	dataset: (entries: string[]) => Dataset;
	/** The instant of a reading. */
	now?: () => number;
}

/**
 * What this Pi process knows of each request and answer of this provider, what each model declares from it, and the
 * guard's decision. In memory only: a restart begins at the forecast again.
 */
export class CacheLifetimes {
	private answers = new Map<string, Answer>();
	/** The accounts of the session's last two answers, by model (section 4.11). */
	private recent = new Map<string, Array<string | undefined>>();
	/** The accounts with evidence against their lifetime (D6). */
	private against = new Set<string>();
	/** The list reads an answer's report brought, once per model, account and report. */
	private readFor = new Set<string>();
	/** What Pi scheduled each request on, from the model and tier it was sent with. */
	private sent = new WeakMap<SentRequest, { scheduledMs: number | undefined; tier: Tier | undefined }>();
	private run: Run = { answering: false, spoiled: false };

	constructor(private readonly options: CacheLifetimesOptions) {}

	private at(): string {
		return new Date(this.options.now?.() ?? Date.now()).toISOString();
	}

	private rowsKey(modelId: string): string {
		return JSON.stringify(this.options.rows(modelId) ?? null);
	}

	/** The account's route with the entry its answer named, and providers.dev's answers for it; null: not known. */
	private route(modelId: string, account: string | undefined, entry: string | undefined) {
		if (!account || !entry) return null;
		const route = answeringRoute(modelId, this.options.rows(modelId), account, entry);
		return route ? { route, data: this.options.dataset(namedEntries(route)) } : null;
	}

	/**
	 * What a model declares: its forecast (as loaded) until an answer of it is settled; then the lifetimes of the account
	 * that answer named, on the entry it named, with what that answer itself told of its write for the tier it was sent
	 * with, while the list says what it said then. Nothing where the answer named no account or no entry, the list has
	 * no row for it, or the account has evidence against it (D4, D6).
	 */
	declared(model: DeclaringModel): DeclaredLifetimes | undefined {
		const answer = this.answers.get(model.id);
		if (!answer) return model.promptCache;
		if (!answer.account || this.against.has(answer.account)) return undefined;
		const found = this.route(model.id, answer.account, answer.entry);
		if (!found) return undefined;
		const at = this.at();
		const declared = declaredLifetimes(found.data, found.route, model, at);
		if (answer.tier && TOLD.has(answer.report) && answer.rows === this.rowsKey(model.id)) {
			const seconds = answerLifetime(answer.report, answerRow(found.data, found.route, model, answer.tier, at));
			if (seconds === null) delete declared[answer.tier];
			else declared[answer.tier] = seconds;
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

	/** A session starts: no run, and nothing yet shows a conversation stays on one account. */
	sessionStarted(): void {
		this.recent.clear();
		this.run = { answering: false, spoiled: false };
	}

	/** A turn of the session starts: its request is about to go out, and the run is its. */
	turnStarted(): void {
		this.run = { answering: true, spoiled: false };
	}

	/**
	 * A request of this provider leaves (`observeRequests`): what Pi timed it on is kept with it. A refresh of the
	 * current run is watched; `onSpoiled` is told when it spoiled the run and changed what is known against an account.
	 */
	observed(request: SentRequest, onAgainst?: () => void): void {
		const model = request.model as Model<Api>;
		const tier = requestTier(request.options);
		let scheduledMs: number | undefined;
		try {
			scheduledMs = getPromptCacheTtlMs(model, request.options as never);
		} catch {
			scheduledMs = undefined;
		}
		this.sent.set(request, { scheduledMs, tier });
		if (!isRefresh(request.options)) return;
		const run = this.run;
		void request.done.then(() => {
			if (this.refreshEnded(run, request)) onAgainst?.();
		});
	}

	/** A refresh ended: another account, a failure or a write again spoils its run (5); a write again is D6. */
	private refreshEnded(run: Run, request: SentRequest): boolean {
		const failed = !request.settled || FAILED.has(String(request.settled.stopReason));
		const other = request.account === undefined || request.account !== run.request?.account;
		const usage = usageOf(request);
		const wrote = !failed && wroteAgain(usage);
		if (failed || other || wrote) run.spoiled = true;
		const account = request.account ?? run.request?.account;
		if (!wrote || account === undefined || this.against.has(account)) return false;
		this.against.add(account);
		return true;
	}

	/**
	 * An answer of the session ended (`message_end`). Of this provider: the run is that request's, and the model's
	 * declaration follows that answer. `contradicts`: its report told another lifetime than its row gives for the
	 * request as sent (the list is read again, once per such report).
	 */
	settle(message: Record<string, unknown>, providerId: string): { modelId?: string; contradicts: boolean } {
		const ours = message.provider === providerId && typeof message.model === "string";
		const request = ours ? requestOf(message) : undefined;
		this.run = {
			answering: false,
			spoiled: false,
			...(request ? { request } : {}),
			...(ours ? { modelId: message.model as string } : {}),
		};
		if (!ours) return { contradicts: false };
		const modelId = message.model as string;
		// A request that failed says nothing of an account or a write: the declaration stays as it was.
		if (FAILED.has(String(message.stopReason))) return { modelId, contradicts: false };
		const said = answerOf(message);
		const account = request
			? request.account
			: typeof said?.account === "string" && said.account
				? said.account
				: undefined;
		const named = request ? request.entry : statedEntry(said);
		const entry = typeof named === "string" ? named : undefined;
		const usage = isRecord(message.usage) ? message.usage : {};
		const report = writeReport(
			{
				cacheWrite: counted(usage.cacheWrite),
				...(typeof usage.cacheWrite1h === "number" ? { cacheWrite1h: usage.cacheWrite1h } : {}),
			},
			request ? splitOf(request.usageEvents) : undefined,
		);
		const tier = request ? this.sent.get(request)?.tier : undefined;
		this.answers.set(modelId, {
			...(account ? { account } : {}),
			...(entry ? { entry } : {}),
			report,
			...(tier ? { tier } : {}),
			rows: this.rowsKey(modelId),
		});
		this.recent.set(modelId, [...(this.recent.get(modelId) ?? []), account].slice(-2));
		let contradicts = false;
		if (account && (report === "hour" || report === "five")) {
			// An answer that reports its whole write in one cache is evidence for that lifetime again (D6).
			this.against.delete(account);
			const found = this.route(modelId, account, entry);
			if (found && tier && request) {
				const row = answerRow(found.data, found.route, request.model as DeclaringModel, tier, this.at());
				const key = `${modelId}\n${account}\n${report}`;
				if (answerLifetime(report, row) !== row.asked) {
					contradicts = !this.readFor.has(key);
					this.readFor.add(key);
				} else {
					this.readFor.delete(`${modelId}\n${account}\nhour`);
					this.readFor.delete(`${modelId}\n${account}\nfive`);
				}
			}
		}
		return { modelId, contradicts };
	}

	/** The guard's answer to Pi for the run of the session's model (`guard`). */
	decide(modelId: string, piAction: "warm" | "stop"): "stop" | undefined {
		const run = this.run;
		const request = run.modelId === modelId ? run.request : undefined;
		const sent = request ? this.sent.get(request) : undefined;
		const settled = !!request?.settled && !FAILED.has(String(request.settled.stopReason));
		const account = request?.account;
		const entry = typeof request?.entry === "string" ? request.entry : undefined;
		const found = request ? this.route(modelId, account, entry) : null;
		const model = (request?.model ?? {}) as DeclaringModel;
		const at = this.at();
		const rowSeconds = found && sent?.tier ? tierLifetime(found.data, found.route, model, sent.tier, at) : null;
		let reportSeconds: number | null | undefined;
		if (request && found && sent?.tier) {
			const report = writeReport(usageOf(request), splitOf(request.usageEvents));
			const row = answerRow(found.data, found.route, model, sent.tier, at);
			reportSeconds =
				report === "hour" ? row.hour : report === "five" ? row.five : report === "split" ? null : undefined;
		}
		const shared = likelyAccounts([...(this.options.rows(modelId) ?? [])]).length > 1;
		const [before, last] = this.recent.get(modelId) ?? [];
		return guard({
			piAction,
			answering: run.answering,
			settled,
			named: !!found,
			scheduledMs: sent?.scheduledMs,
			rowSeconds,
			reportSeconds,
			spoiled: run.spoiled,
			against: account !== undefined && this.against.has(account),
			unsettled: shared && !(last !== undefined && before === last && (this.recent.get(modelId)?.length ?? 0) >= 2),
		});
	}

	/** Whether an account has evidence against its lifetime (D6). */
	isAgainst(account: string): boolean {
		return this.against.has(account);
	}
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

/** Pi's events and this provider's requests, for the declaration and the guard. */
export function registerWarmGuard(pi: ExtensionAPI, options: WarmGuardOptions): void {
	const { providerId, lifetimes } = options;
	/** Registers again where a model's declaration is no longer what was registered. */
	const declareAgainWhereChanged = (modelId: string) => {
		const model = options.registered(modelId);
		if (!model) return;
		const now = lifetimes.declared(model);
		if (!sameLifetimes(now, model.promptCache) || (now === undefined) !== (model.promptCache === undefined))
			options.declareAgain();
	};

	const release = observeRequests(providerId, (request) =>
		lifetimes.observed(request, () => {
			if (typeof request.model.id === "string") declareAgainWhereChanged(request.model.id);
		}),
	);
	pi.on("session_shutdown", () => release());
	pi.on("session_start", () => lifetimes.sessionStarted());
	pi.on("turn_start", () => lifetimes.turnStarted());

	pi.on("message_end", (event) => {
		const message = event.message as unknown;
		if (!isRecord(message) || message.role !== "assistant") return undefined;
		const { modelId, contradicts } = lifetimes.settle(message, providerId);
		if (contradicts) options.readList();
		if (modelId) declareAgainWhereChanged(modelId);
		return undefined;
	});

	pi.on("cache_warming_decision", (event, ctx) => {
		const model = ctx.model;
		if (model?.provider !== providerId) return undefined;
		const decision = lifetimes.decide(model.id, event.action);
		return decision ? { action: decision } : undefined;
	});
}

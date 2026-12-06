/**
 * The declaration that follows each answer, and the guard on Pi's cache warmer.
 *
 * Consumes confirmed Protocol-3 `ConfirmedAttempt` receipts and instance-scoped `SentAttemptHandle` dispatches
 * (both ordinary turns and Pi's `maxTokens: 1, disableContinuation: true` built-in refreshes).
 * Removes all raw SSE `message_start`/`message_delta` split scraping and global request observer sets.
 */
import { type Api, getPromptCacheTtlMs, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type GatewayAccount, likelyAccounts } from "./gateway.ts";
import {
	addedRetention,
	answeringAccounts,
	type CacheCompat,
	type DeclaredLifetimes,
	declaredLifetimes,
	optionLifetime,
	orNone,
	sameLifetimes,
	type Tier,
	tierLifetime,
	tierValue,
} from "./lifetimes.ts";
import {
	type ConfirmedAttempt,
	confirmedAttemptOf,
	type SentAttemptHandle,
	sentAttemptOf,
} from "./protocol3-transport.ts";
import { type AnsweredAttempt, isObj, type ReadingsCatalog, type Ref } from "./readings/index.ts";

/** What an answer reports of its cache write. */
export type WriteReport = "hour" | "five" | "not told" | "split" | "nothing";

/**
 * Determine the cache write report directly from the confirmed Protocol-3 receipt (`write_tokens` / `block_ttls`)
 * and confirmed usage counts (zero raw SSE event scraping).
 */
export function writeReportFromAttempt(
	receipt: AnsweredAttempt | null | undefined,
	usage: { cacheWrite: number; cacheWrite1h?: number },
): WriteReport {
	const written = Math.max(usage.cacheWrite || 0, 0);
	const wt = receipt?.write_tokens;
	if (wt) {
		const five = Math.max(wt["5m"] ?? 0, 0);
		const hour = Math.max(wt["1h"] ?? 0, 0);
		if (five > 0 && hour > 0) return "split";
		if (hour > 0) return "hour";
		if (five > 0) return "five";
		return written > 0 ? "not told" : "nothing";
	}
	if (written === 0) return "nothing";
	const ttls = receipt?.block_ttls;
	if (ttls && ttls.length > 0) {
		if (ttls.some((t) => t === null)) return "not told";
		const has5m = ttls.includes("5m");
		const has1h = ttls.includes("1h");
		if (has5m && has1h) return "split";
		if (has1h) return "hour";
		if (has5m) return "five";
	}
	const hour = Math.max(usage.cacheWrite1h ?? 0, 0);
	if (hour === 0) return "not told";
	return hour >= written ? "hour" : "split";
}

/**
 * providers.dev's lifetimes on the answering account's entry: for the request as sent, and for `"1h"` and `"5m"`.
 */
export interface AnswerRow {
	asked: number | null;
	hour: number | null;
	five: number | null;
}

const UNKNOWN_ROW: AnswerRow = { asked: null, hour: null, five: null };

/**
 * The answering account's lifetimes for one tier. Unknown when the account is absent, `adds === null`,
 * or on a format that declares nothing (Codex).
 */
export function answerRow(
	catalog: ReadingsCatalog,
	accounts: readonly GatewayAccount[] | null,
	model: { api?: string; compat?: CacheCompat },
	tier: Tier,
	at: string,
): AnswerRow {
	if (!accounts || accounts.length === 0) return { ...UNKNOWN_ROW };
	if (accounts.some((account) => !account.forecast || account.forecast.adds === null)) return { ...UNKNOWN_ROW };
	if (tierValue(model.api, tier, model.compat) === undefined) return { ...UNKNOWN_ROW };
	return {
		asked: tierLifetime(catalog, accounts, model, tier, at),
		hour: optionLifetime(catalog, accounts, model, "1h", at),
		five: optionLifetime(catalog, accounts, model, "5m", at),
	};
}

/** The lifetime of one answer's cache in seconds: explicit report when unambiguous, else asked; split is unknown. */
export function answerLifetime(report: WriteReport, row: AnswerRow): number | null {
	if (report === "hour") return row.hour;
	if (report === "five") return row.five;
	if (report === "split") return null;
	return row.asked;
}

/** The guard's decision: stops unless the run's own request proves the lifetime Pi scheduled on. */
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

/** Whether a refresh's usage shows it kept the cache: at least nine tenths of its prompt read from it. */
export function keptCache(usage: { input: number; cacheRead: number; cacheWrite: number }): boolean {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return prompt > 0 && usage.cacheRead * 10 >= prompt * 9;
}

const NAMED: Partial<Record<WriteReport, string>> = { hour: "1h", five: "5m" };
const FAILED = new Set(["error", "aborted"]);
const counted = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The tier Pi's request is sent with: PI_CACHE_RETENTION, as pi-ai reads it. */
export function piTier(env: NodeJS.ProcessEnv = process.env): Tier {
	return env.PI_CACHE_RETENTION === "long" ? "long" : "short";
}

/** The tier a request was sent with: its `cacheRetention`, else `PI_CACHE_RETENTION`; undefined for `"none"`. */
export function requestTier(options: Record<string, unknown> | undefined): Tier | undefined {
	const stated = options?.cacheRetention;
	if (stated === "none") return undefined;
	if (stated === "long" || stated === "short") return stated;
	const env = isObj(options?.env) ? (options.env as NodeJS.ProcessEnv) : undefined;
	return (env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === "long" ? "long" : "short";
}

/** Pi's built-in refresh: one output token with no continuation. */
export function isRefresh(options: Record<string, unknown> | undefined): boolean {
	return options?.maxTokens === 1 && options?.disableContinuation === true;
}

export interface DeclaringModel {
	id: string;
	api?: string;
	compat?: CacheCompat;
	promptCache?: DeclaredLifetimes;
}

interface Answer {
	account?: string;
	entry?: Ref;
	report: WriteReport;
	tier?: Tier;
	rows: string;
}

interface Run {
	answering: boolean;
	handle?: SentAttemptHandle;
	attempt?: ConfirmedAttempt;
	modelId?: string;
	spoiled: boolean;
	inFlight: number;
}

export interface CacheLifetimesOptions {
	/** The gateway's protocol-3 rows for a model, as currently held. */
	rows: (modelId: string) => readonly GatewayAccount[] | undefined;
	/** Held providers.dev v2 catalog (never fetches on the answer path). */
	catalog: () => ReadingsCatalog;
	/** The instant of a reading. */
	now?: () => number;
}

/**
 * Tracks confirmed turns & built-in refreshes for cache lifetime declaration and warming guards.
 */
export class CacheLifetimes {
	private answers = new Map<string, Answer>();
	private recent = new Map<string, Array<string | undefined>>();
	private against = new Set<string>();
	private readFor = new Set<string>();
	private sent = new WeakMap<SentAttemptHandle, { scheduledMs: number | undefined; tier: Tier | undefined }>();
	private run: Run = { answering: false, spoiled: false, inFlight: 0 };

	constructor(private readonly options: CacheLifetimesOptions) {}

	private at(): string {
		return new Date(this.options.now?.() ?? Date.now()).toISOString();
	}

	private rowsKey(modelId: string): string {
		return JSON.stringify(this.options.rows(modelId) ?? null);
	}

	private route(modelId: string, account: string | undefined, entry: Ref | undefined) {
		if (!account || !entry) return null;
		const accounts = answeringAccounts(this.options.rows(modelId), account, entry);
		return accounts ? { accounts, catalog: this.options.catalog() } : null;
	}

	declared(model: DeclaringModel): DeclaredLifetimes | undefined {
		const answer = this.answers.get(model.id);
		if (!answer) return model.promptCache;
		if (!answer.account || this.against.has(answer.account)) return undefined;
		const found = this.route(model.id, answer.account, answer.entry);
		if (!found) return undefined;
		const added = addedRetention(found.accounts);
		const named = NAMED[answer.report];
		const otherwise = answer.report === "split" || (named !== undefined && named !== added);
		if (otherwise && answer.rows === this.rowsKey(model.id)) return undefined;
		return orNone(declaredLifetimes(found.catalog, found.accounts, model, this.at()));
	}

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

	sessionStarted(): void {
		this.recent.clear();
		this.against.clear();
		this.run = { answering: false, spoiled: false, inFlight: 0 };
	}

	turnStarted(): void {
		this.run = { answering: true, spoiled: false, inFlight: 0 };
	}

	/** Record an outbound attempt from this instance+session; watch built-in refreshes via `handle.done`. */
	observed(handle: SentAttemptHandle, onAgainst?: () => void): void {
		const model = handle.model as unknown as Model<Api>;
		const tier = requestTier(handle.options);
		let scheduledMs: number | undefined;
		try {
			scheduledMs = getPromptCacheTtlMs(model, handle.options as never);
		} catch {
			scheduledMs = undefined;
		}
		this.sent.set(handle, { scheduledMs, tier });
		if (handle.operation !== "builtin_warm") return;
		const run = this.run;
		run.inFlight++;
		void handle.done.then((confirmed) => {
			run.inFlight--;
			if (this.refreshEnded(run, confirmed)) onAgainst?.();
		});
	}

	private refreshEnded(run: Run, confirmed: ConfirmedAttempt | null): boolean {
		const ownReceipt = run.attempt?.receipt;
		const refreshReceipt = confirmed?.receipt;
		const proved =
			!!ownReceipt &&
			!!confirmed &&
			!!refreshReceipt &&
			!FAILED.has(confirmed.stopReason) &&
			refreshReceipt.account === ownReceipt.account &&
			refreshReceipt.entry !== null &&
			refreshReceipt.entry === ownReceipt.entry &&
			keptCache(confirmed.usage);
		if (proved) return false;
		run.spoiled = true;
		const account = ownReceipt?.account;
		if (!account || this.against.has(account)) return false;
		this.against.add(account);
		return true;
	}

	settle(message: Record<string, unknown>, providerId: string): { modelId?: string; contradicts: boolean } {
		const ours = message.provider === providerId && typeof message.model === "string";
		const handle = ours ? sentAttemptOf(message) : undefined;
		const attempt = ours ? confirmedAttemptOf(message) : undefined;
		this.run = {
			answering: false,
			spoiled: false,
			inFlight: 0,
			...(handle ? { handle } : {}),
			...(attempt ? { attempt } : {}),
			...(ours ? { modelId: message.model as string } : {}),
		};
		if (!ours) return { contradicts: false };
		const modelId = message.model as string;
		if (FAILED.has(String(message.stopReason))) return { modelId, contradicts: false };
		const receipt = attempt?.receipt;
		const account = receipt?.account;
		const entry = receipt?.entry ?? undefined;
		const usage = isObj(message.usage) ? message.usage : {};
		const report = writeReportFromAttempt(receipt, {
			cacheWrite: attempt ? attempt.usage.cacheWrite : counted(usage.cacheWrite),
			...(typeof usage.cacheWrite1h === "number" ? { cacheWrite1h: usage.cacheWrite1h } : {}),
		});
		const tier = handle ? this.sent.get(handle)?.tier : undefined;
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
			const found = this.route(modelId, account, entry);
			if (found && NAMED[report] === addedRetention(found.accounts)) this.against.delete(account);
			if (found && tier && handle) {
				const row = answerRow(
					found.catalog,
					found.accounts,
					handle.model as unknown as DeclaringModel,
					tier,
					this.at(),
				);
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

	decide(modelId: string, piAction: "warm" | "stop"): "stop" | undefined {
		const run = this.run;
		const handle = run.modelId === modelId ? run.handle : undefined;
		const attempt = run.modelId === modelId ? run.attempt : undefined;
		const sent = handle ? this.sent.get(handle) : undefined;
		const settled = !!attempt && !FAILED.has(attempt.stopReason);
		const receipt = attempt?.receipt;
		const account = receipt?.account;
		const entry = receipt?.entry ?? undefined;
		const found = handle ? this.route(modelId, account, entry) : null;
		const model = (handle?.model ?? {}) as DeclaringModel;
		const at = this.at();
		const rowSeconds = found && sent?.tier ? tierLifetime(found.catalog, found.accounts, model, sent.tier, at) : null;
		let reportSeconds: number | null | undefined;
		if (attempt && found && sent?.tier) {
			const report = writeReportFromAttempt(receipt, attempt.usage);
			const row = answerRow(found.catalog, found.accounts, model, sent.tier, at);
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
			spoiled: run.spoiled || run.inFlight > 0,
			against: account !== undefined && this.against.has(account),
			unsettled: shared && !(last !== undefined && before === last && (this.recent.get(modelId)?.length ?? 0) >= 2),
		});
	}

	isAgainst(account: string): boolean {
		return this.against.has(account);
	}
}

export interface WarmGuardOptions {
	providerId: string;
	lifetimes: CacheLifetimes;
	registered: (modelId: string) => DeclaringModel | undefined;
	/** Instance-scoped dispatch subscription from `protocol3-transport.ts` (zero globals). */
	subscribeDispatches: (listener: (handle: SentAttemptHandle) => void) => () => void;
	declareAgain?: () => void;
	readList?: () => void;
}

export function registerWarmGuard(pi: ExtensionAPI, options: WarmGuardOptions): void {
	const { providerId, lifetimes } = options;
	const declareAgainWhereChanged = (modelId: string) => {
		if (!options.declareAgain) return;
		const model = options.registered(modelId);
		if (!model) return;
		const now = lifetimes.declared(model);
		if (!sameLifetimes(now, model.promptCache) || (now === undefined) !== (model.promptCache === undefined))
			options.declareAgain();
	};

	let sessionId: string | undefined;
	const release = options.subscribeDispatches((handle) => {
		if (handle.provider !== providerId) return;
		const sentSessionId = handle.options?.sessionId;
		if (typeof sentSessionId !== "string" || sessionId === undefined || sentSessionId !== sessionId) return;
		lifetimes.observed(handle, () => {
			if (typeof handle.model.id === "string") declareAgainWhereChanged(handle.model.id);
		});
	});
	pi.on("session_shutdown", () => release());
	pi.on("session_start", (_event, ctx) => {
		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			sessionId = undefined;
		}
		lifetimes.sessionStarted();
	});
	pi.on("turn_start", () => lifetimes.turnStarted());

	pi.on("message_end", (event) => {
		const message = event.message as unknown;
		if (!isObj(message) || message.role !== "assistant") return undefined;
		const { modelId, contradicts } = lifetimes.settle(message, providerId);
		if (contradicts) options.readList?.();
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

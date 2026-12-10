/** One attempt's state machine (fail-closed receipt correlation and 5-gate completion) and the attempt records attached to messages. */
import { parseLiveAnsweredAttempt } from "./gateway.ts";
import type { AnsweredAttempt } from "./readings/types.ts";
import { isObj, structuralKey } from "./readings/validate.ts";
import { getRuntime } from "./runtime.ts";

type Rec = Record<string, unknown>;
type StrMap = Record<string, string>;

export const PROVIMUX_REQUEST_ID_HEADER = "x-provimux-request-id" as const;

export type TurnOperationKind = "ordinary" | "builtin_warm";
export type InternalOperationKind = TurnOperationKind | "keeper_paid";
export type UnattributedReason = "no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated";
export type AuthHeaderInfo = { readonly kind?: string; readonly provider?: string; readonly host?: string };
export type WsTurnStartInfo = { socket?: object; requestId: unknown; auth?: Rec; responseId?: unknown };
export type UsageCounts = Record<"input" | "output" | "cacheRead" | "cacheWrite", number>;
export type TransportModelLike = { provider: string; id?: string; api?: string; baseUrl?: string };
export type CodexWsAttemptHooks = {
	onWsTurnStart(i: WsTurnStartInfo): void;
	onProvisionalReceipt(r: unknown): void;
	onAttemptReset(): void;
};
export interface TurnMeta {
	readonly providerId: string;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly sessionId?: string;
	readonly operation: InternalOperationKind;
	readonly protocolNegotiated: boolean;
}
export interface ConfirmedAttempt extends TurnMeta {
	readonly version: 3;
	readonly dispatchAt: string;
	readonly completedAt: string;
	readonly receipt: AnsweredAttempt | null;
	readonly unattributedReason?: UnattributedReason;
	readonly auth: AuthHeaderInfo | null;
	readonly sentBody: unknown;
	readonly sentServiceTier: string | null;
	readonly usage: UsageCounts;
	readonly stopReason: string;
}
export type TurnOutcomeEvent =
	| { readonly kind: "attributed"; readonly attempt: ConfirmedAttempt; readonly receipt: AnsweredAttempt }
	| {
			readonly kind: "unattributed_ordinary";
			readonly attempt: ConfirmedAttempt;
			readonly reason: UnattributedReason;
	  };
export type KeeperAttemptOutcome =
	| { readonly kind: "attributed"; readonly attempt: ConfirmedAttempt; readonly receipt: AnsweredAttempt }
	| {
			readonly kind: "unattributed";
			readonly attempt: ConfirmedAttempt;
			readonly reason: UnattributedReason;
	  };
export type SentAttemptHandle = {
	readonly provider: string;
	readonly model: TransportModelLike;
	readonly options?: Rec;
	readonly operation: InternalOperationKind;
	readonly done: Promise<ConfirmedAttempt | null>;
};
export type AttemptTrackerOptions = TurnMeta & {
	signal?: AbortSignal;
	now?: () => number;
	onOutcome?: (e: TurnOutcomeEvent) => void;
	onKeeperOutcome?: (e: KeeperAttemptOutcome) => void;
};

const socketSeenIds = new WeakMap<object, Set<string>>();
const BAD_STOPS = new Set(["", "error", "aborted", "pending"]);
const FAILED_STATUS = new Set(["failed", "incomplete", "cancelled"]);
const RESET_EVENTS = new Set(["response.failed", "response.incomplete", "error"]);
const isMaxOutputTokensIncomplete = (data: Rec): boolean => {
	if (data.error != null) return false;
	const res = isObj(data.response) ? data.response : undefined;
	if (!res || res.error != null) return false;
	const st = typeof res.status === "string" ? res.status : "";
	if (st !== "" && st !== "incomplete") return false;
	const details = isObj(res.incomplete_details) ? res.incomplete_details : undefined;
	return details?.reason === "max_output_tokens";
};
const trimStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const nonNeg = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const readUsage = (m: unknown) =>
	Object.fromEntries(
		(["input", "output", "cacheRead", "cacheWrite"] as const).map((k) => [k, isObj(m) ? nonNeg(m[k]) : 0]),
	) as UsageCounts;
export const hdr = (h: Headers | StrMap, n: string) =>
	h instanceof Headers ? (h.get(n) ?? undefined) : Object.entries(h).find(([k]) => k.toLowerCase() === n)?.[1];
const normAuth = (k: unknown, p: unknown, h: unknown): AuthHeaderInfo | null => {
	const kind = trimStr(k)?.toLowerCase(),
		provider = trimStr(p),
		host = trimStr(h)?.toLowerCase();
	return kind || provider || host
		? { ...(kind && { kind }), ...(provider && { provider }), ...(host && { host }) }
		: null;
};
const authOf = (h: Headers | StrMap) =>
	normAuth(hdr(h, "x-cpa-auth-kind"), hdr(h, "x-cpa-auth-provider"), hdr(h, "x-cpa-auth-host"));

// term: 0 pending, 1 clean terminal, -1 failed terminal; wsResId: undefined before WS turn, null|string during WS turn.
const fresh = () => ({
	reqId: null as string | null,
	prov: null as AnsweredAttempt | null,
	conflict: false,
	term: 0 as -1 | 0 | 1,
	auth: null as AuthHeaderInfo | null,
	reason: null as UnattributedReason | null,
	wsResId: undefined as string | null | undefined,
});

export class AttemptTracker {
	readonly dispatchAt: string;
	private readonly o: AttemptTrackerOptions;
	private s = fresh();
	private bypassed = false;
	private finalized = false;
	private httpSeen = false;
	private sentBody: unknown;

	constructor(o: AttemptTrackerOptions) {
		this.o = o;
		this.dispatchAt = new Date((o.now ?? Date.now)()).toISOString();
	}
	private active = () => !this.bypassed && !this.finalized;
	private fail = (reason: UnattributedReason) =>
		Object.assign(this.s, { reqId: null, prov: null, conflict: true, reason });
	isBypassed = () => this.bypassed;
	markBypassed = () => Object.assign(this, { bypassed: true, s: fresh() });
	setSentBody = (b: unknown) => Object.assign(this, { sentBody: b });
	onAttemptReset = () => Object.assign(this, { s: fresh() });
	onNonStreamJsonBodyComplete = () => (this.active() ? Object.assign(this.s, { term: 1 }) : null);
	private startHttp(headers: Headers | StrMap, fromFetch: boolean): void {
		if (!this.active() || (!fromFetch && this.httpSeen)) return;
		this.s = { ...fresh(), auth: authOf(headers), reqId: trimStr(hdr(headers, PROVIMUX_REQUEST_ID_HEADER)) ?? null };
		if (fromFetch) this.httpSeen = true;
	}
	onHttpAttemptStart = (h: Headers) => this.startHttp(h, true);
	onAdapterResponse = (h: StrMap) => this.startHttp(h, false);
	onWsTurnStart(info: WsTurnStartInfo): void {
		if (!this.active()) return;
		const id = trimStr(info.requestId) ?? null;
		if (this.s.wsResId !== undefined) {
			if (id !== this.s.reqId) this.fail("uncorrelated");
			return;
		}
		this.s = {
			...fresh(),
			auth: normAuth(info.auth?.kind, info.auth?.provider, info.auth?.host),
			wsResId: trimStr(info.responseId) ?? null,
		};
		this.httpSeen = false;
		if (!id) {
			if (this.o.protocolNegotiated) this.s.reason = "uncorrelated";
			return;
		}
		if (info.socket) {
			const seen = socketSeenIds.get(info.socket) ?? new Set<string>();
			if (seen.has(id)) {
				this.fail("uncorrelated");
				return;
			}
			socketSeenIds.set(info.socket, seen.add(id));
		}
		this.s.reqId = id;
	}
	onProvisionalReceipt(raw: unknown): void {
		if (!this.active() || !this.o.protocolNegotiated || this.s.conflict) return;
		const rec = parseLiveAnsweredAttempt(raw);
		if (!rec) this.fail("invalid_receipt");
		else if (!this.s.reqId || rec.request_id !== this.s.reqId) this.fail("uncorrelated");
		else if (!this.s.prov) this.s.prov = rec;
		else if (structuralKey(this.s.prov) !== structuralKey(rec)) this.fail("invalid_receipt");
	}
	onProviderStreamEvent(data: unknown): void {
		if (!this.active() || !isObj(data)) return;
		const t = typeof data.type === "string" ? data.type : "";
		if (t === "message_stop") this.s.term = 1;
		else if (
			t === "response.completed" ||
			t === "response.done" ||
			(t === "response.incomplete" && isMaxOutputTokensIncomplete(data))
		) {
			const res = isObj(data.response) ? data.response : undefined;
			const st = typeof res?.status === "string" ? res.status : "";
			if (!this.httpSeen && this.s.wsResId && typeof res?.id === "string" && res.id !== this.s.wsResId)
				this.fail("uncorrelated");
			else if (FAILED_STATUS.has(st) && !(st === "incomplete" && isMaxOutputTokensIncomplete(data)))
				Object.assign(this.s, { term: -1, prov: null });
			else this.s.term = 1;
		} else if (RESET_EVENTS.has(t)) this.s = fresh();
	}
	wsHooks = (): CodexWsAttemptHooks => ({
		onWsTurnStart: (i) => this.onWsTurnStart(i),
		onProvisionalReceipt: (r) => this.onProvisionalReceipt(r),
		onAttemptReset: () => this.onAttemptReset(),
	});
	finalize(res: { ok: true; message: Rec } | { ok: false; error?: unknown }): ConfirmedAttempt | null {
		if (this.finalized) return null;
		this.finalized = true;
		const stop =
			res.ok && isObj(res.message) && typeof res.message.stopReason === "string" ? res.message.stopReason : "";
		if (this.bypassed || this.o.signal?.aborted || BAD_STOPS.has(stop) || this.s.term !== 1) return null;
		const msg = (res as { ok: true; message: Rec }).message;
		const receipt =
			this.o.protocolNegotiated && this.s.prov && !this.s.conflict && this.s.reqId === this.s.prov.request_id
				? this.s.prov
				: null;
		const reason: UnattributedReason | undefined = receipt
			? undefined
			: this.o.protocolNegotiated
				? (this.s.reason ?? "no_receipt")
				: "protocol_unnegotiated";
		const { signal: _s, now: _n, onOutcome, onKeeperOutcome, ...meta } = this.o;
		const attempt: ConfirmedAttempt = {
			...meta,
			version: 3,
			dispatchAt: this.dispatchAt,
			completedAt: new Date((this.o.now ?? Date.now)()).toISOString(),
			receipt,
			...(reason && { unattributedReason: reason }),
			auth: this.s.auth,
			sentBody: this.sentBody,
			sentServiceTier: isObj(this.sentBody) ? (trimStr(this.sentBody.service_tier) ?? null) : null,
			usage: readUsage(msg.usage),
			stopReason: stop,
		};
		attachConfirmedAttempt(msg, attempt);
		if (meta.operation === "keeper_paid") {
			if (onKeeperOutcome) {
				try {
					onKeeperOutcome(
						receipt
							? { kind: "attributed", attempt, receipt }
							: { kind: "unattributed", attempt, reason: reason! },
					);
				} catch {}
			}
		} else if (receipt) {
			onOutcome?.({ kind: "attributed", attempt, receipt });
		} else if (meta.operation === "ordinary") {
			onOutcome?.({ kind: "unattributed_ordinary", attempt, reason: reason! });
		}
		return attempt;
	}
}

const symGet = <T>(m: unknown, sym: symbol): T | undefined =>
	isObj(m) && isObj((m as Record<symbol, unknown>)[sym]) ? ((m as Record<symbol, unknown>)[sym] as T) : undefined;
export const attachConfirmedAttempt = (m: Rec, a: ConfirmedAttempt) =>
	Object.assign(m, { [getRuntime().confirmedAttemptKey]: a });
export const confirmedAttemptOf = (m: unknown): ConfirmedAttempt | undefined =>
	symGet(m, getRuntime().confirmedAttemptKey);
export const sentAttemptOf = (m: unknown): SentAttemptHandle | undefined => symGet(m, getRuntime().sentAttemptKey);

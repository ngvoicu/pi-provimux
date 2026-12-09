/** Protocol 3 transport (`X-Provimux-Protocol: 3`), SSE/JSON receipt stripping, fail-closed correlation, and 5-gate completion. */
import { PROVIMUX_PROTOCOL_HEADER, PROVIMUX_PROTOCOL_VERSION, parseLiveAnsweredAttempt } from "./gateway.ts";
import type { AnsweredAttempt } from "./readings/types.ts";
import { isObj, structuralKey } from "./readings/validate.ts";
import { getRuntime } from "./runtime.ts";

type Rec = Record<string, unknown>;
type StrMap = Record<string, string>;
type Hook<A> = ((a: A, m: unknown) => unknown) | undefined;
type FetchInput = string | URL | Request;

export const PROVIMUX_REQUEST_ID_HEADER = "x-provimux-request-id" as const;
export const PROVIMUX_ANSWERED_ATTEMPT_EVENT = "provimux.answered_attempt" as const;
export const PROVIMUX_ANSWERED_ATTEMPT_FIELD = "provimux_answered_attempt" as const;
export const PROVIMUX_REQUEST_ID_FIELD = "provimux_request_id" as const;
export const PROVIMUX_KEEPER_PIN_HEADER = "x-provimux-keeper-pin" as const;
export const PROVIMUX_KEEPER_MESSAGES_PATH = "/v1/provimux/keeper/messages" as const;

export type TurnOperationKind = "ordinary" | "builtin_warm";
export type InternalOperationKind = TurnOperationKind | "keeper_paid";
export type KeeperFetchMode = "guarded_messages" | "unpinned_responses";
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
export type StreamTransportConfig = {
	readonly providerId: string;
	readonly isProtocol3: () => boolean;
	readonly getApiKey?: () => string | undefined;
	readonly keeperFetches?: WeakMap<typeof fetch, KeeperFetchMode>;
	readonly getKeeperFetchMode?: (fn: typeof fetch) => KeeperFetchMode | undefined;
	readonly getKeeperFetchOutcome?: (fn: typeof fetch) => ((e: KeeperAttemptOutcome) => void) | undefined;
	readonly isCodex?: boolean;
	readonly onDispatch?: (h: SentAttemptHandle) => void;
	readonly onOutcome?: (e: TurnOutcomeEvent) => void;
	readonly now?: () => number;
};

const NOT_RECEIPT = Symbol("not-receipt");
const P3_VAL = String(PROVIMUX_PROTOCOL_VERSION);
const socketSeenIds = new WeakMap<object, Set<string>>();
const KEEPER_PATH_RE = /\/v1\/provimux\/keeper\/messages\/?(?:[?#]|$)/;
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
const hdr = (h: Headers | StrMap, n: string) =>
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
export const isGuardedKeeperModel = (m: { baseUrl?: unknown }) =>
	typeof m.baseUrl === "string" && KEEPER_PATH_RE.test(m.baseUrl.trim());
export const isGuardedKeeperTarget = (i: FetchInput, init?: RequestInit): boolean =>
	KEEPER_PATH_RE.test(i instanceof Request ? i.url : i instanceof URL ? i.href : String(i)) ||
	(i instanceof Request && i.headers.has(PROVIMUX_KEEPER_PIN_HEADER)) ||
	Boolean(init?.headers && new Headers(init.headers).has(PROVIMUX_KEEPER_PIN_HEADER));
export const classifyOperation = (o?: Rec, m?: KeeperFetchMode): InternalOperationKind =>
	m === "unpinned_responses"
		? "keeper_paid"
		: o?.maxTokens === 1 && o?.disableContinuation === true
			? "builtin_warm"
			: "ordinary";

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

const RECEIPT_EVENT_BYTES = Buffer.from(PROVIMUX_ANSWERED_ATTEMPT_EVENT, "utf8");

const sseFrameEnd = (b: Uint8Array, start = 0): number => {
	for (let i = start; i < b.length; i++) {
		if (b[i] === 10 && b[i + 1] === 10) return i + 2 - start;
		if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i + 4 - start;
		if ((b[i] === 10 && b[i + 1] === 13 && b[i + 2] === 10) || (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 10))
			return i + 3 - start;
	}
	return 0;
};

const sseBoundaryEndInChunk = (tail: Uint8Array, chunk: Uint8Array, chunkOff: number): number => {
	const tLen = tail.byteLength;
	const total = tLen + (chunk.byteLength - chunkOff);
	const at = (i: number) => (i < tLen ? tail[i] : chunk[chunkOff + i - tLen]);
	for (let i = 0; i < tLen; i++) {
		if (i + 1 < total && at(i) === 10 && at(i + 1) === 10) return i + 2 - tLen;
		if (i + 3 < total && at(i) === 13 && at(i + 1) === 10 && at(i + 2) === 13 && at(i + 3) === 10)
			return i + 4 - tLen;
		if (
			i + 2 < total &&
			((at(i) === 10 && at(i + 1) === 13 && at(i + 2) === 10) ||
				(at(i) === 13 && at(i + 1) === 10 && at(i + 2) === 10))
		)
			return i + 3 - tLen;
	}
	return sseFrameEnd(chunk, chunkOff);
};

const nextTail = (prev: Uint8Array, part: Uint8Array): Uint8Array => {
	if (part.byteLength >= 3) return part.slice(part.byteLength - 3);
	const keep = Math.min(3 - part.byteLength, prev.byteLength);
	const out = new Uint8Array(keep + part.byteLength);
	if (keep > 0) out.set(prev.subarray(prev.byteLength - keep), 0);
	out.set(part, keep);
	return out;
};

function parseSseReceipt(frame: Uint8Array, dec: InstanceType<typeof TextDecoder>): unknown {
	if (Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).indexOf(RECEIPT_EVENT_BYTES) === -1)
		return NOT_RECEIPT;
	let ev = "";
	const data: string[] = [];
	for (const l of dec.decode(frame).split(/\r?\n/)) {
		if (l.startsWith("event:")) ev = l.slice(6).trim();
		else if (l.startsWith("data:")) data.push(l[5] === " " ? l.slice(6) : l.slice(5));
	}
	const joined = data.join("\n");
	if (ev !== PROVIMUX_ANSWERED_ATTEMPT_EVENT && (ev || !joined.includes(PROVIMUX_ANSWERED_ATTEMPT_EVENT)))
		return NOT_RECEIPT;
	try {
		const parsed: unknown = JSON.parse(joined.trim());
		if (ev === PROVIMUX_ANSWERED_ATTEMPT_EVENT) return parsed;
		return isObj(parsed) && parsed.type === PROVIMUX_ANSWERED_ATTEMPT_EVENT ? parsed.data : NOT_RECEIPT;
	} catch {
		return ev === PROVIMUX_ANSWERED_ATTEMPT_EVENT ? null : NOT_RECEIPT;
	}
}

export function createSseReceiptStripper(tracker: AttemptTracker): TransformStream<Uint8Array, Uint8Array> {
	const dec = new TextDecoder("utf-8", { fatal: false });
	let chunks: Uint8Array[] = [];
	let pendingLen = 0;
	let tail: Uint8Array = new Uint8Array(0);
	const emit = (f: Uint8Array, c: TransformStreamDefaultController<Uint8Array>) => {
		const p = parseSseReceipt(f, dec);
		if (p !== NOT_RECEIPT) tracker.onProvisionalReceipt(p);
		else c.enqueue(f);
	};
	return new TransformStream({
		transform(chunk, c) {
			if (!chunk.byteLength) return;
			let off = 0;
			while (off < chunk.byteLength) {
				const n = tail.byteLength > 0 ? sseBoundaryEndInChunk(tail, chunk, off) : sseFrameEnd(chunk, off);
				if (n <= 0) break;
				const part = chunk.subarray(off, off + n);
				const frame = chunks.length > 0 ? Buffer.concat([...chunks, part], pendingLen + n) : part;
				chunks = [];
				pendingLen = 0;
				tail = new Uint8Array(0);
				emit(frame, c);
				off += n;
			}
			if (off < chunk.byteLength) {
				const rem = chunk.subarray(off);
				chunks.push(rem);
				pendingLen += rem.byteLength;
				tail = nextTail(tail, rem);
			}
		},
		flush(c) {
			if (pendingLen > 0) emit(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, pendingLen), c);
			chunks = [];
			pendingLen = 0;
			tail = new Uint8Array(0);
		},
	});
}

export function createProtocol3Fetch(
	baseFetch: typeof fetch | undefined,
	tracker: AttemptTracker,
	opts: { readonly protocol3Enabled: boolean },
): typeof fetch {
	const doFetch = baseFetch ?? globalThis.fetch;
	return (async (input: FetchInput, init?: RequestInit): Promise<Response> => {
		if (isGuardedKeeperTarget(input, init)) {
			tracker.markBypassed();
			return doFetch(input, init);
		}
		let nextIn = input;
		let nextInit = init;
		if (opts.protocol3Enabled) {
			const h = new Headers(input instanceof Request ? input.headers : undefined);
			if (init?.headers) for (const [k, v] of new Headers(init.headers)) h.set(k, v);
			h.set(PROVIMUX_PROTOCOL_HEADER, P3_VAL);
			const { headers: _h, ...rest } = init ?? {};
			nextIn = input instanceof Request ? new Request(input, { headers: h }) : input;
			nextInit = input instanceof Request ? (init ? rest : undefined) : { ...init, headers: h };
		}
		const res = await doFetch(nextIn, nextInit);
		if (!res.ok) {
			tracker.onAttemptReset();
			return res;
		}
		tracker.onHttpAttemptStart(res.headers);
		if (!opts.protocol3Enabled) return res;
		const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
		const headers = new Headers(res.headers);
		for (const k of ["content-length", "content-encoding"]) headers.delete(k);
		const outInit = { status: res.status, statusText: res.statusText, headers };
		if (ct.includes("text/event-stream") && res.body)
			return new Response(res.body.pipeThrough(createSseReceiptStripper(tracker)), outInit);
		if (!ct.includes("application/json")) return res;
		const text = await res.text();
		try {
			const parsed: unknown = JSON.parse(text);
			if (isObj(parsed)) {
				const has = Object.hasOwn(parsed, PROVIMUX_ANSWERED_ATTEMPT_FIELD);
				if (has) tracker.onProvisionalReceipt(parsed[PROVIMUX_ANSWERED_ATTEMPT_FIELD]);
				delete parsed[PROVIMUX_ANSWERED_ATTEMPT_FIELD];
				tracker.onNonStreamJsonBodyComplete();
				return new Response(has ? JSON.stringify(parsed) : text, outInit);
			}
		} catch {}
		return new Response(text, outInit);
	}) as typeof fetch;
}

export function wrapStreamWithProtocol3<M extends TransportModelLike, C, O extends object | undefined, R>(
	streamFn: (model: M, context: C, options?: O) => R,
	cfg: StreamTransportConfig,
): (model: M, context: C, options?: O) => R {
	return (model, context, options) => {
		const raw = (options ?? {}) as Rec;
		const callerFetch = typeof raw.fetch === "function" ? (raw.fetch as typeof fetch) : undefined;
		const keeperMode = callerFetch
			? (cfg.getKeeperFetchMode?.(callerFetch) ?? cfg.keeperFetches?.get(callerFetch))
			: undefined;
		const startupKey = cfg.getApiKey?.();
		const hasAuth = isObj(raw.headers) && Boolean(hdr(raw.headers as StrMap, "authorization"));
		if (keeperMode === "guarded_messages" || isGuardedKeeperModel(model)) {
			const pass =
				startupKey !== undefined && raw.apiKey === undefined && !hasAuth
					? ({ ...raw, apiKey: startupKey } as unknown as O)
					: options;
			return streamFn(model, context, pass);
		}
		const p3 = cfg.isProtocol3();
		const op = classifyOperation(raw, keeperMode);
		const onKeeperOutcome =
			callerFetch && op === "keeper_paid" ? cfg.getKeeperFetchOutcome?.(callerFetch) : undefined;
		const providerId = model.provider || cfg.providerId;
		const tracker = new AttemptTracker({
			providerId,
			modelId: model.id ?? "",
			registeredApi: model.api ?? "",
			sessionId: typeof raw.sessionId === "string" ? raw.sessionId : undefined,
			operation: op,
			protocolNegotiated: p3,
			signal: raw.signal instanceof AbortSignal ? raw.signal : undefined,
			now: cfg.now,
			onOutcome: cfg.onOutcome,
			...(onKeeperOutcome ? { onKeeperOutcome } : {}),
		});
		const headers =
			cfg.isCodex && p3
				? { ...(isObj(raw.headers) ? (raw.headers as StrMap) : {}), [PROVIMUX_PROTOCOL_HEADER]: P3_VAL }
				: raw.headers;
		let resolveDone!: (value: ConfirmedAttempt | null) => void;
		const done = new Promise<ConfirmedAttempt | null>((r) => {
			resolveDone = r;
		});
		const handle: SentAttemptHandle = { provider: providerId, model, options: raw, operation: op, done };
		if (op !== "keeper_paid") cfg.onDispatch?.(handle);
		const fail = (err?: unknown) => {
			tracker.finalize({ ok: false, error: err });
			resolveDone(null);
		};
		const call = {
			...raw,
			...(startupKey !== undefined && { apiKey: startupKey }),
			...(headers !== undefined && { headers }),
			fetch: createProtocol3Fetch(callerFetch, tracker, { protocol3Enabled: p3 }),
			onPayload: async (p: unknown, m: unknown) => {
				const next = await (raw.onPayload as Hook<unknown>)?.(p, m);
				tracker.setSentBody(next === undefined ? p : next);
				return next;
			},
			onResponse: (r: { status: number; headers: StrMap }, m: unknown) => {
				tracker.onAdapterResponse(r.headers ?? {});
				return (raw.onResponse as Hook<{ status: number; headers: StrMap }>)?.(r, m);
			},
			onProviderStreamEvent: (d: unknown, m: unknown) => {
				const out = (raw.onProviderStreamEvent as Hook<unknown>)?.(d, m);
				const doneEv = <T>(v: T) => {
					tracker.onProviderStreamEvent(d);
					return v;
				};
				return out instanceof Promise ? out.then(doneEv) : doneEv(out);
			},
			...(cfg.isCodex && { __pmxWsHooks: tracker.wsHooks() }),
		} as unknown as O;
		let result: R;
		try {
			result = streamFn(model, context, call);
			const resFn = isObj(result) && typeof result.result === "function" ? (result.result as () => unknown) : null;
			if (!resFn) fail();
			else
				Promise.resolve(resFn.call(result)).then((msg) => {
					if (!isObj(msg)) return fail();
					Object.assign(msg, { [getRuntime().sentAttemptKey]: handle });
					resolveDone(tracker.finalize({ ok: true, message: msg }));
				}, fail);
			return result;
		} catch (err) {
			fail(err);
			throw err;
		}
	};
}

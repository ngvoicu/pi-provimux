/** Protocol 3 transport (`X-Provimux-Protocol: 3`): the fetch and stream wrappers that negotiate it, strip receipts from JSON and SSE answers, and track each attempt. */
import {
	AttemptTracker,
	type ConfirmedAttempt,
	hdr,
	type InternalOperationKind,
	type KeeperAttemptOutcome,
	type SentAttemptHandle,
	type TransportModelLike,
	type TurnOutcomeEvent,
} from "./attempt-tracker.ts";
import { PROVIMUX_PROTOCOL_HEADER, PROVIMUX_PROTOCOL_VERSION } from "./gateway.ts";
import { isObj } from "./readings/validate.ts";
import { getRuntime } from "./runtime.ts";
import { createSseReceiptStripper } from "./sse-receipt-stripper.ts";

export {
	AttemptTracker,
	type AttemptTrackerOptions,
	type AuthHeaderInfo,
	attachConfirmedAttempt,
	type CodexWsAttemptHooks,
	type ConfirmedAttempt,
	confirmedAttemptOf,
	type InternalOperationKind,
	type KeeperAttemptOutcome,
	PROVIMUX_REQUEST_ID_HEADER,
	type SentAttemptHandle,
	sentAttemptOf,
	type TransportModelLike,
	type TurnMeta,
	type TurnOperationKind,
	type TurnOutcomeEvent,
	type UnattributedReason,
	type UsageCounts,
	type WsTurnStartInfo,
} from "./attempt-tracker.ts";
export { createSseReceiptStripper, PROVIMUX_ANSWERED_ATTEMPT_EVENT } from "./sse-receipt-stripper.ts";

type Rec = Record<string, unknown>;
type StrMap = Record<string, string>;
type Hook<A> = ((a: A, m: unknown) => unknown) | undefined;
type FetchInput = string | URL | Request;

export const PROVIMUX_ANSWERED_ATTEMPT_FIELD = "provimux_answered_attempt" as const;
export const PROVIMUX_REQUEST_ID_FIELD = "provimux_request_id" as const;
export const PROVIMUX_KEEPER_PIN_HEADER = "x-provimux-keeper-pin" as const;
export const PROVIMUX_KEEPER_MESSAGES_PATH = "/v1/provimux/keeper/messages" as const;

export type KeeperFetchMode = "guarded_messages" | "unpinned_responses";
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

const P3_VAL = String(PROVIMUX_PROTOCOL_VERSION);
const KEEPER_PATH_RE = /\/v1\/provimux\/keeper\/messages\/?(?:[?#]|$)/;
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

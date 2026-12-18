/** Protocol 3 transport (`X-Provimux-Protocol: 3`): the fetch and stream wrappers that negotiate it, strip receipts from JSON and SSE answers, and track each attempt. */
import {
	AttemptTracker,
	type ConfirmedAttempt,
	headerValue,
	type InternalOperationKind,
	type KeeperAttemptOutcome,
	type SentAttemptHandle,
	type TransportModelLike,
	type TurnOutcomeEvent,
} from "./attempt-tracker.ts";
import { KEEPER_PIN_PATHS } from "./config.ts";
import { PROVIMUX_PROTOCOL_HEADER, PROVIMUX_PROTOCOL_VERSION } from "./gateway.ts";
import { isObj } from "./readings/validate.ts";
import { getRuntime } from "./runtime.ts";
import { createSseReceiptStripper } from "./sse-receipt-stripper.ts";

/** A callback the caller passed in the stream options; the wrapper runs it, then records what it saw. */
type CallerHook<Value> = ((value: Value, model: unknown) => unknown) | undefined;
type FetchInput = string | URL | Request;
type AdapterResponse = { status: number; headers: Record<string, string> };

export const PROVIMUX_ANSWERED_ATTEMPT_FIELD = "provimux_answered_attempt" as const;
export const PROVIMUX_REQUEST_ID_FIELD = "provimux_request_id" as const;
export const PROVIMUX_KEEPER_PIN_HEADER = "x-provimux-keeper-pin" as const;

/**
 * How a fetch Keeper registered is carried. `guarded_messages` passes untouched: Keeper reads its own receipt.
 * `guarded_responses` (a pinned Responses summary) and `unpinned_responses` are tracked as `keeper_paid`, with the
 * protocol-3 receipt reported to Keeper alone.
 */
export type KeeperFetchMode = "guarded_messages" | "guarded_responses" | "unpinned_responses";
export type StreamTransportConfig = {
	readonly providerId: string;
	readonly isProtocol3: () => boolean;
	readonly getApiKey?: () => string | undefined;
	readonly keeperFetches?: WeakMap<typeof fetch, KeeperFetchMode>;
	readonly getKeeperFetchMode?: (fetchFn: typeof fetch) => KeeperFetchMode | undefined;
	readonly getKeeperFetchOutcome?: (fetchFn: typeof fetch) => ((outcome: KeeperAttemptOutcome) => void) | undefined;
	readonly isCodex?: boolean;
	readonly onDispatch?: (handle: SentAttemptHandle) => void;
	readonly onOutcome?: (event: TurnOutcomeEvent) => void;
	readonly now?: () => number;
};

const PROTOCOL_3_HEADER_VALUE = String(PROVIMUX_PROTOCOL_VERSION);
/** A keeper path at the end of a URL's path, before any query or fragment. */
const keeperPathPattern = (path: string) => new RegExp(`${path}/?(?:[?#]|$)`);
const KEEPER_MESSAGES_PATH_PATTERN = keeperPathPattern(KEEPER_PIN_PATHS.messages);
const KEEPER_RESPONSES_PATH_PATTERN = keeperPathPattern(KEEPER_PIN_PATHS.responses);

const urlOf = (input: FetchInput): string => {
	if (input instanceof Request) return input.url;
	if (input instanceof URL) return input.href;
	return String(input);
};

export const isGuardedKeeperModel = (model: { baseUrl?: unknown }) =>
	typeof model.baseUrl === "string" && KEEPER_MESSAGES_PATH_PATTERN.test(model.baseUrl.trim());

/** A request to either guarded Keeper endpoint, or one carrying a keeper pin. */
export const isGuardedKeeperTarget = (input: FetchInput, init?: RequestInit): boolean => {
	const url = urlOf(input);
	return (
		KEEPER_MESSAGES_PATH_PATTERN.test(url) ||
		KEEPER_RESPONSES_PATH_PATTERN.test(url) ||
		(input instanceof Request && input.headers.has(PROVIMUX_KEEPER_PIN_HEADER)) ||
		Boolean(init?.headers && new Headers(init.headers).has(PROVIMUX_KEEPER_PIN_HEADER))
	);
};

export const classifyOperation = (options?: Record<string, unknown>, mode?: KeeperFetchMode): InternalOperationKind => {
	if (mode === "unpinned_responses" || mode === "guarded_responses") return "keeper_paid";
	if (options?.maxTokens === 1 && options?.disableContinuation === true) return "builtin_warm";
	return "ordinary";
};

/** The same request with `X-Provimux-Protocol: 3` added to the headers it already carries. */
function withProtocol3Header(input: FetchInput, init?: RequestInit): [FetchInput, RequestInit | undefined] {
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	if (init?.headers) {
		for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
	}
	headers.set(PROVIMUX_PROTOCOL_HEADER, PROTOCOL_3_HEADER_VALUE);
	if (!(input instanceof Request)) return [input, { ...init, headers }];
	const { headers: _replaced, ...initWithoutHeaders } = init ?? {};
	return [new Request(input, { headers }), init ? initWithoutHeaders : undefined];
}

/**
 * The fetch a tracked attempt sends through. A guarded Keeper target passes untouched and untracked, except under
 * `guarded_responses`, whose pinned send is tracked like any other so its receipt reaches Keeper.
 */
export function createProtocol3Fetch(
	baseFetch: typeof fetch | undefined,
	tracker: AttemptTracker,
	options: { readonly protocol3Enabled: boolean; readonly keeperMode?: KeeperFetchMode },
): typeof fetch {
	const send = baseFetch ?? globalThis.fetch;
	const tracksGuardedTargets = options.keeperMode === "guarded_responses";
	return (async (input: FetchInput, init?: RequestInit): Promise<Response> => {
		if (!tracksGuardedTargets && isGuardedKeeperTarget(input, init)) {
			tracker.markBypassed();
			return send(input, init);
		}
		const [sentInput, sentInit] = options.protocol3Enabled ? withProtocol3Header(input, init) : [input, init];
		const response = await send(sentInput, sentInit);
		if (!response.ok) {
			tracker.onAttemptReset();
			return response;
		}
		tracker.onHttpAttemptStart(response.headers);
		if (!options.protocol3Enabled) return response;
		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		const headers = new Headers(response.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		const strippedInit = { status: response.status, statusText: response.statusText, headers };
		if (contentType.includes("text/event-stream") && response.body)
			return new Response(response.body.pipeThrough(createSseReceiptStripper(tracker)), strippedInit);
		if (!contentType.includes("application/json")) return response;
		const text = await response.text();
		try {
			const parsed: unknown = JSON.parse(text);
			if (isObj(parsed)) {
				const hasReceipt = Object.hasOwn(parsed, PROVIMUX_ANSWERED_ATTEMPT_FIELD);
				if (hasReceipt) tracker.onProvisionalReceipt(parsed[PROVIMUX_ANSWERED_ATTEMPT_FIELD]);
				delete parsed[PROVIMUX_ANSWERED_ATTEMPT_FIELD];
				tracker.onNonStreamJsonBodyComplete();
				return new Response(hasReceipt ? JSON.stringify(parsed) : text, strippedInit);
			}
		} catch {}
		return new Response(text, strippedInit);
	}) as typeof fetch;
}

export function wrapStreamWithProtocol3<M extends TransportModelLike, C, O extends object | undefined, R>(
	streamFn: (model: M, context: C, options?: O) => R,
	config: StreamTransportConfig,
): (model: M, context: C, options?: O) => R {
	return (model, context, options) => {
		const callerOptions = (options ?? {}) as Record<string, unknown>;
		const callerFetch = typeof callerOptions.fetch === "function" ? (callerOptions.fetch as typeof fetch) : undefined;
		const keeperMode = callerFetch
			? (config.getKeeperFetchMode?.(callerFetch) ?? config.keeperFetches?.get(callerFetch))
			: undefined;
		const startupApiKey = config.getApiKey?.();
		const callerHeaders = isObj(callerOptions.headers) ? (callerOptions.headers as Record<string, string>) : {};
		const hasAuthorization = Boolean(headerValue(callerHeaders, "authorization"));
		if (keeperMode === "guarded_messages" || isGuardedKeeperModel(model)) {
			const needsStartupKey = startupApiKey !== undefined && callerOptions.apiKey === undefined && !hasAuthorization;
			const guardedOptions = needsStartupKey
				? ({ ...callerOptions, apiKey: startupApiKey } as unknown as O)
				: options;
			return streamFn(model, context, guardedOptions);
		}
		const protocol3 = config.isProtocol3();
		const operation = classifyOperation(callerOptions, keeperMode);
		const onKeeperOutcome =
			callerFetch && operation === "keeper_paid" ? config.getKeeperFetchOutcome?.(callerFetch) : undefined;
		const providerId = model.provider || config.providerId;
		const tracker = new AttemptTracker({
			providerId,
			modelId: model.id ?? "",
			registeredApi: model.api ?? "",
			sessionId: typeof callerOptions.sessionId === "string" ? callerOptions.sessionId : undefined,
			operation,
			protocolNegotiated: protocol3,
			signal: callerOptions.signal instanceof AbortSignal ? callerOptions.signal : undefined,
			now: config.now,
			onOutcome: config.onOutcome,
			...(onKeeperOutcome ? { onKeeperOutcome } : {}),
		});
		const headers =
			config.isCodex && protocol3
				? { ...callerHeaders, [PROVIMUX_PROTOCOL_HEADER]: PROTOCOL_3_HEADER_VALUE }
				: callerOptions.headers;
		let resolveDone!: (value: ConfirmedAttempt | null) => void;
		const done = new Promise<ConfirmedAttempt | null>((resolve) => {
			resolveDone = resolve;
		});
		const handle: SentAttemptHandle = { provider: providerId, model, options: callerOptions, operation, done };
		if (operation !== "keeper_paid") config.onDispatch?.(handle);
		const settleFailure = (error?: unknown) => {
			tracker.finalize({ ok: false, error });
			resolveDone(null);
		};
		const callOptions = {
			...callerOptions,
			...(startupApiKey !== undefined && { apiKey: startupApiKey }),
			...(headers !== undefined && { headers }),
			// A pinned send goes out once: a refusal or failure is the answer, never a cue to send it again.
			...(keeperMode === "guarded_responses" && { maxRetries: 0 }),
			// On the Codex stream it goes over HTTP SSE through Keeper's fetch, its JSON body uncompressed (codex-loader.ts);
			// every other send clears the flag, whatever the caller passed.
			...(config.isCodex && { __pmxKeeperSse: keeperMode === "guarded_responses" }),
			fetch: createProtocol3Fetch(callerFetch, tracker, { protocol3Enabled: protocol3, keeperMode }),
			onPayload: async (payload: unknown, hookModel: unknown) => {
				const replacement = await (callerOptions.onPayload as CallerHook<unknown>)?.(payload, hookModel);
				tracker.setSentBody(replacement === undefined ? payload : replacement);
				return replacement;
			},
			onResponse: (response: AdapterResponse, hookModel: unknown) => {
				tracker.onAdapterResponse(response.headers ?? {});
				return (callerOptions.onResponse as CallerHook<AdapterResponse>)?.(response, hookModel);
			},
			onProviderStreamEvent: (data: unknown, hookModel: unknown) => {
				const returned = (callerOptions.onProviderStreamEvent as CallerHook<unknown>)?.(data, hookModel);
				const afterCallerHook = <T>(value: T) => {
					tracker.onProviderStreamEvent(data);
					return value;
				};
				return returned instanceof Promise ? returned.then(afterCallerHook) : afterCallerHook(returned);
			},
			...(config.isCodex && { __pmxWsHooks: tracker.wsHooks() }),
		} as unknown as O;
		try {
			const result = streamFn(model, context, callOptions);
			const finalResult =
				isObj(result) && typeof result.result === "function" ? (result.result as () => unknown) : null;
			if (!finalResult) {
				settleFailure();
			} else {
				Promise.resolve(finalResult.call(result)).then((message) => {
					if (!isObj(message)) return settleFailure();
					Object.assign(message, { [getRuntime().sentAttemptKey]: handle });
					resolveDone(tracker.finalize({ ok: true, message }));
				}, settleFailure);
			}
			return result;
		} catch (error) {
			settleFailure(error);
			throw error;
		}
	};
}

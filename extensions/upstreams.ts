/**
 * Which providers.dev entries each gateway model is, and which entry answered each request, told to other extensions.
 *
 * Through the gateway Pi sees one provider, but a model can be served by a subscription login or an API key, and the
 * two can differ in window, prompt-cache lifetime and price. A Provimux names, per model, the accounts that serve it in
 * the order it tries them, and for each the providers.dev entries its answers named (`/v1/models?include=entries`,
 * Provimux's contract 2: `answered`); every answer names its own entry (`X-Provimux-Entry`, `provimux_entry`). Those
 * entries are all this file tells: never an entry or a provider worked out from a model's name, its owner, a credential's kind or a host.
 *
 * This file turns that into the `model-upstreams` events other extensions read (pi-cache-keeper reads providers.dev's
 * values for the entries named):
 *
 * - `model-upstreams:request` (sent by an extension that wants them): the gateway is asked, and the answer follows.
 * - `model-upstreams`: `{ provider, models: { [id]: { upstreams, fallbacks?, accounts? } } }`, after a request and, once
 *   one came, after `/provimux-refresh` and after a list read that names other entries. `upstreams` are the entries the
 *   accounts the gateway tries first named (several: not known which), `fallbacks` those of the accounts that may answer
 *   when those fail. An account that named no entry makes its model's `upstreams` empty: not known. `accounts` is every
 *   account listed, in order, with what contract 2 states for it: `priority` (absent: none given), `answered`,
 *   `expected` (null) and `adds` ({}: it adds nothing; null: what it adds is unknown, and so is the cache lifetime a
 *   request there gets: a reader times and prices no cache on it), and `addsStated`: whether the gateway stated `adds`
 *   for the account in a form read whole (false: its row has none, or one with a part not read, and `adds` then does
 *   not say all it adds).
 * - `model-upstreams:answered`: `{ provider, model, upstreams }`, once per answer, while the request is out: the entry
 *   the answer named. Over HTTP and SSE only the response headers count; over the Codex WebSocket, which has no headers
 *   per turn, only the fields the gateway puts on response.created. An answer that names no entry, from a gateway that
 *   names answers: `upstreams: []`, not known. A gateway that names no answer (plain CLIProxyAPI): nothing.
 * - `model-upstreams:answered-entry` (ENTRY_EVENT) is told just before an answer's `model-upstreams:answered`, with the
 *   entry the answer names (`null` where it names its account and no entry) and its account's marker.
 *
 * Requests overlap (pi's cache warmer next to the turn it warms, an extension's own call with the session's callbacks),
 * and pi's events say nothing of which request they belong to. So what a request's answer says is kept by that request
 * alone: each call of the provider's stream gets its own callbacks (`answeredOptions`), which hold its headers and its
 * one report, and mark the stream event it is told with. The session's handler only reads that mark. They also keep
 * what the answer said with the message the request ends with (`answerOf`), for the footer (answered-footer.ts).
 *
 * An upstream is `{ provider, model, subscription?, entry }`: the providers.dev entry (`entry`, split at its first slash
 * into `provider` and `model`), and whether the account that named it is a subscription login (true) or an API key
 * (false), as the gateway lists the account. No values are told: a reader looks the entry up on providers.dev.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { decodeWireValue, type GatewayList, type ListedSources } from "./gateway-list.ts";
import { resolveEndpoints } from "./lib.ts";
import { type Account, fetchListedRows, likelyAccounts, own, parseAccounts } from "./sources.ts";
import { findStartConnectionEntry, type StartConnectionEntry, withStartConnection } from "./start.ts";

export { type Account, likelyAccounts } from "./sources.ts";

export const REQUEST_EVENT = "model-upstreams:request";
export const UPSTREAMS_EVENT = "model-upstreams";
export const ANSWERED_EVENT = "model-upstreams:answered";
/**
 * The providers.dev entry of an answer and its account's marker, told just before that answer's
 * `model-upstreams:answered` (`{ provider, model, entry, account? }`, `entry` null where the answer named its account
 * and no entry).
 */
export const ENTRY_EVENT = "model-upstreams:answered-entry";
export const AUTH_KIND_HEADER = "x-cpa-auth-kind";
/** The answering credential's provider, as the credential list names providers. */
export const AUTH_PROVIDER_HEADER = "x-cpa-auth-provider";
/** The host of an answering API key with a base URL; absent when the credential has none. */
export const AUTH_HOST_HEADER = "x-cpa-auth-host";
/** The same on a WebSocket turn's response.created event. */
export const AUTH_KIND_FIELD = "cpa_auth_kind";
export const AUTH_PROVIDER_FIELD = "cpa_auth_provider";
export const AUTH_HOST_FIELD = "cpa_auth_host";
/** Provimux's marker of the account that answered, and the providers.dev entry of the answer. */
export const ACCOUNT_HEADER = "x-provimux-account";
export const ENTRY_HEADER = "x-provimux-entry";
export const ACCOUNT_FIELD = "provimux_account";
export const ENTRY_FIELD = "provimux_entry";
const REQUEST_TIMEOUT_MS = 10_000;

export interface Upstream {
	/** The entry's provider on providers.dev. */
	provider: string;
	/** The entry's model id on providers.dev. */
	model?: string;
	subscription?: boolean;
	/** The providers.dev entry the gateway named, `<provider>/<model>`. */
	entry?: string;
}

/** One account the gateway lists for a model, as Provimux's contract 2 states it, in the order the gateway lists them. */
export interface AccountRow {
	/** Provimux's marker of the account, as an answer's `X-Provimux-Account` names it; absent where none is listed. */
	account?: string;
	/** The gateway's priority of the account (an integer): the highest free one is tried first, accounts sharing it
	 * take turns; absent where the gateway gives none (unknown). */
	priority?: number;
	/** A subscription login (`oauth`): true; an API key: false. */
	subscription: boolean;
	/** The providers.dev entries its recorded answers named, newest first. */
	answered: string[];
	/** The entry the gateway expects for the model on this account; null where its routing leaves a choice. */
	expected: string | null;
	/**
	 * What the gateway adds to a request on this account, by providers.dev control id: `{ "cache.retention": "1h" }`;
	 * `{}`: nothing. null: unknown (a payload rule on the gateway can reach the request's cache fields), so the cache
	 * lifetime a request there gets is unknown.
	 */
	adds: Record<string, string> | null;
	/**
	 * Whether the gateway stated `adds` for this account in a form read whole (since 105.0.16): true only where its row
	 * carries `adds` as null or as an object whose every value is a string (`{}` included); false where it carries
	 * none (Provimux before 8.1.8-pmx.4) or anything with a part not read (`{"cache.retention": 42}`, an array value,
	 * a number), so `adds` here does not say all it adds. `adds` itself is as before, for a reader that does not read
	 * this.
	 */
	addsStated: boolean;
}

export interface Route {
	upstreams: Upstream[];
	fallbacks?: Upstream[];
}

/** A model as `model-upstreams` tells it: its route, and every account the gateway lists for it (absent: none listed). */
export interface ToldModel extends Route {
	accounts?: AccountRow[];
}

/** A model's route with its accounts' rows, for the `model-upstreams` event. */
export function toldModel(modelId: string, listed: ModelAccounts): ToldModel {
	const accounts = own(listed.accounts, modelId) ?? [];
	return { ...routeOf(modelId, listed), ...(accounts.length > 0 ? { accounts: accounts.map(accountRow) } : {}) };
}

/** An account as the event tells it: `expected` and `adds` exactly as the gateway gives them (null and {} if not; `adds` null stays null). */
export function accountRow(account: Account): AccountRow {
	return {
		...(account.account ? { account: account.account } : {}),
		...(account.priority !== undefined ? { priority: account.priority } : {}),
		subscription: account.kind !== "apikey",
		answered: [...(account.answered ?? [])],
		expected: account.expected ?? null,
		adds: account.adds === null ? null : { ...(account.adds ?? {}) },
		addsStated: account.addsStated === true,
	};
}

export interface ModelAccounts {
	/** Model id → the lab the gateway names as its owner. */
	owners: Record<string, string>;
	/** Model id → the accounts that serve it, in the order the gateway tries them; empty when it does not list them. */
	accounts: Record<string, Account[]>;
}

/** An entry named by the gateway as an upstream; none where it is not `<provider>/<model>`. */
export function entryUpstream(entry: string, subscription?: boolean): Upstream | undefined {
	const slash = entry.indexOf("/");
	if (slash <= 0 || slash === entry.length - 1) return undefined;
	return {
		provider: entry.slice(0, slash),
		model: entry.slice(slash + 1),
		...(subscription !== undefined ? { subscription } : {}),
		entry,
	};
}

/** The entries an account names: those its answers named, else the one the gateway expects for it. */
export function accountEntries(account: Account): string[] {
	if (account.answered && account.answered.length > 0) return account.answered;
	return account.expected ? [account.expected] : [];
}

const unique = (upstreams: Upstream[]): Upstream[] => {
	const seen = new Set<string>();
	return upstreams.filter((upstream) => {
		const key = JSON.stringify([upstream.entry, upstream.subscription]);
		return !seen.has(key) && seen.add(key);
	});
};

/** The upstreams of an account: its named entries. */
function upstreamsOfAccount(account: Account): Upstream[] {
	return accountEntries(account)
		.map((entry) => entryUpstream(entry, account.kind !== "apikey"))
		.filter((upstream): upstream is Upstream => upstream !== undefined);
}

/**
 * A model's route: the entries its accounts named. `upstreams`, those of the accounts the gateway tries first (empty
 * where one of them named none: it may answer, as something not known); `fallbacks`, those of the others. A gateway
 * that lists no account for the model names nothing: no upstream.
 */
export function routeOf(modelId: string, listed: ModelAccounts): Route {
	const accounts = own(listed.accounts, modelId);
	if (!accounts || accounts.length === 0) return { upstreams: [] };
	const likely = likelyAccounts(accounts);
	const named = likely.map(upstreamsOfAccount);
	const upstreams = named.every((one) => one.length > 0) ? unique(named.flat()) : [];
	const main = new Set(upstreams.map((upstream) => JSON.stringify(upstream)));
	const fallbacks = unique(
		accounts
			.filter((account) => !likely.includes(account))
			.flatMap(upstreamsOfAccount)
			.filter((upstream) => !main.has(JSON.stringify(upstream))),
	);
	return { upstreams, ...(fallbacks.length > 0 ? { fallbacks } : {}) };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `/v1/models?include=entries` (Provimux's contract 2). A gateway that does not serve it (an older Provimux, a plain
 * CLIProxyAPI) lists no account: its models name no entry.
 */
export async function fetchModelAccounts(
	baseUrlInput: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<ModelAccounts> {
	const url = `${resolveEndpoints(baseUrlInput).plainModelsUrl}`;
	const read = await fetchListedRows(url, apiKey, REQUEST_TIMEOUT_MS, signal);
	if (!read.read) {
		throw new Error(read.status ? `${url} answered ${read.status}` : `${url} answered without a list`);
	}
	// Without a prototype: a model called `__proto__` or `constructor` is an entry like any other.
	const listed: ModelAccounts = { owners: Object.create(null), accounts: Object.create(null) };
	for (const model of read.rows) {
		if (!isRecord(model) || typeof model.id !== "string") continue;
		if (typeof model.owned_by === "string") listed.owners[model.id] = model.owned_by.trim().toLowerCase();
		const accounts = parseAccounts(model.accounts);
		if (accounts.length > 0) listed.accounts[model.id] = accounts;
	}
	return listed;
}

/** A list the extension read (the model load's) in the form of `fetchModelAccounts`. */
export function routesOfSources(sources: ListedSources): ModelAccounts {
	const listed: ModelAccounts = { owners: Object.create(null), accounts: Object.create(null) };
	for (const [id, owner] of sources.owners) listed.owners[id] = owner;
	for (const [id, accounts] of sources.accounts) listed.accounts[id] = accounts;
	return listed;
}

/** What an answer says answered it, as given: the kind, provider and host (any may be absent or not a string). */
export interface Statement {
	kind: unknown;
	provider: unknown;
	host: unknown;
	/** Provimux's marker of the account, and the answer's providers.dev entry, as written on the wire. */
	account?: unknown;
	entry?: unknown;
	/** What the request that answered sent, read from its final payload; undefined: no payload was seen. */
	sent?: SentFacts;
}

/** What a request's final payload asked for: the service tier it named and the cache ttl it stated (null: none). */
export interface SentFacts {
	serviceTier: string | null;
	ttl: string | null;
}

/** The first `cache_control.ttl` a payload states, anywhere in it (Claude's Messages format). */
function statedTtl(value: unknown, depth = 0): string | null {
	if (depth > 8 || typeof value !== "object" || value === null) return null;
	if (Array.isArray(value)) {
		for (const one of value) {
			const found = statedTtl(one, depth + 1);
			if (found) return found;
		}
		return null;
	}
	const record = value as Record<string, unknown>;
	const control = record.cache_control;
	if (isRecord(control) && typeof control.ttl === "string" && control.ttl) return control.ttl;
	for (const inner of Object.values(record)) {
		const found = statedTtl(inner, depth + 1);
		if (found) return found;
	}
	return null;
}

/** The facts of a payload as it is sent. */
export function sentFactsOf(payload: unknown): SentFacts {
	const tier = isRecord(payload) ? payload.service_tier : undefined;
	return { serviceTier: typeof tier === "string" && tier ? tier : null, ttl: statedTtl(payload) };
}

/** The entry an answer names, decoded; null where it is written in a form that cannot be read; undefined: none. */
export function statedEntry(statement: Statement | undefined): string | null | undefined {
	const raw = typeof statement?.entry === "string" ? statement.entry.trim() : "";
	if (!raw) return undefined;
	return decodeWireValue(raw) ?? null;
}

const STATEMENTS_KEY = Symbol.for("pi-provimux.answered-statements");

/**
 * The stream event each answer is told with → what the answer said. Keyed by the event itself, which pi hands to the
 * session's `provider_stream_event` handlers as it is: an event belongs to one request, so nothing here can be taken
 * for another's. Shared by every copy of this module in the process (pi may load the extension more than once).
 */
function statements(): WeakMap<object, Statement> {
	const global = globalThis as { [STATEMENTS_KEY]?: WeakMap<object, Statement> };
	global[STATEMENTS_KEY] ??= new WeakMap();
	return global[STATEMENTS_KEY];
}

/**
 * Where a message carries what its answer said: an own property under a symbol shared by every copy of this module,
 * set on the message pi's agent loop takes from the request's stream and hands to `message_end`. Only the session's
 * own turns get there, never pi's cache warmer or another extension's request. An own enumerable property: a shallow
 * copy (`{ ...message }`, as another extension's `message_end` handler may return) keeps it; JSON (the session file)
 * drops it.
 */
const ANSWER = Symbol.for("pi-provimux.answer");

/** What the answer a message came from said answered it; undefined when it is not a message of this provider's stream. */
export function answerOf(message: unknown): Statement | undefined {
	if (!isRecord(message)) return undefined;
	const said = (message as Record<symbol, unknown>)[ANSWER];
	return isRecord(said) ? (said as unknown as Statement) : undefined;
}

/** Keeps what a request's answer said with the message its stream ends with (`answerOf`). */
function keepWithMessage(stream: unknown, said: (message: Record<string, unknown>) => Statement | undefined): void {
	const result = (stream as { result?: unknown } | null | undefined)?.result;
	if (typeof result !== "function") return;
	try {
		Promise.resolve((result as () => unknown).call(stream)).then(
			(message) => {
				const statement = isRecord(message) ? said(message) : undefined;
				if (statement && isRecord(message)) (message as Record<symbol, unknown>)[ANSWER] = statement;
			},
			() => {},
		);
	} catch {
		// A stream without a result to wait for: nothing to keep.
	}
}

/** Settles a request's record when its stream ends, and keeps the record with the message it ends with (`requestOf`). */
function keepRequest(stream: unknown, request: SentRequest, settle: (result: unknown) => void): void {
	const result = (stream as { result?: unknown } | null | undefined)?.result;
	if (typeof result !== "function") {
		settle(undefined);
		return;
	}
	try {
		Promise.resolve((result as () => unknown).call(stream)).then(
			(message) => {
				if (isRecord(message)) (message as Record<symbol, unknown>)[REQUEST] = request;
				settle(message);
			},
			() => settle(undefined),
		);
	} catch {
		settle(undefined);
	}
}

/** The callbacks one request is sent with, as `onResponse` and `onProviderStreamEvent` take them. */
export interface AnswerCallbacks<TModel = unknown> {
	onResponse?: (response: { status: number; headers: Record<string, string> }, model: TModel) => unknown;
	onProviderStreamEvent?: (data: unknown, model: TModel) => unknown;
}

/**
 * One request's callbacks, which keep what its answer says to themselves. Over HTTP and SSE its response's headers
 * (`onResponse`, which pi calls with that request's response and model) are told with its stream's first event; over
 * the Codex WebSocket, which calls no `onResponse`, the `cpa_auth_*` fields of its first response.created. Once: later
 * events of the answer, and a body's own fields over HTTP (an inner gateway's), tell nothing. The callbacks given are
 * called as they were, with the same arguments; nothing else changes.
 */
export function answeredOptions<T extends AnswerCallbacks<never> | undefined>(options: T): T {
	return keptOptions(options).options;
}

/** What an attempt that named nobody said: an unnamed answer. */
const UNNAMED: Statement = { kind: undefined, provider: undefined, host: undefined };

/** Codex events that end an attempt without an answer: what it said goes with it. */
const FAILED_ATTEMPT = new Set(["response.failed", "response.incomplete", "error"]);

/**
 * `answeredOptions`, and what the answer the request ends with said (for its message): only what the attempt that
 * answered said itself. pi-ai can try a request again inside one call (an HTTP 429; a Codex WebSocket continuation the
 * proxy lost, replayed on a fresh socket), each attempt may be served by another route, and an attempt starts unnamed.
 * - Over HTTP: the last response's own headers.
 * - Without headers (the Codex WebSocket): the response.created's fields of the response the message comes from. An
 *   attempt that failed takes what it said with it, and a response.created of another response than the message's
 *   (its id) says nothing of it. An answer whose attempt said nothing (no response.created) is unnamed.
 * - Nothing heard of the request at all: undefined.
 */
function keptOptions<T extends AnswerCallbacks<never> | undefined>(
	options: T,
): { options: T; said: (message: Record<string, unknown>) => Statement | undefined } {
	const onEvent = options?.onProviderStreamEvent;
	// Nobody hears the stream's events: there is nobody to tell.
	if (!options || !onEvent) return { options, said: () => undefined };
	const onResponse = options.onResponse;
	// The payload hook (pi's own, and other extensions'): whatever it returns is what is sent.
	const onPayload = (options as { onPayload?: (payload: unknown, model: never) => unknown }).onPayload;
	/** The last payload's facts, after every hook: what was sent. */
	let sent: SentFacts | undefined;
	let headers: Record<string, string> | undefined;
	/** Whether the current attempt was told: each attempt is told once, so the last told is the attempt that answered. */
	let told = false;
	/** What the current attempt said, and the response it said it of (WebSocket). */
	let said: Statement | undefined;
	let saidOf: string | undefined;
	let heard = false;
	const header = (wanted: string) =>
		headers && Object.entries(headers).find(([name]) => name.toLowerCase() === wanted)?.[1];
	const wrapped = {
		...options,
		onPayload: async (payload: unknown, model: never) => {
			const next = await onPayload?.(payload, model);
			sent = sentFactsOf(next === undefined ? payload : next);
			return next;
		},
		onResponse: (response: { status: number; headers: Record<string, string> }, model: never) => {
			// A retried request: the last response is the one whose body is read.
			headers = response.headers ?? {};
			// A new response: a new attempt, told with its first stream event.
			told = false;
			const account = header(ACCOUNT_HEADER);
			const entry = header(ENTRY_HEADER);
			said = {
				kind: header(AUTH_KIND_HEADER),
				provider: header(AUTH_PROVIDER_HEADER),
				host: header(AUTH_HOST_HEADER),
				...(account !== undefined ? { account } : {}),
				...(entry !== undefined ? { entry } : {}),
			};
			return onResponse?.(response, model);
		},
		onProviderStreamEvent: (data: unknown, model: never) => {
			if (isRecord(data)) {
				heard = true;
				// Over HTTP the headers alone count: a body's own fields are an inner gateway's.
				if (!headers && data.type === "response.created") {
					said = {
						kind: data[AUTH_KIND_FIELD],
						provider: data[AUTH_PROVIDER_FIELD],
						host: data[AUTH_HOST_FIELD],
						...(data[ACCOUNT_FIELD] !== undefined ? { account: data[ACCOUNT_FIELD] } : {}),
						...(data[ENTRY_FIELD] !== undefined ? { entry: data[ENTRY_FIELD] } : {}),
					};
					const id = isRecord(data.response) ? data.response.id : undefined;
					saidOf = typeof id === "string" ? id : undefined;
				} else if (!headers && typeof data.type === "string" && FAILED_ATTEMPT.has(data.type)) {
					// The attempt ended without an answer: the next one starts unnamed, and is told.
					said = undefined;
					saidOf = undefined;
					told = false;
				}
				// Each attempt is told once, with its first statement: an attempt tried again (an HTTP retry, a Codex WebSocket
				// replay on a fresh socket after a failed one) tells its own, so the last one told is the attempt that answered.
				if (!told && said && (headers || data.type === "response.created")) {
					told = true;
					statements().set(data, said);
				}
			}
			return onEvent(data, model);
		},
	} as T;
	const statementOf = (message: Record<string, unknown>): Statement | undefined => {
		if (headers) return said;
		if (!heard) return undefined;
		// The message is another response's than the one the held statement was said of: its attempt said nothing.
		if (saidOf && typeof message.responseId === "string" && message.responseId !== saidOf) return UNNAMED;
		return said ?? UNNAMED;
	};
	const saidOfMessage = (message: Record<string, unknown>): Statement | undefined => {
		const statement = statementOf(message);
		return statement && sent ? { ...statement, sent } : statement;
	};
	return { options: wrapped, said: saidOfMessage };
}

/**
 * A stream function whose every call keeps what its answer says to itself (`answeredOptions`), and with the message
 * its stream ends with (`answerOf`).
 */
export function answeredStream<M, C, O extends AnswerCallbacks<never> | undefined, R>(
	stream: (model: M, context: C, options: O) => R,
): (model: M, context: C, options: O) => R {
	return (model, context, options) => {
		const kept = keptOptions(options);
		const result = stream(model, context, kept.options);
		keepWithMessage(result, kept.said);
		return result;
	};
}

/** pi-ai's implementation of an API, as `getApiProvider` gives it. */
interface ApiImplementation {
	stream: (model: { provider: string }, context: unknown, options?: AnswerCallbacks<never>) => unknown;
	streamSimple: (model: { provider: string }, context: unknown, options?: AnswerCallbacks<never>) => unknown;
}

/**
 * Where a process keeps an API's wrap: one wrap per API, so each implementation (Claude's Messages, OpenAI Responses)
 * is wrapped once and given back on its own.
 */
function scopeKey(api: string): symbol {
	return Symbol.for(`pi-provimux.answered-scope.${api}.v2`);
}

type Method = "stream" | "streamSimple";

/** What is wrapped, and what was there before. */
interface Wrap {
	implementation: ApiImplementation;
	originals: Pick<ApiImplementation, Method>;
	wrappers: Pick<ApiImplementation, Method>;
}

interface ClaudeScope {
	/** The loaded copies that use this API, in registration order. */
	registrations: Array<StartConnectionEntry & { getSessionId?: () => string | undefined }>;
	/** The one wrap in the process, however many copies of the extension are loaded. */
	wrap?: Wrap;
}

/**
 * One request to this provider's models through one of pi-ai's own implementations, as it was sent and as it was
 * answered: everything here is that request's own, never another's of the same model.
 */
export interface SentRequest {
	provider: string;
	/** The model object the request was sent with (its `promptCache` is what Pi timed it on), and its options. */
	model: { provider: string; id?: string; api?: string; compat?: unknown; promptCache?: unknown };
	options:
		| {
				cacheRetention?: unknown;
				env?: unknown;
				maxTokens?: unknown;
				disableContinuation?: unknown;
				sessionId?: unknown;
		  }
		| undefined;
	/** What the response that answered said, from its own headers (the last attempt's); none heard: undefined. */
	account?: string;
	/** Its providers.dev entry, decoded; written in a form that cannot be read: null; none: undefined. */
	entry?: string | null;
	/** The answering attempt's stream events that carry usage (Anthropic's `message_start`, `message_delta`; OpenAI's `response.completed`). */
	usageEvents: unknown[];
	/** Settled once its stream ends: its message's stop reason and usage; a stream that never ended: undefined. */
	settled?: { stopReason: unknown; usage: unknown };
	/** Resolves once settled (or failed to). */
	done: Promise<void>;
}

const REQUEST = Symbol.for("pi-provimux.request");
const OBSERVERS_KEY = Symbol.for("pi-provimux.request-observers.v1");

interface Observer {
	providerId: string;
	/** The Pi session the observer belongs to; undefined: not known yet, and it hears nothing. */
	sessionId: () => string | undefined;
	observe: (request: SentRequest) => void;
}

/** Every observer of sent requests in the process, shared by every copy of this module. */
function observers(): Set<Observer> {
	const global = globalThis as { [OBSERVERS_KEY]?: Set<Observer> };
	global[OBSERVERS_KEY] ??= new Set();
	return global[OBSERVERS_KEY];
}

/**
 * Hears each request to this provider's models sent through pi-ai's own implementations, at dispatch, by the Pi
 * session `sessionId` names (the request's `sessionId`, which Pi's turns and its refreshes carry): another session's
 * requests in the same process, and a request that names no session, are never heard.
 */
export function observeRequests(
	providerId: string,
	sessionId: () => string | undefined,
	observe: (request: SentRequest) => void,
): () => void {
	const entry: Observer = { providerId, sessionId, observe };
	observers().add(entry);
	return () => observers().delete(entry);
}

/** The request a message came from, where it came from one of this provider's requests (`observeRequests`). */
export function requestOf(message: unknown): SentRequest | undefined {
	if (!isRecord(message)) return undefined;
	const request = (message as Record<symbol, unknown>)[REQUEST];
	return isRecord(request) ? (request as unknown as SentRequest) : undefined;
}

const USAGE_EVENTS = new Set(["message_start", "message_delta", "response.completed"]);

/**
 * The request's own record, with options that fill it: each response's headers start a new attempt (a retry is
 * answered by the last), and its stream events that carry usage are kept with it. The callbacks given are called as
 * they were.
 */
function recorded<O>(
	model: SentRequest["model"],
	options: O,
): { request: SentRequest; options: O; settle: (result: unknown) => void } {
	let finish = () => {};
	const request: SentRequest = {
		provider: model.provider,
		model,
		options: options as SentRequest["options"],
		usageEvents: [],
		done: new Promise<void>((resolve) => {
			finish = resolve;
		}),
	};
	const given = (options ?? {}) as AnswerCallbacks<never>;
	const wrapped = {
		...(options ?? {}),
		onResponse: (response: { status: number; headers: Record<string, string> }, m: never) => {
			const headers = response.headers ?? {};
			const header = (wanted: string) =>
				Object.entries(headers).find(([name]) => name.toLowerCase() === wanted)?.[1];
			const account = header(ACCOUNT_HEADER)?.trim();
			const entry = header(ENTRY_HEADER)?.trim();
			request.account = account ? account : undefined;
			request.entry = entry ? (decodeWireValue(entry) ?? null) : undefined;
			request.usageEvents = [];
			return given.onResponse?.(response, m);
		},
		onProviderStreamEvent: (data: unknown, m: never) => {
			if (isRecord(data) && typeof data.type === "string" && USAGE_EVENTS.has(data.type))
				request.usageEvents.push(data);
			return given.onProviderStreamEvent?.(data, m);
		},
	} as O;
	const settle = (result: unknown) => {
		if (isRecord(result)) request.settled = { stopReason: result.stopReason, usage: result.usage };
		finish();
	};
	return { request, options: wrapped, settle };
}

/** Puts back what was there before, where the wrapper is still in place (a later wrapper of another is kept). */
function unwrap(wrap: Wrap): void {
	for (const method of ["stream", "streamSimple"] as const) {
		if (wrap.implementation[method] === wrap.wrappers[method]) wrap.implementation[method] = wrap.originals[method];
	}
}

/**
 * Gives each request to this provider's models of a pi-ai API its own callbacks (`answeredOptions`), as the
 * provider's own stream does for the Codex format. pi sends its Claude Messages models with pi-ai's
 * `anthropic-messages` implementation and its API-key OpenAI models with `openai-responses`, not the provider's stream,
 * so their calls are wrapped where pi looks the implementation up; other providers' requests go through unchanged. The
 * implementation is changed in place, not registered anew: pi-ai's compat functions treat their built-in providers as
 * built-in only while the implementation is the one they made.
 *
 * One wrap for the process per API: every loaded copy of the extension shares it. When the last copy shuts down, the
 * implementation gets its own `stream` and `streamSimple` back, the same functions as before. pi replaces the
 * implementation when it reloads extensions; a copy loaded after that wraps the new one.
 * Returns what to call when this copy of the extension shuts down.
 */
export function answeredClaudeMessages(
	providerId: string,
	getApiProvider: (api: string) => unknown,
	api = "anthropic-messages",
	getConnection: StartConnectionEntry["getConnection"] = () => undefined,
	getSessionId?: () => string | undefined,
): () => void {
	const key = scopeKey(api);
	const global = globalThis as Record<symbol, ClaudeScope | undefined>;
	global[key] ??= { registrations: [] };
	const scope = global[key]!;
	const found = getApiProvider(api) as ApiImplementation | undefined;
	const implementation =
		found && typeof found.stream === "function" && typeof found.streamSimple === "function" ? found : undefined;
	// pi made a new implementation (a reload): the old one is no longer used; it gets its own back.
	if (scope.wrap && scope.wrap.implementation !== implementation) {
		unwrap(scope.wrap);
		scope.wrap = undefined;
	}
	if (implementation && !scope.wrap) {
		const originals = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const wrap =
			(original: ApiImplementation[Method]): ApiImplementation[Method] =>
			(given, context, givenOptions) => {
				const sent = (givenOptions as { sessionId?: unknown } | undefined)?.sessionId;
				// Pi's turns carry a session id. A direct pi-ai call can select a registration by its model's address.
				const session =
					typeof sent === "string"
						? scope.registrations.find(
								(one) => one.providerId === given.provider && one.getSessionId?.() === sent,
							)
						: undefined;
				const active = session ?? findStartConnectionEntry(scope.registrations, given);
				if (!active) return original(given, context, givenOptions);
				const { model, options } = withStartConnection(given, givenOptions, active.getConnection());
				const kept = keptOptions(options);
				// The request's own record, around what keptOptions does: it decides by the options as given.
				const own = recorded(model as SentRequest["model"], kept.options);
				for (const one of observers()) {
					if (one.providerId !== model.provider) continue;
					const session = one.sessionId();
					if (typeof sent !== "string" || session === undefined || sent !== session) continue;
					try {
						one.observe(own.request);
					} catch {
						// An observer never stops a request.
					}
				}
				const result = original(model, context, own.options);
				keepWithMessage(result, kept.said);
				keepRequest(result, own.request, own.settle);
				return result;
			};
		const wrappers = { stream: wrap(originals.stream), streamSimple: wrap(originals.streamSimple) };
		implementation.stream = wrappers.stream;
		implementation.streamSimple = wrappers.streamSimple;
		scope.wrap = { implementation, originals, wrappers };
	}
	const registration = { providerId, getConnection, getSessionId };
	scope.registrations.push(registration);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		scope.registrations.splice(scope.registrations.indexOf(registration), 1);
		if (scope.registrations.length === 0 && scope.wrap) {
			unwrap(scope.wrap);
			scope.wrap = undefined;
		}
	};
}

/**
 * Tells other extensions which entries this provider's models are, and what answered each request.
 *
 * Everything it says belongs to the session it was loaded in. pi disposes of an extension's `pi` when its session
 * shuts down (quit, `/reload`, a new or resumed session), and `pi.events.emit` then throws: from a lookup's `await`,
 * an unhandled rejection that ends pi. So on `session_shutdown` the lookup in flight is aborted and every result
 * still to come is dropped, and nothing is emitted through a disposed `pi`.
 */
export class UpstreamsAnnouncer {
	private listed: ModelAccounts | undefined;
	private running: Promise<void> | undefined;
	/** The session's lookups: aborted, and their results dropped, when it shuts down. */
	private session = new AbortController();
	/** Whether an extension asked: nothing is fetched for nobody. */
	private wanted = false;
	/** Whether the proxy named what answered a request in this session: it is one that names answers. */
	private namedBefore = false;
	/** The routes last told (as JSON, to tell them again only when they change). */
	private told: string | undefined;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly providerId: string,
		private readonly connection: () => { baseUrlInput: string; apiKey: string } | null,
		private readonly fetchAccounts: typeof fetchModelAccounts = fetchModelAccounts,
		/** The gateway's list as the extension last read it: the read an answer with a new entry brings. */
		private readonly gateway?: GatewayList,
	) {}

	register(): void {
		// No bus between extensions (a test's stand-in): nobody to tell.
		if (!this.pi.events) return;
		this.pi.on("session_start", () => {
			// A session after one that shut down, with this same copy: a new start, with nothing of the last one's.
			if (this.session.signal.aborted) this.session = new AbortController();
		});
		this.pi.on("session_shutdown", () => this.shutdown());
		// The list read again (a model load, or the read an answer with a new entry brought): its routes, where they changed.
		this.gateway?.onChange((sources) => this.listRead(sources));
		this.pi.events.on(REQUEST_EVENT, () => {
			this.wanted = true;
			void this.announce();
		});
		// The event a request's answer is told with, marked by that request's own callbacks (`answeredOptions`); its
		// model is the one the request was sent to, not the session's selection (a virtual model, or another provider's).
		// pi's events name no request, so nothing else here is read from them.
		this.pi.on("provider_stream_event", (event) => {
			if (event.provider !== this.providerId || !isRecord(event.data)) return;
			const stated = statements().get(event.data);
			if (!stated) return;
			statements().delete(event.data);
			this.answered(event.model, stated);
		});
	}

	/** Whether the proxy names what answered: it lists its credentials (Provimux), or it named an answer before. */
	namesAnswers(): boolean {
		if (this.namedBefore) return true;
		return !!this.listed && Object.values(this.listed.accounts).some((accounts) => accounts.length > 0);
	}

	private answered(modelId: string, stated: Statement): void {
		const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
		const kind = text(stated.kind)?.toLowerCase();
		const named = this.namedEntry(stated, modelId);
		if (kind === "oauth" || kind === "apikey" || named) this.namedBefore = true;
		// From plain CLIProxyAPI, or before an extension asked: nothing, as ever.
		if (!this.wanted || !this.namesAnswers()) return;
		if (named) this.emit(ENTRY_EVENT, { provider: this.providerId, model: modelId, ...named });
		// The entry the answer named; none named: `[]`, so that nobody keeps the last entry's values.
		const subscription = kind === "oauth" ? true : kind === "apikey" ? false : undefined;
		const upstream = named?.entry ? entryUpstream(named.entry, subscription) : undefined;
		this.emit(ANSWERED_EVENT, { provider: this.providerId, model: modelId, upstreams: upstream ? [upstream] : [] });
	}

	/**
	 * What an answer says of its account and entry, for ENTRY_EVENT: from an answer that names its entry, or from a
	 * gateway known to name entries (an answer there that names its account and no entry has none: `entry: null`).
	 * Nothing from any other. An entry new to the list held brings one more read of the list.
	 */
	private namedEntry(stated: Statement, modelId: string): { entry: string | null; account?: string } | undefined {
		const account = typeof stated.account === "string" && stated.account.trim() ? stated.account.trim() : undefined;
		const entry = statedEntry(stated);
		if (entry === undefined && !(account && this.gateway?.namesEntries === true)) return undefined;
		if (entry) this.gateway?.noteAnswer(entry, modelId, account);
		// Once the start's list is fixed (start.ts), an entry it does not name for this model and account is told as none:
		// its values are not the start's, so nobody pays anything on them in this Pi.
		const told = entry && this.gateway?.isFixed() && !this.gateway.names(entry, modelId, account) ? null : entry;
		return { entry: told ?? null, ...(account ? { account } : {}) };
	}

	/** The session shut down: what it asked for is dropped, the lookup in flight aborted. */
	shutdown(): void {
		this.session.abort();
		this.running = undefined;
		this.wanted = false;
		this.namedBefore = false;
		this.listed = undefined;
		this.told = undefined;
	}

	/** Tells the session's listeners; nothing once it shut down, and never a throw from a disposed `pi`. */
	private emit(channel: string, data: unknown, signal: AbortSignal = this.session.signal): void {
		if (signal.aborted) return;
		try {
			this.pi.events.emit(channel, data);
		} catch {
			// pi disposed of this copy without a session_shutdown it heard: it is done.
			this.shutdown();
		}
	}

	/** After the model list was fetched again: tells the routes again, if an extension asked for them. */
	refreshed(): Promise<void> {
		return this.wanted ? this.announce() : Promise.resolve();
	}

	/** Tells the routes of a list, where an extension asked and they are not those last told. */
	private tell(listed: ModelAccounts, signal: AbortSignal = this.session.signal): void {
		this.listed = listed;
		const ids = new Set([...Object.keys(listed.owners), ...Object.keys(listed.accounts)]);
		// fromEntries: a model called `__proto__` is an entry, not the object's prototype.
		const models: Record<string, ToldModel> = Object.fromEntries([...ids].map((id) => [id, toldModel(id, listed)]));
		const text = JSON.stringify(models);
		if (text === this.told) return;
		this.told = text;
		this.emit(UPSTREAMS_EVENT, { provider: this.providerId, models }, signal);
	}

	/** A list read (a model load, or one an answer brought): its routes, once routes were told and where they changed. */
	private listRead(sources: ListedSources): void {
		if (this.running) {
			void this.running.then(() => this.listRead(sources));
			return;
		}
		if (!this.wanted || this.told === undefined || this.session.signal.aborted) return;
		this.tell(routesOfSources(sources));
	}

	/** Asks the gateway for its accounts and tells the routes. When it does not answer, nothing is said. */
	announce(): Promise<void> {
		if (this.running) return this.running;
		const signal = this.session.signal;
		if (signal.aborted) return Promise.resolve();
		const running: Promise<void> = (async () => {
			const connection = this.connection();
			if (!connection) return;
			let listed: ModelAccounts;
			try {
				listed = await this.fetchAccounts(connection.baseUrlInput, connection.apiKey, signal);
			} catch {
				return;
			}
			// The session shut down while the list was on its way: a late answer, for nobody.
			if (signal.aborted) return;
			// Asked for: told, whether or not they changed.
			this.told = undefined;
			this.tell(listed, signal);
		})()
			.catch(() => {
				// Nothing said: a lookup never ends pi.
			})
			.finally(() => {
				if (this.running === running) this.running = undefined;
			});
		this.running = running;
		return running;
	}
}

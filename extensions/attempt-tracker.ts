/** One attempt's state machine (fail-closed receipt correlation and 5-gate completion) and the attempt records attached to messages. */
import { parseLiveAnsweredAttempt } from "./gateway.ts";
import type { AnsweredAttempt } from "./readings/types.ts";
import { isObj, structuralKey } from "./readings/validate.ts";
import { getRuntime } from "./runtime.ts";

export const PROVIMUX_REQUEST_ID_HEADER = "x-provimux-request-id" as const;

export type TurnOperationKind = "ordinary" | "builtin_warm";
export type InternalOperationKind = TurnOperationKind | "keeper_paid";
export type UnattributedReason = "no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated";
export type AuthHeaderInfo = { readonly kind?: string; readonly provider?: string; readonly host?: string };
export type WsTurnStartInfo = {
	socket?: object;
	requestId: unknown;
	auth?: Record<string, unknown>;
	responseId?: unknown;
};
export type UsageCounts = Record<"input" | "output" | "cacheRead" | "cacheWrite", number>;
export type TransportModelLike = { provider: string; id?: string; api?: string; baseUrl?: string };
export type CodexWsAttemptHooks = {
	onWsTurnStart(info: WsTurnStartInfo): void;
	onProvisionalReceipt(raw: unknown): void;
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
	readonly options?: Record<string, unknown>;
	readonly operation: InternalOperationKind;
	readonly done: Promise<ConfirmedAttempt | null>;
};
export type AttemptTrackerOptions = TurnMeta & {
	signal?: AbortSignal;
	now?: () => number;
	onOutcome?: (event: TurnOutcomeEvent) => void;
	onKeeperOutcome?: (event: KeeperAttemptOutcome) => void;
};

/** Request ids already used on each Codex WebSocket: a replayed id cannot be correlated a second time. */
const requestIdsSeenBySocket = new WeakMap<object, Set<string>>();
const UNCONFIRMED_STOP_REASONS = new Set(["", "error", "aborted", "pending"]);
const FAILED_RESPONSE_STATUSES = new Set(["failed", "incomplete", "cancelled"]);
const RESET_EVENT_TYPES = new Set(["response.failed", "response.incomplete", "error"]);

/** A Responses answer left `incomplete` only because it reached `max_output_tokens` still ends cleanly. */
const isMaxOutputTokensIncomplete = (data: Record<string, unknown>): boolean => {
	if (data.error != null) return false;
	const response = isObj(data.response) ? data.response : undefined;
	if (!response || response.error != null) return false;
	const status = typeof response.status === "string" ? response.status : "";
	if (status !== "" && status !== "incomplete") return false;
	const details = isObj(response.incomplete_details) ? response.incomplete_details : undefined;
	return details?.reason === "max_output_tokens";
};

const endsResponse = (type: string, data: Record<string, unknown>): boolean =>
	type === "response.completed" ||
	type === "response.done" ||
	(type === "response.incomplete" && isMaxOutputTokensIncomplete(data));

const trimmedString = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

const nonNegativeNumber = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

const readUsage = (usage: unknown) =>
	Object.fromEntries(
		USAGE_FIELDS.map((field) => [field, isObj(usage) ? nonNegativeNumber(usage[field]) : 0]),
	) as UsageCounts;

/** One header's value from fetch `Headers` (case-insensitive) or a plain record whose keys may use any case. */
export const headerValue = (headers: Headers | Record<string, string>, name: string): string | undefined => {
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
};

const normalizedAuth = (kindValue: unknown, providerValue: unknown, hostValue: unknown): AuthHeaderInfo | null => {
	const kind = trimmedString(kindValue)?.toLowerCase();
	const provider = trimmedString(providerValue);
	const host = trimmedString(hostValue)?.toLowerCase();
	if (!kind && !provider && !host) return null;
	return { ...(kind && { kind }), ...(provider && { provider }), ...(host && { host }) };
};

const authFromHeaders = (headers: Headers | Record<string, string>) =>
	normalizedAuth(
		headerValue(headers, "x-cpa-auth-kind"),
		headerValue(headers, "x-cpa-auth-provider"),
		headerValue(headers, "x-cpa-auth-host"),
	);

type AttemptState = {
	requestId: string | null;
	provisionalReceipt: AnsweredAttempt | null;
	conflict: boolean;
	/** 0 pending, 1 clean terminal, -1 failed terminal. */
	terminal: -1 | 0 | 1;
	auth: AuthHeaderInfo | null;
	reason: UnattributedReason | null;
	/** Undefined before a WebSocket turn; null or the announced response id during one. */
	wsResponseId: string | null | undefined;
};

const freshState = (): AttemptState => ({
	requestId: null,
	provisionalReceipt: null,
	conflict: false,
	terminal: 0,
	auth: null,
	reason: null,
	wsResponseId: undefined,
});

export class AttemptTracker {
	readonly dispatchAt: string;
	private readonly options: AttemptTrackerOptions;
	private state = freshState();
	private bypassed = false;
	private finalized = false;
	private httpSeen = false;
	private sentBody: unknown;

	constructor(options: AttemptTrackerOptions) {
		this.options = options;
		this.dispatchAt = new Date((options.now ?? Date.now)()).toISOString();
	}

	isBypassed = (): boolean => this.bypassed;

	markBypassed = (): void => {
		this.bypassed = true;
		this.state = freshState();
	};

	setSentBody = (body: unknown): void => {
		this.sentBody = body;
	};

	onAttemptReset = (): void => {
		this.state = freshState();
	};

	onNonStreamJsonBodyComplete = (): void => {
		if (this.isActive()) this.state.terminal = 1;
	};

	onHttpAttemptStart = (headers: Headers): void => this.startHttp(headers, true);

	onAdapterResponse = (headers: Record<string, string>): void => this.startHttp(headers, false);

	onWsTurnStart(info: WsTurnStartInfo): void {
		if (!this.isActive()) return;
		const requestId = trimmedString(info.requestId) ?? null;
		if (this.state.wsResponseId !== undefined) {
			if (requestId !== this.state.requestId) this.failCorrelation("uncorrelated");
			return;
		}
		this.state = {
			...freshState(),
			auth: normalizedAuth(info.auth?.kind, info.auth?.provider, info.auth?.host),
			wsResponseId: trimmedString(info.responseId) ?? null,
		};
		this.httpSeen = false;
		if (!requestId) {
			if (this.options.protocolNegotiated) this.state.reason = "uncorrelated";
			return;
		}
		if (info.socket) {
			const seenRequestIds = requestIdsSeenBySocket.get(info.socket) ?? new Set<string>();
			if (seenRequestIds.has(requestId)) {
				this.failCorrelation("uncorrelated");
				return;
			}
			requestIdsSeenBySocket.set(info.socket, seenRequestIds.add(requestId));
		}
		this.state.requestId = requestId;
	}

	onProvisionalReceipt(raw: unknown): void {
		if (!this.isActive() || !this.options.protocolNegotiated || this.state.conflict) return;
		const receipt = parseLiveAnsweredAttempt(raw);
		const { requestId, provisionalReceipt: held } = this.state;
		if (!receipt) this.failCorrelation("invalid_receipt");
		else if (!requestId || receipt.request_id !== requestId) this.failCorrelation("uncorrelated");
		else if (!held) this.state.provisionalReceipt = receipt;
		else if (structuralKey(held) !== structuralKey(receipt)) this.failCorrelation("invalid_receipt");
	}

	onProviderStreamEvent(data: unknown): void {
		if (!this.isActive() || !isObj(data)) return;
		const type = typeof data.type === "string" ? data.type : "";
		if (type === "message_stop") this.state.terminal = 1;
		else if (endsResponse(type, data)) this.onResponseEnd(data);
		else if (RESET_EVENT_TYPES.has(type)) this.state = freshState();
	}

	wsHooks = (): CodexWsAttemptHooks => ({
		onWsTurnStart: (info) => this.onWsTurnStart(info),
		onProvisionalReceipt: (raw) => this.onProvisionalReceipt(raw),
		onAttemptReset: () => this.onAttemptReset(),
	});

	finalize(
		result: { ok: true; message: Record<string, unknown> } | { ok: false; error?: unknown },
	): ConfirmedAttempt | null {
		if (this.finalized) return null;
		this.finalized = true;
		const stopReason =
			result.ok && isObj(result.message) && typeof result.message.stopReason === "string"
				? result.message.stopReason
				: "";
		if (this.bypassed || this.options.signal?.aborted) return null;
		if (UNCONFIRMED_STOP_REASONS.has(stopReason) || this.state.terminal !== 1) return null;
		const message = (result as { ok: true; message: Record<string, unknown> }).message;
		const receipt = this.correlatedReceipt();
		const reason = receipt ? undefined : this.unattributedReason();
		const { signal: _signal, now: _now, onOutcome, onKeeperOutcome, ...meta } = this.options;
		const attempt: ConfirmedAttempt = {
			...meta,
			version: 3,
			dispatchAt: this.dispatchAt,
			completedAt: new Date((this.options.now ?? Date.now)()).toISOString(),
			receipt,
			...(reason && { unattributedReason: reason }),
			auth: this.state.auth,
			sentBody: this.sentBody,
			sentServiceTier: isObj(this.sentBody) ? (trimmedString(this.sentBody.service_tier) ?? null) : null,
			usage: readUsage(message.usage),
			stopReason,
		};
		attachConfirmedAttempt(message, attempt);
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

	private isActive(): boolean {
		return !this.bypassed && !this.finalized;
	}

	private failCorrelation(reason: UnattributedReason): void {
		Object.assign(this.state, { requestId: null, provisionalReceipt: null, conflict: true, reason });
	}

	private startHttp(headers: Headers | Record<string, string>, fromFetch: boolean): void {
		if (!this.isActive() || (!fromFetch && this.httpSeen)) return;
		this.state = {
			...freshState(),
			auth: authFromHeaders(headers),
			requestId: trimmedString(headerValue(headers, PROVIMUX_REQUEST_ID_HEADER)) ?? null,
		};
		if (fromFetch) this.httpSeen = true;
	}

	private onResponseEnd(data: Record<string, unknown>): void {
		const response = isObj(data.response) ? data.response : undefined;
		const status = typeof response?.status === "string" ? response.status : "";
		const wsResponseId = this.state.wsResponseId;
		if (!this.httpSeen && wsResponseId && typeof response?.id === "string" && response.id !== wsResponseId) {
			this.failCorrelation("uncorrelated");
			return;
		}
		const cutAtMaxOutput = status === "incomplete" && isMaxOutputTokensIncomplete(data);
		if (FAILED_RESPONSE_STATUSES.has(status) && !cutAtMaxOutput) {
			Object.assign(this.state, { terminal: -1, provisionalReceipt: null });
		} else {
			this.state.terminal = 1;
		}
	}

	/** The provisional receipt, when protocol 3 was negotiated and the receipt names this attempt's request without conflict. */
	private correlatedReceipt(): AnsweredAttempt | null {
		const { provisionalReceipt, conflict, requestId } = this.state;
		if (!this.options.protocolNegotiated || !provisionalReceipt || conflict) return null;
		return requestId === provisionalReceipt.request_id ? provisionalReceipt : null;
	}

	private unattributedReason(): UnattributedReason {
		if (!this.options.protocolNegotiated) return "protocol_unnegotiated";
		return this.state.reason ?? "no_receipt";
	}
}

const attachedRecord = <T>(message: unknown, key: symbol): T | undefined => {
	if (!isObj(message)) return undefined;
	const value = (message as Record<symbol, unknown>)[key];
	return isObj(value) ? (value as T) : undefined;
};

export const attachConfirmedAttempt = (message: Record<string, unknown>, attempt: ConfirmedAttempt) =>
	Object.assign(message, { [getRuntime().confirmedAttemptKey]: attempt });

export const confirmedAttemptOf = (message: unknown): ConfirmedAttempt | undefined =>
	attachedRecord(message, getRuntime().confirmedAttemptKey);

export const sentAttemptOf = (message: unknown): SentAttemptHandle | undefined =>
	attachedRecord(message, getRuntime().sentAttemptKey);

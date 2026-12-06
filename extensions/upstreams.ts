/**
 * Interim `PPX-04` delegation layer for upstream announcements and native Pi API provider wrapping.
 *
 * Delegates strictly to Protocol 3 (`gateway.ts` + `protocol3-transport.ts`). Legacy gateway query
 * parameters, percent-encoded header decoding, raw SSE scraping, and global observer state
 * have been removed; this module retires completely in `PPX-05` when replaced by `bridge.ts`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	accountEntries,
	fetchGatewaySources,
	type GatewayAccount,
	type GatewaySources,
	type GatewayState,
	likelyAccounts,
	own,
	priorityOf,
} from "./gateway.ts";
import { resolveEndpoints } from "./lib.ts";
import {
	modelTransportBindingOf,
	type StreamTransportConfig,
	type TransportModelLike,
	type TurnOutcomeEvent,
	withModelTransportBinding,
	wrapStreamWithProtocol3,
} from "./protocol3-transport.ts";

export { accountEntries, type GatewayAccount as Account, likelyAccounts, withModelTransportBinding };

export const REQUEST_EVENT = "model-upstreams:request";
export const UPSTREAMS_EVENT = "model-upstreams";
export const ANSWERED_EVENT = "model-upstreams:answered";
export const ENTRY_EVENT = "model-upstreams:answered-entry";
const REQUEST_TIMEOUT_MS = 10_000;

export interface Upstream {
	provider: string;
	model?: string;
	subscription?: boolean;
	entry?: string;
}

/** One protocol-3 account serialized onto `model-upstreams` (transitional until `PPX-05` `bridge.ts`). */
export interface AccountRow {
	account?: string;
	priority?: number;
	subscription: boolean;
	answered: string[];
	expected: string | null;
	adds: Record<string, string> | null;
	addsStated: boolean;
	billing_mode?: string | null;
}

export interface Route {
	upstreams: Upstream[];
	fallbacks?: Upstream[];
}

export interface ToldModel extends Route {
	accounts?: AccountRow[];
}

export interface ModelAccounts {
	owners: Record<string, string>;
	accounts: Record<string, readonly GatewayAccount[]>;
}

/** Split `<provider>/<model>` into an Upstream descriptor. */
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

export function accountRow(account: GatewayAccount): AccountRow {
	const fc = account.forecast;
	return {
		...(fc?.account ? { account: fc.account } : {}),
		...(account.priority !== undefined ? { priority: account.priority } : {}),
		subscription: account.kind === "oauth",
		answered: [...(fc?.answered ?? [])],
		expected: fc?.expected ?? null,
		adds: !fc || fc.adds === null ? null : { ...fc.adds },
		addsStated: fc !== null,
		...(fc ? { billing_mode: fc.billing_mode } : {}),
	};
}

const unique = (upstreams: Upstream[]): Upstream[] => {
	const seen = new Set<string>();
	return upstreams.filter((upstream) => {
		const key = JSON.stringify([upstream.entry, upstream.subscription]);
		return !seen.has(key) && seen.add(key);
	});
};

function upstreamsOfAccount(account: GatewayAccount): Upstream[] {
	return accountEntries(account)
		.map((entry) => entryUpstream(entry, account.kind === "oauth"))
		.filter((upstream): upstream is Upstream => upstream !== undefined);
}

/** Primary + fallback upstreams for a model from its protocol-3 account rows. */
export function routeOf(modelId: string, listed: ModelAccounts): Route {
	const accounts = own(listed.accounts, modelId) ?? [];
	if (accounts.length === 0) return { upstreams: [] };
	const primary = likelyAccounts(accounts);
	const primarySet = new Set(primary);
	const fallbackAccounts = accounts.filter((account) => !primarySet.has(account));
	const primaryUnknown = primary.some((account) => accountEntries(account).length === 0);
	const upstreams = primaryUnknown ? [] : unique(primary.flatMap(upstreamsOfAccount));
	const primaryKeys = new Set(upstreams.map((u) => JSON.stringify([u.entry, u.subscription])));
	const fallbacks = unique(fallbackAccounts.flatMap(upstreamsOfAccount)).filter(
		(u) => !primaryKeys.has(JSON.stringify([u.entry, u.subscription])),
	);
	return fallbacks.length > 0 ? { upstreams, fallbacks } : { upstreams };
}

export function toldModel(modelId: string, listed: ModelAccounts): ToldModel {
	const accounts = own(listed.accounts, modelId) ?? [];
	return { ...routeOf(modelId, listed), ...(accounts.length > 0 ? { accounts: accounts.map(accountRow) } : {}) };
}

export function routesOfSources(sources: GatewaySources): ModelAccounts {
	const owners: Record<string, string> = Object.create(null);
	const accounts: Record<string, readonly GatewayAccount[]> = Object.create(null);
	for (const [id, owner] of sources.owners) owners[id] = owner;
	for (const [id, list] of sources.accounts) accounts[id] = list;
	return { owners, accounts };
}

/** Fetch protocol-3 model accounts via `gateway.ts`. */
export async function fetchModelAccounts(
	baseUrlInput: string,
	apiKey: string,
	timeoutMs = REQUEST_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<ModelAccounts> {
	const endpoints = resolveEndpoints(baseUrlInput);
	const sources = await fetchGatewaySources(endpoints.plainModelsUrl, apiKey, timeoutMs, signal);
	return sources.protocol.supported
		? routesOfSources(sources)
		: { owners: Object.create(null), accounts: Object.create(null) };
}

/** Sort priority helper re-exported for callers inspecting route ranks. */
export { priorityOf };

// ---------------------------------------------------------------------------
// Native Pi API provider wrapper (anthropic-messages, openai-responses)
// Delegates strictly to `wrapStreamWithProtocol3` using per-model transport bindings.
// ---------------------------------------------------------------------------

interface ApiImplementation {
	stream: (model: TransportModelLike, context: unknown, options?: Record<string, unknown>) => unknown;
	streamSimple: (model: TransportModelLike, context: unknown, options?: Record<string, unknown>) => unknown;
}

type Method = "stream" | "streamSimple";

interface NativeApiWrap {
	implementation: ApiImplementation;
	originals: Pick<ApiImplementation, Method>;
	wrappers: Pick<ApiImplementation, Method>;
}

interface NativeApiScope {
	providers: Map<string, number>;
	fallbacks: Map<string, StreamTransportConfig>;
	wrap?: NativeApiWrap;
}

const NATIVE_SCOPE_PREFIX = "pi-provimux.p3-native-api-scope.v3:";

function getNativeScope(api: string): NativeApiScope {
	const key = Symbol.for(`${NATIVE_SCOPE_PREFIX}${api}`);
	const global = globalThis as Record<symbol, NativeApiScope | undefined>;
	if (!global[key]) global[key] = { providers: new Map(), fallbacks: new Map() };
	return global[key]!;
}

function unwrapNative(wrap: NativeApiWrap): void {
	if (wrap.implementation.stream === wrap.wrappers.stream) wrap.implementation.stream = wrap.originals.stream;
	if (wrap.implementation.streamSimple === wrap.wrappers.streamSimple)
		wrap.implementation.streamSimple = wrap.originals.streamSimple;
}

/**
 * Wrap one of Pi's native API providers (`anthropic-messages`, `openai-responses`) so calls for `providerId`
 * run through `wrapStreamWithProtocol3` using the model's instance-scoped binding (or fallback config).
 */
export function wrapNativeApiProvider(
	providerId: string,
	getApiProvider: (api: string) => unknown,
	api: string,
	fallbackConfig?: StreamTransportConfig,
): () => void {
	const scope = getNativeScope(api);
	const implementation = getApiProvider(api) as ApiImplementation | undefined;
	if (
		implementation &&
		scope.wrap &&
		(scope.wrap.implementation !== implementation ||
			implementation.stream !== scope.wrap.wrappers.stream ||
			implementation.streamSimple !== scope.wrap.wrappers.streamSimple)
	) {
		scope.wrap = undefined;
	}
	if (implementation && !scope.wrap) {
		const originals = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const wrap =
			(original: ApiImplementation[Method]): ApiImplementation[Method] =>
			(model, context, options) => {
				if (!scope.providers.has(model.provider)) return original(model, context, options);
				const binding = modelTransportBindingOf(model) ?? scope.fallbacks.get(model.provider);
				if (!binding) return original(model, context, options);
				return wrapStreamWithProtocol3(original, binding)(model, context, options);
			};
		const wrappers = { stream: wrap(originals.stream), streamSimple: wrap(originals.streamSimple) };
		implementation.stream = wrappers.stream;
		implementation.streamSimple = wrappers.streamSimple;
		scope.wrap = { implementation, originals, wrappers };
	}
	scope.providers.set(providerId, (scope.providers.get(providerId) ?? 0) + 1);
	if (fallbackConfig) scope.fallbacks.set(providerId, fallbackConfig);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const count = (scope.providers.get(providerId) ?? 1) - 1;
		if (count > 0) scope.providers.set(providerId, count);
		else {
			scope.providers.delete(providerId);
			scope.fallbacks.delete(providerId);
		}
		if (scope.providers.size === 0 && scope.wrap) {
			unwrapNative(scope.wrap);
			scope.wrap = undefined;
		}
	};
}

// ---------------------------------------------------------------------------
// UpstreamsAnnouncer (transitional event publisher driven strictly by
// GatewayState + post-completion TurnOutcomeEvent)
// ---------------------------------------------------------------------------

export interface Connection {
	baseUrlInput: string;
	apiKey: string;
}

export class UpstreamsAnnouncer {
	private listed: ModelAccounts | undefined;
	private running: Promise<void> | undefined;
	private session = new AbortController();
	private requested = false;
	private namedBefore = false;
	private unsubscribe?: () => void;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly providerId: string,
		private readonly connection: () => Connection | null,
		private readonly readRoutes: () => Promise<ModelAccounts>,
		private readonly gateway?: GatewayState,
	) {}

	namesAnswers(): boolean {
		return this.namedBefore || this.gateway?.isProtocol3() === true;
	}

	register(): void {
		this.pi.events?.on(REQUEST_EVENT, () => {
			this.requested = true;
			void this.refresh();
		});
		this.unsubscribe = this.gateway?.onChange((sources) => {
			if (sources.protocol.supported) this.namedBefore = true;
			this.listed = sources.protocol.supported
				? routesOfSources(sources)
				: { owners: Object.create(null), accounts: Object.create(null) };
			if (this.requested) this.emitModels(this.listed);
		});
		this.pi.on("session_shutdown", () => {
			this.session.abort();
			this.unsubscribe?.();
			this.unsubscribe = undefined;
		});
	}

	/** Publish post-completion confirmed turn outcomes (never from mid-stream frames). */
	onTurnOutcome(event: TurnOutcomeEvent): void {
		if (!this.requested || this.session.signal.aborted) return;
		const { attempt } = event;
		if (attempt.providerId !== this.providerId || attempt.operation !== "ordinary") return;
		if (event.kind === "attributed") {
			this.namedBefore = true;
			const { receipt } = event;
			this.emitSafe(ENTRY_EVENT, {
				provider: this.providerId,
				model: attempt.modelId,
				entry: receipt.entry,
				account: receipt.account,
				billing_mode: receipt.billing_mode,
				api: receipt.api,
			});
			const subscription =
				attempt.auth?.kind === "oauth" ? true : attempt.auth?.kind === "apikey" ? false : undefined;
			const upstream = receipt.entry ? entryUpstream(receipt.entry, subscription) : undefined;
			this.emitSafe(ANSWERED_EVENT, {
				provider: this.providerId,
				model: attempt.modelId,
				upstreams: upstream ? [upstream] : [],
			});
			return;
		}
		if (this.namesAnswers()) {
			this.emitSafe(ANSWERED_EVENT, {
				provider: this.providerId,
				model: attempt.modelId,
				upstreams: [],
			});
		}
	}

	async refresh(): Promise<void> {
		if (this.session.signal.aborted) return;
		if (!this.connection()) {
			this.listed = { owners: Object.create(null), accounts: Object.create(null) };
			this.emitModels(this.listed);
			return;
		}
		if (this.running) return this.running;
		let task!: Promise<void>;
		task = (async () => {
			try {
				const listed = await this.readRoutes();
				if (this.session.signal.aborted) return;
				this.listed = listed;
				this.emitModels(listed);
			} catch {
				// Fail closed without throwing out of an event handler.
			} finally {
				if (this.running === task) this.running = undefined;
			}
		})();
		this.running = task;
		return task;
	}

	private emitModels(listed: ModelAccounts): void {
		const ids = new Set([...Object.keys(listed.owners), ...Object.keys(listed.accounts)]);
		const models: Record<string, ToldModel> = Object.create(null);
		for (const id of ids) models[id] = toldModel(id, listed);
		this.emitSafe(UPSTREAMS_EVENT, { provider: this.providerId, models });
	}

	private emitSafe(channel: string, payload: unknown): void {
		if (this.session.signal.aborted) return;
		try {
			this.pi.events?.emit(channel, payload);
		} catch {
			// Disposed pi context on session shutdown.
		}
	}
}

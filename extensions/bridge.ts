/**
 * Single versioned typed extension bridge (`provimux:bridge:v3`) over `pi.events` (zero `globalThis` state).
 *
 * Order-independent handshake filtered by `(canonicalAgentDir, instanceScope)` for `pi-cache-keeper` and
 * external router-model extensions. Holds `rebindPending` / `rebind_pending` until the first `session_start`
 * `--api-key` check settles, shares coalesced v2 readings shards, emits strictly post-completion turn outcomes,
 * and registers instance-scoped Keeper final-fetch gates via `WeakMap`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PROVIMUX_CODEX_API } from "./codex-stream.ts";
import { keeperMessagesUrlFor, PROVIDER_ID, resolveEndpoints } from "./config.ts";
import type { GatewayAccount, GatewayProtocolStatus, GatewayState } from "./gateway.ts";
import type { DeclaredLifetimes } from "./lifetimes.ts";
import { resolveBillingRegion } from "./model-formats.ts";
import type { PiProviderModel } from "./model-map.ts";
import type * as P3 from "./protocol3-transport.ts";
import * as R from "./readings/index.ts";
import { answeringAdds, normalizeSentServiceTier, settleConfirmedAttempt } from "./settle.ts";
import type { StartConnection } from "./start.ts";
import type { CacheLifetimes } from "./warm-guard.ts";

export const PROVIMUX_BRIDGE_CHANNEL = "provimux:bridge:v3" as const;
export const PROVIMUX_BRIDGE_VERSION = 3 as const;
export type { GatewayProtocolStatus };
export type KeeperFetchMode = P3.KeeperFetchMode;
export type TurnOperationKind = P3.TurnOperationKind;

export interface GatewayAccountView {
	readonly provider: string;
	readonly kind: "oauth" | "apikey" | "unknown";
	readonly priority: number;
	readonly host: string | null;
	readonly forecast: R.AccountForecast | null;
}

export interface ModelRouteView {
	readonly modelId: string;
	readonly ownedBy: string | null;
	readonly accounts: readonly GatewayAccountView[];
	readonly registeredApi: string;
}

export interface GatewayEndpointsView {
	readonly rootOrigin: string;
	readonly messagesBaseUrl: string;
	readonly responsesBaseUrl: string;
	readonly inferenceBaseUrl: string;
	readonly keeperMessagesUrl: string;
}

export interface GatewayCapabilities {
	readonly protocol: GatewayProtocolStatus;
	readonly rebindPending: boolean;
	readonly keeperPinSupported: boolean;
	readonly keeperOutcomesSupported: boolean;
	readonly sessionRouteSupported: boolean;
	readonly keeperMessagesUrl: string | null;
	readonly endpoints: GatewayEndpointsView | null;
	getAuthHeaders(): { readonly Authorization: string } | null;
}

export interface ConfirmedTurnBase {
	readonly version: 3;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly sessionId: string | undefined;
	readonly providerId: typeof PROVIDER_ID;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly operation: TurnOperationKind;
	readonly dispatchAt: R.Instant;
	readonly completedAt: R.Instant;
	readonly sentFacts: Readonly<Partial<R.RequestFacts>>;
	readonly usage: Readonly<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
}

export type ConfirmedTurnOutcomeEvent =
	| (ConfirmedTurnBase & {
			readonly kind: "attributed";
			readonly receipt: R.AnsweredAttempt;
			readonly settlement: {
				readonly billing: R.Billing;
				readonly reference: R.Reference | null;
				readonly writeUsd: number | null;
				readonly totalUsd: number | null;
				readonly priceUnknown: boolean;
			};
	  })
	| (ConfirmedTurnBase & {
			readonly kind: "unattributed_ordinary";
			readonly operation: "ordinary";
			readonly reason: P3.UnattributedReason;
	  });

export interface KeeperTurnBase {
	readonly version: 3;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly sessionId: string | undefined;
	readonly providerId: typeof PROVIDER_ID;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly operation: "keeper_paid";
	readonly dispatchAt: R.Instant;
	readonly completedAt: R.Instant;
	readonly sentFacts: Readonly<Partial<R.RequestFacts>>;
	readonly usage: Readonly<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;
	readonly stopReason?: string;
}

export type KeeperTurnOutcome =
	| (KeeperTurnBase & {
			readonly kind: "attributed";
			readonly receipt: R.AnsweredAttempt;
			readonly settlement: {
				readonly billing: R.Billing;
				readonly reference: R.Reference | null;
				readonly writeUsd: number | null;
				readonly totalUsd: number | null;
				readonly priceUnknown: boolean;
			};
	  })
	| (KeeperTurnBase & {
			readonly kind: "unattributed";
			readonly reason: P3.UnattributedReason;
	  });

export interface WarmGuardView {
	isAccountMarkedAgainst(account: string): boolean;
	getDeclaredLifetimes(modelId: string): DeclaredLifetimes | undefined;
	setKeeperActive(active: boolean): void;
}

export interface ProvimuxBridgeV3 {
	readonly version: 3;
	readonly providerId: typeof PROVIDER_ID;
	readonly agentDir: string;
	readonly instanceScope?: string;
	getReadingsCatalog(): R.ReadingsCatalog;
	ensureReadingsProviders(
		providers: readonly string[],
		options?: Readonly<R.EnsureProvidersOptions>,
	): Promise<R.ReadingsCatalog>;
	getCapabilities(): GatewayCapabilities;
	getModelRoute(modelId: string): ModelRouteView | undefined;
	getAllModelRoutes(): ReadonlyMap<string, ModelRouteView>;
	registerKeeperFetch(
		fetchFn: typeof fetch,
		mode: KeeperFetchMode,
		onOutcome?: (outcome: KeeperTurnOutcome) => void,
	): () => void;
	onStartupUpdate(listener: () => void): () => void;
	onConfirmedTurnOutcome(listener: (event: ConfirmedTurnOutcomeEvent) => void): () => void;
	readonly warmGuard: WarmGuardView;
}

export type ProvimuxBridgeMessage =
	| {
			readonly kind: "discover";
			readonly version: 3;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly reply: (bridge: ProvimuxBridgeV3) => void;
	  }
	| {
			readonly kind: "ready";
			readonly version: 3;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly bridge: ProvimuxBridgeV3;
	  };

export interface BridgeHostOptions {
	readonly pi: ExtensionAPI;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly gateway: GatewayState;
	readonly readingsClient: R.ReadingsClient;
	readonly lifetimes: CacheLifetimes;
	readonly hasStartRecord: () => boolean;
	readonly isSessionStartSettled: () => boolean;
	readonly getConnection: () => StartConnection | undefined;
	readonly getModelById: (modelId: string) => PiProviderModel | undefined;
	readonly onCatalogUpdated?: (catalog: R.ReadingsCatalog) => void;
}

const freezeAccount = (a: GatewayAccount): GatewayAccountView =>
	Object.freeze({ provider: a.provider, kind: a.kind, priority: a.priority, host: a.host, forecast: a.forecast });

function endpointsForConnection(connection: StartConnection | undefined): GatewayEndpointsView | null {
	if (!connection) return null;
	try {
		const ep = resolveEndpoints(connection.baseUrlInput);
		return Object.freeze({
			rootOrigin: ep.rootOrigin,
			messagesBaseUrl: ep.messagesBaseUrl,
			responsesBaseUrl: ep.responsesBaseUrl,
			inferenceBaseUrl: ep.inferenceBaseUrl,
			keeperMessagesUrl: keeperMessagesUrlFor(ep),
		});
	} catch {
		return null;
	}
}

function buildSentFacts(catalog: R.ReadingsCatalog, attempt: P3.ConfirmedAttempt): Readonly<Partial<R.RequestFacts>> {
	const rec = attempt.receipt;
	const inputTokens = Math.max(
		0,
		Math.trunc(attempt.usage.input + attempt.usage.cacheRead + attempt.usage.cacheWrite),
	);
	const tier = normalizeSentServiceTier(attempt.sentServiceTier);
	const reading = rec?.entry ? catalog.lookup(rec.entry) : undefined;
	const region = reading ? resolveBillingRegion(catalog, [reading], { sentBody: attempt.sentBody }) : undefined;
	const base: Record<string, unknown> = {
		at: attempt.dispatchAt,
		batch: false,
		input_tokens: inputTokens,
		...(rec && rec.api !== null ? { api: rec.api } : {}),
		...(rec && rec.billing_mode !== null ? { billing_mode: rec.billing_mode } : {}),
		...(tier !== undefined ? { service_tier: tier } : {}),
		...(region !== undefined ? { region } : {}),
	};
	const observed =
		reading && R.isObj(attempt.sentBody) ? R.observeCacheBody(reading, base, attempt.sentBody) : undefined;
	return Object.freeze({ ...base, ...observed } as Partial<R.RequestFacts>);
}

const DISPOSED_CAPS: GatewayCapabilities = Object.freeze({
	protocol: { supported: false, reason: "not_configured" } as const,
	rebindPending: false,
	keeperPinSupported: false,
	keeperOutcomesSupported: false,
	sessionRouteSupported: false,
	keeperMessagesUrl: null,
	endpoints: null,
	getAuthHeaders: () => null,
});

const safeCall = (fn: () => void): void => {
	try {
		fn();
	} catch {}
};

/** Instance-scoped host implementing `provimux:bridge:v3` for `pi-cache-keeper` and router-model extensions. */
export class ProvimuxBridgeHost {
	readonly bridge: ProvimuxBridgeV3;
	private readonly opts: BridgeHostOptions;
	private readonly agentDir: string;
	private readonly keeperFetches = new WeakMap<
		typeof fetch,
		{ readonly mode: KeeperFetchMode; readonly onOutcome?: (outcome: KeeperTurnOutcome) => void }
	>();
	private readonly startupListeners = new Set<() => void>();
	private readonly outcomeListeners = new Set<(event: ConfirmedTurnOutcomeEvent) => void>();
	private unsubEvents?: () => void;
	private unsubGateway?: () => void;
	private disposed = false;
	private namedBefore = false;

	constructor(opts: BridgeHostOptions) {
		this.opts = opts;
		this.agentDir = R.canonicalDir(opts.agentDir);
		const scopeProp = opts.instanceScope !== undefined ? { instanceScope: opts.instanceScope } : {};
		const warmGuard: WarmGuardView = Object.freeze({
			isAccountMarkedAgainst: (account: string) => !this.disposed && opts.lifetimes.isAgainst(account),
			getDeclaredLifetimes: (modelId: string) => {
				if (this.disposed) return undefined;
				const model = opts.getModelById(modelId);
				return model ? opts.lifetimes.declared(model) : undefined;
			},
			setKeeperActive: (active: boolean) => {
				if (!this.disposed) opts.lifetimes.setKeeperActive(Boolean(active));
			},
		});
		this.bridge = Object.freeze({
			version: PROVIMUX_BRIDGE_VERSION,
			providerId: PROVIDER_ID,
			agentDir: this.agentDir,
			...scopeProp,
			getReadingsCatalog: () => opts.readingsClient.getCatalog(),
			ensureReadingsProviders: async (
				providers: readonly string[],
				options?: Readonly<R.EnsureProvidersOptions>,
			) => {
				if (this.disposed) return opts.readingsClient.getCatalog();
				const before = opts.readingsClient.getCatalog();
				const catalog = await opts.readingsClient.ensureProviders(providers, {
					...(options?.force !== undefined ? { force: options.force } : {}),
					...(options?.signal !== undefined ? { signal: options.signal } : {}),
					...(options?.shouldCommit !== undefined ? { shouldCommit: options.shouldCommit } : {}),
				});
				const allow = !options?.signal?.aborted && (options?.shouldCommit?.() ?? true);
				if (!this.disposed && catalog !== before && allow) opts.onCatalogUpdated?.(catalog);
				return catalog;
			},
			getCapabilities: () => this.capabilities(),
			getModelRoute: (modelId: string) => this.modelRoute(modelId),
			getAllModelRoutes: () => this.allModelRoutes(),
			registerKeeperFetch: (
				fetchFn: typeof fetch,
				mode: KeeperFetchMode,
				onOutcome?: (outcome: KeeperTurnOutcome) => void,
			) => {
				if (this.disposed) return () => {};
				const entry = { mode, ...(typeof onOutcome === "function" ? { onOutcome } : {}) };
				this.keeperFetches.set(fetchFn, entry);
				return () => {
					if (this.keeperFetches.get(fetchFn) === entry) this.keeperFetches.delete(fetchFn);
				};
			},
			onStartupUpdate: (listener: () => void) => this.addListener(this.startupListeners, listener),
			onConfirmedTurnOutcome: (listener: (e: ConfirmedTurnOutcomeEvent) => void) =>
				this.addListener(this.outcomeListeners, listener),
			warmGuard,
		});
	}

	private addListener<T>(set: Set<T>, listener: T): () => void {
		if (this.disposed) return () => {};
		set.add(listener);
		return () => {
			set.delete(listener);
		};
	}

	getKeeperFetchMode = (fetchFn: typeof fetch): KeeperFetchMode | undefined =>
		this.disposed ? undefined : this.keeperFetches.get(fetchFn)?.mode;

	/** Return a single-shot per-attempt formatter delivering `attributed` or `unattributed` `keeper_paid` outcomes to the caller's callback. */
	getKeeperFetchOutcome = (fetchFn: typeof fetch): ((event: P3.KeeperAttemptOutcome) => void) | undefined => {
		if (this.disposed) return undefined;
		const cb = this.keeperFetches.get(fetchFn)?.onOutcome;
		if (!cb) return undefined;
		let delivered = false;
		return (event: P3.KeeperAttemptOutcome) => {
			if (delivered || this.disposed) return;
			const { attempt } = event;
			if (attempt.providerId !== PROVIDER_ID || attempt.operation !== "keeper_paid") return;
			delivered = true;
			const catalog = this.opts.readingsClient.getCatalog();
			const base: KeeperTurnBase = {
				version: PROVIMUX_BRIDGE_VERSION,
				agentDir: this.agentDir,
				...(this.opts.instanceScope !== undefined ? { instanceScope: this.opts.instanceScope } : {}),
				sessionId: attempt.sessionId,
				providerId: PROVIDER_ID,
				modelId: attempt.modelId,
				registeredApi: attempt.registeredApi,
				operation: "keeper_paid",
				dispatchAt: attempt.dispatchAt,
				completedAt: attempt.completedAt,
				sentFacts: buildSentFacts(catalog, attempt),
				usage: Object.freeze({ ...attempt.usage }),
				stopReason: attempt.stopReason,
			};
			let payload: KeeperTurnOutcome;
			if (event.kind === "attributed") {
				const settled = settleConfirmedAttempt(catalog, attempt, {
					adds: answeringAdds(this.opts.gateway.accountsFor(attempt.modelId), event.receipt.account),
				});
				payload = Object.freeze({
					...base,
					kind: "attributed",
					receipt: event.receipt,
					settlement: Object.freeze({
						billing: settled?.billing ?? null,
						reference: settled?.reference ?? null,
						writeUsd: settled?.writeUsd ?? null,
						totalUsd: settled && !settled.priceUnknown ? settled.totalUsd : null,
						priceUnknown: settled?.priceUnknown ?? true,
					}),
				});
			} else {
				payload = Object.freeze({
					...base,
					kind: "unattributed",
					reason: event.reason,
				});
			}
			safeCall(() => cb(payload));
		};
	};

	namesAnswers = (): boolean => this.namedBefore || this.opts.gateway.isProtocol3();

	/** Subscribe on `provimux:bridge:v3` and announce `ready` immediately (before cold HTTP completes). */
	register(): void {
		if (this.disposed) return;
		this.unsubEvents = this.opts.pi.events?.on(PROVIMUX_BRIDGE_CHANNEL, (raw: unknown) => {
			if (this.disposed || !R.isObj(raw) || raw.kind !== "discover" || raw.version !== PROVIMUX_BRIDGE_VERSION)
				return;
			if (!this.matchesScope(raw.agentDir, raw.instanceScope) || typeof raw.reply !== "function") return;
			safeCall(() => (raw.reply as (bridge: ProvimuxBridgeV3) => void)(this.bridge));
		});
		this.unsubGateway = this.opts.gateway.onChange((sources) => {
			if (sources.protocol.supported) this.namedBefore = true;
			this.notifyStartupUpdate();
		});
		const ready: ProvimuxBridgeMessage = {
			kind: "ready",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...(this.opts.instanceScope !== undefined ? { instanceScope: this.opts.instanceScope } : {}),
			bridge: this.bridge,
		};
		safeCall(() => this.opts.pi.events?.emit(PROVIMUX_BRIDGE_CHANNEL, ready));
	}

	notifyStartupUpdate(): void {
		if (this.disposed) return;
		for (const listener of [...this.startupListeners]) safeCall(listener);
	}

	/** Emit a strictly post-completion outcome (after all 5 completion gates pass). */
	onTurnOutcome(event: P3.TurnOutcomeEvent): void {
		if (this.disposed) return;
		const { attempt } = event;
		if (attempt.providerId !== PROVIDER_ID || attempt.operation === "keeper_paid") return;
		const catalog = this.opts.readingsClient.getCatalog();
		const base: ConfirmedTurnBase = {
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...(this.opts.instanceScope !== undefined ? { instanceScope: this.opts.instanceScope } : {}),
			sessionId: attempt.sessionId,
			providerId: PROVIDER_ID,
			modelId: attempt.modelId,
			registeredApi: attempt.registeredApi,
			operation: attempt.operation,
			dispatchAt: attempt.dispatchAt,
			completedAt: attempt.completedAt,
			sentFacts: buildSentFacts(catalog, attempt),
			usage: Object.freeze({ ...attempt.usage }),
		};
		let payload: ConfirmedTurnOutcomeEvent;
		if (event.kind === "attributed") {
			this.namedBefore = true;
			const settled = settleConfirmedAttempt(catalog, attempt, {
				adds: answeringAdds(this.opts.gateway.accountsFor(attempt.modelId), event.receipt.account),
			});
			payload = Object.freeze({
				...base,
				kind: "attributed",
				receipt: event.receipt,
				settlement: Object.freeze({
					billing: settled?.billing ?? null,
					reference: settled?.reference ?? null,
					writeUsd: settled?.writeUsd ?? null,
					totalUsd: settled && !settled.priceUnknown ? settled.totalUsd : null,
					priceUnknown: settled?.priceUnknown ?? true,
				}),
			});
		} else {
			if (attempt.operation !== "ordinary") return;
			payload = Object.freeze({
				...base,
				kind: "unattributed_ordinary",
				operation: "ordinary",
				reason: event.reason,
			});
		}
		for (const listener of [...this.outcomeListeners]) safeCall(() => listener(payload));
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubEvents?.();
		this.unsubGateway?.();
		this.unsubEvents = undefined;
		this.unsubGateway = undefined;
		this.startupListeners.clear();
		this.outcomeListeners.clear();
		this.opts.lifetimes.setKeeperActive(false);
	}

	private matchesScope(agentDir: unknown, instanceScope: unknown): boolean {
		if (typeof agentDir !== "string" || !agentDir.trim()) return false;
		if (instanceScope !== undefined && typeof instanceScope !== "string") return false;
		if ((instanceScope ?? undefined) !== (this.opts.instanceScope ?? undefined)) return false;
		return R.canonicalDir(agentDir) === this.agentDir;
	}

	private isRebindPending(): boolean {
		if (this.disposed) return false;
		const protocol = this.opts.gateway.protocol();
		if (!protocol.supported && protocol.reason === "rebind_pending") return true;
		return (
			!this.opts.isSessionStartSettled() && (!this.opts.hasStartRecord() || this.opts.getConnection() !== undefined)
		);
	}

	private capabilities(): GatewayCapabilities {
		if (this.disposed) return DISPOSED_CAPS;
		const endpoints = endpointsForConnection(this.opts.getConnection());
		const keeperMessagesUrl = endpoints?.keeperMessagesUrl ?? null;
		if (this.isRebindPending()) {
			return Object.freeze({
				protocol: { supported: false, reason: "rebind_pending" } as const,
				rebindPending: true,
				keeperPinSupported: false,
				keeperOutcomesSupported: false,
				sessionRouteSupported: false,
				keeperMessagesUrl,
				endpoints,
				getAuthHeaders: () => null,
			});
		}
		const protocol = this.opts.gateway.protocol();
		return Object.freeze({
			protocol,
			rebindPending: false,
			keeperPinSupported: protocol.supported && this.opts.gateway.keeperPinSupported(),
			keeperOutcomesSupported: true,
			sessionRouteSupported: protocol.supported,
			keeperMessagesUrl,
			endpoints,
			getAuthHeaders: () => {
				if (this.disposed || this.isRebindPending()) return null;
				const apiKey = this.opts.getConnection()?.apiKey;
				return apiKey ? Object.freeze({ Authorization: `Bearer ${apiKey}` }) : null;
			},
		});
	}

	private modelRoute(modelId: string): ModelRouteView | undefined {
		if (this.disposed || this.isRebindPending()) return undefined;
		const sources = this.opts.gateway.sources();
		if (!sources.protocol.supported) return undefined;
		const registered = this.opts.getModelById(modelId);
		if (!sources.owners.has(modelId) && !sources.accounts.has(modelId) && !registered) return undefined;
		return Object.freeze({
			modelId,
			ownedBy: sources.owners.get(modelId) ?? null,
			accounts: Object.freeze((sources.accounts.get(modelId) ?? []).map(freezeAccount)),
			registeredApi: registered?.api ?? PROVIMUX_CODEX_API,
		});
	}

	private allModelRoutes(): ReadonlyMap<string, ModelRouteView> {
		const map = new Map<string, ModelRouteView>();
		if (this.disposed || this.isRebindPending()) return map;
		const sources = this.opts.gateway.sources();
		if (!sources.protocol.supported) return map;
		for (const id of new Set([...sources.owners.keys(), ...sources.accounts.keys()])) {
			const view = this.modelRoute(id);
			if (view) map.set(id, view);
		}
		return map;
	}
}

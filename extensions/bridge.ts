/**
 * Host of the single versioned typed extension bridge (`provimux:bridge:v4`) over `pi.events` (zero `globalThis` state).
 *
 * Order-independent handshake filtered by `(canonicalAgentDir, instanceScope)` for `pi-cache-keeper` and
 * external router-model extensions. Holds `rebindPending` / `rebind_pending` until the first `session_start`
 * `--api-key` check settles, shares coalesced readings shards, emits strictly post-completion turn outcomes,
 * and registers instance-scoped Keeper final-fetch gates via `WeakMap`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	ConfirmedAttempt,
	InternalOperationKind,
	KeeperAttemptOutcome,
	TurnOutcomeEvent,
} from "./attempt-tracker.ts";
import {
	type ConfirmedTurnBase,
	type ConfirmedTurnOutcomeEvent,
	type GatewayAccountView,
	type GatewayCapabilities,
	type GatewayEndpointsView,
	type KeeperFetchMode,
	type KeeperTurnBase,
	type KeeperTurnOutcome,
	type ModelRouteView,
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ProvimuxBridgeMessage,
	type ProvimuxBridgeV4,
	type TurnSettlement,
	type WarmGuardView,
} from "./bridge-contract.ts";
import { PROVIMUX_CODEX_API } from "./codex-stream.ts";
import { keeperUrlFor, PROVIDER_ID, resolveEndpoints } from "./config.ts";
import { type GatewayState, type ListedAccount, NO_KEEPER_PIN_FORMATS } from "./gateway.ts";
import type { PiProviderModel } from "./model-map.ts";
import { resolveBillingRegion } from "./model-prices.ts";
import {
	type AnsweredAttempt,
	canonicalDir,
	type EnsureProvidersOptions,
	type Facts,
	isObj,
	observeCacheBody,
	type ReadingsCatalog,
	type ReadingsClient,
} from "./readings/index.ts";
import { answeringAdds, normalizeSentServiceTier, settleConfirmedAttempt } from "./settle.ts";
import type { StartConnection } from "./start.ts";
import type { CacheLifetimes } from "./warm-guard.ts";

export interface BridgeHostOptions {
	readonly pi: ExtensionAPI;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly gateway: GatewayState;
	readonly readingsClient: ReadingsClient;
	readonly lifetimes: CacheLifetimes;
	readonly hasStartRecord: () => boolean;
	readonly isSessionStartSettled: () => boolean;
	readonly getConnection: () => StartConnection | undefined;
	readonly getModelById: (modelId: string) => PiProviderModel | undefined;
	/** The Codex stream has loaded and sends a `guarded_responses` fetch over HTTP SSE with a plain JSON body. */
	readonly codexKeeperFetchSupported: () => boolean;
	readonly onCatalogUpdated?: (catalog: ReadingsCatalog) => void;
}

/** The fields both outcome records share, with the operation each one reports. */
type OutcomeBase<Operation extends InternalOperationKind> = Omit<ConfirmedTurnBase, "operation"> & {
	readonly operation: Operation;
};

const freezeAccount = (account: ListedAccount): GatewayAccountView =>
	Object.freeze({
		provider: account.provider,
		kind: account.kind,
		priority: account.priority,
		host: account.host,
		forecast: account.forecast,
		keeperPin: account.keeperPin,
	});

/** The Codex stream sends a `guarded_responses` fetch over HTTP SSE, once, with a plain JSON body (`codex-loader.ts`). */
const KEEPER_FETCH_SUPPORTED_APIS: readonly string[] = Object.freeze([PROVIMUX_CODEX_API]);
const NO_KEEPER_FETCH_APIS: readonly string[] = Object.freeze([]);

function endpointsForConnection(connection: StartConnection | undefined): GatewayEndpointsView | null {
	if (!connection) return null;
	try {
		const endpoints = resolveEndpoints(connection.baseUrlInput);
		return Object.freeze({
			rootOrigin: endpoints.rootOrigin,
			messagesBaseUrl: endpoints.messagesBaseUrl,
			responsesBaseUrl: endpoints.responsesBaseUrl,
			inferenceBaseUrl: endpoints.inferenceBaseUrl,
			keeperMessagesUrl: keeperUrlFor(endpoints, "messages"),
			keeperResponsesUrl: keeperUrlFor(endpoints, "responses"),
		});
	} catch {
		return null;
	}
}

function buildSentFacts(catalog: ReadingsCatalog, attempt: ConfirmedAttempt): Readonly<Partial<Facts>> {
	const receipt = attempt.receipt;
	const { input, cacheRead, cacheWrite } = attempt.usage;
	const inputTokens = Math.max(0, Math.trunc(input + cacheRead + cacheWrite));
	const serviceTier = normalizeSentServiceTier(attempt.sentServiceTier);
	const reading = receipt?.entry ? catalog.lookup(receipt.entry) : undefined;
	const region = reading ? resolveBillingRegion(catalog, [reading], { sentBody: attempt.sentBody }) : undefined;
	const facts: Record<string, unknown> = {
		at: attempt.dispatchAt,
		batch: false,
		input_tokens: inputTokens,
		...(receipt && receipt.api !== null ? { api: receipt.api } : {}),
		...(receipt && receipt.billing_mode !== null ? { billing_mode: receipt.billing_mode } : {}),
		...(serviceTier !== undefined ? { service_tier: serviceTier } : {}),
		...(region !== undefined ? { region } : {}),
	};
	const observed = reading && isObj(attempt.sentBody) ? observeCacheBody(reading, facts, attempt.sentBody) : undefined;
	return Object.freeze({ ...facts, ...observed } as Partial<Facts>);
}

const DISPOSED_CAPABILITIES: GatewayCapabilities = Object.freeze({
	protocol: { supported: false, reason: "not_configured" } as const,
	rebindPending: false,
	keeperPinFormats: NO_KEEPER_PIN_FORMATS,
	keeperOutcomesSupported: false,
	sessionRouteSupported: false,
	keeperMessagesUrl: null,
	keeperResponsesUrl: null,
	keeperFetchSupportedApis: NO_KEEPER_FETCH_APIS,
	endpoints: null,
	getAuthHeaders: () => null,
});

const safeCall = (fn: () => void): void => {
	try {
		fn();
	} catch {}
};

/** Instance-scoped host implementing `provimux:bridge:v4` for `pi-cache-keeper` and router-model extensions. */
export class ProvimuxBridgeHost {
	readonly bridge: ProvimuxBridgeV4;
	private readonly options: BridgeHostOptions;
	private readonly agentDir: string;
	/** `{ instanceScope }` when the host has one, otherwise empty: spread into every record the host sends. */
	private readonly scope: { readonly instanceScope?: string };
	private readonly keeperFetches = new WeakMap<
		typeof fetch,
		{ readonly mode: KeeperFetchMode; readonly onOutcome?: (outcome: KeeperTurnOutcome) => void }
	>();
	private readonly startupListeners = new Set<() => void>();
	private readonly outcomeListeners = new Set<(event: ConfirmedTurnOutcomeEvent) => void>();
	private unsubscribeEvents?: () => void;
	private unsubscribeGateway?: () => void;
	private disposed = false;
	private namedBefore = false;

	constructor(options: BridgeHostOptions) {
		this.options = options;
		this.agentDir = canonicalDir(options.agentDir);
		this.scope = options.instanceScope !== undefined ? { instanceScope: options.instanceScope } : {};
		const warmGuard: WarmGuardView = Object.freeze({
			isAccountMarkedAgainst: (account: string) => !this.disposed && options.lifetimes.isAgainst(account),
			getDeclaredLifetimes: (modelId: string) => {
				if (this.disposed) return undefined;
				const model = options.getModelById(modelId);
				return model ? options.lifetimes.declared(model) : undefined;
			},
			setKeeperActive: (active: boolean) => {
				if (!this.disposed) options.lifetimes.setKeeperActive(Boolean(active));
			},
		});
		this.bridge = Object.freeze({
			version: PROVIMUX_BRIDGE_VERSION,
			providerId: PROVIDER_ID,
			agentDir: this.agentDir,
			...this.scope,
			getReadingsCatalog: () => options.readingsClient.getCatalog(),
			ensureReadingsProviders: async (
				providers: readonly string[],
				requestOptions?: Readonly<EnsureProvidersOptions>,
			) => {
				if (this.disposed) return options.readingsClient.getCatalog();
				const before = options.readingsClient.getCatalog();
				const catalog = await options.readingsClient.ensureProviders(providers, {
					...(requestOptions?.force !== undefined ? { force: requestOptions.force } : {}),
					...(requestOptions?.signal !== undefined ? { signal: requestOptions.signal } : {}),
					...(requestOptions?.shouldCommit !== undefined ? { shouldCommit: requestOptions.shouldCommit } : {}),
				});
				const mayCommit = !requestOptions?.signal?.aborted && (requestOptions?.shouldCommit?.() ?? true);
				if (!this.disposed && catalog !== before && mayCommit) options.onCatalogUpdated?.(catalog);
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
			onConfirmedTurnOutcome: (listener: (event: ConfirmedTurnOutcomeEvent) => void) =>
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
	getKeeperFetchOutcome = (fetchFn: typeof fetch): ((event: KeeperAttemptOutcome) => void) | undefined => {
		if (this.disposed) return undefined;
		const onOutcome = this.keeperFetches.get(fetchFn)?.onOutcome;
		if (!onOutcome) return undefined;
		let delivered = false;
		return (event: KeeperAttemptOutcome) => {
			if (delivered || this.disposed) return;
			const { attempt } = event;
			if (attempt.providerId !== PROVIDER_ID || attempt.operation !== "keeper_paid") return;
			delivered = true;
			const catalog = this.options.readingsClient.getCatalog();
			const base: KeeperTurnBase = {
				...this.outcomeBase(catalog, attempt, "keeper_paid"),
				stopReason: attempt.stopReason,
			};
			let payload: KeeperTurnOutcome;
			if (event.kind === "attributed") {
				const settlement = this.settlement(catalog, attempt, event.receipt);
				payload = Object.freeze({ ...base, kind: "attributed", receipt: event.receipt, settlement });
			} else {
				payload = Object.freeze({ ...base, kind: "unattributed", reason: event.reason });
			}
			safeCall(() => onOutcome(payload));
		};
	};

	namesAnswers = (): boolean => this.namedBefore || this.options.gateway.isProtocol3();

	/** Subscribe on `provimux:bridge:v4` and announce `ready` immediately (before cold HTTP completes). */
	register(): void {
		if (this.disposed) return;
		this.unsubscribeEvents = this.options.pi.events?.on(PROVIMUX_BRIDGE_CHANNEL, (raw: unknown) => {
			if (this.disposed || !isObj(raw) || raw.kind !== "discover" || raw.version !== PROVIMUX_BRIDGE_VERSION) return;
			if (!this.matchesScope(raw.agentDir, raw.instanceScope) || typeof raw.reply !== "function") return;
			safeCall(() => (raw.reply as (bridge: ProvimuxBridgeV4) => void)(this.bridge));
		});
		this.unsubscribeGateway = this.options.gateway.onChange((sources) => {
			if (sources.protocol.supported) this.namedBefore = true;
			this.notifyStartupUpdate();
		});
		const ready: ProvimuxBridgeMessage = {
			kind: "ready",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...this.scope,
			bridge: this.bridge,
		};
		safeCall(() => this.options.pi.events?.emit(PROVIMUX_BRIDGE_CHANNEL, ready));
	}

	notifyStartupUpdate(): void {
		if (this.disposed) return;
		for (const listener of [...this.startupListeners]) safeCall(listener);
	}

	/** Emit a strictly post-completion outcome (after all 5 completion gates pass). */
	onTurnOutcome(event: TurnOutcomeEvent): void {
		if (this.disposed) return;
		const { attempt } = event;
		if (attempt.providerId !== PROVIDER_ID || attempt.operation === "keeper_paid") return;
		const catalog = this.options.readingsClient.getCatalog();
		const base: ConfirmedTurnBase = this.outcomeBase(catalog, attempt, attempt.operation);
		let payload: ConfirmedTurnOutcomeEvent;
		if (event.kind === "attributed") {
			this.namedBefore = true;
			const settlement = this.settlement(catalog, attempt, event.receipt);
			payload = Object.freeze({ ...base, kind: "attributed", receipt: event.receipt, settlement });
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
		this.unsubscribeEvents?.();
		this.unsubscribeGateway?.();
		this.unsubscribeEvents = undefined;
		this.unsubscribeGateway = undefined;
		this.startupListeners.clear();
		this.outcomeListeners.clear();
		this.options.lifetimes.setKeeperActive(false);
	}

	/** The record every outcome starts from: which turn of which instance, when it ran, what it sent and used. */
	private outcomeBase<Operation extends InternalOperationKind>(
		catalog: ReadingsCatalog,
		attempt: ConfirmedAttempt,
		operation: Operation,
	): OutcomeBase<Operation> {
		return {
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir: this.agentDir,
			...this.scope,
			sessionId: attempt.sessionId,
			providerId: PROVIDER_ID,
			modelId: attempt.modelId,
			registeredApi: attempt.registeredApi,
			operation,
			dispatchAt: attempt.dispatchAt,
			completedAt: attempt.completedAt,
			sentFacts: buildSentFacts(catalog, attempt),
			usage: Object.freeze({ ...attempt.usage }),
		};
	}

	/** The price of an answer its receipt names, settled against the accounts that could have answered. */
	private settlement(catalog: ReadingsCatalog, attempt: ConfirmedAttempt, receipt: AnsweredAttempt): TurnSettlement {
		const accounts = this.options.gateway.accountsFor(attempt.modelId);
		const settled = settleConfirmedAttempt(catalog, attempt, { adds: answeringAdds(accounts, receipt.account) });
		return Object.freeze({
			billing: settled?.billing ?? null,
			reference: settled?.reference ?? null,
			writeUsd: settled?.writeUsd ?? null,
			totalUsd: settled && !settled.priceUnknown ? settled.totalUsd : null,
			priceUnknown: settled?.priceUnknown ?? true,
		});
	}

	private matchesScope(agentDir: unknown, instanceScope: unknown): boolean {
		if (typeof agentDir !== "string" || !agentDir.trim()) return false;
		if (instanceScope !== undefined && typeof instanceScope !== "string") return false;
		if ((instanceScope ?? undefined) !== (this.options.instanceScope ?? undefined)) return false;
		return canonicalDir(agentDir) === this.agentDir;
	}

	private isRebindPending(): boolean {
		if (this.disposed) return false;
		const protocol = this.options.gateway.protocol();
		if (!protocol.supported && protocol.reason === "rebind_pending") return true;
		if (this.options.isSessionStartSettled()) return false;
		return !this.options.hasStartRecord() || this.options.getConnection() !== undefined;
	}

	private capabilities(): GatewayCapabilities {
		if (this.disposed) return DISPOSED_CAPABILITIES;
		const endpoints = endpointsForConnection(this.options.getConnection());
		const keeperUrls = {
			keeperMessagesUrl: endpoints?.keeperMessagesUrl ?? null,
			keeperResponsesUrl: endpoints?.keeperResponsesUrl ?? null,
		};
		if (this.isRebindPending()) {
			return Object.freeze({
				protocol: { supported: false, reason: "rebind_pending" } as const,
				rebindPending: true,
				keeperPinFormats: NO_KEEPER_PIN_FORMATS,
				keeperOutcomesSupported: false,
				sessionRouteSupported: false,
				...keeperUrls,
				keeperFetchSupportedApis: NO_KEEPER_FETCH_APIS,
				endpoints,
				getAuthHeaders: () => null,
			});
		}
		const protocol = this.options.gateway.protocol();
		return Object.freeze({
			protocol,
			rebindPending: false,
			keeperPinFormats: protocol.supported ? this.options.gateway.keeperPinFormats() : NO_KEEPER_PIN_FORMATS,
			keeperOutcomesSupported: true,
			sessionRouteSupported: protocol.supported,
			...keeperUrls,
			keeperFetchSupportedApis:
				protocol.supported && this.options.codexKeeperFetchSupported()
					? KEEPER_FETCH_SUPPORTED_APIS
					: NO_KEEPER_FETCH_APIS,
			endpoints,
			getAuthHeaders: () => {
				if (this.disposed || this.isRebindPending()) return null;
				const apiKey = this.options.getConnection()?.apiKey;
				return apiKey ? Object.freeze({ Authorization: `Bearer ${apiKey}` }) : null;
			},
		});
	}

	private modelRoute(modelId: string): ModelRouteView | undefined {
		if (this.disposed || this.isRebindPending()) return undefined;
		const sources = this.options.gateway.sources();
		if (!sources.protocol.supported) return undefined;
		const registered = this.options.getModelById(modelId);
		if (!sources.owners.has(modelId) && !sources.accounts.has(modelId) && !registered) return undefined;
		return Object.freeze({
			modelId,
			ownedBy: sources.owners.get(modelId) ?? null,
			accounts: Object.freeze((sources.accounts.get(modelId) ?? []).map(freezeAccount)),
			registeredApi: registered?.api ?? PROVIMUX_CODEX_API,
		});
	}

	private allModelRoutes(): ReadonlyMap<string, ModelRouteView> {
		const routes = new Map<string, ModelRouteView>();
		if (this.disposed || this.isRebindPending()) return routes;
		const sources = this.options.gateway.sources();
		if (!sources.protocol.supported) return routes;
		for (const modelId of new Set([...sources.owners.keys(), ...sources.accounts.keys()])) {
			const route = this.modelRoute(modelId);
			if (route) routes.set(modelId, route);
		}
		return routes;
	}
}

/**
 * The `provimux:bridge:v4` contract: the channel, its version, and the types `pi-cache-keeper` and router-model
 * extensions see on the bridge a `ProvimuxBridgeHost` announces over `pi.events`.
 */
import type { TurnOperationKind, UnattributedReason, UsageCounts } from "./attempt-tracker.ts";
import type { PROVIDER_ID } from "./config.ts";
import type { GatewayProtocolStatus, KeeperPinFormat } from "./gateway.ts";
import type { DeclaredLifetimes } from "./lifetimes.ts";
import type { KeeperFetchMode } from "./protocol3-transport.ts";
import type {
	AccountForecast,
	AnsweredAttempt,
	Billing,
	EnsureProvidersOptions,
	Facts,
	Instant,
	ReadingsCatalog,
	Reference,
} from "./readings/index.ts";

export type { GatewayProtocolStatus, KeeperFetchMode, KeeperPinFormat, TurnOperationKind };

export const PROVIMUX_BRIDGE_CHANNEL = "provimux:bridge:v4" as const;
export const PROVIMUX_BRIDGE_VERSION = 4 as const;

export interface GatewayAccountView {
	readonly provider: string;
	readonly kind: "oauth" | "apikey" | "unknown";
	readonly priority: number;
	readonly host: string | null;
	readonly forecast: AccountForecast | null;
	/** The formats the gateway pins on this account (its row's `keeper_pin`); `[]` when the row names none. */
	readonly keeperPin: readonly KeeperPinFormat[];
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
	readonly keeperResponsesUrl: string;
}

export interface GatewayCapabilities {
	readonly protocol: GatewayProtocolStatus;
	readonly rebindPending: boolean;
	/**
	 * Every format the gateway pins (its model list's `keeper_pin`); empty when it pins none, without protocol 3, while
	 * rebinding, and once disposed.
	 */
	readonly keeperPinFormats: readonly KeeperPinFormat[];
	readonly keeperOutcomesSupported: boolean;
	readonly sessionRouteSupported: boolean;
	/** The guarded endpoint of each format, known whenever the gateway address is; whether it pins is `keeperPinFormats`. */
	readonly keeperMessagesUrl: string | null;
	readonly keeperResponsesUrl: string | null;
	/**
	 * The registered APIs whose sends go through a fetch Keeper registers as `guarded_responses`, once, over HTTP with
	 * a plain UTF-8 JSON body; empty without protocol 3, while rebinding, once disposed, and when the Codex stream could
	 * not be made to send uncompressed.
	 */
	readonly keeperFetchSupportedApis: readonly string[];
	readonly endpoints: GatewayEndpointsView | null;
	getAuthHeaders(): { readonly Authorization: string } | null;
}

/** The settled price of an attributed turn; `totalUsd` stays null while the price is unknown. */
export interface TurnSettlement {
	readonly billing: Billing;
	readonly reference: Reference | null;
	readonly writeUsd: number | null;
	readonly totalUsd: number | null;
	readonly priceUnknown: boolean;
}

export interface ConfirmedTurnBase {
	readonly version: typeof PROVIMUX_BRIDGE_VERSION;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly sessionId: string | undefined;
	readonly providerId: typeof PROVIDER_ID;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly operation: TurnOperationKind;
	readonly dispatchAt: Instant;
	readonly completedAt: Instant;
	readonly sentFacts: Readonly<Partial<Facts>>;
	readonly usage: Readonly<UsageCounts>;
}

export type ConfirmedTurnOutcomeEvent =
	| (ConfirmedTurnBase & {
			readonly kind: "attributed";
			readonly receipt: AnsweredAttempt;
			readonly settlement: TurnSettlement;
	  })
	| (ConfirmedTurnBase & {
			readonly kind: "unattributed_ordinary";
			readonly operation: "ordinary";
			readonly reason: UnattributedReason;
	  });

export interface KeeperTurnBase {
	readonly version: typeof PROVIMUX_BRIDGE_VERSION;
	readonly agentDir: string;
	readonly instanceScope?: string;
	readonly sessionId: string | undefined;
	readonly providerId: typeof PROVIDER_ID;
	readonly modelId: string;
	readonly registeredApi: string;
	readonly operation: "keeper_paid";
	readonly dispatchAt: Instant;
	readonly completedAt: Instant;
	readonly sentFacts: Readonly<Partial<Facts>>;
	readonly usage: Readonly<UsageCounts>;
	readonly stopReason?: string;
}

export type KeeperTurnOutcome =
	| (KeeperTurnBase & {
			readonly kind: "attributed";
			readonly receipt: AnsweredAttempt;
			readonly settlement: TurnSettlement;
	  })
	| (KeeperTurnBase & {
			readonly kind: "unattributed";
			readonly reason: UnattributedReason;
	  });

export interface WarmGuardView {
	isAccountMarkedAgainst(account: string): boolean;
	getDeclaredLifetimes(modelId: string): DeclaredLifetimes | undefined;
	setKeeperActive(active: boolean): void;
}

export interface ProvimuxBridgeV4 {
	readonly version: typeof PROVIMUX_BRIDGE_VERSION;
	readonly providerId: typeof PROVIDER_ID;
	readonly agentDir: string;
	readonly instanceScope?: string;
	getReadingsCatalog(): ReadingsCatalog;
	ensureReadingsProviders(
		providers: readonly string[],
		options?: Readonly<EnsureProvidersOptions>,
	): Promise<ReadingsCatalog>;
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
			readonly version: typeof PROVIMUX_BRIDGE_VERSION;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly reply: (bridge: ProvimuxBridgeV4) => void;
	  }
	| {
			readonly kind: "ready";
			readonly version: typeof PROVIMUX_BRIDGE_VERSION;
			readonly agentDir: string;
			readonly instanceScope?: string;
			readonly bridge: ProvimuxBridgeV4;
	  };

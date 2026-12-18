/**
 * Provimux gateway protocol 3 discovery (`X-Provimux-Protocol: 3`), live account-marker validation,
 * and route label helpers.
 */
import type { AccountForecast, AnsweredAttempt, Ref } from "./readings/types.ts";
import { isObj, parseAccountForecast, parseAnsweredAttempt, splitRef } from "./readings/validate.ts";

export const PROVIMUX_PROTOCOL_HEADER = "X-Provimux-Protocol" as const;
export const PROVIMUX_PROTOCOL_VERSION = 3 as const;

/** Strict live installation account marker format emitted by Provimux (`[as].<20 base32>`). */
export const LIVE_ACCOUNT_MARKER_RE = /^[as]\.[a-z2-7]{20}$/;

export type GatewayProtocolStatus =
	| { readonly supported: true; readonly version: 3 }
	| {
			readonly supported: false;
			readonly reason:
				| "http_406"
				| "not_protocol_3"
				| "offline_no_protocol_3"
				| "offline_key_changed"
				| "rebind_pending"
				| "unreachable"
				| "not_configured";
	  };

export type GatewayAccountKind = "oauth" | "apikey" | "unknown";

/** A request format a Provimux keeper pin can guard: Claude Messages or OpenAI Responses. */
export type KeeperPinFormat = "messages" | "responses";

const KEEPER_PIN_FORMATS: readonly KeeperPinFormat[] = ["messages", "responses"];
const LEGACY_KEEPER_PIN_FORMATS: readonly KeeperPinFormat[] = Object.freeze(["messages"]);
export const NO_KEEPER_PIN_FORMATS: readonly KeeperPinFormat[] = Object.freeze([]);

export interface GatewayAccount {
	readonly provider: string;
	readonly kind: GatewayAccountKind;
	readonly priority: number;
	readonly host: string | null;
	/** Closed AccountForecast DTO (live marker validated), or null when disclosure is withheld. */
	readonly forecast: AccountForecast | null;
}

export interface GatewaySources {
	readonly protocol: GatewayProtocolStatus;
	readonly owners: Map<string, string>;
	readonly accounts: Map<string, readonly GatewayAccount[]>;
	readonly read: boolean;
	/** The formats the gateway pins for the effective caller key; empty unless protocol 3 succeeded for that key. */
	readonly keeperPinFormats: readonly KeeperPinFormat[];
	/** `"lifetime"` where a protocol-3 list says so (`keeper_record`); absent everywhere else. */
	readonly keeperRecord?: "lifetime";
	readonly status?: number;
}

export type SourcesReader = (
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
) => Promise<GatewaySources>;

/** Own-property lookup that ignores Object.prototype keys like `constructor` or `__proto__`. */
export function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function isLiveAccountMarker(value: unknown): value is string {
	return typeof value === "string" && LIVE_ACCOUNT_MARKER_RE.test(value);
}

/** Validate a live AccountForecast DTO and enforce the live installation-marker format. */
export function parseLiveAccountForecast(value: unknown, expectedModel?: string): AccountForecast | null {
	try {
		const forecast = parseAccountForecast(value);
		if (!isLiveAccountMarker(forecast.account)) return null;
		if (expectedModel !== undefined && forecast.model !== expectedModel) return null;
		return forecast;
	} catch {
		return null;
	}
}

/** Validate a live AnsweredAttempt DTO and enforce the live installation-marker format. */
export function parseLiveAnsweredAttempt(value: unknown): AnsweredAttempt | null {
	try {
		const attempt = parseAnsweredAttempt(value);
		return isLiveAccountMarker(attempt.account) ? attempt : null;
	} catch {
		return null;
	}
}

/**
 * The formats a protocol-3 model list pins, from its top-level `keeper_pin`. A list without the field comes from a
 * gateway that pins Claude Messages only. A field other than an array of strings pins nothing; names this version
 * does not know are ignored.
 */
export function parseKeeperPinFormats(list: Readonly<Record<string, unknown>>): readonly KeeperPinFormat[] {
	if (!Object.hasOwn(list, "keeper_pin")) return LEGACY_KEEPER_PIN_FORMATS;
	const value = list.keeper_pin;
	if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) return NO_KEEPER_PIN_FORMATS;
	return Object.freeze(KEEPER_PIN_FORMATS.filter((format) => value.includes(format)));
}

/**
 * The top-level `keeper_record` of a protocol-3 model list: `"lifetime"` when the gateway keeps its record of a
 * conversation for the cache lifetime the conversation's requests state, where that is longer than its affinity TTL.
 * Anything else, or no field (a gateway that predates it), says nothing.
 */
export function parseKeeperRecord(list: Readonly<Record<string, unknown>>): "lifetime" | undefined {
	return list.keeper_record === "lifetime" ? "lifetime" : undefined;
}

function parseAccountKind(value: unknown): GatewayAccountKind | null {
	return value === "oauth" || value === "apikey" || value === "unknown" ? value : null;
}

/**
 * Strictly parse protocol-3 `accounts[]` rows, preserving `forecast: null` candidate rows so
 * undisclosed routes never make an ambiguous model look unambiguous.
 */
export function parseGatewayAccounts(value: unknown, expectedModel?: string): GatewayAccount[] {
	if (!Array.isArray(value)) return [];
	const accounts: GatewayAccount[] = [];
	for (const raw of value) {
		if (!isObj(raw)) {
			// Preserve an unknown candidate row rather than dropping a malformed route silently.
			accounts.push({ provider: "unknown", kind: "unknown", priority: 0, host: null, forecast: null });
			continue;
		}
		const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : "unknown";
		const kind = parseAccountKind(raw.kind) ?? "unknown";
		const priority = typeof raw.priority === "number" && Number.isSafeInteger(raw.priority) ? raw.priority : 0;
		const host = typeof raw.host === "string" && raw.host.trim() ? raw.host.trim().toLowerCase() : null;
		const forecast = raw.forecast === null ? null : parseLiveAccountForecast(raw.forecast, expectedModel);
		accounts.push({ provider, kind, priority, host, forecast });
	}
	return accounts;
}

export function emptyGatewaySources(
	reason: Extract<GatewayProtocolStatus, { supported: false }>["reason"],
	options?: { owners?: Map<string, string>; read?: boolean; status?: number },
): GatewaySources {
	return {
		protocol: { supported: false, reason },
		owners: options?.owners ? new Map(options.owners) : new Map(),
		accounts: new Map(),
		read: options?.read ?? false,
		keeperPinFormats: NO_KEEPER_PIN_FORMATS,
		...(options?.status !== undefined ? { status: options.status } : {}),
	};
}

export function rebindPendingSources(owners?: Map<string, string>): GatewaySources {
	return emptyGatewaySources("rebind_pending", { owners, read: false });
}

function extractOwners(rows: readonly unknown[]): Map<string, string> {
	const owners = new Map<string, string>();
	for (const item of rows) {
		if (!isObj(item) || typeof item.id !== "string") continue;
		const id = item.id.trim();
		if (!id) continue;
		const ownedBy = typeof item.owned_by === "string" ? item.owned_by.trim().toLowerCase() : "";
		if (ownedBy) owners.set(id, ownedBy);
	}
	return owners;
}

function makeSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Negotiate protocol 3 via `GET /v1/models` with `X-Provimux-Protocol: 3`.
 * - HTTP 200 with `object === "list"`, `gateway_protocol === 3`, `data[]`: full protocol-3 accounts & forecasts.
 * - HTTP 406: Home mode / unsupported revision; falls back once to unnegotiated `GET /v1/models` for `owned_by` only.
 * - HTTP 200 without `gateway_protocol === 3`: plain CLIProxyAPI or older gateway; `owned_by` only, discards accounts.
 * - Network / non-200 errors: fail closed with `reason: "unreachable"`.
 */
export async function fetchGatewaySources(
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs = 60_000,
	signal?: AbortSignal,
	fetchFn: typeof fetch = fetch,
): Promise<GatewaySources> {
	try {
		const response = await fetchFn(plainModelsUrl, {
			headers: {
				Authorization: `Bearer ${apiKey}`,
				Accept: "application/json",
				[PROVIMUX_PROTOCOL_HEADER]: String(PROVIMUX_PROTOCOL_VERSION),
			},
			signal: makeSignal(timeoutMs, signal),
		});

		if (response.status === 406) {
			await response.body?.cancel().catch(() => {});
			const unneg = await fetchFn(plainModelsUrl, {
				headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
				signal: makeSignal(timeoutMs, signal),
			}).catch(() => undefined);
			if (!unneg?.ok) return emptyGatewaySources("http_406", { read: false, status: 406 });
			const body: unknown = await unneg.json().catch(() => undefined);
			const rows = isObj(body) && Array.isArray(body.data) ? body.data : null;
			return emptyGatewaySources("http_406", {
				owners: rows ? extractOwners(rows) : new Map(),
				read: rows !== null,
				status: 406,
			});
		}

		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			return emptyGatewaySources("unreachable", { read: false, status: response.status });
		}

		const body: unknown = await response.json().catch(() => undefined);
		if (!isObj(body) || !Array.isArray(body.data)) {
			return emptyGatewaySources("not_protocol_3", { read: false, status: response.status });
		}

		const owners = extractOwners(body.data);
		if (body.object !== "list" || body.gateway_protocol !== PROVIMUX_PROTOCOL_VERSION) {
			return emptyGatewaySources("not_protocol_3", { owners, read: true, status: response.status });
		}

		const accounts = new Map<string, readonly GatewayAccount[]>();
		for (const item of body.data) {
			if (!isObj(item) || typeof item.id !== "string") continue;
			const id = item.id.trim();
			if (!id) continue;
			const parsed = parseGatewayAccounts(item.accounts, id);
			if (parsed.length > 0) accounts.set(id, parsed);
		}
		const keeperRecord = parseKeeperRecord(body);
		return {
			protocol: { supported: true, version: 3 },
			owners,
			accounts,
			read: true,
			keeperPinFormats: parseKeeperPinFormats(body),
			...(keeperRecord ? { keeperRecord } : {}),
			status: response.status,
		};
	} catch {
		return emptyGatewaySources("unreachable", { read: false });
	}
}

export const priorityOf = (account: Pick<GatewayAccount, "priority">): number => account.priority ?? 0;

/** Highest-priority accounts that the gateway tries first. */
export function likelyAccounts<T extends Pick<GatewayAccount, "priority">>(accounts: readonly T[]): T[] {
	if (accounts.length === 0) return [];
	const top = Math.max(...accounts.map(priorityOf));
	return accounts.filter((account) => priorityOf(account) === top);
}

/** Refs named by one gateway account (answered newest-first, else expected). */
export function accountEntries(account: Pick<GatewayAccount, "forecast">): readonly Ref[] {
	const fc = account.forecast;
	if (!fc) return [];
	if (fc.answered.length > 0) return fc.answered;
	return fc.expected !== null ? [fc.expected] : [];
}

/** Deduplicated refs named by a model's account rows. */
export function namedEntriesOf(accounts: readonly Pick<GatewayAccount, "forecast">[]): Ref[] {
	return [...new Set(accounts.flatMap((account) => accountEntries(account)))];
}

/** Unique provider IDs extracted from a collection of `provider/model` refs (first-slash split). */
export function providersOfRefs(refs: Iterable<string>): string[] {
	const out = new Set<string>();
	for (const ref of refs) {
		const parsed = splitRef(ref);
		if (parsed) out.add(parsed.provider);
	}
	return [...out].sort();
}

const SERVICES: Record<string, string> = {
	claude: "Anthropic",
	codex: "OpenAI",
	gemini: "Google",
	"google-ultra": "Google AI Ultra",
	vertex: "Vertex",
	aistudio: "AI Studio",
	antigravity: "Antigravity",
	meta: "Meta",
	devin: "Devin",
	xai: "xAI",
	kimi: "Kimi",
};

const HOST_SERVICES: Record<string, string> = {
	"openrouter.ai": "OpenRouter",
	"api.openai.com": "OpenAI",
	"api.anthropic.com": "Anthropic",
	"generativelanguage.googleapis.com": "Google",
};

const KINDS: Record<string, string> = { oauth: "sub", apikey: "api" };
const COMPATIBLE_PREFIX = "openai-compatible-";

function serviceOf(account: Pick<GatewayAccount, "provider" | "kind" | "host">): string {
	if (account.kind === "apikey" && account.host) return own(HOST_SERVICES, account.host) ?? account.host;
	const provider = account.provider.trim();
	const known = own(SERVICES, provider.toLowerCase());
	if (known) return known;
	return provider.toLowerCase().startsWith(COMPATIBLE_PREFIX) ? provider.slice(COMPATIBLE_PREFIX.length) : provider;
}

interface SourceDesc {
	service: string;
	kind: string;
}

function sourcesOf(accounts: readonly Pick<GatewayAccount, "provider" | "kind" | "host">[]): SourceDesc[] {
	const seen = new Set<string>();
	const sources: SourceDesc[] = [];
	for (const account of accounts) {
		const source = { service: serviceOf(account), kind: own(KINDS, account.kind) ?? account.kind };
		const key = JSON.stringify([source.service, source.kind]);
		if (seen.has(key)) continue;
		seen.add(key);
		sources.push(source);
	}
	return sources;
}

/** Human-readable credential label: `"Anthropic sub"`, `"Devin sub"`, `"OpenRouter api"`. */
export function answerLabel(credential: { provider: string; kind: string; host?: string }): string {
	const kind = credential.kind.trim().toLowerCase() as GatewayAccountKind;
	const host = credential.host?.trim().toLowerCase() || null;
	const [source] = sourcesOf([{ provider: credential.provider, kind, host }]);
	return `${source!.service} ${source!.kind}`;
}

/** Route summary label for model display names: `"Anthropic sub, fallback api"`. */
export function sourceLabel(
	accounts: readonly Pick<GatewayAccount, "provider" | "kind" | "priority" | "host">[],
): string | undefined {
	if (accounts.length === 0) return undefined;
	const likely = likelyAccounts(accounts);
	const first = sourcesOf(likely);
	const taken = new Set(first.map((source) => JSON.stringify([source.service, source.kind])));
	const fallbacks = sourcesOf(
		accounts.filter((account) => !likely.includes(account)).sort((a, b) => priorityOf(b) - priorityOf(a)),
	).filter((source) => !taken.has(JSON.stringify([source.service, source.kind])));

	let named: string | undefined;
	const say = (source: SourceDesc): string => {
		const text = source.service === named ? source.kind : `${source.service} ${source.kind}`;
		named = source.service;
		return text;
	};
	const label = first.map(say).join(" or ");
	return fallbacks.length > 0 ? `${label}, fallback ${fallbacks.map(say).join(", ")}` : label;
}

/** Detect `--api-key` CLI override before `--` so startup forecasts can stay `rebind_pending` until `session_start`. */
export function hasCliApiKeyFlag(argv: readonly string[] = process.argv.slice(2)): boolean {
	for (const arg of argv) {
		if (arg === "--") break;
		if (arg === "--api-key" || arg.startsWith("--api-key=")) return true;
	}
	return false;
}

/** Immutable snapshot holder for the active process/instance gateway discovery state. */
export class GatewayState {
	private current: GatewaySources;
	private readonly listeners = new Set<(sources: GatewaySources) => void>();

	constructor(initial: GatewaySources = emptyGatewaySources("not_configured")) {
		this.current = initial;
	}

	sources(): GatewaySources {
		return this.current;
	}

	protocol(): GatewayProtocolStatus {
		return this.current.protocol;
	}

	isProtocol3(): boolean {
		return this.current.protocol.supported && this.current.protocol.version === 3;
	}

	keeperPinFormats(): readonly KeeperPinFormat[] {
		return this.current.keeperPinFormats;
	}

	keeperRecord(): "lifetime" | undefined {
		return this.current.keeperRecord;
	}

	accountsFor(modelId: string): readonly GatewayAccount[] | undefined {
		return this.current.accounts.get(modelId);
	}

	set(next: GatewaySources | undefined): void {
		const resolved = next ?? emptyGatewaySources("not_configured");
		this.current = resolved;
		for (const listener of this.listeners) {
			try {
				listener(resolved);
			} catch {
				// One listener failure never blocks others.
			}
		}
	}

	/** Synchronously invalidate forecasts into fail-closed `rebind_pending` state. */
	beginRebind(): void {
		this.set(rebindPendingSources(this.current.owners));
	}

	onChange(listener: (sources: GatewaySources) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}

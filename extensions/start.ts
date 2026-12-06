/**
 * What a Pi process registered at its start, kept for as long as the process runs.
 *
 * Pi keeps copies of the model objects it is given and hands an old copy back without telling an extension.
 * So the models, the protocol-3 gateway sources, and the held providers.dev v2 catalog are established once at start
 * (with `--api-key` runtime rebind settling before the first turn) and stay pinned for the process.
 */

import type { GatewayAccount, GatewayProtocolStatus, GatewaySources } from "./gateway.ts";
import { baseUrlFor, type PiProviderModel, resolveEndpoints } from "./lib.ts";
import type { ReadingsCatalog, ReadingsClient } from "./readings/index.ts";

export type StartConnection = { baseUrlInput: string; apiKey: string };

export interface StartRecord {
	/** The models registered, as loaded; none: no model was registered. */
	models?: PiProviderModel[];
	/** The address and effective key used together for this agent folder's requests. */
	connection?: StartConnection;
	/** The API key used for startup discovery before any `--api-key` runtime override. */
	initialApiKey?: string;
	/** The active protocol-3 gateway sources; held behind `rebind_pending` when `--api-key` is present until settled. */
	sources?: GatewaySources;
	/** Startup sources held aside while `--api-key` rebind is pending, released if runtime key matches startup key. */
	startupSources?: GatewaySources;
	/** Held providers.dev v2 catalog at start (and augmented on `--api-key` rebind if new provider shards appear). */
	catalog: ReadingsCatalog;
	/** Shared per-agentDir v2 readings client. */
	readingsClient: ReadingsClient;
	/** Whether the last list (read, or saved) listed credentials for its models. */
	listsCredentials?: boolean;
	/** Negotiated gateway protocol state. */
	protocol?: GatewayProtocolStatus;
	/** Whether the gateway supports protocol-3 Keeper pin operations. */
	keeperPinSupported?: boolean;
}

/** One Pi process's start, for an agent folder: shared by every copy of the extension it loads. */
export interface ProcessStart {
	record?: StartRecord;
	/** The startup warning still needs to be shown in the UI. */
	renameNoticePending?: boolean;
	/** The start, while it runs: a copy called meanwhile waits for it, and registers its record. */
	starting?: Promise<StartRecord>;
	/** Pi's startup `--api-key` runtime override & fail-closed forecast rebind, resolved once on first `session_start`. */
	requestKeyReady?: Promise<void>;
	/** The start's read that came late, still on its way: owned by the process, so `/reload` loses nothing. */
	pending?: { promise: Promise<boolean>; abort: () => void };
	/** What the late read had to say, kept until a copy says it. */
	notice?: string;
	/** The copies running now, told when the late read or rebind updates sources. */
	listeners: Set<() => void>;
	/** Lists saved by hand since (`/provimux-refresh`, `/login`): a late start read never overwrites one. */
	saves: number;
}

const STARTS_KEY = Symbol.for("pi-provimux.process-starts");

function starts(): Map<string, ProcessStart> {
	const state = globalThis as unknown as { [STARTS_KEY]?: Map<string, ProcessStart> };
	if (!(state[STARTS_KEY] instanceof Map)) state[STARTS_KEY] = new Map();
	return state[STARTS_KEY];
}

/** This process's start for an agent folder (made empty the first time). */
export function processStart(agentDir: string, onFirstStart: (start: ProcessStart) => void): ProcessStart {
	let start = starts().get(agentDir);
	if (!start) {
		start = { listeners: new Set(), saves: 0 };
		starts().set(agentDir, start);
		onFirstStart(start);
	}
	return start;
}

/** This process's start record for an agent folder; undefined before the start. */
export function startRecord(agentDir: string): StartRecord | undefined {
	return starts().get(agentDir)?.record;
}

export function setStartRecord(start: ProcessStart, record: StartRecord): void {
	start.record = record;
}

/** A new process, as far as this extension knows (tests, which start many in one). */
export function resetStartRecords(): void {
	for (const start of starts().values()) start.pending?.abort();
	starts().clear();
}

/**
 * Use the start's address and key for this session's foreground Codex stream, including with previously selected models.
 */
export function withStartConnection<M extends { provider: string; api?: string; baseUrl?: string }, O>(
	model: M,
	options: O,
	connection: StartConnection | undefined,
): { model: M; options: O } {
	if (!connection) return { model, options };
	const baseUrl = baseUrlFor(model.api, resolveEndpoints(connection.baseUrlInput));
	return {
		model: model.baseUrl === baseUrl ? model : { ...model, baseUrl },
		options: { ...(options ?? {}), apiKey: connection.apiKey } as O,
	};
}

/** One model's change between the models in use and a list read since. */
export interface ModelChange {
	id: string;
	fields: Array<{ field: string; before: unknown; after: unknown }>;
}

export interface ListChanges {
	added: string[];
	removed: string[];
	changed: ModelChange[];
}

const NOT_COMPARED = new Set(["lastSeenAt", "staleSince", "stale"]);

const FIELD_NAMES: Record<string, string> = {
	contextWindow: "window",
	maxTokens: "output limit",
	cost: "price",
	standardCost: "price without a service tier",
	tierCosts: "service-tier prices",
	serviceTiers: "service tiers",
	serviceTiersUnknown: "service-tier support unknown",
	promptCache: "cache lifetime",
	reasoningDefault: "default effort",
	thinkingLevelMap: "effort levels",
	entries: "providers.dev entries",
	route: "accounts",
	api: "request format",
	compat: "request switches",
	reasoning: "reasoning",
	input: "input",
	name: "name",
};

function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, inner) =>
		inner && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
			: inner,
	);
}

/** What a list read since differs from the models in use in: models added, removed, and each value changed. */
export function listChanges(inUse: readonly PiProviderModel[], read: readonly PiProviderModel[]): ListChanges {
	const before = new Map(inUse.map((model) => [model.id, model]));
	const after = new Map(read.map((model) => [model.id, model]));
	const added = [...after.keys()].filter((id) => !before.has(id)).sort();
	const removed = [...before.keys()].filter((id) => !after.has(id)).sort();
	const changed: ModelChange[] = [];
	for (const [id, now] of after) {
		const was = before.get(id);
		if (!was) continue;
		const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
		const fields: ModelChange["fields"] = [];
		for (const key of [...keys].sort()) {
			if (NOT_COMPARED.has(key)) continue;
			const a = (was as unknown as Record<string, unknown>)[key];
			const b = (now as unknown as Record<string, unknown>)[key];
			if (canonical(a) !== canonical(b)) fields.push({ field: key, before: a, after: b });
		}
		if (fields.length > 0) changed.push({ id, fields });
	}
	changed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { added, removed, changed };
}

export function hasChanges(changes: ListChanges): boolean {
	return changes.added.length > 0 || changes.removed.length > 0 || changes.changed.length > 0;
}

const MAX_SHOWN = 80;

const count = (value: number) => value.toLocaleString("en-US");
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function shownCost(value: Record<string, unknown>): string {
	const parts = [
		["input", "in"],
		["output", "out"],
		["cacheRead", "cache read"],
		["cacheWrite", "cache write"],
	].flatMap(([key, label]) => (typeof value[key] === "number" ? [`$${value[key]} ${label}`] : []));
	return parts.length > 0 ? `${parts.join(", ")} per million` : canonical(value);
}

function shownLifetime(value: Record<string, unknown>): string {
	const { short, long } = value as { short?: number; long?: number };
	if (short !== undefined && short === long) return `${count(short)} s`;
	return [short !== undefined ? `${count(short)} s short` : "", long !== undefined ? `${count(long)} s long` : ""]
		.filter(Boolean)
		.join(", ");
}

function shownRoute(accounts: readonly unknown[]): string {
	if (accounts.length === 0) return "none";
	return accounts
		.map((account) => {
			const row = (isRecord(account) ? account : {}) as Partial<GatewayAccount>;
			const fc = isRecord(row.forecast) ? row.forecast : null;
			const answered = Array.isArray(fc?.answered) ? fc.answered : [];
			const entry =
				answered.length > 0 ? answered.join(" or ") : typeof fc?.expected === "string" ? fc.expected : "no entry";
			const adds =
				!fc || fc.adds === null
					? "adds unknown"
					: isRecord(fc.adds) && Object.keys(fc.adds).length > 0
						? `adds ${Object.entries(fc.adds)
								.map(([key, added]) => `${key} ${added}`)
								.join(", ")}`
						: "adds nothing";
			const access = row.kind === "oauth" ? "subscription" : row.kind === "apikey" ? "key" : "account";
			return `${access} (${entry}, ${adds})`;
		})
		.join("; ");
}

function shown(field: string, value: unknown): string {
	if (value === undefined || value === null) return "none";
	if (typeof value === "number") return count(value);
	if (typeof value === "string" || typeof value === "boolean") return String(value);
	if (field === "route" && Array.isArray(value)) return shownRoute(value);
	if (Array.isArray(value) && value.every((one) => typeof one === "string"))
		return value.length > 0 ? value.join(", ") : "none";
	if (isRecord(value) && (field === "cost" || field === "standardCost")) return shownCost(value);
	if (isRecord(value) && field === "promptCache") return shownLifetime(value);
	const text = canonical(value);
	return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN - 1)}…` : text;
}

export function changeLines(changes: ListChanges): string[] {
	const lines: string[] = [];
	if (changes.added.length > 0) lines.push(`Added: ${changes.added.join(", ")}.`);
	if (changes.removed.length > 0) lines.push(`Removed: ${changes.removed.join(", ")}.`);
	for (const { id, fields } of changes.changed) {
		const parts = fields.map(
			({ field, before, after }) =>
				`${FIELD_NAMES[field] ?? field} ${shown(field, before)} → ${shown(field, after)}`,
		);
		lines.push(`Changed: ${id}: ${parts.join("; ")}.`);
	}
	return lines;
}

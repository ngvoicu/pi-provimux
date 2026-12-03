/**
 * What a Pi process registered at its start, kept for as long as the process runs.
 *
 * Pi keeps copies of the model objects it is given (the cycle list Ctrl+P walks, a session's model, the picker's list)
 * and hands an old copy back without telling an extension. A model registered again under an open session therefore
 * leaves Pi, and every extension that reads the object Pi hands, deciding on values nobody states any more. So the
 * models, and every value read with them, are read once, at the start, and never change in that process:
 * - the models as registered (and the Fast mode their prices are for);
 * - the gateway's list they were read from (each account's `adds`, the entries its answers named): what an answer is
 *   settled and a cache refresh judged by, and the routes told to other extensions;
 * - providers.dev's answers held on disk then: what an answer's price and lifetime are read from.
 *
 * Pi calls the extension again for each session it creates in the process (`/new`, `/resume`, `/fork`) and, with the
 * module loaded afresh, on `/reload`: each call registers this same record, so kept on `globalThis`, by agent folder. A
 * list read later (`/provimux-refresh`, `/login`, the start's read that came late) is saved for the next start and
 * changes nothing here.
 */

import type { FastPreference } from "./fast.ts";
import type { ListedSources } from "./gateway-list.ts";
import type { PiProviderModel } from "./lib.ts";
import type { DataFile } from "./providers-dev.ts";

export interface StartRecord {
	/** The Fast mode in force: the prices registered are for it, and the tier sent is its. */
	fast: FastPreference;
	/** The models registered, as loaded (each model's declaration is the forecast); none: no model was registered. */
	models?: PiProviderModel[];
	/** The connection the models were registered with: its address, and the key where no login holds one. */
	baseUrlInput?: string;
	apiKey?: string;
	/** Where the list was read (`/provimux-refresh`'s report names it). */
	modelsUrl?: string;
	/** The gateway's list the models were read from; none: the saved list was used, or none was read. */
	sources?: ListedSources;
	/** providers.dev's answers held at the start. */
	held?: DataFile;
	/** The last list (read, or saved) listed the credentials that serve its models. */
	listsCredentials?: boolean;
}

const STARTS_KEY = Symbol.for("pi-provimux.start-records");

function starts(): Map<string, StartRecord> {
	const state = globalThis as unknown as { [STARTS_KEY]?: Map<string, StartRecord> };
	if (!(state[STARTS_KEY] instanceof Map)) state[STARTS_KEY] = new Map();
	return state[STARTS_KEY];
}

/** This process's start for an agent folder; undefined before the start. */
export function startRecord(agentDir: string): StartRecord | undefined {
	return starts().get(agentDir);
}

export function setStartRecord(agentDir: string, record: StartRecord): void {
	starts().set(agentDir, record);
}

/** A new process, as far as this extension knows (tests, which start many in one). */
export function resetStartRecords(): void {
	starts().clear();
}

/** One model's change between the models in use and a list read since. */
export interface ModelChange {
	id: string;
	/** The fields that differ, each as in use and as read. */
	fields: Array<{ field: string; before: unknown; after: unknown }>;
}

export interface ListChanges {
	added: string[];
	removed: string[];
	changed: ModelChange[];
}

/** Fields that say nothing Pi or a request uses, or that follow from another field compared. */
const NOT_COMPARED = new Set(["lastSeenAt", "staleSince", "stale"]);

/** Fields by the name a user knows them by. */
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

/** A value stable under key order, for comparing. */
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

/** A price per million tokens, as the report shows it: "$4 in, $20 out, $0.2 cache read, $8 cache write". */
function shownCost(value: Record<string, unknown>): string {
	const parts = [
		["input", "in"],
		["output", "out"],
		["cacheRead", "cache read"],
		["cacheWrite", "cache write"],
	].flatMap(([key, label]) => (typeof value[key] === "number" ? [`$${value[key]} ${label}`] : []));
	return parts.length > 0 ? `${parts.join(", ")} per million` : canonical(value);
}

/** A declared cache lifetime: "3,600 s", or each tier's where they differ. */
function shownLifetime(value: Record<string, unknown>): string {
	const { short, long } = value as { short?: number; long?: number };
	if (short !== undefined && short === long) return `${count(short)} s`;
	return [short !== undefined ? `${count(short)} s short` : "", long !== undefined ? `${count(long)} s long` : ""]
		.filter(Boolean)
		.join(", ");
}

/** The accounts of a route, as the report shows them: what each is, the entry it names, and what the gateway adds. */
function shownRoute(value: Record<string, unknown>): string {
	const accounts = Array.isArray(value.accounts) ? value.accounts : [];
	if (accounts.length === 0) return "none";
	return accounts
		.map((account) => {
			const row = isRecord(account) ? account : {};
			const answered = Array.isArray(row.answered) ? (row.answered as unknown[]) : [];
			const entry =
				answered.length > 0 ? answered.join(" or ") : typeof row.expected === "string" ? row.expected : "no entry";
			const adds =
				row.adds === null
					? "adds unknown"
					: isRecord(row.adds) && Object.keys(row.adds).length > 0
						? `adds ${Object.entries(row.adds)
								.map(([key, added]) => `${key} ${added}`)
								.join(", ")}`
						: "adds nothing";
			return `${String(row.access ?? "account")} (${entry}, ${adds})`;
		})
		.join("; ");
}

/** A value as the report shows it, by field: numbers grouped, prices, lifetimes and accounts in words; absent: "none". */
function shown(field: string, value: unknown): string {
	if (value === undefined || value === null) return "none";
	if (typeof value === "number") return count(value);
	if (typeof value === "string" || typeof value === "boolean") return String(value);
	if (Array.isArray(value) && value.every((one) => typeof one === "string"))
		return value.length > 0 ? value.join(", ") : "none";
	if (isRecord(value) && (field === "cost" || field === "standardCost")) return shownCost(value);
	if (isRecord(value) && field === "promptCache") return shownLifetime(value);
	if (isRecord(value) && field === "route") return shownRoute(value);
	const text = canonical(value);
	return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN - 1)}…` : text;
}

/** The report's lines of the changes: one for the models added, one for those removed, one per model changed. */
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

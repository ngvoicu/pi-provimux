/** Diff formatting, `ListReadCoordinator`, and startup log messages for `start.ts`. */
import { DEFAULT_BASE_URL, PROVIDER_NAME, resolveEndpoints } from "./config.ts";
import { accountEntries, type GatewayAccount } from "./gateway.ts";
import type { MappedModels, PiProviderModel } from "./model-map.ts";

export const logWarn = (message: string): void => console.warn(`[pi-provimux] ${message}`);
export const logInfo = (message: string): void => console.info(`[pi-provimux] ${message}`);

export function readSetting<T>(label: string, fallback: T, read: () => T): T {
	try {
		return read();
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		logWarn(`invalid ${label} configuration (${msg}); using ${label}=${String(fallback)}`);
		return fallback;
	}
}

export function safeDefaultBaseUrl(candidate: string): string {
	try {
		resolveEndpoints(candidate);
		return candidate;
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		logWarn(
			`the address "${candidate}" is not one Pi can use (${msg}); registering with ${DEFAULT_BASE_URL} until /login ${PROVIDER_NAME} sets one.`,
		);
		return DEFAULT_BASE_URL;
	}
}

/** One list read at a time: a newer read (refresh/login) aborts the previous one before it commits. */
export class ListReadCoordinator {
	private generation = 0;
	private activeController: AbortController | undefined;
	private stopped = false;

	begin(): { generation: number; signal: AbortSignal } {
		this.activeController?.abort();
		const controller = new AbortController();
		this.activeController = controller;
		this.generation += 1;
		return { generation: this.generation, signal: controller.signal };
	}

	isCurrent(generation: number): boolean {
		return !this.stopped && this.generation === generation;
	}

	stop(): void {
		this.stopped = true;
		this.activeController?.abort();
		this.activeController = undefined;
		this.generation += 1;
	}
}

export function sayLoaded(loaded: MappedModels): void {
	if (loaded.protocol && !loaded.protocol.supported && loaded.models.length > 0) {
		if (loaded.protocol.reason === "http_406") {
			logWarn(
				`the ${PROVIDER_NAME} server refused protocol 3 (HTTP 406, e.g. Home mode or unsupported gateway): prices, windows, output limits, and answer attribution stay unknown (0).`,
			);
		} else if (loaded.protocol.reason === "not_protocol_3") {
			logWarn(
				`the ${PROVIDER_NAME} server does not speak Provimux protocol 3 (older Provimux or plain CLIProxyAPI): prices, windows, output limits, and answer attribution stay unknown (0) until upgraded.`,
			);
		}
	} else if (loaded.namesEntries === false && loaded.models.length > 0) {
		logWarn(
			`the ${PROVIDER_NAME} server names no providers.dev entry for its models (no answer recorded yet): their prices, windows and output limits are unknown (0) until a restart after an answer names its entry.`,
		);
	}
	const pd = loaded.providersDev;
	if (pd && !pd.latest && pd.dataset) {
		logWarn(
			`providers.dev: the values are of dataset ${pd.dataset} of ${pd.generatedAt ?? "an unknown date"}: a later one is published and could not be read whole, so nothing of it is mixed in. It is read again at the next start.`,
		);
	}
}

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
	tierRatesUnknown: "service-tier prices missing",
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

const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, inner) =>
		inner && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
			: inner,
	);

/**
 * A route as two reads of it are compared: each forecast's `answered` stands for the entries its account names
 * (`accountEntries`: those that answered, else the one expected), each once and sorted; every other value, and the
 * order of the rows, as read. So an account that answered on the entry it was expected on since (or whose gateway
 * restarted and forgot the answer) keeps the same route; an answer on another entry, or with none expected, does not.
 */
function normalizedRouteForCompare(route: readonly GatewayAccount[] | undefined): GatewayAccount[] {
	return (route ?? []).map((row) =>
		row.forecast
			? { ...row, forecast: { ...row.forecast, answered: [...new Set(accountEntries(row))].sort() } }
			: row,
	);
}

const fieldOf = (model: PiProviderModel, key: string): unknown => (model as unknown as Record<string, unknown>)[key];

/** A model's value of `key` as two reads are compared: its route normalized, any other value as it is. */
const comparedValue = (model: PiProviderModel, key: string): unknown =>
	key === "route" ? normalizedRouteForCompare(model.route) : fieldOf(model, key);

export function listChanges(inUse: readonly PiProviderModel[], read: readonly PiProviderModel[]): ListChanges {
	const before = new Map(inUse.map((m) => [m.id, m]));
	const after = new Map(read.map((m) => [m.id, m]));
	const added = [...after.keys()].filter((id) => !before.has(id)).sort();
	const removed = [...before.keys()].filter((id) => !after.has(id)).sort();
	const changed: ModelChange[] = [];
	for (const [id, now] of after) {
		const was = before.get(id);
		if (!was) continue;
		const fields: ModelChange["fields"] = [];
		for (const key of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
			if (NOT_COMPARED.has(key)) continue;
			if (canonical(comparedValue(was, key)) !== canonical(comparedValue(now, key))) {
				fields.push({ field: key, before: fieldOf(was, key), after: fieldOf(now, key) });
			}
		}
		if (fields.length > 0) changed.push({ id, fields });
	}
	changed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { added, removed, changed };
}

/**
 * Whether a model read now reaches the same accounts on the same request format as the model in use: its route equal
 * row for row (the entries each account names, what it adds and how it is billed included), its format the same.
 */
export const sameRoute = (inUse: PiProviderModel, read: PiProviderModel): boolean =>
	inUse.api === read.api &&
	canonical(normalizedRouteForCompare(inUse.route)) === canonical(normalizedRouteForCompare(read.route));

export const hasChanges = (c: ListChanges): boolean =>
	c.added.length > 0 || c.removed.length > 0 || c.changed.length > 0;

const count = (v: number) => v.toLocaleString("en-US");
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function shownRoute(value: readonly unknown[]): string {
	if (value.length === 0) return "none";
	return value
		.map((account) => {
			const row = (isRec(account) ? account : {}) as Partial<GatewayAccount>;
			const fc = isRec(row.forecast) ? row.forecast : null;
			const ans = Array.isArray(fc?.answered) ? fc.answered : [];
			const entry = ans.length > 0 ? ans.join(" or ") : typeof fc?.expected === "string" ? fc.expected : "no entry";
			const adds =
				!fc || fc.adds === null
					? "adds unknown"
					: isRec(fc.adds) && Object.keys(fc.adds).length > 0
						? `adds ${Object.entries(fc.adds)
								.map(([k, a]) => `${k} ${a}`)
								.join(", ")}`
						: "adds nothing";
			const kind = row.kind === "oauth" ? "subscription" : row.kind === "apikey" ? "key" : "account";
			return `${kind} (${entry}, ${adds})`;
		})
		.join("; ");
}

function shown(field: string, value: unknown): string {
	if (value === undefined || value === null) return "none";
	if (typeof value === "number") return count(value);
	if (typeof value === "string" || typeof value === "boolean") return String(value);
	if (field === "route" && Array.isArray(value)) return shownRoute(value);
	if (Array.isArray(value) && value.every((one) => typeof one === "string")) {
		return value.length ? value.join(", ") : "none";
	}
	if (isRec(value) && (field === "cost" || field === "standardCost")) {
		const parts = [
			["input", "in"],
			["output", "out"],
			["cacheRead", "cache read"],
			["cacheWrite", "cache write"],
		].flatMap(([k, l]) => (typeof value[k] === "number" ? [`$${value[k]} ${l}`] : []));
		return parts.length > 0 ? `${parts.join(", ")} per million` : canonical(value);
	}
	if (isRec(value) && field === "tierRatesUnknown") {
		// `{ priority: ["input"] }` → "Fast input": each tier by its command's name, then the prices it lacks.
		const parts = Object.entries(value).flatMap(([tier, rates]) => {
			const names = Array.isArray(rates) ? rates.filter((rate) => rate === "input" || rate === "output") : [];
			if (names.length === 0) return [];
			const label = tier === "ultrafast" ? "Ultra Fast" : tier === "priority" ? "Fast" : tier;
			return [`${label} ${names.join(" and ")}`];
		});
		return parts.length > 0 ? parts.join(", ") : "none";
	}
	if (isRec(value) && field === "promptCache") {
		const { short, long } = value as { short?: number; long?: number };
		if (short !== undefined && short === long) return `${count(short)} s`;
		return [short !== undefined ? `${count(short)} s short` : "", long !== undefined ? `${count(long)} s long` : ""]
			.filter(Boolean)
			.join(", ");
	}
	const text = canonical(value);
	return text.length > 80 ? `${text.slice(0, 79)}…` : text;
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

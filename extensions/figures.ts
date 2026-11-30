/**
 * The prices and cache lifetimes a Provimux gateway gives for the providers.dev entry of each answer, held and handed on
 * to other extensions (pi-cache-keeper shows them), and the figures each model is registered with in Pi.
 *
 * A model is registered with the figures of the entry its first account (the one Provimux tries first: the list gives
 * the accounts in the order they are tried) last answered with: its list price, input window and output limit. A figure
 * the entry does not give keeps the model's own: the price from models.dev, the limits from the gateway's model list.
 * A request sent with Fast mode's service tier keeps models.dev's price: the figures carry no Fast rate. Without a
 * recorded entry, or without figures for it, the model is registered as before.
 *
 * A Provimux that has them answers `/v1/models?include=accounts,figures` with a `figures` object (contract 1): per
 * providers.dev entry (`<provider>/<model>`, the first slash ends the provider) its price, cache lifetimes, input window
 * and output limit. Every answer names its own entry (`X-Provimux-Entry`, or `provimux_entry` on a Codex WebSocket
 * turn's response.created), read by the gateway from the request it really sent: after a fallback to another account,
 * the entry is that account's. Nothing here guesses an entry from a model's name or an account's kind.
 *
 * - The list is read when the models are loaded and when the routes are told (at the start, on `/provimux-refresh`);
 *   once more when an answer names an entry the figures held do not have, once per entry; never once per answer while
 *   it is held. A read that failed is tried again by the next such answer. Such a read hands on its figures only: the
 *   routes stay as last told.
 * - A gateway gives figures when its list has `figures` (whatever its `state`). One that does not (Provimux
 *   8.1.7-pmx.3 or older, plain CLIProxyAPI) is read and used exactly as before.
 */
import type { PiProviderCost, PiProviderCostTier } from "./lib.ts";
import type { Account } from "./sources.ts";

/** The gateway's `figures` object as read: its state and dates, and its entries as the gateway gave them. */
export interface GatewayFigures {
	contract?: number;
	/** held, none, off (or a value not known: as none). */
	state: string;
	datasetVersion?: string;
	generatedAt?: string;
	fetchedAt?: string;
	/** Entry → its figures, as given (without a prototype: an entry called `__proto__` is an entry). */
	entries: Record<string, unknown>;
}

/** What a model list read gave: the list's model owners and accounts, and the figures if any. */
export interface ListedSources {
	owners: Map<string, string>;
	accounts: Map<string, Account[]>;
	figures?: GatewayFigures;
	/** Any account row carries `answered`: a gateway that names answers' entries. */
	answers?: boolean;
	/** Model id → the entry its first account's newest recorded answer named (none where that answer named none). */
	firstEntries?: Map<string, string>;
	read?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The `figures` object of a list answer; undefined when there is none (a gateway without figures). */
export function parseFigures(value: unknown): GatewayFigures | undefined {
	if (!isRecord(value)) return undefined;
	const entries: Record<string, unknown> = Object.create(null);
	if (isRecord(value.entries)) {
		for (const [ref, entry] of Object.entries(value.entries)) if (isRecord(entry)) entries[ref] = entry;
	}
	const state = text(value.state) ?? "unknown";
	return {
		...(typeof value.contract === "number" ? { contract: value.contract } : {}),
		state,
		...(text(value.dataset_version) ? { datasetVersion: value.dataset_version as string } : {}),
		...(text(value.generated_at) ? { generatedAt: value.generated_at as string } : {}),
		...(text(value.fetched_at) ? { fetchedAt: value.fetched_at as string } : {}),
		// With the gateway's figures off or none held, no entry is used whatever the list holds.
		entries: state === "held" ? entries : Object.create(null),
	};
}

/** The entry the first of a list row's accounts last answered with: the newest item of its `answered`, if it names one. */
export function firstAccountEntry(accounts: unknown): string | undefined {
	if (!Array.isArray(accounts)) return undefined;
	const first = accounts.find(
		(account) => isRecord(account) && typeof account.provider === "string" && typeof account.kind === "string",
	) as Record<string, unknown> | undefined;
	const newest = Array.isArray(first?.answered) ? first.answered[0] : undefined;
	return isRecord(newest) ? text(newest.entry) : undefined;
}

/** A model's figures as Pi registers them. */
export interface ModelFigures {
	cost: PiProviderCost;
	contextWindow: number;
	maxTokens: number;
}

const price = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const tokens = (value: unknown) =>
	isRecord(value) && typeof value.tokens === "number" && Number.isSafeInteger(value.tokens) && value.tokens > 0
		? value.tokens
		: undefined;

/**
 * A model with an entry's figures (contract 1, Entry) where the entry gives them; every other figure is the model's own.
 * `withPrice` false: the price is the model's own whatever the entry gives.
 *
 * - Input, output and cache read: the entry's list price. Cache write: its shortest lifetime's price (Pi prices a
 *   default cache write at that rate, and a 1-hour write at twice the input).
 * - Tiers: the entry's, where it gives any; a price a tier leaves null is the base price.
 * - Context window: the entry's input window; max output: its output limit.
 */
export function withEntryFigures<T extends ModelFigures>(model: T, entry: unknown, withPrice: boolean): T {
	if (!isRecord(entry)) return model;
	const figures = isRecord(entry.price) && withPrice ? entry.price : {};
	const writes = Array.isArray(figures.cache_write) ? figures.cache_write : [];
	const write = writes.map((item) => (isRecord(item) ? price(item.price) : undefined)).find((v) => v !== undefined);
	const cost: PiProviderCost = {
		input: price(figures.input) ?? model.cost.input,
		output: price(figures.output) ?? model.cost.output,
		cacheRead: price(figures.cache_read) ?? model.cost.cacheRead,
		cacheWrite: write ?? model.cost.cacheWrite,
	};
	const tiers = new Map<number, PiProviderCostTier>();
	for (const tier of Array.isArray(figures.tiers) ? figures.tiers : []) {
		if (!isRecord(tier)) continue;
		const above = tier.input_tokens_above;
		if (typeof above !== "number" || !Number.isSafeInteger(above) || above <= 0) continue;
		tiers.set(above, {
			input: price(tier.input) ?? cost.input,
			output: price(tier.output) ?? cost.output,
			cacheRead: price(tier.cache_read) ?? cost.cacheRead,
			cacheWrite: price(tier.cache_write) ?? cost.cacheWrite,
			inputTokensAbove: above,
		});
	}
	if (tiers.size > 0) cost.tiers = [...tiers.values()].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
	else if (model.cost.tiers) cost.tiers = model.cost.tiers.map((tier) => ({ ...tier }));
	return {
		...model,
		cost,
		contextWindow: tokens(entry.input_window) ?? model.contextWindow,
		maxTokens: tokens(entry.max_output) ?? model.maxTokens,
	};
}

/** The figures as handed on to other extensions: the gateway's own field names, the entries as it gave them. */
export function handOnFigures(figures: GatewayFigures): Record<string, unknown> {
	return {
		...(figures.contract !== undefined ? { contract: figures.contract } : {}),
		state: figures.state,
		...(figures.datasetVersion ? { dataset_version: figures.datasetVersion } : {}),
		...(figures.generatedAt ? { generated_at: figures.generatedAt } : {}),
		...(figures.fetchedAt ? { fetched_at: figures.fetchedAt } : {}),
		entries: { ...figures.entries },
	};
}

/**
 * A value of an answer's statement as the gateway writes it: a byte outside printable ASCII, a space or `%` as `%` and
 * two hex digits. Undefined where it is not that form or not UTF-8.
 */
export function decodeWireValue(value: string): string | undefined {
	if (!value.includes("%")) return value;
	const bytes: number[] = [];
	for (let i = 0; i < value.length; i++) {
		const char = value.charCodeAt(i);
		if (value[i] === "%") {
			const hex = value.slice(i + 1, i + 3);
			if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return undefined;
			bytes.push(Number.parseInt(hex, 16));
			i += 2;
		} else if (char < 0x80) {
			bytes.push(char);
		} else {
			return undefined;
		}
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
	} catch {
		return undefined;
	}
}

/** Reads the model list with its accounts; with `figures`, asks for the figures too. */
export type SourcesReader = (
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	figures: boolean,
) => Promise<ListedSources>;

/**
 * What the gateway's model list last said, shared by everything in this extension that reads it: the model loads and
 * the routes told to other extensions. One read in flight at a time; a second asker shares it.
 */
export class GatewayList {
	/** The gateway gives figures: its list had `figures`. Undefined: not known yet. */
	supports: boolean | undefined;
	private latest: ListedSources | undefined;
	private inflight: { key: string; promise: Promise<ListedSources> } | undefined;
	/** The entries whose answers already brought a read of their own. */
	private readFor = new Set<string>();
	private listeners = new Set<() => void>();

	constructor(
		private readonly reader: SourcesReader,
		/** Where the list is, for a read an answer brings. */
		private readonly connection: () => { plainModelsUrl: string; apiKey: string } | null,
		private readonly timeoutMs = 10_000,
	) {}

	/**
	 * Reads the list and keeps what it said. `share`: a read already on its way for the same gateway and key serves this
	 * one too (the routes, the read an answer brings); a model load always reads for itself.
	 */
	read(
		plainModelsUrl: string,
		apiKey: string,
		timeoutMs = this.timeoutMs,
		signal?: AbortSignal,
		share = true,
	): Promise<ListedSources> {
		const key = `${plainModelsUrl}\n${apiKey}`;
		if (share && this.inflight?.key === key) return this.inflight.promise;
		const promise = this.reader(plainModelsUrl, apiKey, timeoutMs, signal, this.supports === true)
			.then((sources) => {
				this.take(sources);
				return sources;
			})
			.finally(() => {
				if (this.inflight?.promise === promise) this.inflight = undefined;
			});
		this.inflight = { key, promise };
		return promise;
	}

	private take(sources: ListedSources): void {
		// A list that was not read says nothing, either way.
		if (!sources.read) return;
		if (sources.figures) this.supports = true;
		else if (!sources.answers) this.supports = false;
		this.latest = sources;
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// A listener never stops the others.
			}
		}
	}

	/** Called after each list read that was read. Returns what removes it. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The figures last read. */
	figures(): GatewayFigures | undefined {
		return this.latest?.figures;
	}

	/**
	 * An answer named this entry: where the figures held lack it, the list is read once more, once per entry. A read that
	 * failed counts as not done: the next such answer reads again. An answer that names an entry is from a gateway that
	 * gives figures, also where the list could not be read before.
	 */
	noteAnswer(entry: string): void {
		this.supports = true;
		const figures = this.latest?.figures;
		if (figures && Object.hasOwn(figures.entries, entry)) return;
		if (this.readFor.has(entry)) return;
		this.readFor.add(entry);
		const connection = this.connection();
		if (!connection) {
			this.readFor.delete(entry);
			return;
		}
		const failed = () => this.readFor.delete(entry);
		void this.read(connection.plainModelsUrl, connection.apiKey).then((sources) => {
			if (!sources.read) failed();
		}, failed);
	}

	/** A list read by hand (`/provimux-refresh`): every answer may bring its one read again. */
	forgetReads(): void {
		this.readFor.clear();
	}
}

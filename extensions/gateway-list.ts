/**
 * The gateway's model list with its accounts (`/v1/models?include=entries`, Provimux's contract 2), shared by everything in this extension
 * that reads it: the model loads, and the routes told to other extensions.
 *
 * A Provimux that names its answers' entries says, per account, which providers.dev entries its recorded answers named
 * (`answered`), and every answer names its own entry (`X-Provimux-Entry`, or `provimux_entry` on a Codex WebSocket
 * turn's response.created), read by the gateway from the request it really sent. Those entries are how this extension
 * reaches providers.dev's values (registered.ts). Nothing here guesses an entry from a model's name or an account's kind.
 *
 * Once the start registered the models (`fix`), what the list says is the start's for as long as the process runs: a
 * later read (`/provimux-refresh`, the start's read that came late) is returned to who asked for it and changes nothing
 * here, and an answer that names an entry the list does not brings no read.
 */
import type { Account } from "./sources.ts";

/** What a model list read gave: the list's model owners and accounts. */
export interface ListedSources {
	owners: Map<string, string>;
	/** Model id → its accounts in the order the gateway tries them, each with the entries its answers named. */
	accounts: Map<string, Account[]>;
	/** Any account row carries `answered`: a gateway that names answers' entries. */
	answers?: boolean;
	read?: boolean;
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

/** Reads the model list with its accounts. */
export type SourcesReader = (
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
) => Promise<ListedSources>;

/**
 * What a list names, by model and account: `<model>\n<account marker>\n<entry>` for each entry an account's answers
 * named or the gateway expects for it. A model's first answer as an entry another model already named is a change here.
 */
export function namedByModel(sources: ListedSources | undefined): Set<string> {
	const named = new Set<string>();
	for (const [model, accounts] of sources?.accounts ?? []) {
		for (const account of accounts) {
			for (const entry of [...(account.answered ?? []), ...(account.expected ? [account.expected] : [])])
				named.add(`${model}\n${account.account ?? ""}\n${entry}`);
		}
	}
	return named;
}

/** Whether the list names this entry for this model, on the account of this marker where one is given. */
function namesFor(sources: ListedSources | undefined, entry: string, model: string, account?: string): boolean {
	return (sources?.accounts.get(model) ?? []).some(
		(row) =>
			(account === undefined || row.account === undefined || row.account === account) &&
			((row.answered ?? []).includes(entry) || row.expected === entry),
	);
}

/** Every entry a list names, for any model and account. */
export function entriesNamed(sources: ListedSources | undefined): Set<string> {
	const named = new Set<string>();
	for (const accounts of sources?.accounts.values() ?? []) {
		for (const account of accounts) {
			for (const entry of account.answered ?? []) named.add(entry);
			if (account.expected) named.add(account.expected);
		}
	}
	return named;
}

/**
 * What the gateway's model list last said, shared by everything in this extension that reads it: the model loads and
 * the routes told to other extensions. One read in flight at a time; a second asker shares it.
 */
export class GatewayList {
	/** The gateway names its answers' entries: its list had `answered`, or an answer named one. Undefined: not known. */
	namesEntries: boolean | undefined;
	private latest: ListedSources | undefined;
	private inflight: { key: string; promise: Promise<ListedSources> } | undefined;
	/** The entries whose answers already brought a read of their own. */
	private readFor = new Set<string>();
	private listeners = new Set<(sources: ListedSources) => void>();
	/** The start's list is fixed: nothing read later is taken. */
	private fixed = false;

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
		const promise = this.reader(plainModelsUrl, apiKey, timeoutMs, signal)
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

	/**
	 * What the list says for as long as the process runs: the list the start's models were read from, or none where the
	 * start took the saved list (or had none). Nothing read later is taken.
	 */
	fix(sources: ListedSources | undefined): void {
		this.fixed = false;
		this.latest = undefined;
		if (sources) this.take(sources);
		this.fixed = true;
	}

	private take(sources: ListedSources): void {
		// A list that was not read says nothing, either way; nor one read after the start's was fixed.
		if (!sources.read || this.fixed) return;
		if (sources.answers) this.namesEntries = true;
		else if (this.namesEntries === undefined) this.namesEntries = false;
		this.latest = sources;
		for (const listener of this.listeners) {
			try {
				listener(sources);
			} catch {
				// A listener never stops the others.
			}
		}
	}

	/** Called after each list read that was read, with what it said. Returns what removes it. */
	onChange(listener: (sources: ListedSources) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** What the list last said. */
	sources(): ListedSources | undefined {
		return this.latest;
	}

	/** Whether what the list says is the start's, for as long as the process runs (`fix`). */
	isFixed(): boolean {
		return this.fixed;
	}

	/** Whether the list names this entry for this model, on the account of this marker where one is given. */
	names(entry: string, model: string, account?: string): boolean {
		return namesFor(this.latest, entry, model, account);
	}

	/**
	 * An answer to `model` named this entry, from the account of this marker: where the list last read does not name it
	 * for that model and account, the list is read once more, once per model, account and entry. Another model's naming
	 * the same entry counts for nothing here. A read that failed counts as not done: the next such answer reads again.
	 */
	noteAnswer(entry: string, model: string, account?: string): void {
		this.namesEntries = true;
		if (this.fixed || namesFor(this.latest, entry, model, account)) return;
		const key = `${model}\n${account ?? ""}\n${entry}`;
		if (this.readFor.has(key)) return;
		this.readFor.add(key);
		const connection = this.connection();
		if (!connection) {
			this.readFor.delete(key);
			return;
		}
		const failed = () => this.readFor.delete(key);
		void this.read(connection.plainModelsUrl, connection.apiKey).then((sources) => {
			if (!sources.read) failed();
		}, failed);
	}

	/** A list read by hand (`/provimux-refresh`): every answer may bring its one read again. */
	forgetReads(): void {
		this.readFor.clear();
	}
}

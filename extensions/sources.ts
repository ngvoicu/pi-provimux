/**
 * The credentials that serve a CLIProxyAPI model, and how to say them in a few words.
 *
 * Through CLIProxyAPI pi sees one provider, so a model list says nothing about where a model comes from. A gateway that
 * lists its credentials names, per model, each credential's provider, its kind (a subscription login or an API key), its
 * priority and, for an API key, the host it is sent to: Provimux in its contract 2 (`/v1/models?include=entries`), with
 * each account's marker, the entries its answers named, the entry it expects and what it adds. A gateway that does not
 * serve contract 2 lists none. Everything here is read from that list: nothing is guessed from a model's id or owner.
 */

/** A credential that serves a model, as the gateway's list gives it. */
export interface Account {
	/** CLIProxyAPI's provider: claude, codex, meta, devin, antigravity, gemini, openai-compatible-<name> … */
	provider: string;
	/** "oauth" for a subscription login, "apikey" for an API key. */
	kind: string;
	/** The gateway's priority of the account, an integer, as listed; absent where it gives none (routing reads 0). */
	priority?: number;
	/** The host of an API key's base URL. */
	host?: string;
	/** Provimux's marker of the account (`account`), as an answer's `X-Provimux-Account` names it. */
	account?: string;
	/** The providers.dev entries this account's recorded answers named (Provimux's `answered`), newest first, each once. */
	answered?: string[];
	/** The entry the gateway states it expects for the model on this account, where its routing leaves no doubt. */
	expected?: string;
	/**
	 * What the gateway states it adds to a request on this account, by providers.dev control id: { "cache.retention": "1h" }.
	 * null: the gateway says what it adds is unknown (a payload rule it is configured with can reach the request's cache
	 * fields), so the lifetime the request gets is unknown. Absent: it adds nothing, or the gateway did not say
	 * (`addsStated`).
	 */
	adds?: Record<string, string> | null;
	/**
	 * true: the gateway stated `adds` on this account's row and every part of it was read: null, or an object (`{}`
	 * included) whose every value is a string. Absent: it did not (no `adds`, as from Provimux before 8.1.8-pmx.4), or
	 * not in a form read whole (a number, an array, an object with a value that is not a string, which is left out of
	 * `adds`), so `adds` here does not say all the gateway adds.
	 */
	addsStated?: true;
}

/** A table's own entry: a name such as `constructor` or `__proto__` finds nothing. */
export function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The entries an account's `answered` record names (`[{ entry, on }]`, newest first, at most four; an item whose entry is null names none), each once. */
function namedEntries(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const entries = value.map((item) => (isRecord(item) && typeof item.entry === "string" ? item.entry : ""));
	return [...new Set(entries.filter((entry) => entry !== ""))];
}

/**
 * What an account says the gateway adds, as given: string values by control id; null where it says it does not know
 * (`adds: null`); undefined where it adds nothing ({}) or says nothing.
 */
function statedAdds(value: unknown): Record<string, string> | null | undefined {
	if (value === null) return null;
	if (!isRecord(value)) return undefined;
	const adds: Record<string, string> = Object.create(null);
	for (const [id, setting] of Object.entries(value)) if (typeof setting === "string") adds[id] = setting;
	return Object.keys(adds).length > 0 ? adds : undefined;
}

/**
 * Whether a row's `adds` was stated in a form read whole: null, or an object whose every value is a string. A row with
 * no `adds`, or one with anything that is not read (a value that is not a string, an array, a number), is not.
 */
function addsReadWhole(account: Record<string, unknown>): boolean {
	if (!Object.hasOwn(account, "adds")) return false;
	const value = account.adds;
	if (value === null) return true;
	return isRecord(value) && Object.values(value).every((setting) => typeof setting === "string");
}

/** The `accounts` of a model list entry; what is not a credential is left out. */
export function parseAccounts(value: unknown): Account[] {
	const accounts: Account[] = [];
	for (const account of Array.isArray(value) ? value : []) {
		if (!isRecord(account) || typeof account.provider !== "string" || typeof account.kind !== "string") continue;
		const answered = namedEntries(account.answered);
		const adds = statedAdds(account.adds);
		accounts.push({
			provider: account.provider,
			kind: account.kind,
			...(Number.isInteger(account.priority) ? { priority: account.priority as number } : {}),
			...(typeof account.host === "string" && account.host ? { host: account.host.toLowerCase() } : {}),
			...(typeof account.account === "string" && account.account ? { account: account.account } : {}),
			...(answered.length > 0 ? { answered } : {}),
			...(typeof account.expected === "string" && account.expected ? { expected: account.expected } : {}),
			...(adds !== undefined ? { adds } : {}),
			...(addsReadWhole(account) ? { addsStated: true as const } : {}),
		});
	}
	return accounts;
}

/**
 * The credentials CLIProxyAPI may answer with: those at the highest priority. It uses the highest priority that is
 * free in every routing mode, and picks among the credentials sharing it (round-robin by default; with no priority
 * set, all share 0).
 */
/** The priority CLIProxyAPI routes an account by: the listed one, else 0, as with no priority set. */
export const priorityOf = (account: Account): number => account.priority ?? 0;

export function likelyAccounts(accounts: Account[]): Account[] {
	if (accounts.length === 0) return [];
	const top = Math.max(...accounts.map(priorityOf));
	return accounts.filter((account) => priorityOf(account) === top);
}

/** The service behind a CLIProxyAPI provider, as people call it. */
const SERVICES: Record<string, string> = {
	claude: "Anthropic",
	codex: "OpenAI",
	gemini: "Google",
	vertex: "Vertex",
	aistudio: "AI Studio",
	antigravity: "Antigravity",
	meta: "Meta",
	devin: "Devin",
	xai: "xAI",
	kimi: "Kimi",
};

/** The service an API key is sent to, by host: whatever its entry is called, and wherever a Claude key goes. */
const HOST_SERVICES: Record<string, string> = {
	"openrouter.ai": "OpenRouter",
	"api.openai.com": "OpenAI",
	"api.anthropic.com": "Anthropic",
	"generativelanguage.googleapis.com": "Google",
};

const KINDS: Record<string, string> = { oauth: "sub", apikey: "api" };

const COMPATIBLE_PREFIX = "openai-compatible-";

/** Who a credential belongs to. Not known: the host it is sent to, else the name CLIProxyAPI gives it. */
function serviceOf(account: Account): string {
	if (account.kind === "apikey" && account.host) return own(HOST_SERVICES, account.host) ?? account.host;
	const provider = account.provider.trim();
	const known = own(SERVICES, provider.toLowerCase());
	if (known) return known;
	return provider.toLowerCase().startsWith(COMPATIBLE_PREFIX) ? provider.slice(COMPATIBLE_PREFIX.length) : provider;
}

interface Source {
	service: string;
	kind: string;
}

function sourcesOf(accounts: Account[]): Source[] {
	const seen = new Set<string>();
	const sources: Source[] = [];
	for (const account of accounts) {
		const source = { service: serviceOf(account), kind: own(KINDS, account.kind) ?? account.kind };
		const key = JSON.stringify([source.service, source.kind]);
		if (seen.has(key)) continue;
		seen.add(key);
		sources.push(source);
	}
	return sources;
}

/**
 * What answered a request, in the words of `sourceLabel`: "Anthropic sub", "Devin sub", "OpenRouter api". From the
 * credential the answer names: its provider (any letter case), its kind and, for an API key with a base URL, its host.
 */
export function answerLabel(credential: { provider: string; kind: string; host?: string }): string {
	const kind = credential.kind.trim().toLowerCase();
	const host = credential.host?.trim().toLowerCase();
	const [source] = sourcesOf([{ provider: credential.provider, kind, priority: 0, ...(host ? { host } : {}) }]);
	return `${source!.service} ${source!.kind}`;
}

/**
 * Where a model comes from, for its name: "Anthropic sub, fallback api". First what CLIProxyAPI may answer with (the
 * credentials at the highest priority, joined by "or" when they differ), then what it falls back to, highest priority
 * first. "sub" is a subscription login, "api" an API key; a service is named again only when it changes. Undefined
 * without credentials.
 */
export function sourceLabel(accounts: Account[]): string | undefined {
	if (accounts.length === 0) return undefined;
	const likely = likelyAccounts(accounts);
	const first = sourcesOf(likely);
	const taken = new Set(first.map((source) => JSON.stringify([source.service, source.kind])));
	const fallbacks = sourcesOf(
		accounts.filter((account) => !likely.includes(account)).sort((a, b) => priorityOf(b) - priorityOf(a)),
	).filter((source) => !taken.has(JSON.stringify([source.service, source.kind])));

	let named: string | undefined;
	const say = (source: Source): string => {
		const text = source.service === named ? source.kind : `${source.service} ${source.kind}`;
		named = source.service;
		return text;
	};
	const label = first.map(say).join(" or ");
	return fallbacks.length > 0 ? `${label}, fallback ${fallbacks.map(say).join(", ")}` : label;
}

/** The gateway's list with its accounts, as read. */
export interface ListedRows {
	/** HTTP 200 with a list. */
	read: boolean;
	/** The list's models. Their `accounts` are Provimux's contract 2, or absent: a list that is not contract 2 has none. */
	rows: unknown[];
	/** The HTTP status of a list that was not read; absent where it answered 200 without a list. */
	status?: number;
}

/**
 * `GET /v1/models?include=entries`, Provimux's contract 2 (pmx.4 or later): per model and account, the entries its
 * answers named, the entry it expects and what it adds. A gateway that does not serve contract 2 (an older Provimux, a
 * plain CLIProxyAPI) answers its plain list, or with its own accounts: its models are read, and none of its accounts,
 * so it names no entry and every value is unknown.
 */
export async function fetchListedRows(
	plainModelsUrl: string,
	apiKey: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<ListedRows> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const response = await fetch(`${plainModelsUrl}?include=entries`, {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!response.ok) return { read: false, rows: [], status: response.status };
	const body: unknown = await response.json().catch(() => undefined);
	const list = isRecord(body) ? body : undefined;
	// An answer with no list: not a status to report.
	if (!Array.isArray(list?.data)) return { read: false, rows: [] };
	const rows: unknown[] = list.data;
	if (list.contract === 2) return { read: true, rows };
	return { read: true, rows: rows.map((row) => (isRecord(row) ? withoutAccounts(row) : row)) };
}

/** A model of a list that is not contract 2, without the accounts it may carry. */
function withoutAccounts(row: Record<string, unknown>): Record<string, unknown> {
	const { accounts: _accounts, ...rest } = row;
	return rest;
}

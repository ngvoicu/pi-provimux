/**
 * Provimux's model list in contract 2 (`GET /v1/models?include=entries`), as Provimux serves it (provimux
 * `.github/provimux/design/prices-and-cache.md` 5.2, schema `prices-and-cache/openapi.yaml`: ModelList.contract,
 * Account.expected, Account.adds): `"contract": 2` on the list; on each row with an `account` marker, `answered`
 * (newest first, at most four, `{ entry, on }`), `expected` (an entry or null, never a guess) and `adds` (`{}` where it
 * adds nothing, null where what it adds is unknown). No price, lifetime or limit anywhere.
 */

/** A row as a test states it: the entries its answers named (newest first), and what else the row says. */
export interface RowSpec {
	provider?: string;
	kind?: "oauth" | "apikey";
	priority?: number;
	host?: string;
	/** The marker; left out (`null`) where the operator turned the statement off: then no answered, expected or adds. */
	account?: string | null;
	/** The entries the answers named, newest first; `null`: an answer that named the account and no entry. */
	answered?: Array<string | null>;
	expected?: string | null;
	/** What it adds; null: unknown (a payload rule can reach the request's cache fields). */
	adds?: Record<string, string> | null;
}

/** A marker of the form Provimux gives one (`a.` and 20 base-32 letters), different for every seed. */
export function marker(seed: string): string {
	const letters = "abcdefghijklmnopqrstuvwxyz234567";
	let hash = 2166136261;
	let out = "";
	for (let i = 0; out.length < 20; i++) {
		hash = Math.imul(hash ^ (seed.charCodeAt(i % Math.max(seed.length, 1)) || i), 16777619) >>> 0;
		out += letters[(hash >>> (i % 27)) & 31];
	}
	return `a.${out}`;
}

/** One account row as Provimux serves it in contract 2. */
export function accountRow(spec: RowSpec, seed = "row") {
	const kind = spec.kind ?? "oauth";
	const provider = spec.provider ?? (kind === "oauth" ? "codex" : "openai-compatible");
	const row: Record<string, unknown> = { provider, kind, priority: spec.priority ?? 0 };
	if (spec.host) row.host = spec.host;
	if (spec.account === null) return row;
	row.account = spec.account ?? marker(`${seed}/${provider}/${kind}/${spec.host ?? ""}`);
	row.answered = (spec.answered ?? []).slice(0, 4).map((entry) => ({ entry, on: "2026-12-01" }));
	row.expected = spec.expected ?? null;
	row.adds = spec.adds === null ? null : { ...(spec.adds ?? {}) };
	return row;
}

/** A model of the list: its id, owner and account rows. */
export interface ModelSpec {
	id: string;
	owned_by?: string;
	accounts?: RowSpec[];
}

/** The whole list as Provimux answers `/v1/models?include=entries`. */
export function provimuxList(models: ModelSpec[]) {
	return {
		object: "list",
		contract: 2,
		data: models.map((model) => ({
			id: model.id,
			object: "model",
			created: 0,
			owned_by: model.owned_by ?? "openai",
			accounts: (model.accounts ?? []).map((row, index) => accountRow(row, `${model.id}#${index}`)),
		})),
	};
}

/** Whether a `/v1/models?include=…` URL asks for contract 2 (`entries`); case-insensitive, combinable. */
export function includeOf(url: string): "entries" | undefined {
	const query = url.split("?")[1];
	if (!query || !/\/v1\/models\?/.test(url)) return undefined;
	const values = new URLSearchParams(query)
		.getAll("include")
		.flatMap((value) => value.split(","))
		.map((value) => value.trim().toLowerCase());
	return values.includes("entries") ? "entries" : undefined;
}

/**
 * A row a test wrote in the wire's own words, completed to what Provimux serves in contract 2: a marker where it has
 * none (`account: null` on the row: the statement turned off, no answered/expected/adds), `priority`, `answered` (`[]`),
 * `expected` (`null`) and `adds` (`{}`) where missing.
 */
export function servedRow(row: unknown, seed: string): Record<string, unknown> {
	const { expected, adds, account, ...rest } = row as Record<string, unknown>;
	const served: Record<string, unknown> = { priority: 0, ...rest };
	if (account === null) {
		delete served.answered;
		return served;
	}
	served.account =
		typeof account === "string" ? account : marker(`${seed}/${String(rest.provider)}/${String(rest.kind)}`);
	served.answered = Array.isArray(rest.answered) ? rest.answered : [];
	served.expected = expected ?? null;
	served.adds = adds === undefined ? {} : adds;
	return served;
}

/** Rows a test wrote, as served (see `servedRow`). */
export const servedRows = (rows: readonly unknown[], seed: string) =>
	rows.map((row, index) => servedRow(row, `${seed}#${index}`));

/**
 * A list a test wrote loosely, as Provimux serves it in contract 2: `object` on the list and on each model, `contract: 2`,
 * and each model's rows completed by `servedRow`.
 */
export function served(list: { data: unknown[]; [key: string]: unknown }) {
	const { contract: _contract, object: _object, data, ...rest } = list;
	return {
		object: "list",
		...rest,
		contract: 2,
		data: data.map((item) => {
			if (typeof item !== "object" || item === null) return item;
			const model = item as Record<string, unknown>;
			return {
				object: "model",
				...model,
				...(Array.isArray(model.accounts) ? { accounts: servedRows(model.accounts, String(model.id)) } : {}),
			};
		}),
	};
}

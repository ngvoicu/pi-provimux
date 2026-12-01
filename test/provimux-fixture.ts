/**
 * Provimux's model list in contract 2 (`GET /v1/models?include=entries`), as Provimux serves it (provimux
 * `.github/provimux/design/prices-and-cache.md` 5.2, schema `prices-and-cache/openapi.yaml`: ModelList.contract,
 * Account.expected, Account.adds): `"contract": 2` on the list; on each row with an `account` marker, `answered`
 * (newest first, at most four, `{ entry, on }`), `expected` (an entry or null, never a guess) and `adds` (`{}` where it
 * adds nothing). No price, lifetime or limit anywhere. `include=accounts` serves the same rows without the two keys
 * and without `contract`.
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
	adds?: Record<string, string>;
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

/** One account row as Provimux serves it for `include` (`entries`: contract 2; `accounts`: without its two keys). */
export function accountRow(spec: RowSpec, include: "entries" | "accounts" = "entries", seed = "row") {
	const kind = spec.kind ?? "oauth";
	const provider = spec.provider ?? (kind === "oauth" ? "codex" : "openai-compatible");
	const row: Record<string, unknown> = { provider, kind, priority: spec.priority ?? 0 };
	if (spec.host) row.host = spec.host;
	if (spec.account === null) return row;
	row.account = spec.account ?? marker(`${seed}/${provider}/${kind}/${spec.host ?? ""}`);
	row.answered = (spec.answered ?? []).slice(0, 4).map((entry) => ({ entry, on: "2026-12-01" }));
	if (include === "entries") {
		row.expected = spec.expected ?? null;
		row.adds = { ...(spec.adds ?? {}) };
	}
	return row;
}

/** A model of the list: its id, owner and account rows. */
export interface ModelSpec {
	id: string;
	owned_by?: string;
	accounts?: RowSpec[];
}

/** The whole list as Provimux answers `/v1/models?include=<include>`. */
export function provimuxList(models: ModelSpec[], include: "entries" | "accounts" = "entries") {
	return {
		object: "list",
		...(include === "entries" ? { contract: 2 } : {}),
		data: models.map((model) => ({
			id: model.id,
			object: "model",
			created: 0,
			owned_by: model.owned_by ?? "openai",
			accounts: (model.accounts ?? []).map((row, index) => accountRow(row, include, `${model.id}#${index}`)),
		})),
	};
}

/** Which list a `/v1/models?include=…` URL asks for; undefined for any other URL. Case-insensitive, combinable. */
export function includeOf(url: string): "entries" | "accounts" | undefined {
	const query = url.split("?")[1];
	if (!query || !/\/v1\/models\?/.test(url)) return undefined;
	const values = new URLSearchParams(query)
		.getAll("include")
		.flatMap((value) => value.split(","))
		.map((value) => value.trim().toLowerCase());
	if (values.includes("entries")) return "entries";
	if (values.includes("accounts") || values.includes("figures")) return "accounts";
	return undefined;
}

/**
 * A row a test wrote in the wire's own words, completed to what Provimux serves for `include`: a marker where it has
 * none (`account: null` on the row: the statement turned off, no answered/expected/adds), `priority` and `answered`
 * (`[]`) where missing; on `entries`, `expected` (`null`) and `adds` (`{}`) where missing; on `accounts`, neither.
 */
export function servedRow(row: unknown, include: "entries" | "accounts", seed: string): Record<string, unknown> {
	const { expected, adds, account, ...rest } = row as Record<string, unknown>;
	const served: Record<string, unknown> = { priority: 0, ...rest };
	if (account === null) {
		delete served.answered;
		return served;
	}
	served.account =
		typeof account === "string" ? account : marker(`${seed}/${String(rest.provider)}/${String(rest.kind)}`);
	served.answered = Array.isArray(rest.answered) ? rest.answered : [];
	if (include === "entries") {
		served.expected = expected ?? null;
		served.adds = adds ?? {};
	}
	return served;
}

/** Rows a test wrote, as served (see `servedRow`). */
export const servedRows = (rows: readonly unknown[], include: "entries" | "accounts", seed: string) =>
	rows.map((row, index) => servedRow(row, include, `${seed}#${index}`));

/**
 * A list a test wrote loosely, as Provimux serves it for `include`: `object` on the list and on each model, `contract: 2`
 * on `entries` only (none on `accounts`), and each model's rows completed by `servedRow`.
 */
export function served(list: { data: unknown[]; [key: string]: unknown }, include: "entries" | "accounts" = "entries") {
	const { contract: _contract, object: _object, data, ...rest } = list;
	return {
		object: "list",
		...rest,
		...(include === "entries" ? { contract: 2 } : {}),
		data: data.map((item) => {
			if (typeof item !== "object" || item === null) return item;
			const model = item as Record<string, unknown>;
			return {
				object: "model",
				...model,
				...(Array.isArray(model.accounts)
					? { accounts: servedRows(model.accounts, include, String(model.id)) }
					: {}),
			};
		}),
	};
}

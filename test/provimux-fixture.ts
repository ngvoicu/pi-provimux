/**
 * Provimux Protocol 3 test fixture helpers:
 * - `GET /v1/models` with `X-Provimux-Protocol: 3` -> `{ object: "list", gateway_protocol: 3, data: [...] }`
 * - Each account row carries `{ provider, kind, priority, host, forecast }` (with `forecast: null` when disclosure is withheld)
 * - Protocol-3 `AnsweredAttempt` payload, SSE frame, and WebSocket sideband frame helpers.
 */
import type { AnsweredAttempt, ClaudeTtl, Ref, WriteTokens } from "../extensions/readings/types.ts";

/** A row as a test states it: the entries its answers named (newest first), and what else the row says. */
export interface RowSpec {
	provider?: string;
	kind?: "oauth" | "apikey" | "unknown";
	priority?: number;
	host?: string | null;
	/** The marker; `null` where disclosure is withheld (`forecast: null`). */
	account?: string | null;
	/** The entries the answers named, newest first. */
	answered?: Array<string | null>;
	expected?: string | null;
	/** What it adds; `null` when unknown (gateway payload rule can reach cache fields). */
	adds?: Record<string, string> | null;
	/** Account billing mode for forecasts (`"included"`, `"usage_credits"`, or `null`). */
	billing_mode?: string | null;
}

/** A marker of the form Provimux emits (`a.` and 20 base-32 chars), deterministic for every seed. */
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

/** One account row as Provimux serves it in Protocol 3. */
export function accountRow(spec: RowSpec, seed = "row", model = "test-model") {
	const kind = spec.kind ?? "oauth";
	const provider = spec.provider ?? (kind === "oauth" ? "codex" : "openai-compatible");
	const base = {
		provider,
		kind,
		priority: spec.priority ?? 0,
		host: spec.host ?? null,
	};
	if (spec.account === null) return { ...base, forecast: null };
	const answered = (spec.answered ?? []).filter(
		(entry): entry is string => typeof entry === "string" && entry.includes("/"),
	);
	const adds =
		spec.adds === null
			? null
			: Object.fromEntries(Object.entries(spec.adds ?? {}).filter(([, v]) => v === "5m" || v === "1h"));
	return {
		...base,
		forecast: {
			gateway_protocol: 3,
			account: spec.account ?? marker(`${seed}/${provider}/${kind}/${spec.host ?? ""}`),
			model,
			answered,
			expected: spec.expected ?? null,
			adds,
			billing_mode: spec.billing_mode ?? null,
		},
	};
}

/** A model of the list: its id, owner and account rows. */
export interface ModelSpec {
	id: string;
	owned_by?: string;
	accounts?: RowSpec[];
}

/** The whole list as Provimux answers `GET /v1/models` with `X-Provimux-Protocol: 3`. */
export function provimuxList(models: ModelSpec[]) {
	return {
		object: "list",
		gateway_protocol: 3,
		data: models.map((model) => ({
			id: model.id,
			object: "model",
			created: 0,
			owned_by: model.owned_by ?? "openai",
			accounts: (model.accounts ?? []).map((row, index) => accountRow(row, `${model.id}#${index}`, model.id)),
		})),
	};
}

/** Whether an HTTP request carried `X-Provimux-Protocol: 3`. */
export function hasProtocol3Header(headers: unknown): boolean {
	if (!headers) return false;
	if (headers instanceof Headers) return headers.get("x-provimux-protocol")?.trim() === "3";
	if (typeof headers === "object") {
		for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
			if (k.toLowerCase() === "x-provimux-protocol") {
				const raw = Array.isArray(v) ? v[0] : v;
				return String(raw ?? "").trim() === "3";
			}
		}
	}
	return false;
}

/**
 * Convert shorthand test account rows (either already Protocol 3 `{ forecast }` or shorthand `RowSpec`) into valid Protocol 3.
 */
export function servedRow(row: unknown, seed: string, model = "test-model"): Record<string, unknown> {
	const rec = row as Record<string, unknown>;
	if (Object.hasOwn(rec, "forecast")) {
		return {
			priority: 0,
			host: null,
			...rec,
		};
	}
	const answeredRaw = Array.isArray(rec.answered)
		? rec.answered.map((item) =>
				typeof item === "string"
					? item
					: item && typeof item === "object" && typeof (item as { entry?: unknown }).entry === "string"
						? (item as { entry: string }).entry
						: null,
			)
		: [];
	return accountRow(
		{
			provider: typeof rec.provider === "string" ? rec.provider : undefined,
			kind: rec.kind === "oauth" || rec.kind === "apikey" || rec.kind === "unknown" ? rec.kind : undefined,
			priority: typeof rec.priority === "number" ? rec.priority : undefined,
			host: typeof rec.host === "string" ? rec.host : null,
			account: rec.account === null ? null : typeof rec.account === "string" ? rec.account : undefined,
			answered: answeredRaw,
			expected: typeof rec.expected === "string" ? rec.expected : null,
			adds: rec.adds === null ? null : (rec.adds as Record<string, string> | undefined),
			billing_mode: typeof rec.billing_mode === "string" ? rec.billing_mode : null,
		},
		seed,
		model,
	);
}

export const servedRows = (rows: readonly unknown[], seed: string, model = "test-model") =>
	rows.map((row, index) => servedRow(row, `${seed}#${index}`, model));

/** Convert a shorthand model list into a valid Protocol 3 `GET /v1/models` body. */
export function served(list: { data: unknown[]; [key: string]: unknown }) {
	const { contract: _contract, gateway_protocol: _gp, object: _object, data, ...rest } = list;
	return {
		object: "list",
		...rest,
		gateway_protocol: 3,
		data: data.map((item) => {
			if (typeof item !== "object" || item === null) return item;
			const model = item as Record<string, unknown>;
			const id = String(model.id ?? "test-model");
			return {
				object: "model",
				...model,
				...(Array.isArray(model.accounts) ? { accounts: servedRows(model.accounts, id, id) } : {}),
			};
		}),
	};
}

/** Build a valid Protocol 3 `AnsweredAttempt` receipt payload. */
export function answeredAttempt(
	overrides: Partial<{
		request_id: string;
		attempt_id: string;
		account: string;
		entry: Ref | null;
		api: string | null;
		billing_mode: string | null;
		block_ttls: readonly (ClaudeTtl | null)[] | null;
		write_tokens: WriteTokens | null;
	}> = {},
): AnsweredAttempt {
	return {
		gateway_protocol: 3,
		request_id: overrides.request_id ?? "req-1",
		attempt_id: overrides.attempt_id ?? "att-1",
		account: overrides.account ?? marker("default-account"),
		entry: overrides.entry === undefined ? ("anthropic/claude-fable-5-2" as Ref) : overrides.entry,
		api: overrides.api === undefined ? "messages" : overrides.api,
		billing_mode: overrides.billing_mode === undefined ? null : overrides.billing_mode,
		block_ttls: overrides.block_ttls === undefined ? null : overrides.block_ttls,
		write_tokens: overrides.write_tokens === undefined ? null : overrides.write_tokens,
	};
}

/** Format an SSE `event: provimux.answered_attempt` frame. */
export function sseAnsweredFrame(attempt: unknown): string {
	return `event: provimux.answered_attempt\ndata: ${JSON.stringify(attempt)}\n\n`;
}

/** Format a Codex WebSocket `{"type":"provimux.answered_attempt","data":...}` frame. */
export function wsAnsweredFrame(attempt: unknown): string {
	return JSON.stringify({ type: "provimux.answered_attempt", data: attempt });
}

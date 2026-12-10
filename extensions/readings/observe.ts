import { evaluateReading } from "./evaluate.ts";
import { match, normalizeFacts, type Raw } from "./select.ts";
import * as T from "./types.ts";
import * as V from "./validate.ts";

type AttemptKey = Pick<T.AnsweredAttempt, "request_id" | "attempt_id" | "account" | "entry">;

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function atPointer(val: unknown, path: string): unknown {
	for (const p of path.split("/").slice(1)) {
		const k = p.replaceAll("~1", "/").replaceAll("~0", "~");
		val = V.isObj(val) && Object.hasOwn(val, k) ? val[k] : undefined;
	}
	return val;
}

export function observeCacheBody(rd: T.Reading, facts: Raw, body: unknown, block?: unknown): Partial<T.RequestFacts> {
	if (!V.isObj(body)) return {};
	const norm = normalizeFacts(facts);
	if (rd.provider === "vercel")
		return {
			request_option: body.caching === "auto" ? "caching:auto" : "caching:other",
			cache_hint: V.isStr(body.cache_ttl) ? body.cache_ttl : "none",
		};
	if (rd.provider === "openai" && norm.api === "responses") {
		const ttl = atPointer(block, "/prompt_cache_breakpoint/ttl") ?? atPointer(body, "/prompt_cache_options/ttl");
		return { cache_hint: V.isStr(ttl) ? ttl : "none" };
	}
	const opts = [...(rd.controls["cache.retention"].options ?? [])].sort(
		(a, b) => b.settings.length - a.settings.length,
	);
	const hit = opts.find(
		({ when, settings }) =>
			settings.length > 0 &&
			match(when, norm) === true &&
			settings.every(
				(s) => s.location === "body" && atPointer(s.scope === "request" ? body : block, s.path) === s.value,
			),
	);
	return { cache_hint: hit?.value ?? "none" };
}

export function captureBlockTtls(body: unknown): T.AnsweredAttempt["block_ttls"] {
	if (!V.isObj(body)) return null;
	const slots = [
		body,
		...arr(body.tools),
		...arr(body.system),
		...arr(body.messages).flatMap((m) => (V.isObj(m) ? arr(m.content) : [])),
	];
	return slots.flatMap((slot) => {
		if (!V.isObj(slot) || !Object.hasOwn(slot, "cache_control")) return [];
		const m = slot.cache_control;
		if (!V.isObj(m) || m.type !== "ephemeral") return [null];
		return [Object.hasOwn(m, "ttl") ? (V.isClaudeTtl(m.ttl) ? m.ttl : null) : "5m"];
	});
}

export function forecastClaudeBlock(
	fc: T.AccountForecast,
	blk: T.ClaudeBlock,
): { cache_hint?: string; unknown_rewrite: boolean } {
	if (blk.ttl && blk.preserved) return { cache_hint: blk.ttl, unknown_rewrite: false };
	if (!blk.preserved || fc.adds === null) return { unknown_rewrite: true };
	const add = fc.adds["cache.retention"];
	if (add && blk.eligible === null) return { unknown_rewrite: true };
	return { cache_hint: add && blk.eligible ? add : (blk.client_default ?? "none"), unknown_rewrite: false };
}

export function observeClaudeAnswer(
	att: AttemptKey & Pick<T.AnsweredAttempt, "api" | "write_tokens">,
	obs: T.ClaudeObservation,
): T.AnsweredAttempt {
	const ok = (v: string | null) =>
		v?.trim().toLowerCase() === "allowed" || v?.trim().toLowerCase() === "allowed_warning";
	const billing_mode = !obs.credential_attributed
		? null
		: ok(obs.status)
			? "included"
			: obs.status?.trim().toLowerCase() === "rejected" && ok(obs.overage)
				? "usage_credits"
				: null;
	return V.parseAnsweredAttempt({ ...att, gateway_protocol: 3, billing_mode, block_ttls: captureBlockTtls(obs.body) });
}

export function settleClaudeWrite(
	rd: T.Reading,
	facts: Raw,
	genAt: string,
	ans: AttemptKey,
	rec: T.AnsweredAttempt,
	total: number | null,
): T.ClaudeSettled {
	const same =
		ans.request_id === rec.request_id &&
		ans.attempt_id === rec.attempt_id &&
		ans.account === rec.account &&
		ans.entry === rec.entry &&
		rec.entry === `${rd.provider}/${rd.model}`;
	if (!same) return { settled_mode: null, billing: null, block_ttls: null, write_tokens: null, write_usd: null };
	const { block_ttls, billing_mode } = rec,
		actual = { ...facts, api: rec.api, billing_mode };
	const billing = evaluateReading(rd, actual, genAt).billing;
	let write_tokens = rec.write_tokens;
	if (total !== null && block_ttls?.length && block_ttls[0] !== null && block_ttls.every((t) => t === block_ttls[0])) {
		const ttl = block_ttls[0]!,
			other = ttl === "5m" ? "1h" : "5m";
		if ((write_tokens?.[ttl] ?? total) === total && (write_tokens?.[other] ?? 0) === 0)
			write_tokens = { "5m": 0, "1h": 0, [ttl]: total };
	}
	let write_usd: number | null = write_tokens === null ? null : 0;
	for (const ttl of T.CLAUDE_TTLS) {
		if (write_usd === null) break;
		const count = write_tokens?.[ttl];
		if (count === 0) continue;
		const rate = evaluateReading(rd, { ...actual, cache_hint: ttl }, genAt).price[3] ?? null;
		write_usd = count == null || rate === null ? null : write_usd + (count * rate) / 1_000_000;
	}
	return { settled_mode: billing_mode, billing, block_ttls, write_tokens, write_usd };
}

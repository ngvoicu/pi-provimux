import { evaluateReading } from "./evaluate.ts";
import { forecastClaudeBlock } from "./observe.ts";
import { match, normalizeFacts, type Raw } from "./select.ts";
import type * as T from "./types.ts";
import * as V from "./validate.ts";

type Cand = { ref: T.Ref | null; ev: T.EvalResult | null; rd: T.Reading | null; tiers: string[] | null; i: number };
export type CombineRouteOptions = { facts: Raw; client?: string | null; claudeBlock?: T.ClaudeBlock };

export function compareCodePoints(a: string, b: string): number {
	for (let i = 0, j = 0; ; ) {
		if (i >= a.length || j >= b.length) return a.length - i - (b.length - j);
		const ca = a.codePointAt(i)!,
			cb = b.codePointAt(j)!;
		if (ca !== cb) return ca - cb;
		i += ca > 0xffff ? 2 : 1;
		j += cb > 0xffff ? 2 : 1;
	}
}

const smallest = (xs: readonly (number | null)[]) =>
	xs.length === 0 || xs.some((v) => v === null) ? null : Math.min(...(xs as number[]));
const agreed = <X>(xs: readonly (X | null)[]): X | null => {
	const f = xs[0];
	return f == null ? null : xs.every((v) => v !== null && V.structuralKey(v) === V.structuralKey(f)) ? f : null;
};
const intersect = (ls: readonly (readonly string[] | null)[]): string[] | null => {
	const [f, ...rest] = ls;
	if (!f || rest.some((l) => l === null)) return null;
	const os = rest as (readonly string[])[];
	if (f.length === 0 && os.every((l) => l.length === 0)) return [];
	const out = [...new Set(f)].filter((x) => os.every((l) => l.includes(x)));
	return out.length > 0 ? out : null;
};
const tiersOf = (rd: T.Reading, f: T.RequestFacts): string[] | null => {
	const c = rd.controls.service_tier;
	return c.support === "unsupported"
		? []
		: c.support !== "supported" || c.options === null
			? null
			: [...new Set(c.options.filter((o) => match(o.when, f) === true).map((o) => o.value))].sort();
};

export function combineRoute(
	cat: T.ReadingsCatalog,
	accounts: readonly T.RouteAccount[],
	opts: CombineRouteOptions,
): T.RouteEstimate {
	const genAt = cat.snapshot?.generated_at ?? null,
		client = opts.client ?? null,
		cs: Cand[] = [];
	const addUnk = () => cs.push({ ref: null, ev: null, rd: null, tiers: null, i: cs.length });
	for (const { forecast: f } of accounts) {
		const refs = !f ? [] : f.answered.length > 0 ? [...new Set(f.answered)] : f.expected !== null ? [f.expected] : [];
		if (!f || refs.length === 0) {
			addUnk();
			continue;
		}
		for (const ref of refs) {
			const rd = genAt ? cat.lookup(ref) : undefined;
			if (!rd || !genAt) {
				addUnk();
				continue;
			}
			const cf: Record<string, unknown> = { ...opts.facts, billing_mode: f.billing_mode ?? undefined };
			let unk = false;
			if (cf.api === "messages" && opts.claudeBlock) {
				const cb = forecastClaudeBlock(f, opts.claudeBlock);
				unk = cb.unknown_rewrite;
				if (!unk && cb.cache_hint !== undefined) cf.cache_hint = cb.cache_hint;
			} else if (f.adds === null) unk = true;
			else if (f.adds["cache.retention"] && (cf.cache_hint == null || cf.cache_hint === "none"))
				cf.cache_hint = f.adds["cache.retention"];
			cs.push({
				ref,
				ev: evaluateReading(rd, cf, genAt, client, unk),
				rd,
				tiers: tiersOf(rd, normalizeFacts(cf)),
				i: cs.length,
			});
		}
	}
	const cmpOptDesc = (a: number | null, b: number | null, nullFirst: boolean) =>
		a === b ? 0 : a === null ? (nullFirst ? -1 : 1) : b === null ? (nullFirst ? 1 : -1) : b - a;
	const win =
		cs.length > 0 && cs.every((c) => c.ev !== null && c.ev.price[0] !== null)
			? [...cs].sort(
					(a, b) =>
						b.ev!.price[0]! - a.ev!.price[0]! ||
						cmpOptDesc(a.ev!.price[1], b.ev!.price[1], false) ||
						compareCodePoints(a.ref!, b.ref!) ||
						cmpOptDesc(a.ev!.price[3], b.ev!.price[3], true) ||
						a.i - b.i,
				)[0]!
			: null;
	const iw = smallest(cs.map((c) => c.ev?.limits.input_window ?? null)),
		mo = smallest(cs.map((c) => c.ev?.limits.max_output ?? null));
	const from_listing: ("input_window" | "max_output")[] = [];
	if (iw !== null && cs.some((c) => c.rd?.limit_notes.input_window.source === "listing"))
		from_listing.push("input_window");
	if (mo !== null && cs.some((c) => c.rd?.limit_notes.max_output.source === "listing"))
		from_listing.push("max_output");
	return {
		entries: [...new Set(cs.flatMap((c) => (c.ref ? [c.ref] : [])))],
		access: agreed(cs.map((c) => c.ev?.access ?? null)),
		billing: agreed(cs.map((c) => c.ev?.billing ?? null)),
		reference: win ? win.ev!.reference : null,
		price: win ? win.ev!.price : [null, null, null, null],
		input_window: iw,
		max_output: mo,
		retention_s: smallest(cs.map((c) => c.ev?.retention_s ?? null)),
		rely_on_s: smallest(cs.map((c) => c.ev?.rely_on_s ?? null)),
		effort_levels: intersect(cs.map((c) => c.ev?.registration.effort_levels ?? null)),
		effort_default: agreed(cs.map((c) => c.ev?.registration.effort_default ?? null)),
		effort_updates: agreed(cs.map((c) => c.ev?.registration.effort_updates ?? null)),
		input_kinds: intersect(cs.map((c) => c.ev?.registration.input_kinds ?? null)),
		service_tiers: agreed(cs.map((c) => c.tiers)),
		from_listing,
		ambiguous: cs.length > 1 || cs.some((c) => c.ref === null),
	};
}

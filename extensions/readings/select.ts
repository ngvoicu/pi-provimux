import * as T from "./types.ts";
import * as V from "./validate.ts";

type Fact = (typeof T.FACT_KEYS)[number];
export type Raw = Readonly<Record<string, unknown>>;

const DAY_MS = 86_400_000,
	FIRST_DAY = Date.parse("0000-01-01"),
	LAST_DAY = Date.parse("9999-12-31");

export function normalizeFacts(input: Raw): T.RequestFacts {
	const out: Record<string, unknown> = {};
	for (const k of T.FACT_KEYS) {
		const v = input[k];
		const ok =
			v != null &&
			(k === "batch"
				? typeof v === "boolean"
				: k === "input_tokens"
					? V.isNonNegInt(v)
					: k === "request_option"
						? V.isRequestOption(v)
						: k === "at"
							? V.isInstant(v)
							: V.isStr(v));
		if (ok) out[k] = v;
	}
	return out as T.RequestFacts;
}

const tests = (w: T.When, k: Fact) =>
	k === "input_tokens"
		? w.context_tokens_gt !== undefined
		: k === "at"
			? w.date_range !== undefined || w.utc_window !== undefined
			: w[k] !== undefined;

function matchesFact(w: T.When, f: T.RequestFacts, k: Fact): boolean {
	if (k === "input_tokens") return f.input_tokens! > w.context_tokens_gt!;
	if (k !== "at") return f[k] === w[k];
	const day = f.at!.slice(0, 10),
		r = w.date_range;
	if (r && ((r.from !== null && day < r.from) || (r.until !== null && day >= r.until))) return false;
	const u = w.utc_window;
	if (!u) return true;
	const d = new Date(f.at!),
		min = d.getUTCHours() * 60 + d.getUTCMinutes();
	return u.days.includes(d.getUTCDay() || 7) && min >= u.start && min < u.end;
}

export function match(when: T.When, facts: T.RequestFacts): boolean | null {
	let missing = false;
	for (const k of T.FACT_KEYS) {
		if (!tests(when, k)) continue;
		if (facts[k] === undefined) missing = true;
		else if (!matchesFact(when, facts, k)) return false;
	}
	return missing ? null : true;
}

function* instants(rows: readonly T.When[]): Generator<string> {
	const bounds = new Set([FIRST_DAY, LAST_DAY + DAY_MS]),
		mins = new Set([0]);
	for (const { date_range: dr, utc_window: uw } of rows) {
		if (dr?.from) bounds.add(Date.parse(dr.from));
		if (dr?.until) bounds.add(Date.parse(dr.until));
		if (uw) {
			mins.add(uw.start);
			if (uw.end < 1440) mins.add(uw.end);
		}
	}
	const days = [...bounds].sort((a, b) => a - b);
	for (let i = 0; i + 1 < days.length; i++) {
		for (let day = days[i]!; day < Math.min(days[i + 1]!, days[i]! + 7 * DAY_MS); day += DAY_MS) {
			for (const min of mins) yield new Date(day + min * 60_000).toISOString();
		}
	}
}

function reps(key: Fact, rows: readonly T.When[]): Iterable<string | boolean | number> {
	if (key === "at") return instants(rows);
	if (key === "batch") return [false, true];
	if (key === "input_tokens") {
		const ns = rows.flatMap(({ context_tokens_gt: n }) =>
			n === undefined || n >= Number.MAX_SAFE_INTEGER ? [] : [n + 1],
		);
		return new Set([0, ...ns]);
	}
	const lits = new Set(rows.flatMap((w) => (w[key] === undefined ? [] : [w[key]])));
	if (key === "request_option") {
		const o = T.REQUEST_OPTIONS.find((v) => !lits.has(v));
		return o === undefined ? lits : [...lits, o];
	}
	let o = "_";
	while (lits.has(o)) o += "_";
	return [...lits, o];
}

function selectFrom<X, U>(table: T.Table<X>, start: number, facts: T.RequestFacts, project: (v: X) => U): U | null {
	for (let i = start; i < table.length; i++) {
		const { when, value } = table[i]!,
			res = match(when, facts);
		if (res === false) continue;
		if (res === true) return project(value);
		const key = T.FACT_KEYS.find((name) => facts[name] === undefined && tests(when, name))!;
		let out: U | null = null,
			sig: string | undefined;
		const tail = table.slice(i).map((r) => r.when);
		for (const rep of reps(key, tail)) {
			const cand = selectFrom(table, i, { ...facts, [key]: rep }, project),
				next = V.structuralKey(cand);
			if (sig !== undefined && next !== sig) return null;
			out = cand;
			sig = next;
		}
		return out;
	}
	return null;
}

export function select<X>(table: T.Table<X>, facts: Raw): X | null;
export function select<X, U>(table: T.Table<X>, facts: Raw, project: (v: X) => U): U | null;
export function select<X, U>(table: T.Table<X>, facts: Raw, project?: (v: X) => U): X | U | null {
	return selectFrom<X, X | U>(table, 0, normalizeFacts(facts), project ?? ((v) => v));
}

export function price<X, U>(table: T.Table<X>, input: Raw, generatedAt: string, meter: (v: X) => U): U | null {
	const f = normalizeFacts(input);
	return f.at === undefined || V.instantKey(f.at) < V.instantKey(generatedAt) ? null : selectFrom(table, 0, f, meter);
}

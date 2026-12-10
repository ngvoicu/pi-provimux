import { type ClaudeTtl, type Instant, PROVIDER_RE, REQUEST_OPTIONS, type Ref, type RequestOption } from "./types.ts";

type S = string;
export type V = (v: unknown) => boolean;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const INST_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

export const isObj = (v: unknown): v is Record<S, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is S => typeof v === "string" && v.length > 0;
export const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const isProviderId = (v: unknown): v is S => typeof v === "string" && PROVIDER_RE.test(v);
export const isClaudeTtl = (v: unknown): v is ClaudeTtl => v === "5m" || v === "1h";
export const isRequestOption = (v: unknown): v is RequestOption =>
	typeof v === "string" && (REQUEST_OPTIONS as readonly S[]).includes(v);

export function splitRef(ref: S): { provider: S; model: S } | null {
	const i = ref.indexOf("/");
	return i > 0 && i < ref.length - 1 && PROVIDER_RE.test(ref.slice(0, i))
		? { provider: ref.slice(0, i), model: ref.slice(i + 1) }
		: null;
}
export const isRef = (v: unknown): v is Ref => typeof v === "string" && splitRef(v) !== null;

export function isDay(v: unknown): v is S {
	const m = typeof v === "string" ? DAY_RE.exec(v) : null;
	if (!m) return false;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
	const dt = new Date(0);
	dt.setUTCFullYear(y, mo - 1, d);
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export const isInstant = (v: unknown): v is Instant => {
	const m = typeof v === "string" ? INST_RE.exec(v) : null;
	return !!m && isDay(m[1]) && Number(m[2]) <= 23 && Number(m[3]) <= 59 && Number(m[4]) <= 59;
};

export function instantKey(at: S): S {
	const [w, f = ""] = at.slice(0, -1).split(".");
	return `${w!.length === 16 ? `${w}:00` : w}.${f.replace(/0+$/, "")}`;
}

export function structuralKey(v: unknown): S {
	if (Array.isArray(v)) return `[${v.map(structuralKey).join(",")}]`;
	if (isObj(v))
		return `{${Object.entries(v)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, x]) => `${JSON.stringify(k)}:${structuralKey(x)}`)
			.join(",")}}`;
	return JSON.stringify(v);
}

export const pos = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
export const bool = (v: unknown): v is boolean => typeof v === "boolean";
export const mon: V = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
export const pnum: V = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v > 0);
export const q =
	(f: V): V =>
	(v) =>
		v === null || f(v);
export const a =
	(f: V, min = 0): V =>
	(v) =>
		Array.isArray(v) && v.length >= min && v.every(f);
export const r =
	(f: V): V =>
	(v) =>
		isObj(v) && Object.entries(v).every(([k, x]) => isStr(k) && f(x));
export const e =
	(...xs: readonly unknown[]): V =>
	(v) =>
		xs.includes(v);
export const o = (spec: Record<S, V>, closed = true): V => {
	const es = Object.entries(spec);
	return (v) =>
		isObj(v) &&
		(!closed || Object.keys(v).length === es.length) &&
		es.every(([k, f]) => Object.hasOwn(v, k) && f(v[k]));
};
export const p = (spec: Record<S, V>): V => o(spec, false);
export const json: V = (v) =>
	v === null ||
	bool(v) ||
	typeof v === "string" ||
	(typeof v === "number" && Number.isFinite(v)) ||
	(Array.isArray(v) && v.every(json)) ||
	(isObj(v) && Object.values(v).every(json));
export const qStr = q(isStr),
	qNn = q(isNonNegInt),
	qPos = q(pos),
	qBool = q(bool),
	strs = a(isStr),
	qStrs = q(strs),
	qDay = q(isDay),
	qRef = q(isRef);

export const check = <T>(v: unknown, fn: V, label: S): T => {
	if (!fn(v)) throw new Error(`Invalid v2 ${label}`);
	return v as T;
};

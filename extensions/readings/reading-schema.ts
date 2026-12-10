import {
	a,
	bool,
	check,
	e,
	isNonNegInt,
	isObj,
	isProviderId,
	isRef,
	isRequestOption,
	isStr,
	json,
	mon,
	o,
	p,
	pnum,
	pos,
	q,
	qBool,
	qDay,
	qNn,
	qPos,
	qStr,
	qStrs,
	r,
	strs,
	structuralKey,
	type V,
} from "./guards.ts";
import type { ControlOption, DateRange, Reading, Rule, UtcWindow, When } from "./types.ts";

type S = string;

const srcV = e("measured", "providers.dev", "provider-docs", "models.dev", "pi.dev", "listing");
const drV: V = (v) =>
	o({ from: qDay, until: qDay })(v) &&
	((v as DateRange).from !== null || (v as DateRange).until !== null) &&
	((v as DateRange).from === null ||
		(v as DateRange).until === null ||
		(v as DateRange).from! < (v as DateRange).until!);
const uwV: V = (v) =>
	o({
		days: a((d) => pos(d) && d <= 7, 1),
		start: (n) => isNonNegInt(n) && n <= 1439,
		end: (n) => pos(n) && n <= 1440,
	})(v) &&
	(v as UtcWindow).start < (v as UtcWindow).end &&
	new Set((v as UtcWindow).days).size === (v as UtcWindow).days.length;
const WSPEC: Record<S, V> = {
	billing_mode: isStr,
	api: isStr,
	service_tier: isStr,
	batch: bool,
	context_tokens_gt: isNonNegInt,
	region: isStr,
	cache_hint: isStr,
	request_option: isRequestOption,
	utc_window: uwV,
	date_range: drV,
};
const whenV: V = (v) =>
	isObj(v) && Object.entries(v).every(([k, x]) => Object.hasOwn(WSPEC, k) && (x === undefined || WSPEC[k]!(x)));

const predKey = (w: When): S => {
	const c: Record<S, unknown> = {};
	for (const [k, v] of Object.entries(w)) if (v !== undefined) c[k] = v;
	if (w.utc_window) c.utc_window = { ...w.utc_window, days: [...w.utc_window.days].sort((x, y) => x - y) };
	return structuralKey(c);
};

const tbl =
	(val: V): V =>
	(v) => {
		if (!Array.isArray(v)) return false;
		const seen = new Set<S>(),
			batches = new Map<S, boolean>();
		for (let i = 0; i < v.length; i++) {
			if (!o({ when: whenV, value: val })(v[i])) return false;
			const w = (v[i] as Rule<unknown>).when,
				k = predKey(w);
			if (seen.has(k) || (k === "{}" && i !== v.length - 1)) return false;
			seen.add(k);
			if (w.batch !== undefined) {
				const { batch, ...sc } = w,
					pk = predKey(sc);
				if (batches.has(pk) && batches.get(pk) !== batch) return false;
				batches.set(pk, batch);
			}
		}
		return true;
	};

const cardV = o({ input: mon, output: mon, cache_read: mon, cache_write: r(mon) });
const ratesV: V = (v) =>
	o({
		text: tbl(q(cardV)),
		other: a(o({ meter: isStr, currency: qStr, unit: qStr, per: pnum, rates: tbl(mon) })),
		withheld: a(o({ meter: isStr, when: whenV, reason: e("unsupported_condition"), fields: a(isStr, 1) })),
	})(v);
const refV: V = (v) =>
	(isObj(v) &&
		v.status === "known" &&
		Object.hasOwn(v, "ref") &&
		isRef(v.ref) &&
		Object.keys(v).every((k) => k === "status" || k === "ref" || k === "rates") &&
		(v.rates === undefined || ratesV(v.rates))) ||
	o({ status: e("unknown"), ref: e(null), reason: e("not_listed", "no_api_model", "not_established", "unpriced") })(v);
const modeV = o({ supported: qBool, min_tokens: qNn, max_breakpoints: qNn, targets: qStrs });
const apiV = o({
	effort_default: qStr,
	effort_updates: qBool,
	effort_levels: qStrs,
	cache: o({ implicit: modeV, explicit: modeV }),
});
const setV = o({
	location: e("header", "body", "query"),
	path: isStr,
	scope: e("request", "content_block"),
	value: json,
});
const ctrlV = (profs?: Record<S, unknown>): V =>
	o({
		support: e("supported", "unsupported", "unknown"),
		default: tbl(qStr),
		options: q(
			a(
				(x) =>
					o({ value: isStr, when: whenV, settings: a(setV), profile: qStr })(x) &&
					(!profs || (x as ControlOption).profile === null || Object.hasOwn(profs, (x as ControlOption).profile!)),
			),
		),
	});
const noteV = o({ source: q(srcV), date: qDay, at_least: bool, reason: qStr });
const limV = o({ context: qPos, input_cap: qPos, input_window: qPos, max_output: qPos });
const profV = p({ retention_s: qNn, rely_on_s: qNn, through: r(isNonNegInt) });
const cacheV = o({
	support: e("yes", "no", "unknown"),
	short_profile: qStr,
	long_profile: qStr,
	profiles: r(profV),
	regimes: tbl(qStr),
});
const pricingV = o({
	rates: ratesV,
	billing: tbl(q(e("per_use", "included"))),
	reference: q(refV),
	stamp: o({ source: q(srcV), date: qDay }),
	conditions: strs,
});
const offV = p({
	id: isStr,
	entry: q(o({ provider: isProviderId, model: isStr })),
	position: isNonNegInt,
	name: qStr,
	aliases: strs,
	variants: strs,
	input_modalities: qStrs,
	output_modalities: qStrs,
	reasoning: q(p({ supported: qBool, levels: qStrs })),
});
const readBase = p({
	provider: isProviderId,
	model: isStr,
	name: isStr,
	access: q(e("api", "subscription")),
	canonical_id: qStr,
	entry: bool,
	offers: a(offV),
	pi: a(o({ provider: isStr, sign_in: e("api_key", "login"), model: isStr })),
	limits: limV,
	limit_notes: o({ input_window: noteV, max_output: noteV }),
	modalities: o({ input: qStrs, output: qStrs }),
	recommended_api: qStr,
	apis: r(apiV),
	controls: o({ "cache.retention": isObj, service_tier: isObj }),
	cache: cacheV,
	pricing: pricingV,
});

export function isValidReading(v: unknown, prov: S): boolean {
	if (!readBase(v)) return false;
	const rd = v as Reading,
		profs = rd.cache.profiles;
	if (rd.provider !== prov || (rd.recommended_api !== null && !Object.hasOwn(rd.apis, rd.recommended_api)))
		return false;
	if (
		[rd.cache.short_profile, rd.cache.long_profile, ...rd.cache.regimes.map((x) => x.value)].some(
			(id) => id !== null && !Object.hasOwn(profs, id),
		)
	)
		return false;
	return ctrlV(profs)(rd.controls["cache.retention"]) && ctrlV()(rd.controls.service_tier);
}

export const parseWhen = (v: unknown): When => check(v, whenV, "When");

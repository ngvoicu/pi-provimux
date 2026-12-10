import {
	a,
	check,
	e,
	isClaudeTtl,
	isInstant,
	isObj,
	isProviderId,
	isRef,
	isStr,
	o,
	p,
	q,
	qDay,
	qNn,
	qRef,
	qStr,
	type V,
} from "./guards.ts";
import { isValidReading } from "./reading-schema.ts";
import type { AccountForecast, AnsweredAttempt, Meta, One, ProviderReadings, Snapshot, WriteTokens } from "./types.ts";

export {
	instantKey,
	isClaudeTtl,
	isDay,
	isInstant,
	isNonNegInt,
	isObj,
	isProviderId,
	isRef,
	isRequestOption,
	isStr,
	splitRef,
	structuralKey,
} from "./guards.ts";
export { parseWhen } from "./reading-schema.ts";

type S = string;

const snapV = o({ contract_version: e(2), dataset_version: isStr, generated_at: isInstant });
const metaV = p({
	contract_version: e(2),
	dataset_version: isStr,
	generated_at: isInstant,
	directory: o({
		providers: a(isProviderId),
		pi_routes: a(o({ pi_provider: isStr, api_key: q(a(isProviderId)), login: q(a(isProviderId)) })),
	}),
});
const wtV = o({ "5m": qNn, "1h": qNn });
const addsV: V = (v) =>
	v === null ||
	(isObj(v) &&
		Object.keys(v).every((k) => k === "cache.retention") &&
		(v["cache.retention"] === undefined || isClaudeTtl(v["cache.retention"])));
const fcV = o({
	gateway_protocol: e(3),
	account: isStr,
	model: isStr,
	answered: a(isRef),
	expected: qRef,
	adds: addsV,
	billing_mode: qStr,
});
const attV = o({
	gateway_protocol: e(3),
	request_id: isStr,
	attempt_id: isStr,
	account: isStr,
	entry: qRef,
	api: qStr,
	billing_mode: qStr,
	block_ttls: q(a(q(isClaudeTtl))),
	write_tokens: q(wtV),
});

export const parseSnapshot = (v: unknown): Snapshot => check(v, snapV, "Snapshot");
export const parseMeta = (v: unknown): Meta => check(v, metaV, "Meta");
export const parseWriteTokens = (v: unknown): WriteTokens => check(v, wtV, "WriteTokens");
export const parseAccountForecast = (v: unknown): AccountForecast => check(v, fcV, "AccountForecast");
export const parseAnsweredAttempt = (v: unknown): AnsweredAttempt => check(v, attV, "AnsweredAttempt");

export function parseProviderReadings(v: unknown, expectedProvider?: S): ProviderReadings {
	const d = check<ProviderReadings>(
		v,
		o({ provider: isProviderId, listing: q(o({ basis: isStr, listed_at: qDay })), readings: Array.isArray }),
		"ProviderReadings",
	);
	if (
		(expectedProvider !== undefined && d.provider !== expectedProvider) ||
		!d.readings.every((x) => isValidReading(x, d.provider))
	)
		throw new Error("Invalid v2 ProviderReadings");
	const models = new Set<S>(),
		posSet = new Set<number>();
	let n = 0;
	for (const rd of d.readings) {
		if (models.has(rd.model)) throw new Error("Duplicate model");
		models.add(rd.model);
		for (const ofr of rd.offers) {
			if (posSet.has(ofr.position)) throw new Error("Duplicate offer position");
			posSet.add(ofr.position);
			n++;
		}
	}
	if (d.listing === null && n > 0) throw new Error("Offers without listing");
	for (let i = 0; i < n; i++) if (!posSet.has(i)) throw new Error("Non-contiguous offer positions");
	return d;
}

export function parseProviderReadingEnvelope(v: unknown, expectedProvider?: S): One<ProviderReadings> {
	const env = check<One<ProviderReadings>>(v, o({ meta: snapV, data: isObj }), "ProviderReadingEnvelope");
	parseProviderReadings(env.data, expectedProvider);
	return env;
}

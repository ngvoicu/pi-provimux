import { price, type Raw, select } from "./select.ts";
import type * as T from "./types.ts";

const KIND_HEADS = new Set(["text", "image", "audio", "video"]);

export function writePrice(c: T.Card | null, prof: string | null): number | null {
	if (!c || prof === null) return null;
	return Object.hasOwn(c.cache_write, prof) ? c.cache_write[prof]! : (c.cache_write["*"] ?? null);
}

export function kinds(mods: readonly string[]): string[] {
	return [
		...new Set(
			mods.map((v) => {
				const l = v.toLowerCase(),
					h = l.split("/")[0]!;
				return l === "application/pdf" ? "pdf" : KIND_HEADS.has(h) ? h : v;
			}),
		),
	];
}

export function piInput(input: readonly string[] | null): ("text" | "image")[] {
	const ok = input === null ? [] : kinds(input).filter((k): k is "text" | "image" => k === "text" || k === "image");
	return ok.length > 0 ? ok : ["text"];
}

export function registration(
	rd: Pick<T.Reading, "provider" | "model" | "apis" | "modalities">,
	offers: readonly T.Offer[],
	api: string | null,
): T.Registration {
	const s = [...offers].sort((a, b) => a.position - b.position);
	const o =
		s.find((x) => x.entry?.provider === rd.provider && x.entry.model === rd.model) ??
		s.find((x) => x.id === rd.model) ??
		null;
	const spec = api === null ? undefined : rd.apis[api],
		r = o?.reasoning;
	return {
		input_kinds: o?.input_modalities ?? rd.modalities.input,
		effort_levels: spec?.effort_levels ?? (r?.supported === false ? [] : (r?.levels ?? null)),
		effort_default: spec?.effort_default ?? null,
		effort_updates: spec?.effort_updates ?? null,
	};
}

export function evaluateReading(
	rd: T.Reading,
	facts: Raw,
	genAt: string,
	client: string | null = null,
	unk = false,
): T.EvalResult {
	const pid = unk ? null : select(rd.cache.regimes, facts),
		prof = pid === null ? undefined : rd.cache.profiles[pid];
	const rates = rd.pricing.rates.text,
		api = typeof facts.api === "string" && Object.hasOwn(rd.apis, facts.api) ? facts.api : null;
	const pAt = (fn: (c: T.Card | null) => number | null) => price(rates, facts, genAt, fn);
	return {
		access: rd.access,
		billing: select(rd.pricing.billing, facts),
		reference: rd.pricing.reference,
		reference_ref: rd.pricing.reference?.ref ?? null,
		price: [
			pAt((c) => c?.input ?? null),
			pAt((c) => c?.output ?? null),
			pAt((c) => c?.cache_read ?? null),
			unk ? null : pAt((c) => (pid === null ? (c?.cache_write["*"] ?? null) : writePrice(c, pid))),
		],
		retention_s: prof?.retention_s ?? null,
		rely_on_s:
			client !== null && prof && Object.hasOwn(prof.through, client)
				? prof.through[client]!
				: (prof?.rely_on_s ?? null),
		recommended_api: rd.recommended_api,
		registration: registration(rd, rd.offers, api),
		limits: rd.limits,
		output_kinds: rd.modalities.output,
		withheld: rd.pricing.rates.withheld,
		conditions: rd.pricing.conditions,
	};
}

export function priceSizeThresholds(readings: Iterable<T.Reading>): number[] {
	const out = new Set<number>();
	for (const r of readings)
		for (const row of r.pricing.rates.text)
			if (row.when.context_tokens_gt !== undefined) out.add(row.when.context_tokens_gt);
	return [...out].sort((a, b) => a - b);
}

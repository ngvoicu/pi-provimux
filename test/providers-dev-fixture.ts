/**
 * providers.dev as the tests give it: the fictional dataset of its worked examples (test/fixtures/reading-examples.json,
 * copied from https://providers.dev/reading-examples.json), answered at the API's own addresses, so that a load reads it
 * exactly as it reads providers.dev.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Dataset } from "../extensions/reading.ts";

export interface WorkedExamples {
	version: number;
	dataset: Omit<Dataset, "summaries" | "listings"> & {
		summaries: Array<Record<string, any>>;
		listings: Array<Record<string, any>>;
	};
	examples: Array<{ id: string; rules: string[]; says: string; route: any; situation: any; values: any }>;
}

export const EXAMPLES: WorkedExamples = JSON.parse(
	readFileSync(new URL("./fixtures/reading-examples.json", import.meta.url), "utf8"),
);

/** A fresh copy of the examples' dataset, to change in a test. */
export const exampleDataset = (): WorkedExamples["dataset"] => structuredClone(EXAMPLES.dataset);

/**
 * The dataset with one more entry, `ref`, a copy of the example entry `from` (its summary and its listing row) under
 * another provider and model id: for a test that needs a real model's id.
 */
export function withEntry(
	data: WorkedExamples["dataset"],
	ref: string,
	from = "acme/acme-large",
): WorkedExamples["dataset"] {
	const [provider, ...rest] = ref.split("/");
	const model = rest.join("/");
	const source = data.summaries.find((one) => one.ref === from)!;
	data.summaries.push({ ...structuredClone(source), ref, provider, model, pi: null });
	const row = data.listings
		.find((one) => one.provider === source.provider)
		?.models.find((one: any) => one.entry?.model === source.model || one.id === source.model);
	if (row) {
		let listing = data.listings.find((one) => one.provider === provider);
		if (!listing) {
			listing = { provider, models: [] };
			data.listings.push(listing);
		}
		listing.models.push({ ...structuredClone(row), id: model, entry: { provider, model } });
	}
	return data;
}

/** The rates of a USD price per million tokens, as `price_at_publication` gives them. */
const rates = (input: number, output: number, cacheRead: number, cacheWrite: number) =>
	(
		[
			["text.input", input],
			["text.output", output],
			["text.cache_read", cacheRead],
			["text.cache_write", cacheWrite],
		] as const
	).map(([meter, amount]) => ({
		meter,
		lifetime_s: null,
		lifetime_value: null,
		amount,
		currency: "USD",
		unit: { name: "token", quantity: 1_000_000 },
	}));

/**
 * The dataset with `ref`: $2 in, $10 out, $0.2 cache read, $2.5 cache write, no tier by size; Fast (priority) twice
 * that and Ultra Fast (ultrafast) six times, each as providers.dev publishes a service tier's price, and both offered by
 * its `service_tier` control.
 */
export function withServiceTiers(data: WorkedExamples["dataset"], ref: string): WorkedExamples["dataset"] {
	withEntry(data, ref, "acme/acme-fast");
	const summary = data.summaries.find((one) => one.ref === ref)!;
	// Its service_tier control offers both tiers.
	const control = summary.request_controls.items.find((item: { id: string }) => item.id === "service_tier");
	control.options = ["priority", "ultrafast"].map((value) => ({
		value,
		attributes: null,
		settings: null,
		when: null,
	}));
	summary.price_at_publication = {
		rates: rates(2, 10, 0.2, 2.5),
		next_change: null,
		tiers: [],
		service_tiers: [
			{ value: "priority", rates: rates(4, 20, 0.4, 5), tiers: [], next_change: null },
			{ value: "ultrafast", rates: rates(12, 60, 1.2, 15), tiers: [], next_change: null },
		],
	};
	return data;
}

const API = "https://providers.dev/api/v1";

/**
 * Answers a request to providers.dev's API from `data`, as the API does (`/meta`, `/entries?provider=…` paged,
 * `/listings/{provider}`, `/entries/{provider}/{model}` from `data.full`), each with an `ETag` of its body and 304 to
 * a request whose `If-None-Match` names it; undefined for any other address. `asked` collects the URLs asked, with
 * ` (If-None-Match)` after those asked with one.
 */
export function providersDevAnswer(
	data: WorkedExamples["dataset"] & { full?: Record<string, unknown> },
	url: string,
	asked?: string[],
	pageSize = 200,
	init?: { headers?: unknown },
): Response | undefined {
	if (!url.startsWith(API)) return undefined;
	const ifNoneMatch = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("if-none-match");
	asked?.push(ifNoneMatch ? `${url} (If-None-Match)` : url);
	const answer = (body: unknown, status = 200) => {
		const etag = `"${createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16)}"`;
		if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
		return Response.json(body, { status, headers: { ETag: etag } });
	};
	const { pathname, searchParams } = new URL(url);
	const path = pathname.slice("/api/v1".length);
	if (path === "/meta") return answer({ meta: {}, data: data.meta });
	if (path === "/entries") {
		const providers = (searchParams.get("provider") ?? "").split(",");
		const all = data.summaries.filter((one) => providers.includes(one.provider));
		const limit = Math.min(Number(searchParams.get("limit") ?? 50), pageSize);
		const offset = Number(searchParams.get("offset") ?? 0);
		const page = all.slice(offset, offset + limit);
		const next = offset + limit < all.length ? offset + limit : null;
		return answer({ meta: {}, total: all.length, limit, offset, next_offset: next, data: page });
	}
	const full = path.match(/^\/entries\/([^/]+)\/(.+)$/);
	if (full) {
		const ref = `${decodeURIComponent(full[1]!)}/${full[2]!.split("/").map(decodeURIComponent).join("/")}`;
		const entry = data.full?.[ref];
		const summary = data.summaries.find((one) => one.ref === ref);
		return entry && summary
			? answer({ meta: {}, data: { provider: {}, summary, entry } })
			: answer({ error: "not_found" }, 404);
	}
	const listing = path.match(/^\/listings\/(.+)$/);
	if (listing) {
		const found = data.listings.find((one) => one.provider === decodeURIComponent(listing[1]!));
		return found ? answer({ meta: {}, data: found }) : answer({ error: "not_found" }, 404);
	}
	return answer({ error: "not_found" }, 404);
}

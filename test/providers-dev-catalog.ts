/**
 * providers.dev's `/api.json` as the tests give it: each entry with only what Pi reads of it, its published price
 * (`providers_dev.safe.price`) and its pricing rules. The recorded API is test/fixtures/providers-dev-api.json.
 */
export interface StatedPrice {
	input?: number | null;
	output?: number | null;
	cache_read?: number | null;
	cache_write?: number | null;
	cache_write_lifetimes?: Array<{ lifetime_s: number; price: number }>;
	tiers?: Array<{
		input_tokens_above: number;
		input?: number | null;
		output?: number | null;
		cache_read?: number | null;
		cache_write?: number | null;
	}>;
}

/** `entries`: `<provider>/<model>` → its price, and the factor of its `priority` service tier where it has one. */
export function providersDevCatalog(entries: Record<string, { price: StatedPrice; priority?: number }>) {
	const catalog: Record<string, { id: string; models: Record<string, unknown> }> = {};
	for (const [ref, { price, priority }] of Object.entries(entries)) {
		const slash = ref.indexOf("/");
		const provider = ref.slice(0, slash);
		const model = ref.slice(slash + 1);
		const statement = {
			source: "providers.dev",
			withheld: false,
			input: price.input ?? null,
			output: price.output ?? null,
			cache_read: price.cache_read ?? null,
			cache_write: price.cache_write ?? null,
			cache_write_lifetimes: price.cache_write_lifetimes ?? [],
			tiers: (price.tiers ?? []).map((tier) => ({
				input: null,
				output: null,
				cache_read: null,
				cache_write: null,
				...tier,
			})),
		};
		const rules =
			priority === undefined
				? []
				: [
						{
							when: { kind: "predicate", field: "request.service_tier", op: "eq", value: "priority" },
							meter: "text.*",
							operation: "multiply",
							amount: priority,
						},
					];
		catalog[provider] ??= { id: provider, models: {} };
		catalog[provider].models[model] = {
			id: model,
			providers_dev: {
				pricing: { billing: "per_use", reference_ref: null, rules },
				safe: { price: { source: "providers.dev", sources: [statement] } },
			},
		};
	}
	return catalog;
}

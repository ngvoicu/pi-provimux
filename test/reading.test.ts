// providers.dev's worked examples of its reading rules (https://providers.dev/reading-examples.json, copied into
// test/fixtures/reading-examples.json): every example's values, from this extension's reader and from what it registers.
import { describe, expect, it } from "vitest";
import { read } from "../extensions/reading.ts";
import { registeredValues } from "../extensions/registered.ts";
import { EXAMPLES } from "./providers-dev-fixture.ts";

describe("providers.dev's worked examples", () => {
	it("are the copy this extension is tested against (the summaries' shape, version 3, 44 examples, with an account that names none, an introductory price, one entry on two accounts and the lists read item by item)", () => {
		expect(EXAMPLES.version).toBe(3);
		expect(EXAMPLES.examples.length).toBeGreaterThanOrEqual(44);
		expect(EXAMPLES.examples.some((one) => one.id === "r8-an-account-that-names-none")).toBe(true);
		for (const id of [
			"r4-introductory-before-list-from",
			"r4-introductory-from-list-from",
			"r4-introductory-service-tier-before-list-from",
			"r8-one-entry-on-two-accounts",
			"r8-one-entry-on-two-accounts-after-an-answer",
			"r8-kinds-item-by-item",
			"r8-levels-item-by-item",
			"r8-only-none-in-common",
			"r8-same-items-other-order",
		])
			expect(EXAMPLES.examples.some((one) => one.id === id)).toBe(true);
	});

	for (const example of EXAMPLES.examples) {
		it(`${example.id} (${example.rules.join(", ")}): the reader gives the published values`, () => {
			expect(read(EXAMPLES.dataset, example.route, example.situation)).toEqual(example.values);
		});
	}

	// What pi-provimux registers is read for a gateway's model: the examples of a gateway's route, every value of them.
	for (const example of EXAMPLES.examples.filter((one) => one.route.kind === "provimux")) {
		it(`${example.id}: what pi-provimux registers is the published values`, () => {
			const { values } = example;
			const {
				service_tiers: _t,
				effort_updates: _e,
				default_effort: _d,
				...read
			} = registeredValues(EXAMPLES.dataset, example.route, example.situation);
			expect(read).toEqual({
				entries: values.entries,
				access: values.access,
				billing: values.billing,
				price_from: values.price_from,
				price: values.price,
				window: values.window,
				max_output: values.max_output,
				reasoning_levels: values.reasoning_levels,
				input_kinds: values.input_kinds,
				from_listing: values.from_listing,
			});
		});
	}
});

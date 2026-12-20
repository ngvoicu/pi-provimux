import { describe, expect, it } from "vitest";
import {
	combineEvidence,
	isCheckedSource,
	isImportedSource,
	type Profile,
	type ProfileSource,
	profileSource,
	SOURCE_TRUST_RANK,
} from "../extensions/readings/index.ts";

// An unknown lifetime source rules out checked provenance, but cannot hide an import.
const sources = ["measured", "providers.dev", "provider-docs", null, "models.dev", "pi.dev", "litellm"] as const;

describe("cache lifetime sources", () => {
	it("distinguishes checked, imported and unknown evidence", () => {
		expect(Object.isFrozen(SOURCE_TRUST_RANK)).toBe(true);
		expect(SOURCE_TRUST_RANK).toEqual({
			measured: 3,
			"providers.dev": 2,
			"provider-docs": 2,
			"models.dev": 1,
			"pi.dev": 1,
			litellm: 1,
		});
		expect(sources.filter(isCheckedSource)).toEqual(["measured", "providers.dev", "provider-docs"]);
		expect(sources.filter(isImportedSource)).toEqual(["models.dev", "pi.dev", "litellm"]);
		expect(isCheckedSource(null)).toBe(false);
		expect(isImportedSource(null)).toBe(false);
	});

	it("recognizes only known lifetime sources, even for profiles constructed in memory", () => {
		for (const source of sources) {
			if (source !== null) expect(profileSource({ source })).toBe(source);
		}
		expect(profileSource(undefined)).toBeNull();
		expect(profileSource({})).toBeNull();
		for (const source of ["future-x", "listing", "constructor", "__proto__", 123, null]) {
			expect(profileSource({ source } as Profile)).toBeNull();
		}
	});
});

function combined(...sources: (ProfileSource | null)[]) {
	const parts = sources.map((rely_on_source, index) => ({
		rely_on_s: 300 * (index + 1),
		rely_on_source,
		hit_rate_inside: null,
		rely_on_checks: null,
	}));
	return combineEvidence(parts, 300).rely_on_source;
}

describe("combined lifetime evidence", () => {
	for (const [index, weaker] of sources.entries()) {
		for (const stronger of sources.slice(0, index + 1)) {
			it(`${stronger} and ${weaker} give ${weaker} in either order`, () => {
				expect(combined(stronger, weaker)).toBe(weaker);
				expect(combined(weaker, stronger)).toBe(weaker);
			});
		}
	}

	it("combines three sources without losing an import or promoting unknown evidence", () => {
		const unknown = profileSource({ source: "future-x" });
		expect(combined("measured", "litellm", unknown)).toBe("litellm");
		expect(combined("measured", "provider-docs", unknown)).toBeNull();
		expect(combined("models.dev", "pi.dev", "litellm")).toBe("litellm");
	});
});

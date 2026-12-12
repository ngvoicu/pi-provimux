// Google AI Ultra, the gateway's `google-ultra` login: named as its service wherever a route is named, and valued from
// its providers.dev entries (`google-ai-ultra/<model>`) once the gateway names one. Offline: the gateway and
// providers.dev are answered from fixtures. `fixtures/google-ai-ultra.json` is providers.dev's published
// `readings/google-ai-ultra` shard, copied byte for byte (dataset 8637e273401e0f4a, generated 2026-12-12T10:05:25.221Z).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeredStatus } from "../extensions/answered-footer.ts";
import type { ConfirmedAttempt } from "../extensions/attempt-tracker.ts";
import { answerLabel, type GatewayAccount, sourceLabel } from "../extensions/gateway.ts";
import { CLIENT_PATH } from "../extensions/lifetimes.ts";
import { loadMappedModels, type MappedModels, type PiProviderModel } from "../extensions/model-map.ts";
import { combineRoute, parseProviderReadings, type Ref } from "../extensions/readings/index.ts";
import { routeLabel } from "../extensions/route-format.ts";
import { settleConfirmedAttempt } from "../extensions/settle.ts";
import { catalogOf, exampleDataset, providersDevAnswer, type V2Dataset } from "./providers-dev-fixture.ts";
import { answeredAttempt, hasProtocol3Header, marker, served } from "./provimux-fixture.ts";

// After the examples' generated_at, and before 2027-01-12, from which providers.dev publishes no Gemini 4 input rate.
const NOW = "2026-12-12T12:00:00.000Z";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const SHARD: { data: unknown } = JSON.parse(
	readFileSync(new URL("./fixtures/google-ai-ultra.json", import.meta.url), "utf8"),
);

/** The examples, with providers.dev's published `google-ai-ultra` shard read by the real reader. */
function ultraDataset(): V2Dataset {
	const data = exampleDataset();
	data.providers.set("google-ai-ultra", parseProviderReadings(structuredClone(SHARD.data), "google-ai-ultra"));
	const providers = [...new Set([...data.meta.directory.providers, "google-ai-ultra"])].sort();
	data.meta = { ...data.meta, directory: { ...data.meta.directory, providers } };
	return data;
}

/** What the published shard says of each model (standard rates, per million tokens). */
const PUBLISHED: Record<string, { name: string; levels: string[]; input: number; output: number; cacheRead: number }> =
	{
		"gemini-3.5-flash-lite": {
			name: "Gemini 3.5 Flash Lite",
			levels: ["minimal", "low", "medium", "high"],
			input: 0.3,
			output: 2.5,
			cacheRead: 0.03,
		},
		"gemini-4-carbon": {
			name: "Gemini 4 Carbon",
			levels: ["low", "medium", "high"],
			input: 4,
			output: 20,
			cacheRead: 0.2,
		},
		"gemini-4-hydrogen": {
			name: "Gemini 4 Hydrogen",
			levels: ["low", "medium", "high", "xhigh"],
			input: 1.5,
			output: 7.5,
			cacheRead: 0.075,
		},
		"gemini-4-neon": {
			name: "Gemini 4 Neon",
			levels: ["low", "medium", "high", "xhigh"],
			input: 3,
			output: 15,
			cacheRead: 0.15,
		},
	};
const IDS = Object.keys(PUBLISHED);

/** Pi's level map for a list of published levels. */
const levelMap = (levels: readonly string[]) => {
	const map: Record<string, string | null> = { off: null };
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"])
		map[level] = levels.includes(level) ? level : null;
	return map;
};

const login = (provider: string, priority = 0): GatewayAccount => ({
	provider,
	kind: "oauth",
	priority,
	host: null,
	forecast: null,
});
const key = (provider: string, priority = 0, host: string | null = null): GatewayAccount => ({
	provider,
	kind: "apikey",
	priority,
	host,
	forecast: null,
});

/** The Ultra login's row for one model, naming its entry as the one expected. */
const ultraAccount = (id: string): GatewayAccount => ({
	provider: "google-ultra",
	kind: "oauth",
	priority: 0,
	host: null,
	forecast: {
		gateway_protocol: 3,
		account: marker(`google-ultra/${id}`),
		model: id,
		answered: [],
		expected: `google-ai-ultra/${id}` as Ref,
		adds: {},
		billing_mode: null,
	},
});

/** The gateway's Codex-client list; the levels it lists for itself are never read as values. */
const CODEX_LIST = {
	models: IDS.map((slug) => ({
		slug,
		context_window: 1_000_000,
		supported_reasoning_levels: ["low", "medium", "high"],
	})),
};

/** Pi's models from the gateway, whose Ultra login names each model's entry (`named`) or names none yet. */
async function load(
	named: boolean,
): Promise<{ loaded: MappedModels; models: Record<string, PiProviderModel>; asked: string[] }> {
	const data = ultraDataset();
	const asked: string[] = [];
	vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
		const url = String(input);
		const answer = providersDevAnswer(data, url, asked, 200, init);
		if (answer) return answer;
		if (url.includes("client_version")) return Response.json(CODEX_LIST);
		if (hasProtocol3Header(init?.headers) || url.endsWith("/v1/models")) {
			return Response.json(
				served({
					data: IDS.map((id) => ({
						id,
						owned_by: "google",
						accounts: [
							{
								provider: "google-ultra",
								kind: "oauth",
								priority: 0,
								...(named ? { expected: `google-ai-ultra/${id}` } : {}),
							},
						],
					})),
				}),
			);
		}
		throw new Error(`not answered: ${url}`);
	});
	const loaded = await loadMappedModels(
		"http://fixture.invalid",
		"k",
		false,
		mkdtempSync(join(tmpdir(), "pi-provimux-ultra-")),
	);
	return {
		loaded,
		models: Object.fromEntries(loaded.models.map((model) => [model.id, model])),
		asked: asked.map((url) => new URL(url.split(" ")[0]!).pathname),
	};
}

describe("named as its service: Google AI Ultra", () => {
	it("the login, in a model's name, the footer and the route, whatever the letter case", () => {
		expect(sourceLabel([login("google-ultra")])).toBe("Google AI Ultra sub");
		expect(answerLabel({ provider: "Google-Ultra", kind: "OAuth" })).toBe("Google AI Ultra sub");
		expect(answeredStatus({ provider: "google-ultra", kind: "oauth", host: undefined }, true)).toBe(
			"answered: Google AI Ultra sub",
		);
		expect(routeLabel({ provider: "google-ultra", kind: "oauth" })).toBe("Google AI Ultra sub");
	});

	it("Google's other routes keep their own names; an API key still goes by its host", () => {
		expect(sourceLabel([login("gemini")])).toBe("Google sub");
		expect(sourceLabel([key("gemini")])).toBe("Google api");
		expect(sourceLabel([key("gemini", 0, "generativelanguage.googleapis.com")])).toBe("Google api");
		expect(sourceLabel([key("google-ultra", 0, "generativelanguage.googleapis.com")])).toBe("Google api");
		expect(sourceLabel([key("openai-compatible-mine", 0, "generativelanguage.googleapis.com")])).toBe("Google api");
		expect(sourceLabel([login("antigravity")])).toBe("Antigravity sub");
		expect(sourceLabel([login("vertex")])).toBe("Vertex sub");
		expect(sourceLabel([login("aistudio")])).toBe("AI Studio sub");
	});

	it("beside other routes: a fallback and a peer", () => {
		expect(sourceLabel([login("google-ultra", 5), key("gemini", 1, "generativelanguage.googleapis.com")])).toBe(
			"Google AI Ultra sub, fallback Google api",
		);
		expect(sourceLabel([login("google-ultra"), login("antigravity")])).toBe("Google AI Ultra sub or Antigravity sub");
	});
});

describe("once the gateway names the login's entry: google-ai-ultra/<model>", () => {
	it("each model: the entry's name with the login's label, its window, output limit and kinds of input", async () => {
		const { loaded, models, asked } = await load(true);
		expect(loaded.namesEntries).toBe(true);
		// The reference's rates come with the entry: providers.dev is asked for google-ai-ultra alone.
		expect(asked.filter((path) => path.includes("/readings/"))).toEqual(["/api/v2/readings/google-ai-ultra"]);
		expect(Object.keys(models).sort()).toEqual([...IDS].sort());
		for (const id of IDS) {
			const model = models[id]!;
			expect(model.name).toBe(`${PUBLISHED[id]!.name} · Google AI Ultra sub`);
			expect(model.entries).toEqual([`google-ai-ultra/${id}`]);
			expect(model.contextWindow).toBe(1_048_576);
			expect(model.maxTokens).toBe(65_536);
			expect(model.input).toEqual(["text", "image"]);
		}
	});

	it("the levels providers.dev publishes for each model, and no other; its default and mid-conversation switch unknown", async () => {
		const { loaded, models } = await load(true);
		for (const id of IDS) {
			const model = models[id]!;
			expect(model.reasoning).toBe(true);
			expect(model.thinkingLevelMap).toEqual(levelMap(PUBLISHED[id]!.levels));
			expect(model.reasoningDefault).toBeUndefined();
			expect(model.compat).toBeUndefined();
		}
		expect(loaded.effortGaps).toEqual(IDS.map((id) => ({ id, switchUnknown: true, defaultUnknown: true })));
	});

	it("priced at the entry's published standard rates; no cache-write rate, no service tier and no cache lifetime", async () => {
		const { models } = await load(true);
		for (const id of IDS) {
			const { input, output, cacheRead } = PUBLISHED[id]!;
			const model = models[id]!;
			expect(model.cost).toEqual({ input, output, cacheRead, cacheWrite: 0 });
			expect(model.serviceTiers).toBeUndefined();
			expect(model.serviceTiersUnknown).toBe(true);
			expect(model.promptCache).toBeUndefined();
		}
	});
});

describe("the route's values: included in the subscription, by reference to google/<model>", () => {
	const facts = (api: string) => ({
		api,
		batch: false,
		input_tokens: 0,
		service_tier: "standard",
		cache_hint: "none",
		at: NOW,
	});

	it.each(IDS)("%s", (id) => {
		const route = combineRoute(catalogOf(ultraDataset()), [ultraAccount(id)], {
			facts: facts("responses"),
			client: CLIENT_PATH,
		});
		expect(route.entries).toEqual([`google-ai-ultra/${id}`]);
		expect(route.access).toBe("subscription");
		expect(route.billing).toBe("included");
		expect(route.reference?.status).toBe("known");
		expect(route.reference?.ref).toBe(`google/${id}`);
		// Cache support is unknown on providers.dev: no lifetime is given, and none is relied on.
		expect(route.retention_s).toBeNull();
		expect(route.rely_on_s).toBeNull();
		expect(route.service_tiers).toBeNull();
		expect(route.effort_levels).toEqual(PUBLISHED[id]!.levels);
		expect(route.effort_default).toBeNull();
		expect(route.effort_updates).toBeNull();
	});

	it("the same levels whichever API is asked: the Interactions API's published levels, else the model's offer", () => {
		const catalog = catalogOf(ultraDataset());
		for (const id of IDS) {
			for (const api of ["interactions", "responses", "messages"]) {
				const route = combineRoute(catalog, [ultraAccount(id)], { facts: facts(api), client: CLIENT_PATH });
				expect(route.effort_levels, `${id} over ${api}`).toEqual(PUBLISHED[id]!.levels);
			}
		}
	});
});

describe("an answer from the login, settled", () => {
	const usage = { input: 10_000, output: 2_000, cacheRead: 30_000, cacheWrite: 0 };
	/** A confirmed answer whose receipt names the entry; which API the gateway names on it is not known yet. */
	const attempt = (id: string, dispatchAt: string, api: string | null): ConfirmedAttempt => ({
		version: 3,
		providerId: "provimux",
		modelId: id,
		registeredApi: "openai-responses",
		operation: "ordinary",
		protocolNegotiated: true,
		dispatchAt,
		completedAt: dispatchAt,
		receipt: answeredAttempt({
			account: marker(`google-ultra/${id}`),
			entry: `google-ai-ultra/${id}` as Ref,
			api,
			billing_mode: null,
		}),
		auth: { provider: "google-ultra", kind: "oauth" },
		sentBody: undefined,
		sentServiceTier: null,
		usage,
		stopReason: "stop",
	});

	const apis = [null, "interactions", "responses"];

	it.each(apis)("included, with its reference, at the published rates (api %s)", (api) => {
		const catalog = catalogOf(ultraDataset());
		for (const id of IDS) {
			const { input, output, cacheRead } = PUBLISHED[id]!;
			const settled = settleConfirmedAttempt(catalog, attempt(id, NOW, api))!;
			expect(settled.billing).toBe("included");
			expect(settled.reference?.ref).toBe(`google/${id}`);
			expect(settled.priceUnknown).toBe(false);
			const expected = (input * usage.input + output * usage.output + cacheRead * usage.cacheRead) / 1_000_000;
			expect(settled.totalUsd).toBeCloseTo(expected, 12);
		}
	});

	it("from 2027-01-12 no Gemini 4 input or cache-read rate is published: the price is unknown, never guessed", () => {
		const catalog = catalogOf(ultraDataset());
		const later = "2027-01-13T12:00:00.000Z";
		for (const id of ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"]) {
			const settled = settleConfirmedAttempt(catalog, attempt(id, later, null))!;
			expect(settled.priceUnknown).toBe(true);
			expect(settled.totalUsd).toBe(0);
			expect(settled.billing).toBe("included");
			expect(settled.reference?.ref).toBe(`google/${id}`);
		}
		const lite = settleConfirmedAttempt(catalog, attempt("gemini-3.5-flash-lite", later, null))!;
		expect(lite.priceUnknown).toBe(false);
	});
});

describe("before the gateway names an entry for the login", () => {
	it("the label alone: no providers.dev values, so no levels, limits or price; the gateway's own levels are not read", async () => {
		const { loaded, models, asked } = await load(false);
		expect(loaded.namesEntries).toBe(false);
		expect(asked).toEqual([]);
		expect(loaded.effortGaps).toEqual([]);
		for (const id of IDS) {
			const model = models[id]!;
			expect(model.name).toBe(`${id} · Google AI Ultra sub`);
			expect(model.entries).toEqual([]);
			expect(model.reasoning).toBe(false);
			expect(model.thinkingLevelMap).toBeUndefined();
			expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			expect(model.contextWindow).toBe(0);
			expect(model.maxTokens).toBe(0);
		}
	});
});

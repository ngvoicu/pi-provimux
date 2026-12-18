import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_MESSAGES_API, MODEL_FORMATS, OPENAI_RESPONSES_API, resolveEndpoints } from "../extensions/config.ts";
import type { GatewayAccount } from "../extensions/gateway.ts";
import { baseUrlFor } from "../extensions/index.ts";
import { loadMappedModels, UNKNOWN_VALUES } from "../extensions/model-map.ts";
import { piSwitchesFor } from "../extensions/pi-switches.ts";
import type { RouteEstimate } from "../extensions/readings/index.ts";
import {
	exampleDataset,
	providersDevAnswer,
	readingOf,
	requestFacts,
	setRequest,
	withEntry,
} from "./providers-dev-fixture.ts";
import { hasProtocol3Header, served } from "./provimux-fixture.ts";

const tempDirs: string[] = [];
function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-or-"));
	tempDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

const key = (host = "api.openai.com"): GatewayAccount => ({
	provider: "codex",
	kind: "apikey",
	priority: 0,
	host,
	forecast: null,
});
const login: GatewayAccount = { provider: "codex", kind: "oauth", priority: 0, host: null, forecast: null };

describe("the Responses format's switches, from providers.dev's request facts alone", () => {
	const route: RouteEstimate = {
		...UNKNOWN_VALUES,
		max_output: 128_000,
		effort_levels: ["none", "low", "medium", "high", "xhigh"],
		effort_updates: true,
		request: requestFacts({
			tools_strict: true,
			tools_freeform: ["text", "lark", "regex"],
			tools_updates: ["add"],
			tools_search: true,
			system_updates: true,
		}),
	};
	const NO_LONG_CACHE = { long: false, explicitMode: false };

	it("each stated feature switches Pi's adapter on; the levels are the route's", () => {
		const switches = piSwitchesFor(OPENAI_RESPONSES_API, route, NO_LONG_CACHE);
		expect(switches).toEqual({
			api: OPENAI_RESPONSES_API,
			reasoning: true,
			thinkingLevelMap: {
				off: "none",
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
				max: null,
			},
			compat: {
				supportsStrictMode: true,
				supportsOpenAIGrammarTools: true,
				supportsMidConvoSystemMessages: true,
				supportsAdditionalTools: true,
				supportsToolSearch: true,
				supportsExplicitPromptCacheMode: false,
				supportsLongCacheRetention: false,
				supportsMidConvoEffort: true,
			},
		});
		expect(piSwitchesFor(OPENAI_RESPONSES_API, route, { long: true, explicitMode: true })?.compat).toMatchObject({
			supportsExplicitPromptCacheMode: true,
			supportsLongCacheRetention: true,
		});
	});

	it("a fact not stated switches its feature off; no request facts: no switches, so the Codex format", () => {
		const unstated = piSwitchesFor(OPENAI_RESPONSES_API, { ...route, request: requestFacts() }, NO_LONG_CACHE);
		expect(unstated?.compat).toMatchObject({
			supportsStrictMode: false,
			supportsOpenAIGrammarTools: false,
			supportsMidConvoSystemMessages: false,
			supportsAdditionalTools: false,
			supportsToolSearch: false,
		});
		// One grammar of the two Pi sends: Pi's grammar tools stay off.
		const lark = piSwitchesFor(
			OPENAI_RESPONSES_API,
			{ ...route, request: requestFacts({ tools_freeform: ["text", "lark"] }) },
			NO_LONG_CACHE,
		);
		expect(lark?.compat.supportsOpenAIGrammarTools).toBe(false);
		expect(piSwitchesFor(OPENAI_RESPONSES_API, { ...route, request: null }, NO_LONG_CACHE)).toBeUndefined();
	});
});

describe("the route table: which format each kind of model gets", () => {
	const account = (row: Pick<GatewayAccount, "provider" | "kind"> & { host?: string | null }, entry: string) => ({
		provider: row.provider,
		kind: row.kind,
		...(row.host ? { host: row.host } : {}),
		answered: [entry],
	});
	/** Each model's accounts, as the gateway lists them. */
	const rows: Record<string, { owned_by: string; accounts: unknown[] }> = {
		// Only OpenAI API keys, in Pi's catalog: Pi's own OpenAI adapter.
		"gpt-6.1-sol": { owned_by: "openai", accounts: [account(key(), "openai/gpt-6.1-sol")] },
		// A ChatGPT login: the Codex format, Fast as before.
		"gpt-6.2-sol": { owned_by: "openai", accounts: [account(login, "openai/gpt-6.2-sol")] },
		// A key and a login: the login may answer, so the Codex format.
		"gpt-6-luna": {
			owned_by: "openai",
			accounts: [account(key(), "openai/gpt-6-luna"), account(login, "openai/gpt-6-luna")],
		},
		// Another provider's key: the Codex format.
		"gpt-5.5": {
			owned_by: "openai",
			accounts: [
				account({ provider: "openai-compatible-or", kind: "apikey", host: "openrouter.ai" }, "openai/gpt-5.5"),
			],
		},
		// Only an OpenAI key, which names a model no catalog lists: openai-responses, from its request facts alone.
		"gpt-unknown-9": { owned_by: "openai", accounts: [account(key(), "openai/gpt-unknown-9")] },
		// Only an OpenAI key, whose entry states no request facts: the Codex format, and the model says why.
		"gpt-6.3-astra": { owned_by: "openai", accounts: [account(key(), "openai/gpt-6.3-astra")] },
		// Claude: on its Messages format where that is on, else kept on the Codex format.
		"claude-opus-5-5": {
			owned_by: "anthropic",
			accounts: [account({ provider: "claude", kind: "oauth" }, "anthropic/claude-opus-5-5")],
		},
		// No accounts listed: the Codex format.
		"gpt-6-sol": { owned_by: "openai", accounts: [] },
	};

	function mockGateway() {
		// Every entry offers the priority tier (acme/acme-fast's control).
		let data = exampleDataset();
		for (const ref of [
			"openai/gpt-6.1-sol",
			"openai/gpt-6.2-sol",
			"openai/gpt-6-luna",
			"openai/gpt-5.5",
			"openai/gpt-unknown-9",
			"openai/gpt-6.3-astra",
			"anthropic/claude-opus-5-5",
		])
			data = withEntry(data, ref, "acme/acme-fast");
		setRequest(readingOf(data, "openai/gpt-6.3-astra")!, "responses", undefined);
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const answer = providersDevAnswer(data, url, undefined, 200, init);
			if (answer) return answer;
			if (url.includes("client_version"))
				return Response.json({ models: Object.keys(rows).map((slug) => ({ slug, service_tiers: ["priority"] })) });
			if (hasProtocol3Header(init?.headers))
				return Response.json(served({ data: Object.entries(rows).map(([id, row]) => ({ id, ...row })) }));
			return new Response("{}");
		});
	}

	const table = (models: Array<{ id: string; api?: string }>) =>
		Object.fromEntries(models.map((model) => [model.id, model.api ?? "codex"]));

	it("with the Claude Messages format on: Claude on anthropic-messages, API-key OpenAI on openai-responses", async () => {
		mockGateway();
		const loaded = await loadMappedModels("http://gw.invalid", "key", false, agentDir(), undefined, "auto");
		expect(table(loaded.models)).toEqual({
			"gpt-6.1-sol": OPENAI_RESPONSES_API,
			"gpt-6.2-sol": "codex",
			"gpt-6-luna": "codex",
			"gpt-5.5": "codex",
			"gpt-unknown-9": OPENAI_RESPONSES_API,
			"gpt-6.3-astra": "codex",
			"claude-opus-5-5": ANTHROPIC_MESSAGES_API,
			"gpt-6-sol": "codex",
		});
		expect(loaded.formatGaps).toEqual([{ id: "gpt-6.3-astra", format: OPENAI_RESPONSES_API }]);
		// Fast is lost on openai-responses, as on anthropic-messages; the Codex-format models keep it.
		expect(loaded.fastModelIds.sort()).toEqual(["gpt-5.5", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]);
		const sol = loaded.models.find((model) => model.id === "gpt-6.1-sol")!;
		expect(sol).not.toHaveProperty("serviceTiers");
		expect(sol).not.toHaveProperty("serviceTiersUnknown");
		// Pi's own adapter switches, by the entry's request facts.
		expect(sol.compat).toMatchObject({ supportsStrictMode: true, supportsOpenAIGrammarTools: true });
		expect(sol.compat).not.toHaveProperty("sendSessionAffinityHeaders");
		// A model no catalog lists gets the same switches from the same facts.
		const unlisted = loaded.models.find((model) => model.id === "gpt-unknown-9")!;
		expect(unlisted.compat).toEqual(sol.compat);
		expect(unlisted).not.toHaveProperty("serviceTiers");
		expect(loaded.formats).toBe(MODEL_FORMATS);
		// A ChatGPT-login model is as before: the Codex format, its tier, no switch of Pi's OpenAI adapter.
		const chatgpt = loaded.models.find((model) => model.id === "gpt-6.2-sol")!;
		expect(chatgpt.api).toBeUndefined();
		expect(chatgpt.serviceTiers).toEqual(["priority"]);
		expect(chatgpt.compat ?? {}).not.toHaveProperty("supportsStrictMode");
	});

	it("with the Claude Messages format off: Claude stays on the Codex format; API-key OpenAI still goes to openai-responses", async () => {
		mockGateway();
		const loaded = await loadMappedModels("http://gw.invalid", "key", false, agentDir());
		expect(table(loaded.models)).toMatchObject({
			"gpt-6.1-sol": OPENAI_RESPONSES_API,
			"gpt-6.2-sol": "codex",
			"claude-opus-5-5": "codex",
		});
	});
});

describe("baseUrlFor", () => {
	it("openai-responses to the gateway's /v1, Claude Messages to its root, the Codex format to its /backend-api", () => {
		const endpoints = resolveEndpoints("http://127.0.0.1:9/v1");
		expect(baseUrlFor(OPENAI_RESPONSES_API, endpoints)).toBe("http://127.0.0.1:9/v1");
		expect(baseUrlFor(ANTHROPIC_MESSAGES_API, endpoints)).toBe("http://127.0.0.1:9");
		expect(baseUrlFor(undefined, endpoints)).toBe("http://127.0.0.1:9/backend-api/");
		const prefixed = resolveEndpoints("https://gw.example.com/pmx");
		expect(baseUrlFor(OPENAI_RESPONSES_API, prefixed)).toBe("https://gw.example.com/pmx/v1");
	});
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_MESSAGES_API, MODEL_FORMATS, OPENAI_RESPONSES_API, resolveEndpoints } from "../extensions/config.ts";
import type { GatewayAccount } from "../extensions/gateway.ts";
import { baseUrlFor } from "../extensions/index.ts";
import {
	buildClaudeFormatCatalog,
	loadBuiltinOpenAIFormatCatalog,
	loadMappedModels,
	openaiFormatFor,
	servedByOpenAIKeysOnly,
} from "../extensions/model-map.ts";
import type { Ref } from "../extensions/readings/index.ts";
import { exampleDataset, providersDevAnswer, withEntry } from "./providers-dev-fixture.ts";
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
/** The account as a protocol-3 gateway lists it, naming the providers.dev entry it answers as. */
const naming = (account: GatewayAccount, entry: Ref): GatewayAccount => ({
	...account,
	forecast: {
		gateway_protocol: 3,
		account: "acct-1",
		model: "m",
		answered: [entry],
		expected: null,
		adds: null,
		billing_mode: null,
	},
});

describe("servedByOpenAIKeysOnly and openaiFormatFor", () => {
	const catalog = buildClaudeFormatCatalog([{ id: "gpt-6.1-sol", compat: { supportsStrictMode: true } }]);

	it("a model every account of which is an OpenAI API key, and whose exact id Pi's OpenAI catalog has", () => {
		expect(servedByOpenAIKeysOnly([key(), key("eu.api.openai.com")])).toBe(true);
		expect(openaiFormatFor("gpt-6.1-sol", [key()], catalog)).toEqual({
			api: OPENAI_RESPONSES_API,
			compat: { supportsStrictMode: true },
		});
	});

	it("anything else stays on the Codex format: a login, a mix, another provider's key, no accounts, an id Pi lacks on keys that name no model", () => {
		expect(servedByOpenAIKeysOnly([login])).toBe(false);
		expect(servedByOpenAIKeysOnly([key(), login])).toBe(false);
		expect(
			servedByOpenAIKeysOnly([
				{ provider: "openai-compatible-or", kind: "apikey", priority: 0, host: "openrouter.ai", forecast: null },
			]),
		).toBe(false);
		expect(servedByOpenAIKeysOnly([])).toBe(false);
		expect(servedByOpenAIKeysOnly(undefined)).toBe(false);
		expect(openaiFormatFor("gpt-6.1-sol", [login], catalog)).toBeUndefined();
		expect(openaiFormatFor("gpt-unknown-9", [key()], catalog)).toBeUndefined();
		// No namespace taken off: an exact id only.
		expect(openaiFormatFor("openai/gpt-6.1-sol", [key()], catalog)).toBeUndefined();
	});

	it("a model Pi's catalog lacks, where every key names the same OpenAI model: openai-responses with Pi's defaults", () => {
		for (const id of ["gpt-6.3-astra", "gpt-6.2-sol-healthcare", "gpt-unknown-9"]) {
			const keys = [naming(key(), `openai/${id}`), naming(key(), `openai/${id}`)];
			expect(servedByOpenAIKeysOnly(keys)).toBe(true);
			expect(openaiFormatFor(id, keys, catalog)).toEqual({ api: OPENAI_RESPONSES_API });
		}
		// A renamed model takes Pi's switches from the OpenAI model its keys name, where Pi's catalog has that model.
		expect(openaiFormatFor("sol", [naming(key(), "openai/gpt-6.1-sol")], catalog)).toEqual({
			api: OPENAI_RESPONSES_API,
			compat: { supportsStrictMode: true },
		});
		expect(openaiFormatFor("astra", [naming(key(), "openai/gpt-6.3-astra")], catalog)).toEqual({
			api: OPENAI_RESPONSES_API,
		});
	});

	it("the gateway's rows keep the rest on the Codex format: a login, a key answering as another provider, keys on two models, a prefixed id", () => {
		const astra: Ref = "openai/gpt-6.3-astra";
		expect(openaiFormatFor("gpt-6.3-astra", [naming(key(), astra), naming(login, astra)], catalog)).toBeUndefined();
		expect(openaiFormatFor("gpt-6.3-astra", [naming(login, "openai-codex/gpt-6.3-astra")], catalog)).toBeUndefined();
		// A Codex key sent to another host answers as that host's provider, not as OpenAI.
		expect(
			openaiFormatFor("qwen4-max", [naming(key("openrouter.ai"), "openrouter/qwen/qwen4-max")], catalog),
		).toBeUndefined();
		const openRouterKey: GatewayAccount = {
			provider: "openai-compatible-or",
			kind: "apikey",
			priority: 0,
			host: "openrouter.ai",
			forecast: null,
		};
		expect(
			openaiFormatFor("gpt-6.3-astra", [naming(openRouterKey, "openrouter/openai/gpt-6.3-astra")], catalog),
		).toBeUndefined();
		expect(
			openaiFormatFor("astra", [naming(key(), astra), naming(key(), "openai/gpt-6.2-astra")], catalog),
		).toBeUndefined();
		expect(openaiFormatFor("openai/gpt-6.3-astra", [naming(key(), astra)], catalog)).toBeUndefined();
	});

	describe("a model Pi's catalog lists: the gateway's rows still decide where they name an entry", () => {
		const listed = buildClaudeFormatCatalog([
			{ id: "gpt-6.1-sol", compat: { supportsStrictMode: true }, thinkingLevelMap: { xhigh: null } },
			{ id: "gpt-6.2-sol", compat: { supportsOpenAIGrammarTools: true }, thinkingLevelMap: { xhigh: "xhigh" } },
		]);

		it("a key answering as another provider, keys on two models, or a named key beside an unnamed one: the Codex format", () => {
			expect(
				openaiFormatFor("gpt-6.1-sol", [naming(key("openrouter.ai"), "openrouter/openai/gpt-6.1-sol")], listed),
			).toBeUndefined();
			expect(
				openaiFormatFor(
					"gpt-6.1-sol",
					[naming(key(), "openai/gpt-6.1-sol"), naming(key(), "openai/gpt-6.2-sol")],
					listed,
				),
			).toBeUndefined();
			expect(openaiFormatFor("gpt-6.1-sol", [naming(key(), "openai/gpt-6.1-sol"), key()], listed)).toBeUndefined();
		});

		it("an id the keys name another model behind takes that model's switches, not the id's", () => {
			expect(openaiFormatFor("gpt-6.1-sol", [naming(key(), "openai/gpt-6.2-sol")], listed)).toEqual({
				api: OPENAI_RESPONSES_API,
				compat: { supportsOpenAIGrammarTools: true },
				thinkingLevelMap: { xhigh: "xhigh" },
			});
			// A model Pi does not list behind a listed id: Pi's defaults, never the id's switches.
			expect(openaiFormatFor("gpt-6.1-sol", [naming(key(), "openai/gpt-6.3-astra")], listed)).toEqual({
				api: OPENAI_RESPONSES_API,
			});
		});

		it("keys that name nothing: openai-responses only on OpenAI's own host or no stated host", () => {
			const exact = {
				api: OPENAI_RESPONSES_API,
				compat: { supportsStrictMode: true },
				thinkingLevelMap: { xhigh: null },
			};
			for (const host of ["api.openai.com", "eu.api.openai.com", " EU.API.OpenAI.com ", null]) {
				expect(openaiFormatFor("gpt-6.1-sol", [{ ...key(), host }], listed), String(host)).toEqual(exact);
			}
			for (const host of ["relay.example", "api.openai.com.relay.example", "notapi.openai.com"]) {
				expect(openaiFormatFor("gpt-6.1-sol", [key(host)], listed), host).toBeUndefined();
			}
			expect(openaiFormatFor("gpt-6.1-sol", [key(), key("relay.example")], listed)).toBeUndefined();
		});
	});

	it("reads Pi's built-in OpenAI models, as openai-responses entries", async () => {
		const builtin = await loadBuiltinOpenAIFormatCatalog();
		expect(openaiFormatFor("gpt-6.1-sol", [key()], builtin)).toMatchObject({
			api: OPENAI_RESPONSES_API,
			compat: { supportsStrictMode: true },
		});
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
		// Only an OpenAI key, which names the model; Pi's catalog has no such id: openai-responses all the same.
		"gpt-unknown-9": { owned_by: "openai", accounts: [account(key(), "openai/gpt-unknown-9")] },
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
			"anthropic/claude-opus-5-5",
		])
			data = withEntry(data, ref, "acme/acme-fast");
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
			"claude-opus-5-5": ANTHROPIC_MESSAGES_API,
			"gpt-6-sol": "codex",
		});
		// Fast is lost on openai-responses, as on anthropic-messages; the Codex-format models keep it.
		expect(loaded.fastModelIds.sort()).toEqual(["gpt-5.5", "gpt-6-luna", "gpt-6.2-sol"]);
		const sol = loaded.models.find((model) => model.id === "gpt-6.1-sol")!;
		expect(sol).not.toHaveProperty("serviceTiers");
		expect(sol).not.toHaveProperty("serviceTiersUnknown");
		// Pi's own adapter switches, by its catalog.
		expect(sol.compat).toMatchObject({ supportsStrictMode: true, supportsOpenAIGrammarTools: true });
		expect(sol.compat).not.toHaveProperty("sendSessionAffinityHeaders");
		// A model Pi does not list gets none of its catalog's switches: Pi's adapter defaults apply.
		const unlisted = loaded.models.find((model) => model.id === "gpt-unknown-9")!;
		expect(unlisted.compat ?? {}).not.toHaveProperty("supportsStrictMode");
		expect(unlisted).not.toHaveProperty("serviceTiers");
		expect(loaded.formats).toBe(MODEL_FORMATS);
		// A ChatGPT-login model is as before: the Codex format, its tier, no switch of Pi's OpenAI catalog.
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

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchGatewaySources,
	fetchGatewaySources as fetchModelSources,
	type GatewayAccount,
	parseGatewayAccounts,
	sourceLabel,
} from "../extensions/gateway.ts";
import { loadMappedModels, toPiModel } from "../extensions/model-map.ts";
import { hasProtocol3Header, marker, provimuxList, served } from "./provimux-fixture.ts";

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

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("where a model comes from, in words", () => {
	it("names the service and whether it is a subscription login or an API key", () => {
		expect(sourceLabel([login("claude")])).toBe("Anthropic sub");
		expect(sourceLabel([key("claude")])).toBe("Anthropic api");
		expect(sourceLabel([login("codex")])).toBe("OpenAI sub");
		expect(sourceLabel([login("devin")])).toBe("Devin sub");
		expect(sourceLabel([login("antigravity")])).toBe("Antigravity sub");
	});

	it("says nothing without credentials", () => {
		expect(sourceLabel([])).toBeUndefined();
	});

	it("puts lower priorities after 'fallback', naming a service again only when it changes", () => {
		expect(sourceLabel([login("claude", 5), login("claude", 3), key("claude", 1), key("claude", 1)])).toBe(
			"Anthropic sub, fallback api",
		);
		expect(sourceLabel([login("claude", 5), login("antigravity", 2)])).toBe(
			"Anthropic sub, fallback Antigravity sub",
		);
		expect(sourceLabel([login("claude", 5), login("antigravity", 2), key("claude", 1)])).toBe(
			"Anthropic sub, fallback Antigravity sub, Anthropic api",
		);
	});

	it("joins the credentials sharing the highest priority with 'or'", () => {
		expect(sourceLabel([login("claude"), key("claude")])).toBe("Anthropic sub or api");
		expect(sourceLabel([login("claude"), login("antigravity")])).toBe("Anthropic sub or Antigravity sub");
	});

	it("takes the highest priority wherever it is listed", () => {
		expect(sourceLabel([key("claude", 1), login("claude", 5)])).toBe("Anthropic sub, fallback api");
	});

	it("goes by the host an API key is sent to, whatever its entry is called", () => {
		expect(sourceLabel([key("openai-compatible-mine", 0, "openrouter.ai")])).toBe("OpenRouter api");
		expect(sourceLabel([key("codex", 0, "api.openai.com")])).toBe("OpenAI api");
		expect(sourceLabel([key("claude", 0, "llm.example.com")])).toBe("llm.example.com api");
		expect(sourceLabel([login("codex", 5), key("codex", 1, "api.openai.com")])).toBe("OpenAI sub, fallback api");
	});

	it("uses CLIProxyAPI's own name for a provider it does not know", () => {
		expect(sourceLabel([key("openai-compatible-mine")])).toBe("mine api");
		expect(sourceLabel([login("somelab")])).toBe("somelab sub");
	});

	it("keeps unknown kinds cleanly", () => {
		expect(sourceLabel([{ provider: "claude", kind: "unknown", priority: 0, host: null }])).toBe("Anthropic unknown");
	});
});

describe("parseGatewayAccounts", () => {
	it("parses protocol-3 rows and preserves forecast: null candidate rows instead of dropping malformed routes", () => {
		const accountId = marker("opus-login");
		expect(
			parseGatewayAccounts(
				[
					{
						provider: "claude",
						kind: "oauth",
						priority: 5,
						host: null,
						forecast: {
							gateway_protocol: 3,
							account: accountId,
							model: "opus",
							answered: ["claude-subscription/claude-opus-5-5"],
							expected: "claude-subscription/claude-opus-5-5",
							adds: { "cache.retention": "1h" },
							billing_mode: "included",
						},
					},
					{ provider: "codex", kind: "apikey", host: "API.OpenAI.com", forecast: null },
					{
						provider: "claude",
						kind: "oauth",
						forecast: {
							gateway_protocol: 3,
							account: "not-a-live-marker",
							model: "opus",
							answered: [],
							expected: null,
							adds: {},
							billing_mode: null,
						},
					},
					null,
				],
				"opus",
			),
		).toEqual([
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: accountId,
					model: "opus",
					answered: ["claude-subscription/claude-opus-5-5"],
					expected: "claude-subscription/claude-opus-5-5",
					adds: { "cache.retention": "1h" },
					billing_mode: "included",
				},
				keeperPin: [],
			},
			{ provider: "codex", kind: "apikey", priority: 0, host: "api.openai.com", forecast: null, keeperPin: [] },
			// Invalid live marker fails closed to forecast: null while preserving the candidate row!
			{ provider: "claude", kind: "oauth", priority: 0, host: null, forecast: null, keeperPin: [] },
			{ provider: "unknown", kind: "unknown", priority: 0, host: null, forecast: null, keeperPin: [] },
		]);
		expect(parseGatewayAccounts(undefined)).toEqual([]);
		expect(parseGatewayAccounts({})).toEqual([]);
	});
});

describe("toPiModel with a source", () => {
	it("adds it to the name", () => {
		expect(
			toPiModel({ slug: "m1", display_name: "Model One" }, undefined, undefined, undefined, "Anthropic sub")?.name,
		).toBe("Model One · Anthropic sub");
		expect(toPiModel({ slug: "m1" }, undefined, undefined, undefined, "Anthropic sub")?.name).toBe(
			"m1 · Anthropic sub",
		);
	});

	it("leaves the name alone without one", () => {
		expect(toPiModel({ slug: "m1", display_name: "Model One" })?.name).toBe("Model One");
	});
});

describe("model names from a gateway speaking Protocol 3", () => {
	const agentDir = () => mkdtempSync(join(tmpdir(), "pi-cpa-sources-"));

	function mockCpa(plainList: unknown, status = 200) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("client_version")) {
				return new Response(
					JSON.stringify({
						models: [
							{ slug: "model-a", display_name: "Model A" },
							{ slug: "model-b", display_name: "Model B" },
						],
					}),
				);
			}
			if (url.endsWith("/v1/models") && hasProtocol3Header(init?.headers)) {
				return new Response(JSON.stringify(plainList), { status });
			}
			if (url.endsWith("/v1/models")) {
				return new Response(JSON.stringify(plainList), { status: status === 406 ? 200 : status });
			}
			return new Response("{}");
		});
	}

	it("carry where each model comes from, whatever the Claude format setting", async () => {
		mockCpa(
			served({
				data: [
					{
						id: "model-a",
						owned_by: "anthropic",
						accounts: [
							{ provider: "claude", kind: "oauth", priority: 5 },
							{ provider: "claude", kind: "apikey", priority: 1 },
						],
					},
					{ id: "model-b", owned_by: "openai" },
				],
			}),
		);
		const loaded = await loadMappedModels("http://127.0.0.1:8317", "key", false, agentDir());
		expect(loaded.models.find((m) => m.id === "model-a")?.name).toBe("Model A · Anthropic sub, fallback api");
		expect(loaded.models.find((m) => m.id === "model-b")?.name).toBe("Model B");
	});

	it("stay as they are when the gateway does not serve protocol 3 (plain CLIProxyAPI or legacy contract 2)", async () => {
		mockCpa({
			contract: 2,
			data: [
				{ id: "model-a", owned_by: "anthropic", accounts: [{ provider: "claude", kind: "oauth", priority: 5 }] },
				{ id: "model-b", owned_by: "openai" },
			],
		});
		const loaded = await loadMappedModels("http://127.0.0.1:8317", "key", false, agentDir());
		expect(loaded.models.map((m) => m.name)).toEqual(["Model A", "Model B"]);
	});

	it("stay as they are when the list can't be read", async () => {
		mockCpa({}, 500);
		const loaded = await loadMappedModels("http://127.0.0.1:8317", "key", false, agentDir());
		expect(loaded.models.map((m) => m.name)).toEqual(["Model A", "Model B"]);
	});
});

describe("fetchModelSources / fetchGatewaySources", () => {
	it("negotiates with X-Provimux-Protocol: 3 (zero query params) and reads owners and accounts", async () => {
		const accountId = marker("model-a#0");
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json(
				provimuxList([
					{
						id: "model-a",
						owned_by: "Anthropic",
						accounts: [{ provider: "claude", kind: "oauth", priority: 5, account: accountId }],
					},
					{ id: "model-b", owned_by: "openai" },
				]),
			),
		);
		const sources = await fetchModelSources("http://cpa/v1/models", "key");
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual(["http://cpa/v1/models"]);
		expect(hasProtocol3Header(fetchMock.mock.calls[0]?.[1]?.headers)).toBe(true);
		expect(sources.protocol).toEqual({ supported: true, version: 3 });
		// A list without keeper_pin pins nothing.
		expect(sources.keeperPinFormats).toEqual([]);
		expect(sources.owners.get("model-a")).toBe("anthropic");
		expect(sources.owners.get("model-b")).toBe("openai");
		expect(sources.accounts.get("model-a")).toEqual([
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: accountId,
					model: "model-a",
					answered: [],
					expected: null,
					adds: {},
					billing_mode: null,
				},
				keeperPin: [],
			},
		]);
		expect(sources.accounts.has("model-b")).toBe(false);
	});

	it("fails closed on HTTP 406 and falls back to plain /v1/models for owners only", async () => {
		const calls: Array<{ url: string; p3: boolean }> = [];
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
			const url = String(input);
			const p3 = hasProtocol3Header(init?.headers);
			calls.push({ url, p3 });
			if (p3) return new Response("Not Acceptable", { status: 406 });
			return Response.json({ object: "list", data: [{ id: "opus", owned_by: "Anthropic" }] });
		});
		const sources = await fetchGatewaySources("http://gw/v1/models", "k");
		expect(calls).toEqual([
			{ url: "http://gw/v1/models", p3: true },
			{ url: "http://gw/v1/models", p3: false },
		]);
		expect(sources.protocol).toEqual({ supported: false, reason: "http_406" });
		expect(sources.keeperPinFormats).toEqual([]);
		expect(sources.owners.get("opus")).toBe("anthropic");
		expect(sources.accounts.size).toBe(0);
	});

	it("is empty on any failure", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
		const sources = await fetchModelSources("http://cpa/v1/models", "key");
		expect(sources.protocol).toEqual({ supported: false, reason: "unreachable" });
		expect(sources.owners.size).toBe(0);
		expect(sources.accounts.size).toBe(0);
	});
});

describe("Provimux Protocol 3 model discovery", () => {
	it("decodes answered, expected, adds, billing_mode, and preserves forecast: null candidate rows", async () => {
		const claudeId = marker("opus-claude");
		const list = provimuxList([
			{
				id: "opus",
				owned_by: "anthropic",
				accounts: [
					{
						provider: "claude",
						kind: "oauth",
						priority: 5,
						account: claudeId,
						answered: ["claude-subscription/claude-opus-5-5"],
						expected: "claude-subscription/claude-opus-5-5",
						adds: { "cache.retention": "1h" },
						billing_mode: "included",
					},
					{ provider: "devin", kind: "oauth", priority: 1, account: null },
				],
			},
		]);
		const asked: Array<{ url: string; p3: boolean }> = [];
		vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
			asked.push({ url: String(input), p3: hasProtocol3Header(init?.headers) });
			return Response.json(list);
		});
		const sources = await fetchGatewaySources("http://gw/v1/models", "k");
		expect(asked).toEqual([{ url: "http://gw/v1/models", p3: true }]);
		expect(sources.protocol).toEqual({ supported: true, version: 3 });
		expect(sources.accounts.get("opus")).toEqual([
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: claudeId,
					model: "opus",
					answered: ["claude-subscription/claude-opus-5-5"],
					expected: "claude-subscription/claude-opus-5-5",
					adds: { "cache.retention": "1h" },
					billing_mode: "included",
				},
				keeperPin: [],
			},
			{ provider: "devin", kind: "oauth", priority: 1, host: null, forecast: null, keeperPin: [] },
		]);
	});

	it("discards accounts when a gateway omits gateway_protocol: 3 (even if accounts are present)", async () => {
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: unknown) => {
			asked.push(String(input));
			const { gateway_protocol: _gp, ...older } = provimuxList([
				{ id: "opus", owned_by: "anthropic", accounts: [{ provider: "claude", answered: ["anthropic/x"] }] },
			]);
			return Response.json(older);
		});
		const sources = await fetchGatewaySources("http://gw/v1/models", "k");
		expect(asked).toEqual(["http://gw/v1/models"]);
		expect(sources.read).toBe(true);
		expect(sources.protocol).toEqual({ supported: false, reason: "not_protocol_3" });
		expect(sources.keeperPinFormats).toEqual([]);
		expect(sources.owners.get("opus")).toBe("anthropic");
		expect(sources.accounts.size).toBe(0);
	});
});

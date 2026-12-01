import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchModelSources, loadMappedModels, toPiModel } from "../extensions/lib.ts";
import { gatewayRoute } from "../extensions/registered.ts";
import { type Account, parseAccounts, sourceLabel } from "../extensions/sources.ts";
import { includeOf, provimuxList } from "./provimux-fixture.ts";

const login = (provider: string, priority = 0): Account => ({ provider, kind: "oauth", priority });
const key = (provider: string, priority = 0, host?: string): Account => ({
	provider,
	kind: "apikey",
	priority,
	...(host ? { host } : {}),
});

afterEach(() => {
	vi.restoreAllMocks();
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

	it("keeps a kind it does not know as CLIProxyAPI wrote it", () => {
		expect(sourceLabel([{ provider: "claude", kind: "token", priority: 0 }])).toBe("Anthropic token");
	});
});

describe("parseAccounts", () => {
	it("reads the credentials of a model list entry and skips what is not one", () => {
		expect(
			parseAccounts([
				{ provider: "claude", kind: "oauth", priority: 5 },
				{ provider: "codex", kind: "apikey", host: "API.OpenAI.com" },
				{ provider: "claude" },
				"x",
				null,
			]),
		).toEqual([
			{ provider: "claude", kind: "oauth", priority: 5 },
			// No priority given: none told (CLIProxyAPI routes it as 0, priorityOf).
			{ provider: "codex", kind: "apikey", host: "api.openai.com" },
		]);
		expect(parseAccounts(undefined)).toEqual([]);
		expect(parseAccounts({})).toEqual([]);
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

describe("model names from a CLIProxyAPI that lists its credentials", () => {
	const agentDir = () => mkdtempSync(join(tmpdir(), "pi-cpa-sources-"));

	function mockCpa(plainList: unknown, status = 200) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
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
			if (url.endsWith("/v1/models?include=accounts")) {
				return new Response(JSON.stringify(plainList), { status });
			}
			return new Response("{}");
		});
	}

	it("carry where each model comes from, whatever the Claude format setting", async () => {
		mockCpa({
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
		});
		const loaded = await loadMappedModels("http://127.0.0.1:8317", "key", false, agentDir());
		expect(loaded.models.find((m) => m.id === "model-a")?.name).toBe("Model A · Anthropic sub, fallback api");
		expect(loaded.models.find((m) => m.id === "model-b")?.name).toBe("Model B");
	});

	it("stay as they are when CLIProxyAPI lists no credentials", async () => {
		mockCpa({
			data: [
				{ id: "model-a", owned_by: "anthropic" },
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

describe("fetchModelSources", () => {
	it("asks for the credentials and reads owners and accounts", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					data: [
						{
							id: "model-a",
							owned_by: "Anthropic",
							accounts: [{ provider: "claude", kind: "oauth", priority: 5 }],
						},
						{ id: "model-b", owned_by: "openai" },
					],
				}),
			),
		);
		const sources = await fetchModelSources("http://cpa/v1/models", "key");
		// Contract 2 first; this answer is not contract 2, so the accounts are asked next.
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
			"http://cpa/v1/models?include=entries",
			"http://cpa/v1/models?include=accounts",
		]);
		expect(sources.owners.get("model-a")).toBe("anthropic");
		expect(sources.owners.get("model-b")).toBe("openai");
		expect(sources.accounts.get("model-a")).toEqual([{ provider: "claude", kind: "oauth", priority: 5 }]);
		expect(sources.accounts.has("model-b")).toBe(false);
	});

	it("is empty on any failure", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
		const sources = await fetchModelSources("http://cpa/v1/models", "key");
		expect(sources.owners.size).toBe(0);
		expect(sources.accounts.size).toBe(0);
	});
});

describe("Provimux's contract 2, as it is landed (prices-and-cache.md 5.2)", () => {
	const example = JSON.parse(
		readFileSync(new URL("./fixtures/provimux-contract-2.json", import.meta.url), "utf8"),
	) as ReturnType<typeof provimuxList>;

	it("reads the design's own example: the entries named, the entry expected and what is added, per account", async () => {
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: unknown) => {
			asked.push(String(input));
			return Response.json(example);
		});
		const sources = await fetchModelSources("http://gw/v1/models", "k");
		expect(asked).toEqual(["http://gw/v1/models?include=entries"]);
		expect(sources.contract).toBe(2);
		const accounts = sources.accounts.get("opus")!;
		expect(accounts).toEqual([
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				account: "a.jvwtubr4vdp5dfnhj7jm",
				answered: ["claude-subscription/claude-opus-5-5"],
				expected: "claude-subscription/claude-opus-5-5",
				adds: { "cache.retention": "1h" },
			},
			{ provider: "devin", kind: "oauth", priority: 1, account: "a.vymubsbmffkad6cmardq" },
		]);
		// The route the reader gets: the login named and expected, with the hour it adds; Devin's login names nothing
		// (expected null: its variant is chosen per request), a candidate of which nothing is known (R8).
		expect(gatewayRoute("opus", accounts)).toEqual({
			kind: "provimux",
			model: "opus",
			accounts: [
				{
					access: "login",
					answered: ["claude-subscription/claude-opus-5-5"],
					expected: "claude-subscription/claude-opus-5-5",
					adds: { "cache.retention": "1h" },
				},
				{ access: "login", answered: [], expected: null, adds: {} },
			],
		});
	});

	it("the test fixture serves that shape: every marked row with answered, expected and adds; none on include=accounts", () => {
		const list = provimuxList([
			{
				id: "opus",
				owned_by: "anthropic",
				accounts: [
					{
						provider: "claude",
						answered: ["claude-subscription/claude-opus-5-5"],
						adds: { "cache.retention": "1h" },
					},
					{ provider: "devin" },
					{ provider: "claude", account: null },
				],
			},
		]);
		expect(Object.keys(list)).toEqual(["object", "contract", "data"]);
		const [login, devin, unmarked] = list.data[0]!.accounts as Array<Record<string, unknown>>;
		expect(Object.keys(login!).sort()).toEqual(Object.keys(example.data[0]!.accounts[0]!).sort());
		expect(login!.account).toMatch(/^[as]\.[a-z2-7]{20}$/);
		expect(login!.answered).toEqual([{ entry: "claude-subscription/claude-opus-5-5", on: "2026-12-01" }]);
		expect(devin).toMatchObject({ answered: [], expected: null, adds: {} });
		expect(unmarked).toEqual({ provider: "claude", kind: "oauth", priority: 0 });
		const accountsOnly = provimuxList([{ id: "opus", accounts: [{ provider: "claude" }] }], "accounts");
		expect(accountsOnly).not.toHaveProperty("contract");
		expect(accountsOnly.data[0]!.accounts[0]).not.toHaveProperty("expected");
		expect(accountsOnly.data[0]!.accounts[0]).not.toHaveProperty("adds");
		expect(includeOf("http://gw/v1/models?include=Accounts,ENTRIES")).toBe("entries");
	});

	it("an answer to include=entries that is not contract 2 is not read for expected or adds: include=accounts is asked", async () => {
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: unknown) => {
			const url = String(input);
			asked.push(url);
			// An older Provimux ignores the value it does not know and answers its plain list.
			if (includeOf(url) === "entries") return Response.json({ object: "list", data: [{ id: "opus" }] });
			return Response.json(
				provimuxList([{ id: "opus", accounts: [{ provider: "claude", answered: ["anthropic/x"] }] }], "accounts"),
			);
		});
		const sources = await fetchModelSources("http://gw/v1/models", "k");
		expect(asked).toEqual(["http://gw/v1/models?include=entries", "http://gw/v1/models?include=accounts"]);
		expect(sources.contract).toBeUndefined();
		expect(sources.accounts.get("opus")?.[0]).toMatchObject({ answered: ["anthropic/x"] });
		expect(sources.accounts.get("opus")?.[0]).not.toHaveProperty("expected");
	});
});

/**
 * The release review's blockers: the key file's mode, a key bound to its address, Pi's offline mode, a login that
 * checks it read a model list, and a new key's list replacing the old one.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import providerExtension from "../extensions/index.ts";
import {
	CONFIG_FILE_NAME,
	encodeRefreshMeta,
	fetchCodexModels,
	loadModelsCache,
	MODEL_FORMATS,
	MODELS_CACHE_FILE_NAME,
	NotAModelListError,
	type PiProviderModel,
	resolveConnectionStatus,
	resolveEndpoints,
	resolveMappedModels,
	saveConfigFile,
	saveModelsCache,
	VALUES_SOURCE,
} from "../extensions/lib.ts";
import { dataCachePath, fetchDataset } from "../extensions/providers-dev.ts";
import { resetStartRecords } from "../extensions/start.ts";
import { exampleDataset, providersDevAnswer, withEntry, withServiceTiers } from "./providers-dev-fixture.ts";
import { provimuxList, served } from "./provimux-fixture.ts";

const ENV_NAMES = [
	"PI_CODING_AGENT_DIR",
	"PI_OFFLINE",
	"PROVIMUX_API_KEY",
	"PROVIMUX_BASE_URL",
	"PROVIMUX_FAST",
	"PROVIMUX_PROVIDER_ID",
	"PROVIMUX_PROVIDER_NAME",
	"PROVIMUX_CLAUDE_MESSAGES",
] as const;

const A = "http://127.0.0.1:18401";
const B = "http://127.0.0.1:18402";

let agentDir: string;
let savedEnv: Map<string, string | undefined>;
let savedUmask: number;

beforeEach(() => {
	savedEnv = new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
	for (const name of ENV_NAMES) delete process.env[name];
	// The review's case: a user whose umask lets group and others read new files.
	savedUmask = process.umask(0o022);
	agentDir = join(mkdtempSync(join(tmpdir(), "pi-provimux-blockers-")), "agent");
	// As Pi leaves it: 0755 under this umask, so the file's own mode is all that keeps the key private.
	mkdirSync(agentDir);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PROVIMUX_CLAUDE_MESSAGES = "off";
});

afterEach(() => {
	vi.restoreAllMocks();
	process.umask(savedUmask);
	rmSync(join(agentDir, ".."), { recursive: true, force: true });
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const mode = (path: string) => statSync(path).mode & 0o777;
const config = () => join(agentDir, CONFIG_FILE_NAME);
const cache = () => join(agentDir, MODELS_CACHE_FILE_NAME);

function codexModel(id: string) {
	return { slug: id, display_name: id, input_modalities: ["text"] };
}

function piModel(id: string): PiProviderModel {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
	};
}

function savedList(baseUrl: string, ids: string[], apiKey?: string): void {
	const endpoints = resolveEndpoints(baseUrl);
	saveModelsCache(
		agentDir,
		{
			models: ids.map(piModel),
			fastModelIds: [],
			inferenceBaseUrl: endpoints.inferenceBaseUrl,
			modelsUrl: endpoints.modelsUrl,
			claudeMessages: "off",
			values: VALUES_SOURCE,
			formats: MODEL_FORMATS,
		},
		Date.now(),
		apiKey,
	);
}

/**
 * Every request the extension sends, with the key it carried; `answer` says what each model-list request gets, and
 * `first` what any request gets where it answers (providers.dev, the list with accounts).
 */
function recordFetch(
	answer: (url: string, key: string | undefined) => Response | Promise<Response>,
	first?: (url: string) => Response | undefined,
) {
	const sent: Array<{ url: string; key?: string }> = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const headers = new Headers(init?.headers);
		const auth = headers.get("authorization");
		const key = auth ? auth.replace(/^Bearer\s+/i, "") : undefined;
		sent.push({ url, ...(key ? { key } : {}) });
		const own = first?.(url);
		if (own) return own;
		if (/providers\.dev/.test(url)) return new Response("{}", { status: 503 });
		if (/include=(entries|accounts)/.test(url)) return new Response(JSON.stringify({ object: "list", data: [] }));
		return answer(url, key);
	});
	return { sent, spy };
}

function piMock() {
	const pi = {
		registerCommand: vi.fn(),
		unregisterProvider: vi.fn(),
		registerProvider: vi.fn(),
		on: vi.fn(),
	} as unknown as ExtensionAPI;
	const calls = () =>
		(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls as Array<
			[string, { models?: PiProviderModel[]; apiKey?: string; oauth?: any }]
		>;
	return {
		pi,
		/** The models of the last registration (none: an empty list). */
		lastModels: () => (calls().at(-1)?.[1].models ?? []).map((m) => m.id),
		lastCosts: () => (calls().at(-1)?.[1].models ?? []).map((m) => m.cost),
		oauth: () => calls().find(([, c]) => c.oauth?.login)![1].oauth,
	};
}

const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

describe("1. the key file is the owner's alone", () => {
	it("a new provimux.json is written 0600 under umask 022, whole (no temporary file left)", () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-secret" });
		expect(mode(config())).toBe(0o600);
		expect(mode(agentDir)).toBe(0o755);
		expect(readdirSync(agentDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("an existing 0644 provimux.json is made 0600 by the next write", () => {
		writeFileSync(config(), JSON.stringify({ pause: false }), { mode: 0o644 });
		expect(mode(config())).toBe(0o644);
		saveConfigFile(agentDir, { fast: true });
		expect(mode(config())).toBe(0o600);
	});

	it("an existing 0644 provimux.json and model list are made 0600 when the extension starts", async () => {
		writeFileSync(config(), JSON.stringify({ baseUrl: A, apiKey: "sk-secret" }), { mode: 0o644 });
		savedList(A, ["m1"], "sk-secret");
		chmodSync(cache(), 0o644);
		process.env.PI_OFFLINE = "1";
		await providerExtension(piMock().pi);
		expect(mode(config())).toBe(0o600);
		expect(mode(cache())).toBe(0o600);
	});

	it("the saved model list is written 0600 too (it names the key's fingerprint)", () => {
		savedList(A, ["m1"], "sk-secret");
		expect(mode(cache())).toBe(0o600);
	});
});

describe("2. a key is sent only to the address it was given for", () => {
	it("the address changes alone (PROVIMUX_BASE_URL): no key, and where the saved one belongs", () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		process.env.PROVIMUX_BASE_URL = B;
		const status = resolveConnectionStatus(agentDir, "provimux");
		expect(status.connection).toBeNull();
		expect(status.keyHeldFor).toBe(A);
	});

	it("the address changes alone (provimux.json's baseUrl edited, the key left): no key", () => {
		saveConfigFile(agentDir, { baseUrl: B, apiKey: "sk-a", apiKeyFor: A });
		expect(resolveConnectionStatus(agentDir, "provimux").connection).toBeNull();
	});

	/** A key in provimux.json and auth.json, both naming A, with no apiKeyFor. */
	function unboundLogin(): void {
		writeFileSync(config(), JSON.stringify({ baseUrl: A, apiKey: "sk-old", providerId: "provimux" }));
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({
				provimux: { type: "oauth", access: "sk-old", refresh: encodeRefreshMeta(A), expires: Date.now() + 1e9 },
			}),
		);
	}

	it("a saved key with no apiKeyFor is unbound, its address inferred from neither baseUrl nor auth.json", () => {
		unboundLogin();
		expect(resolveConnectionStatus(agentDir, "provimux")).toMatchObject({ connection: null, unboundKey: true });
		rmSync(config());
		expect(resolveConnectionStatus(agentDir, "provimux")).toMatchObject({ connection: null, unboundKey: true });
	});

	it("a key with no apiKeyFor, then only baseUrl edited to B: no key is sent, to B or A, and the warning says to /login once", async () => {
		unboundLogin();
		for (const edited of [false, true]) {
			if (edited) writeFileSync(config(), JSON.stringify({ baseUrl: B, apiKey: "sk-old", providerId: "provimux" }));
			const { sent, spy } = recordFetch(() => new Response(JSON.stringify({ models: [codexModel("m1")] })));
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			// Each pass is a new start of Pi.
			resetStartRecords();
			const mock = piMock();
			await providerExtension(mock.pi);
			await settle();
			expect(sent).toEqual([]);
			expect(mock.lastModels()).toEqual([]);
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("Your saved key is not bound to a gateway: run /login once to bind it"),
			);
			spy.mockRestore();
			warn.mockRestore();
		}
	});

	it("the same address in another form still gets its key; a key given with the address is used", () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		process.env.PROVIMUX_BASE_URL = `${A}/v1`;
		expect(resolveConnectionStatus(agentDir, "provimux").connection?.apiKey).toBe("sk-a");
		process.env.PROVIMUX_BASE_URL = B;
		process.env.PROVIMUX_API_KEY = "sk-b";
		expect(resolveConnectionStatus(agentDir, "provimux").connection?.apiKey).toBe("sk-b");
	});

	it("at start, the address changed alone: nothing is sent with a key, and the log asks for a login", async () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		savedList(A, ["m1"], "sk-a");
		process.env.PROVIMUX_BASE_URL = B;
		const { sent } = recordFetch(() => new Response(JSON.stringify({ models: [codexModel("b1")] })));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const mock = piMock();
		await providerExtension(mock.pi);
		await settle();
		expect(sent.filter((request) => request.key)).toEqual([]);
		expect(mock.lastModels()).toEqual([]);
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/saved key was given for .*\/login Provimux/));
	});
});

describe("3. pi --offline: nothing is sent", () => {
	it("with a saved list: it is registered, and no request goes out (not even a background refresh)", async () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		savedList(A, ["m1", "m2"], "sk-a");
		process.env.PI_OFFLINE = "1";
		const { sent } = recordFetch(() => new Response(JSON.stringify({ models: [] })));
		const mock = piMock();
		await providerExtension(mock.pi);
		await settle();
		expect(mock.lastModels()).toEqual(["m1", "m2"]);
		expect(sent).toEqual([]);
	});

	it("with no saved list: no models, a clear message, and no request", async () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		process.env.PI_OFFLINE = "true";
		const { sent } = recordFetch(() => new Response(JSON.stringify({ models: [codexModel("x")] })));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const mock = piMock();
		await providerExtension(mock.pi);
		await settle();
		expect(mock.lastModels()).toEqual([]);
		expect(sent).toEqual([]);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Pi is offline"));
	});

	it("providers.dev's answers: the copy on disk only", async () => {
		process.env.PI_OFFLINE = "1";
		const { sent } = recordFetch(() => new Response("{}"));
		const data = await fetchDataset(agentDir, ["openai/gpt-x"]);
		expect(sent).toEqual([]);
		expect(data.summaries).toEqual([]);
	});
});

describe("4. a login checks that it read a model list", () => {
	async function login(prompts: string[], answer: (url: string) => Response) {
		recordFetch((url) => answer(url));
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "info").mockImplementation(() => {});
		const mock = piMock();
		await providerExtension(mock.pi);
		const progress: string[] = [];
		const asked: string[] = [];
		let next = 0;
		const result = await mock
			.oauth()
			.login({
				onPrompt: async ({ message }: { message: string }) => {
					asked.push(message.includes("URL") ? "url" : "key");
					if (next >= prompts.length) throw new Error("no more answers");
					return prompts[next++];
				},
				onProgress: (message: string) => progress.push(message),
			})
			.then(
				(credentials: unknown) => credentials,
				(error: Error) => error,
			);
		return { result, progress, asked, mock };
	}

	it("an HTML page with HTTP 200 is an error: nothing is saved, and the questions come back", async () => {
		const { result, progress, asked } = await login([A, "sk-a"], () => new Response("<html>Welcome</html>"));
		expect(result).toBeInstanceOf(Error);
		expect(asked).toEqual(["url", "key", "url"]);
		expect(progress.some((line) => line.includes("not with a model list"))).toBe(true);
		expect(existsSync(config())).toBe(false);
		expect(existsSync(cache())).toBe(false);
	});

	it("HTTP 204 and JSON without a list are errors; an empty list is a list", async () => {
		const url = `${A}/v1/models?client_version=pi`;
		const reply = (response: Response) => vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => response);
		reply(new Response(null, { status: 204 }));
		await expect(fetchCodexModels(url, "k")).rejects.toThrow("204");
		reply(new Response(JSON.stringify({ hello: "world" })));
		await expect(fetchCodexModels(url, "k")).rejects.toBeInstanceOf(NotAModelListError);
		reply(new Response("not json"));
		await expect(fetchCodexModels(url, "k")).rejects.toBeInstanceOf(NotAModelListError);
		reply(new Response(JSON.stringify({ models: [] })));
		await expect(fetchCodexModels(url, "k")).resolves.toEqual([]);
	});

	it('rows without a model id are not a model list: {"data":[{"status":"healthy"}]} and ["service ready"] are refused, and a login with them saves nothing', async () => {
		const url = `${A}/v1/models?client_version=pi`;
		for (const body of [{ data: [{ status: "healthy" }] }, ["service ready"], { models: [{ id: "" }] }]) {
			vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => new Response(JSON.stringify(body)));
			await expect(fetchCodexModels(url, "k"), JSON.stringify(body)).rejects.toBeInstanceOf(NotAModelListError);
		}
		vi.restoreAllMocks();
		const { result } = await login(
			[A, "sk-a"],
			() => new Response(JSON.stringify({ data: [{ status: "healthy" }] })),
		);
		expect(result).toBeInstanceOf(Error);
		expect(existsSync(config())).toBe(false);
		expect(existsSync(cache())).toBe(false);
	});

	it("an invalid URL is asked again, before the key", async () => {
		const { result, progress, asked } = await login(
			["http://not a url", A, "sk-a"],
			() => new Response(JSON.stringify({ models: [codexModel("m1")] })),
		);
		expect(result).toMatchObject({ access: "sk-a" });
		expect(asked).toEqual(["url", "url", "key"]);
		expect(progress.some((line) => line.includes("is not an address Pi can use"))).toBe(true);
	});

	it("an invalid address in the environment does not stop the extension: /login is still registered", async () => {
		process.env.PROVIMUX_BASE_URL = "http://not a url";
		process.env.PROVIMUX_API_KEY = "sk-a";
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const mock = piMock();
		await expect(providerExtension(mock.pi)).resolves.toBeUndefined();
		expect(mock.oauth()).toBeDefined();
	});
});

describe("5. a new key's list replaces the old one", () => {
	it("key A with one model, then a login with key B and an empty catalog: A's list is registered (none was), B's empty one saved for the next start, which registers none", async () => {
		const byKey: Record<string, string[]> = { "sk-a": ["model-of-a"], "sk-b": [] };
		recordFetch((_url, key) => new Response(JSON.stringify({ models: (byKey[key ?? ""] ?? []).map(codexModel) })));
		vi.spyOn(console, "info").mockImplementation(() => {});
		const mock = piMock();
		await providerExtension(mock.pi);
		const prompts =
			(key: string) =>
			async ({ message }: { message: string }) =>
				message.includes("URL") ? A : key;

		// The running Pi has no Provimux model: the first login's list is registered now (start.ts).
		await mock.oauth().login({ onPrompt: prompts("sk-a") });
		expect(mock.lastModels()).toEqual(["model-of-a"]);
		expect(loadModelsCache(agentDir, A, "sk-a")?.models.map((model) => model.id)).toEqual(["model-of-a"]);

		// Models are registered now: the next login's list is for the next start.
		const progress: string[] = [];
		await mock.oauth().login({ onPrompt: prompts("sk-b"), onProgress: (line: string) => progress.push(line) });
		expect(mock.lastModels()).toEqual(["model-of-a"]);
		expect(progress.at(-1)).toContain("Restart Pi to use them");
		expect(loadModelsCache(agentDir, A, "sk-b")?.models).toEqual([]);

		resetStartRecords();
		const restarted = piMock();
		await providerExtension(restarted.pi);
		expect(restarted.lastModels()).toEqual([]);
	});

	it("the review's three offline starts under A, B and C: a list with no keyId registers nothing, and nothing is sent", async () => {
		const endpoints = resolveEndpoints(A);
		writeFileSync(
			cache(),
			JSON.stringify({
				models: [piModel("example-route")],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
				fetchedAt: Date.now(),
			}),
		);
		process.env.PI_OFFLINE = "1";
		process.env.PROVIMUX_BASE_URL = A;
		for (const key of ["sk-a", "sk-b", "sk-c"]) {
			process.env.PROVIMUX_API_KEY = key;
			const { sent, spy } = recordFetch(() => new Response(JSON.stringify({ models: [] })));
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			// Each pass is a new start of Pi.
			resetStartRecords();
			const mock = piMock();
			await providerExtension(mock.pi);
			await settle();
			expect(mock.lastModels(), key).toEqual([]);
			expect(sent, key).toEqual([]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("Pi is offline"));
			spy.mockRestore();
			warn.mockRestore();
		}
	});

	it("a list saved for another key is not used at start", async () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-b", apiKeyFor: A });
		savedList(A, ["model-of-a"], "sk-a");
		expect(loadModelsCache(agentDir, A, "sk-b")).toBeNull();
		process.env.PI_OFFLINE = "1";
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const mock = piMock();
		await providerExtension(mock.pi);
		expect(mock.lastModels()).toEqual([]);
	});
});

describe("8. Fast pricing offline", () => {
	it("PROVIMUX_FAST=true offline with a standard-price saved list registers the same price as an online refresh", async () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		// providers.dev: openai/gpt-x at $2 in, $4 in the priority tier it publishes (acme/acme-fast's prices).
		const data = withEntry(exampleDataset(), "openai/gpt-x", "acme/acme-fast");
		const tiered = { ...codexModel("gpt-x"), service_tiers: [{ id: "priority", name: "Fast" }] };
		const listed = {
			data: [
				{
					id: "gpt-x",
					accounts: [
						{ provider: "codex", kind: "apikey", answered: [{ entry: "openai/gpt-x", on: "2026-12-01" }] },
					],
				},
			],
		};
		recordFetch(
			() => new Response(JSON.stringify({ models: [tiered] })),
			(url) =>
				providersDevAnswer(data, url) ??
				(url.includes("include=entries") ? Response.json(served(listed)) : undefined),
		);
		const online = await resolveMappedModels(agentDir, A, "sk-a", {
			forceRefresh: true,
			fastMode: true,
			claudeMessages: "off",
			shouldCommit: () => false,
		});
		const expected = online.loaded.models[0]?.cost;
		expect(expected?.input).toBe(4);

		// The saved list, read with Fast off: the standard price.
		await resolveMappedModels(agentDir, A, "sk-a", { forceRefresh: true, fastMode: false, claudeMessages: "off" });
		expect(loadModelsCache(agentDir, A, "sk-a")?.models[0]?.cost.input).toBe(2);
		vi.restoreAllMocks();

		process.env.PI_OFFLINE = "1";
		process.env.PROVIMUX_FAST = "true";
		const { sent } = recordFetch(() => new Response("{}"));
		const mock = piMock();
		await providerExtension(mock.pi);
		expect(sent).toEqual([]);
		expect(mock.lastCosts()).toEqual([expected]);
		// Ultra Fast: openai/gpt-x's service_tier control offers no ultrafast, so no tier is sent: the standard price,
		// never Fast's.
		delete process.env.PROVIMUX_FAST;
		saveConfigFile(agentDir, { fast: "ultrafast" });
		// The next start.
		resetStartRecords();
		const ultra = piMock();
		await providerExtension(ultra.pi);
		expect(ultra.lastCosts()[0]?.input).toBe(2);
	});
});

describe("9. the startup retry replaces the saved list", () => {
	it("after an outage at start, nothing reads the list again in that Pi; the next start's smaller list removes the dropped model", async () => {
		vi.useFakeTimers();
		try {
			saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
			savedList(A, ["kept", "dropped"], "sk-a");
			let lists = 0;
			recordFetch(() => {
				lists += 1;
				// The start: the gateway is down. The next start: it lists one model.
				if (lists === 1) return new Response("down", { status: 503 });
				return new Response(JSON.stringify({ models: [codexModel("kept")] }));
			});
			const mock = piMock();
			await providerExtension(mock.pi);
			await vi.advanceTimersByTimeAsync(100);
			expect(lists).toBe(1);
			expect(mock.lastModels()).toEqual(["kept", "dropped"]);

			await vi.advanceTimersByTimeAsync(3_600_000);
			expect(lists).toBe(1);
			expect(mock.lastModels()).toEqual(["kept", "dropped"]);

			resetStartRecords();
			const restarted = piMock();
			await providerExtension(restarted.pi);
			expect(lists).toBe(2);
			expect(restarted.lastModels()).toEqual(["kept"]);
			expect(loadModelsCache(agentDir, A, "sk-a")?.models.map((m) => m.id)).toEqual(["kept"]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("10. prices at their published instant (R4), and providers.dev's copy owner-only", () => {
	/** USD per million tokens, as price_at_publication gives a rate. */
	const rates = (input: number, output: number) =>
		(
			[
				["text.input", input],
				["text.output", output],
			] as const
		).map(([meter, amount]) => ({
			meter,
			lifetime_s: null,
			lifetime_value: null,
			amount,
			currency: "USD",
			unit: { name: "token", quantity: 1_000_000 },
		}));
	/** openai-codex/gpt-6.2-sol as published: Ultra Fast at 3 times the base price ($6 in) until 2027-03-01, 6 times from then ($12). */
	function dated() {
		const data = withServiceTiers(exampleDataset(), "openai-codex/gpt-6.2-sol");
		const summary = data.summaries.find((one) => one.ref === "openai-codex/gpt-6.2-sol")!;
		const ultra = summary.price_at_publication.service_tiers.find(
			(one: { value: string }) => one.value === "ultrafast",
		);
		ultra.rates = rates(6, 30);
		ultra.next_change = { at: "2027-03-01T00:00:00.000Z", rates: rates(12, 60), tiers: [] };
		return data;
	}
	const sol = { ...codexModel("gpt-6.2-sol"), service_tiers: [{ id: "priority" }] };
	const listed = provimuxList([
		{ id: "gpt-6.2-sol", accounts: [{ provider: "codex", answered: ["openai-codex/gpt-6.2-sol"] }] },
	]);
	const serve = (data: ReturnType<typeof dated>) =>
		recordFetch(
			() => new Response(JSON.stringify({ models: [sol] })),
			(url) =>
				providersDevAnswer(data, url) ?? (url.includes("include=entries") ? Response.json(listed) : undefined),
		);

	it("the review's case: registered on Feb 28 at $6, the saved list read offline on Mar 1 counts $12", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2027-02-28T15:00:00.000Z"));
			serve(dated());
			const before = await resolveMappedModels(agentDir, A, "sk-a", { forceRefresh: true, fastMode: "ultrafast" });
			expect(before.loaded.models[0]?.cost.input).toBe(6);
			expect(before.loaded.nextPriceChange).toBe("2027-03-01T00:00:00.000Z");
			vi.restoreAllMocks();
			vi.setSystemTime(new Date("2027-03-01T02:00:00.000Z"));
			const { sent } = recordFetch(() => new Response("{}"));
			const after = await resolveMappedModels(agentDir, A, "sk-a", { offline: true, fastMode: "ultrafast" });
			expect(sent).toEqual([]);
			expect(after.loaded.models[0]?.cost.input).toBe(12);
			expect(after.loaded.nextPriceChange).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("in an open session: the price registered at the start stays past the change's instant, with no request; the next start registers the new one", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2027-02-28T23:59:00.000Z"));
			saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A, fast: "ultrafast" });
			serve(dated());
			const mock = piMock();
			await providerExtension(mock.pi);
			await vi.advanceTimersByTimeAsync(100);
			expect(mock.lastCosts()[0]?.input).toBe(6);
			const registrations = (mock.pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls.length;
			vi.restoreAllMocks();
			const { sent } = recordFetch(() => new Response("{}"));
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect((mock.pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls.length).toBe(registrations);
			expect(mock.lastCosts()[0]?.input).toBe(6);
			expect(sent).toEqual([]);

			// The next start, offline: the saved list priced at its instant.
			process.env.PI_OFFLINE = "1";
			resetStartRecords();
			const restarted = piMock();
			await providerExtension(restarted.pi);
			expect(restarted.lastCosts()[0]?.input).toBe(12);
			expect(sent).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a fresh /login registers its list at that instant's price, which stays past the change; the next start registers the new price", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2027-02-28T23:59:00Z"));
			saveConfigFile(agentDir, { fast: "ultrafast" });
			serve(dated());
			const mock = piMock();
			await providerExtension(mock.pi);
			const progress: string[] = [];
			await mock.oauth().login({
				onPrompt: async ({ message }: { message: string }) => (message.includes("URL") ? A : "sk-a"),
				onProgress: (line: string) => progress.push(line),
			});
			expect(mock.lastCosts()[0]?.input).toBe(6);
			expect(progress.at(-1)).toContain("and in /model now");
			expect(loadModelsCache(agentDir, A, "sk-a")?.models.map((model) => model.id)).toEqual(["gpt-6.2-sol"]);

			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect(mock.lastCosts()[0]?.input).toBe(6);
			resetStartRecords();
			const restarted = piMock();
			await providerExtension(restarted.pi);
			expect(restarted.lastCosts()[0]?.input).toBe(12);
		} finally {
			vi.useRealTimers();
		}
	});

	it("an existing providers.dev copy group- and world-readable (0644) is made 0600 at start, offline too", async () => {
		saveConfigFile(agentDir, { baseUrl: A, apiKey: "sk-a", apiKeyFor: A });
		savedList(A, ["m1"], "sk-a");
		const path = dataCachePath(agentDir);
		mkdirSync(join(agentDir, "tmp"), { recursive: true });
		writeFileSync(path, JSON.stringify({ schema: 2, answers: {} }), { mode: 0o644 });
		chmodSync(path, 0o644);
		process.env.PI_OFFLINE = "1";
		await providerExtension(piMock().pi);
		expect(mode(path)).toBe(0o600);
	});

	it("providers.dev's copy is written 0600 under umask 022, like the key file and the saved list", async () => {
		serve(dated());
		await resolveMappedModels(agentDir, A, "sk-a", { forceRefresh: true });
		expect(mode(dataCachePath(agentDir))).toBe(0o600);
	});
});

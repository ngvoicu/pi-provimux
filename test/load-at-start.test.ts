// A running Pi's models never change after its start (start.ts): what a later call of the extension registers, what a
// list read later changes, and how /provimux-refresh says what a restart would bring.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayList, type ListedSources } from "../extensions/gateway-list.ts";
import providerExtension from "../extensions/index.ts";
import {
	CONFIG_FILE_NAME,
	loadModelsCache,
	MODEL_FORMATS,
	type PiProviderModel,
	resolveEndpoints,
	saveModelsCache,
	VALUES_SOURCE,
} from "../extensions/lib.ts";
import { changeLines, hasChanges, listChanges, startRecord } from "../extensions/start.ts";
import { REQUEST_EVENT, UPSTREAMS_EVENT } from "../extensions/upstreams.ts";

const BASE = "http://127.0.0.1:18541";

function model(id: string, extra: Partial<PiProviderModel> = {}): PiProviderModel {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
		...extra,
	};
}

describe("what /provimux-refresh says changes", () => {
	it("models added and removed, and each value changed, in words", () => {
		const before = [
			model("kept", {
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
				promptCache: { short: 3600, long: 3600 },
				entries: ["claude-subscription/claude-opus-5-5"],
				route: {
					kind: "provimux",
					model: "kept",
					accounts: [
						{
							access: "login",
							answered: [],
							expected: "claude-subscription/claude-opus-5-5",
							adds: { "cache.retention": "1h" },
						},
					],
				},
			}),
			model("dropped"),
			model("same", { contextWindow: 200_000, lastSeenAt: 1 }),
		];
		const after = [
			model("kept", {
				contextWindow: 200_000,
				maxTokens: 32_000,
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				entries: ["anthropic/claude-opus-5-5"],
				route: {
					kind: "provimux",
					model: "kept",
					accounts: [{ access: "login", answered: [], expected: "anthropic/claude-opus-5-5", adds: {} }],
				},
			}),
			model("added"),
			// When it was last seen is no value Pi uses.
			model("same", { contextWindow: 200_000, lastSeenAt: 2 }),
		];
		const changes = listChanges(before, after);
		expect(hasChanges(changes)).toBe(true);
		expect(changeLines(changes)).toEqual([
			"Added: added.",
			"Removed: dropped.",
			"Changed: kept: window 1,000,000 → 200,000; price $4 in, $20 out, $0.2 cache read, $8 cache write per million → $4 in, $20 out, $0.2 cache read, $5 cache write per million; providers.dev entries claude-subscription/claude-opus-5-5 → anthropic/claude-opus-5-5; output limit 128,000 → 32,000; cache lifetime 3,600 s → none; accounts login (claude-subscription/claude-opus-5-5, adds cache.retention 1h) → login (anthropic/claude-opus-5-5, adds nothing).",
		]);
		expect(hasChanges(listChanges(after, structuredClone(after)))).toBe(false);
	});
});

describe("the gateway's list, fixed at the start", () => {
	const listed = (entry: string): ListedSources => ({
		owners: new Map([["m", "anthropic"]]),
		accounts: new Map([["m", [{ provider: "claude", kind: "oauth", account: "a.x", expected: entry }]]]),
		answers: true,
		read: true,
	});

	it("a read after the start is returned to who asked, and changes nothing the list says; an answer brings no read", async () => {
		const reader = vi.fn(async () => listed("later/entry"));
		const gateway = new GatewayList(reader, () => ({ plainModelsUrl: `${BASE}/v1/models`, apiKey: "k" }));
		const heard = vi.fn();
		gateway.onChange(heard);
		gateway.fix(listed("start/entry"));
		expect(heard).toHaveBeenCalledTimes(1);
		heard.mockClear();

		const read = await gateway.read(`${BASE}/v1/models`, "k");
		expect(read.accounts.get("m")?.[0]?.expected).toBe("later/entry");
		expect(gateway.sources()?.accounts.get("m")?.[0]?.expected).toBe("start/entry");
		expect(heard).not.toHaveBeenCalled();

		reader.mockClear();
		gateway.noteAnswer("other/entry", "m", "a.x");
		expect(reader).not.toHaveBeenCalled();
		expect(gateway.isFixed()).toBe(true);
		expect(gateway.names("start/entry", "m", "a.x")).toBe(true);
		expect(gateway.names("other/entry", "m", "a.x")).toBe(false);
	});

	it("a start that read no list fixes none", () => {
		const gateway = new GatewayList(vi.fn(), () => null);
		gateway.fix(undefined);
		expect(gateway.sources()).toBeUndefined();
		expect(gateway.names("any/entry", "m")).toBe(false);
	});
});

describe("one Pi process: the extension called again (a new session, /reload) registers the start's models", () => {
	let agentDir: string;
	const saved: Record<string, string | undefined> = {};
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-load-at-start-"));
		for (const name of [
			"PI_CODING_AGENT_DIR",
			"PI_OFFLINE",
			"PROVIMUX_API_KEY",
			"PROVIMUX_BASE_URL",
			"PROVIMUX_FAST",
		])
			saved[name] = process.env[name];
		process.env.PI_CODING_AGENT_DIR = agentDir;
		for (const name of ["PI_OFFLINE", "PROVIMUX_API_KEY", "PROVIMUX_BASE_URL", "PROVIMUX_FAST"])
			delete process.env[name];
		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl: BASE, apiKey: "sk", apiKeyFor: BASE, claudeMessages: false }),
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(agentDir, { recursive: true, force: true });
	});

	function piMock() {
		const listeners = new Map<string, Array<(data: unknown) => void>>();
		const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
		const told: unknown[] = [];
		const pi = {
			registerCommand: vi.fn(),
			unregisterProvider: vi.fn(),
			registerProvider: vi.fn(),
			on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			}),
			events: {
				emit: (channel: string, data: unknown) => {
					if (channel === UPSTREAMS_EVENT) told.push(data);
					for (const listener of listeners.get(channel) ?? []) listener(data);
				},
				on: (channel: string, listener: (data: unknown) => void) => {
					listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
					return () => {};
				},
			},
		} as unknown as ExtensionAPI;
		const registered = () =>
			(pi.registerProvider as ReturnType<typeof vi.fn>).mock.calls
				.map(([, config]) => (config as { models?: PiProviderModel[] }).models)
				.filter((models): models is PiProviderModel[] => !!models && models.length > 0);
		const emit = async (event: string, ...args: unknown[]) => {
			for (const handler of handlers.get(event) ?? []) await handler(...args);
		};
		return { pi, registered, told, emit, ask: () => pi.events.emit(REQUEST_EVENT, {}) };
	}

	function serve(catalog: () => string[]) {
		const reads: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			reads.push(url);
			if (url.includes("client_version"))
				return Response.json({ models: catalog().map((slug) => ({ slug, display_name: slug })) });
			if (url.includes("include=entries"))
				return Response.json({
					object: "list",
					contract: 2,
					data: catalog().map((id) => ({ id, owned_by: "openai", accounts: [] })),
				});
			return new Response("{}", { status: 404 });
		});
		return reads;
	}

	it("the server's list changed after the start: a second call registers the start's models, with no request", async () => {
		let catalog = ["first", "second"];
		const reads = serve(() => catalog);
		const start = piMock();
		await providerExtension(start.pi);
		expect(start.registered().map((models) => models.map((m) => m.id))).toEqual([["first", "second"]]);
		const sent = reads.length;
		expect(startRecord(agentDir)?.models?.map((m) => m.id)).toEqual(["first", "second"]);

		catalog = ["second", "third"];
		const again = piMock();
		await providerExtension(again.pi);
		expect(reads.length).toBe(sent);
		expect(again.registered()).toEqual(start.registered());
	});

	it("a start with no connection registers no model, and nor does a later call once a login saved one", async () => {
		rmSync(join(agentDir, CONFIG_FILE_NAME));
		const reads = serve(() => ["first"]);
		vi.spyOn(console, "info").mockImplementation(() => {});
		const start = piMock();
		await providerExtension(start.pi);
		expect(start.registered()).toEqual([]);
		writeFileSync(
			join(agentDir, CONFIG_FILE_NAME),
			JSON.stringify({ baseUrl: BASE, apiKey: "sk", apiKeyFor: BASE, claudeMessages: false }),
		);
		const again = piMock();
		await providerExtension(again.pi);
		expect(again.registered()).toEqual([]);
		expect(reads).toEqual([]);
	});

	it("a start on the saved list (the server refused) tells other extensions no route, rather than none at all", async () => {
		const endpoints = resolveEndpoints(BASE);
		saveModelsCache(
			agentDir,
			{
				models: [model("saved")],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
			},
			Date.now(),
			"sk",
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
		const start = piMock();
		await providerExtension(start.pi);
		expect(start.registered().map((models) => models.map((m) => m.id))).toEqual([["saved"]]);
		await start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		start.ask();
		await vi.waitFor(() => expect(start.told).toEqual([{ provider: "provimux", models: {} }]));
		// The saved list stays as it was: the read failed.
		expect(loadModelsCache(agentDir, BASE, "sk")?.models.map((m) => m.id)).toEqual(["saved"]);
	});

	it("the gateway's list late (4.5 s): the saved list stays registered, and the routes it did not know are told once it comes", async () => {
		const endpoints = resolveEndpoints(BASE);
		saveModelsCache(
			agentDir,
			{
				models: [model("saved")],
				fastModelIds: [],
				inferenceBaseUrl: endpoints.inferenceBaseUrl,
				modelsUrl: endpoints.modelsUrl,
				claudeMessages: "off",
				values: VALUES_SOURCE,
				formats: MODEL_FORMATS,
			},
			Date.now(),
			"sk",
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			await new Promise((resolve) => setTimeout(resolve, 4_500));
			if (url.includes("client_version")) return Response.json({ models: [{ slug: "late", display_name: "late" }] });
			return Response.json({
				object: "list",
				contract: 2,
				data: [
					{ id: "late", owned_by: "openai", accounts: [{ provider: "codex", kind: "oauth", account: "a.x" }] },
				],
			});
		});
		const start = piMock();
		await providerExtension(start.pi);
		await start.emit("session_start", { reason: "startup" }, { ui: { notify: vi.fn() } });
		start.ask();
		await vi.waitFor(() => expect(start.told).toEqual([{ provider: "provimux", models: {} }]));
		await vi.waitFor(() => expect(start.told).toHaveLength(2), { timeout: 5_000 });
		expect(Object.keys((start.told[1] as { models: Record<string, unknown> }).models)).toEqual(["late"]);
		// The models as registered at the start, from the saved list.
		expect(start.registered().map((models) => models.map((m) => m.id))).toEqual([["saved"]]);
		expect(startRecord(agentDir)?.sources?.read).toBe(true);
	}, 15_000);

	it("a start that read the list tells its routes, the same in a later session, with no request", async () => {
		const reads = serve(() => ["first"]);
		const start = piMock();
		await providerExtension(start.pi);
		start.ask();
		await vi.waitFor(() => expect(start.told).toHaveLength(1));
		const sent = reads.length;
		const again = piMock();
		await providerExtension(again.pi);
		again.ask();
		await vi.waitFor(() => expect(again.told).toEqual(start.told));
		expect(reads.length).toBe(sent);
	});
});

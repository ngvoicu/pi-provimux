/**
 * Native formats from providers.dev's request facts, with no Pi catalog: what each test proves is in its title. The
 * readings decide a route's Pi switches; Pi's built-in catalog, model ids and provider names never do.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { type Api, getSupportedThinkingLevels, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as responsesStreamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { type ExtensionAPI, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatGapsReport } from "../extensions/commands.ts";
import { ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API } from "../extensions/config.ts";
import type { MappedModels, PiProviderModel } from "../extensions/model-map.ts";
import * as modelMap from "../extensions/model-map.ts";
import * as oauth from "../extensions/oauth.ts";
import {
	decodeReading,
	parseProviderReadingEnvelope,
	type ReadingJSON,
	type Snapshot,
} from "../extensions/readings/index.ts";
import {
	CLAUDE_THINKING,
	claudeMessagesBlock,
	exampleDataset,
	providersDevAnswer,
	type ReadingsDataset,
	type RequestBlock,
	readingOf,
	requestFacts,
	setRequest,
	withEntry,
	withoutRequests,
	withReadings,
} from "./providers-dev-fixture.ts";
import { hasProtocol3Header, served } from "./provimux-fixture.ts";

const tempDirs: string[] = [];
function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-request-facts-"));
	tempDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.unstubAllGlobals();
});

/** A gateway account as its Protocol-3 list names it. */
interface AccountRow {
	provider: string;
	kind: "oauth" | "apikey";
	host?: string;
	answered: string[];
}
interface GatewayRow {
	id: string;
	accounts: AccountRow[];
	decisions?: boolean;
}
const onClaude = (ref: string): AccountRow => ({ provider: "claude", kind: "oauth", answered: [ref] });
const onKey = (ref: string): AccountRow => ({
	provider: "codex",
	kind: "apikey",
	host: "api.openai.com",
	answered: [ref],
});

/** The gateway's two lists and providers.dev, answered offline; the models loaded as `loadMappedModels` maps them. */
async function load(
	data: ReadingsDataset,
	rows: GatewayRow[],
	mapper: Pick<typeof modelMap, "loadMappedModels"> = modelMap,
): Promise<MappedModels> {
	vi.stubGlobal("fetch", async (input: unknown, init?: { headers?: unknown }) => {
		const url = String(input);
		const answer = providersDevAnswer(data, url, undefined, 200, init);
		if (answer) return answer;
		if (url.includes("client_version"))
			return Response.json({
				models: rows.map((row) => ({
					slug: row.id,
					...(row.decisions ? { supports_decisions: true, visibility: "hide" } : {}),
				})),
			});
		if (hasProtocol3Header(init?.headers))
			return Response.json(
				served({ data: rows.map((row) => ({ id: row.id, owned_by: "acme", accounts: row.accounts })) }),
			);
		throw new Error(`not answered: ${url}`);
	});
	return mapper.loadMappedModels("http://gw.invalid", "k", false, agentDir(), undefined, "auto");
}

const byId = (loaded: MappedModels): Record<string, PiProviderModel> =>
	Object.fromEntries(loaded.models.map((model) => [model.id, model]));
/** A registration as JSON, the way it is compared and kept. */
const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** A reading's Messages block, changed. */
function editMessages(data: ReadingsDataset, ref: string, change: (block: RequestBlock) => RequestBlock | undefined) {
	const reading = readingOf(data, ref)!;
	setRequest(reading, "messages", change({ ...(reading.request?.messages ?? {}) }));
}

/** Register the models through pi-provimux's `registerProvider`, into Pi's real model registry (catalog loaded). */
async function registeredInPi(
	models: PiProviderModel[],
	register: typeof oauth.registerProvider = oauth.registerProvider,
): Promise<{ registry: ModelRegistry; config: Record<string, any> }> {
	const dir = agentDir();
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	let config: Record<string, any> = {};
	const pi = {
		registerProvider: (name: string, provider: Record<string, any>) => {
			config = provider;
			registry.registerProvider(name, provider as never);
		},
		unregisterProvider: (name: string) => registry.unregisterProvider(name),
	} as unknown as ExtensionAPI;
	register(pi, {
		baseUrlInput: "http://127.0.0.1:9",
		apiKey: "not-a-credential",
		models,
		defaultBaseUrl: "http://127.0.0.1:9",
		agentDir: dir,
		streamSimple: (() => {
			throw new Error("no request is sent in this test");
		}) as never,
		load: (async () => {
			throw new Error("no list is read in this test");
		}) as never,
		modelBinding: {} as never,
		onInfo: () => {},
		onWarn: () => {},
	});
	return { registry, config };
}

/**
 * A read of Pi's catalog in a line of source: its catalog modules and `models` entry, and its lookups, including the
 * `getModel`, `getModels` and `getProviders` of the `compat` entry that `@earendil-works/pi-ai` imports resolve to.
 */
const CATALOG_READ =
	/providers\/(all|anthropic|openai)|pi-ai\/models|getBuiltinModel|builtinProviders|\bget(Model|Models|Providers)\(/;

/** Pi's catalog modules: none may be imported to register, route or choose a format. */
const PI_CATALOG = [
	"@earendil-works/pi-ai/providers/all",
	"@earendil-works/pi-ai/providers/anthropic",
	"@earendil-works/pi-ai/providers/openai",
];

describe("1. static guard: nothing under extensions/ reads Pi's catalog", () => {
	it("Pi's catalog modules and model lookups appear only on the Decisions adapter's lazy line", () => {
		const root = new URL("../extensions/", import.meta.url);
		const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"));
		const hits = files.flatMap((file) =>
			readFileSync(new URL(file, root), "utf8")
				.split("\n")
				.filter((line) => CATALOG_READ.test(line))
				.map((line) => [file, line.trim()]),
		);
		expect(hits).toEqual([
			[
				"oauth.ts",
				'const openai = (await import("@earendil-works/pi-ai/providers/all")).builtinProviders().find(isOpenAI);',
			],
		]);
	});
});

describe("2. Pi absent: registration, routing and format choice never import Pi's catalog", () => {
	it("with each catalog module throwing on import, the registration equals the reference; only a Decisions classification reaches it", async () => {
		const data = exampleDataset();
		const rows: GatewayRow[] = [
			{ id: "claude-opus-5-5", accounts: [onClaude("claude-subscription/claude-opus-5-5")] },
			{ id: "gpt-6.1-sol", accounts: [onKey("openai/gpt-6.1-sol")] },
			{ id: "decisions-1", accounts: [onKey("openai/gpt-6.1-sol")], decisions: true },
		];
		const reference = await load(data, rows);
		const referenceConfig = (await registeredInPi(reference.models)).config;
		vi.resetModules();
		for (const id of PI_CATALOG)
			vi.doMock(id, () => {
				throw new Error(`Pi's catalog was imported: ${id}`);
			});
		try {
			const freshMap = await import("../extensions/model-map.ts");
			const freshOauth = await import("../extensions/oauth.ts");
			const loaded = await load(data, rows, freshMap);
			expect(asJson(loaded)).toEqual(asJson(reference));
			expect(byId(loaded)["claude-opus-5-5"]!.api).toBe(ANTHROPIC_MESSAGES_API);
			expect(byId(loaded)["gpt-6.1-sol"]!.api).toBe(OPENAI_RESPONSES_API);
			const { config } = await registeredInPi(loaded.models, freshOauth.registerProvider);
			expect(asJson(config.models)).toEqual(asJson(referenceConfig.models));
			// The first classification is the one place Pi's provider module is read: here it fails, as mocked.
			const classify = config.classifiers["openai-decisions"].classify;
			const refused = await classify(config.models[2], { messages: [] }, {}).catch((error: Error) => error);
			expect((refused as Error).cause).toEqual(
				new Error("Pi's catalog was imported: @earendil-works/pi-ai/providers/all"),
			);
		} finally {
			for (const id of PI_CATALOG) vi.doUnmock(id);
			vi.resetModules();
		}
	});
});

describe("3. Pi contradicts: what Pi resolves is what the readings say, never its catalog's", () => {
	it("Opus 4.5 adaptive, Opus 5.5 budget-only, temperature on Opus 4.7, no strict tools on GPT-6.1 Sol", async () => {
		const data = exampleDataset();
		editMessages(data, "anthropic/claude-opus-4-5", (block) => ({
			...block,
			thinking_types: { adaptive: true, enabled: false, disabled: true },
		}));
		editMessages(data, "anthropic/claude-opus-5-5", (block) => ({
			...block,
			thinking_types: { adaptive: false, enabled: true, disabled: true },
		}));
		editMessages(data, "anthropic/claude-opus-4-7", (block) => ({ ...block, temperature: true }));
		setRequest(readingOf(data, "openai/gpt-6.1-sol")!, "responses", {
			...readingOf(data, "openai/gpt-6.1-sol")!.request!.responses,
			tools_strict: false,
		});
		const rows = [
			...["claude-opus-4-5", "claude-opus-5-5", "claude-opus-4-7"].map((id) => ({
				id,
				accounts: [onClaude(`anthropic/${id}`)],
			})),
			{ id: "gpt-6.1-sol", accounts: [onKey("openai/gpt-6.1-sol")] },
		];
		const models = byId(await load(data, rows));
		const { registry } = await registeredInPi(Object.values(models));
		const resolved = (id: string) => registry.find("provimux", id)!;

		// Pi's catalog, loaded in the same registry, holds the opposite of each reading.
		const piOpus45 = registry.find("anthropic", "claude-opus-4-5");
		expect(piOpus45?.api).toBe(ANTHROPIC_MESSAGES_API);
		expect(piOpus45?.compat).not.toHaveProperty("forceAdaptiveThinking");
		expect(getBuiltinModel("anthropic", "claude-opus-5-5")?.compat).toMatchObject({ forceAdaptiveThinking: true });
		expect(getBuiltinModel("anthropic", "claude-opus-4-7")?.compat).toMatchObject({ supportsTemperature: false });
		expect(getBuiltinModel("openai", "gpt-6.1-sol")?.compat).toMatchObject({ supportsStrictMode: true });

		for (const id of Object.keys(models)) {
			const { api, compat, thinkingLevelMap } = resolved(id) as Model<Api> & { compat?: object };
			const registered = models[id]!;
			const sentCompat =
				registered.api === ANTHROPIC_MESSAGES_API
					? { ...registered.compat, sendSessionAffinityHeaders: true }
					: registered.compat;
			expect([id, api, compat, thinkingLevelMap]).toEqual([
				id,
				registered.api,
				sentCompat,
				registered.thinkingLevelMap,
			]);
		}
		expect(resolved("claude-opus-4-5").compat).toMatchObject({ forceAdaptiveThinking: true });
		expect(resolved("claude-opus-4-5").thinkingLevelMap).toEqual({
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
		expect(resolved("claude-opus-5-5").compat).toMatchObject({ forceAdaptiveThinking: false });
		expect(resolved("claude-opus-5-5").thinkingLevelMap).toEqual({ xhigh: null, max: null });
		expect(resolved("claude-opus-4-7").compat).toMatchObject({ supportsTemperature: true });
		expect(resolved("gpt-6.1-sol").compat).toMatchObject({ supportsStrictMode: false });
	});
});

describe("4. Opus 4.5 against Opus 4.6: only the thinking types tell them apart", () => {
	it("two readings identical but for thinking_types.adaptive: 4.5 budget thinking, 4.6 adaptive", async () => {
		const data = withEntry(exampleDataset(), "anthropic/claude-opus-4-5", "anthropic/claude-opus-4-6");
		const types = { enabled: true, disabled: true };
		editMessages(data, "anthropic/claude-opus-4-6", (block) => ({
			...block,
			thinking_types: { ...types, adaptive: true },
		}));
		setRequest(readingOf(data, "anthropic/claude-opus-4-5")!, "messages", {
			...readingOf(data, "anthropic/claude-opus-4-6")!.request!.messages,
			thinking_types: { ...types, adaptive: false },
		});
		const { request: four5, model: _5, name: _n5, ...rest45 } = readingOf(data, "anthropic/claude-opus-4-5")!;
		const { request: four6, model: _6, name: _n6, ...rest46 } = readingOf(data, "anthropic/claude-opus-4-6")!;
		expect(rest45).toEqual(rest46);
		expect({ ...four5!.messages, thinking_types: null }).toEqual({ ...four6!.messages, thinking_types: null });

		const models = byId(
			await load(
				data,
				["claude-opus-4-5", "claude-opus-4-6"].map((id) => ({ id, accounts: [onClaude(`anthropic/${id}`)] })),
			),
		);
		const budget = models["claude-opus-4-5"]!;
		const adaptive = models["claude-opus-4-6"]!;
		expect([budget.api, budget.compat?.forceAdaptiveThinking, budget.thinkingLevelMap]).toEqual([
			ANTHROPIC_MESSAGES_API,
			false,
			{ xhigh: null, max: null },
		]);
		expect([adaptive.api, adaptive.compat?.forceAdaptiveThinking, adaptive.thinkingLevelMap]).toEqual([
			ANTHROPIC_MESSAGES_API,
			true,
			{ minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" },
		]);
		const { forceAdaptiveThinking: _a, supportsMidConvoEffort: _e1, ...budgetRest } = budget.compat ?? {};
		const { forceAdaptiveThinking: _b, supportsMidConvoEffort: _e2, ...adaptiveRest } = adaptive.compat ?? {};
		expect(budgetRest).toEqual(adaptiveRest);
	});
});

type Body = Record<string, any>;

/** Anthropic's refusal of a request, by the Messages facts stated for the model it names. */
const refusedBy =
	(factsOf: (model: string) => RequestBlock | undefined) =>
	(body: Body): boolean => {
		const facts = factsOf(body.model);
		const type: string | undefined = body.thinking?.type;
		return (
			!facts ||
			(type !== undefined && (facts.thinking_types as Record<string, boolean> | null)?.[type] !== true) ||
			(body.temperature !== undefined && facts.temperature !== true)
		);
	};

/** An offline stand-in for the upstream API: it keeps each body, refuses with a 400 where told, else answers briefly. */
function standIn(sent: Body[], refuses: (body: Body) => boolean = () => false): typeof fetch {
	return async (_input, init) => {
		const raw = init?.body;
		const text =
			typeof raw === "string" ? raw : raw instanceof Uint8Array ? zstdDecompressSync(raw).toString("utf8") : "{}";
		const body = JSON.parse(text) as Body;
		sent.push(body);
		if (refuses(body))
			return Response.json(
				{ type: "error", error: { type: "invalid_request_error", message: "refused" } },
				{ status: 400 },
			);
		const events =
			"messages" in body
				? [
						{
							type: "message_start",
							message: {
								id: "m1",
								type: "message",
								role: "assistant",
								model: body.model,
								content: [],
								stop_reason: null,
								usage: { input_tokens: 3, output_tokens: 0 },
							},
						},
						{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
						{ type: "message_stop" },
					]
				: [
						{ type: "response.created", response: { id: "r1", status: "in_progress" } },
						{
							type: "response.completed",
							response: {
								id: "r1",
								status: "completed",
								output: [],
								usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
							},
						},
					];
		return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
}

const USER_TURN = { messages: [{ role: "user", content: "q", timestamp: 0 }] } as never;
/** A registered model as Pi hands it to an adapter. */
const asPiModel = (model: PiProviderModel) =>
	({ ...model, provider: "provimux", baseUrl: "http://127.0.0.1:9" }) as unknown as Model<Api>;

/** What Pi's real Claude adapter sends for a model: off, with a temperature asked for, then every level it offers. */
async function claudeRequests(registered: PiProviderModel, refuses: (body: Body) => boolean) {
	const model = asPiModel(registered) as Model<"anthropic-messages">;
	const levels = getSupportedThinkingLevels(model).filter((level) => level !== "off");
	const requests: Array<{ level: string; body: Body; error: string | undefined }> = [];
	for (const level of [undefined, ...levels]) {
		const sent: Body[] = [];
		const options: SimpleStreamOptions = {
			apiKey: "not-a-credential",
			fetch: standIn(sent, refuses),
			sessionId: "request-facts",
			temperature: 0.5,
			...(level ? { reasoning: level } : {}),
		};
		const result = await anthropicStreamSimple(model, USER_TURN, options).result();
		requests.push({ level: level ?? "off", body: sent[0]!, error: result.errorMessage });
	}
	return requests;
}

describe("5. the wire: Pi's real Claude adapter sends only what each model accepts", () => {
	it("all 15 Claude subscription models, at every level Pi offers and off: an accepted thinking type, temperature only where accepted", async () => {
		const data = exampleDataset();
		const ids = readingsOf(data, "claude-subscription").map((reading) => reading.model);
		expect(ids).toHaveLength(15);
		const models = byId(
			await load(
				data,
				ids.map((id) => ({ id, accounts: [onClaude(`claude-subscription/${id}`)] })),
			),
		);
		const seen: Array<[string, string, unknown, unknown, unknown]> = [];
		for (const id of ids) {
			expect([id, models[id]!.api]).toEqual([id, ANTHROPIC_MESSAGES_API]);
			const listed = readingOf(data, `claude-subscription/${id}`)!.effort_levels ?? [];
			for (const { level, body, error } of await claudeRequests(models[id]!, refusedBy(claudeMessagesBlock))) {
				expect([id, level, error]).toEqual([id, level, undefined]);
				const effort = body.output_config?.effort;
				if (effort !== undefined)
					expect([id, level, listed]).toEqual([id, level, expect.arrayContaining([effort])]);
				seen.push([id, level, body.thinking?.type, effort, body.temperature]);
			}
		}
		// Every kind of request was made: adaptive, budget, disabled, no thinking field, and a temperature.
		const sentTypes = new Set(seen.map(([, , type]) => type));
		expect([...sentTypes].sort()).toEqual(["adaptive", "disabled", "enabled", undefined]);
		expect(seen.filter(([, , , , temperature]) => temperature !== undefined).map(([id]) => id)).toEqual(
			ids.filter((id) => claudeMessagesBlock(id)!.temperature === true && CLAUDE_THINKING[id]),
		);
	});
});

describe("6. fail closed: missing facts, or thinking types that disagree, register on the Codex format, as with none", () => {
	const OPUS = "claude-subscription/claude-opus-5-5";
	const OPUS_KEY = "anthropic/claude-opus-5-5";

	async function registration(rows: AccountRow[], edit: (data: ReadingsDataset) => void) {
		const data = exampleDataset();
		edit(data);
		const loaded = await load(data, [{ id: "opus", accounts: rows }]);
		return { model: asJson(loaded.models[0]) as PiProviderModel, gaps: loaded.formatGaps };
	}
	const noFacts = (data: ReadingsDataset) => {
		for (const ref of [OPUS, OPUS_KEY]) setRequest(readingOf(data, ref)!, "messages", undefined);
	};

	it("one entry: no request; no thinking types for a model with levels; thinking types null", async () => {
		const reference = await registration([onClaude(OPUS)], noFacts);
		expect(reference.model.api).toBeUndefined();
		expect(reference.gaps).toEqual([{ id: "opus", format: ANTHROPIC_MESSAGES_API }]);
		for (const edit of [
			(data: ReadingsDataset) => editMessages(data, OPUS, ({ thinking_types: _t, ...block }) => block),
			(data: ReadingsDataset) => editMessages(data, OPUS, (block) => ({ ...block, thinking_types: null })),
		]) {
			expect(await registration([onClaude(OPUS)], edit)).toEqual(reference);
		}
	});

	it("two primary entries: thinking types that disagree, or one entry without a block", async () => {
		const accounts = [onClaude(OPUS), onClaude(OPUS_KEY)];
		const reference = await registration(accounts, noFacts);
		expect(reference.model.api).toBeUndefined();
		const disagree = (data: ReadingsDataset) =>
			editMessages(data, OPUS_KEY, (block) => ({
				...block,
				thinking_types: { adaptive: false, enabled: true, disabled: true },
			}));
		const oneMissing = (data: ReadingsDataset) => setRequest(readingOf(data, OPUS_KEY)!, "messages", undefined);
		expect(await registration(accounts, disagree)).toEqual(reference);
		expect(await registration(accounts, oneMissing)).toEqual(reference);
		// The control: both entries' own facts agree, and the route is native.
		expect((await registration(accounts, () => {})).model.api).toBe(ANTHROPIC_MESSAGES_API);
	});
});

describe("7. a new provider needs no code: data alone decides", () => {
	const MESSAGES: RequestBlock = {
		api_version: "2023-06-01",
		thinking_types: { adaptive: true, enabled: false, disabled: true },
		temperature: false,
		tools_strict: true,
		tools_updates: ["add", "remove"],
		system_updates: true,
		cache_rules: { explicit: { targets: ["tools", "system", "messages"] } },
	};
	const RESPONSES: RequestBlock = {
		tools_strict: true,
		tools_freeform: ["text", "lark", "regex"],
		tools_updates: ["add"],
		tools_search: false,
		system_updates: false,
	};
	const rows: GatewayRow[] = [
		{ id: "zeta-1", accounts: [onClaude("acme/zeta-1")] },
		{ id: "acme/zeta-2", accounts: [{ ...onKey("acme/zeta-2"), host: "api.acme.test" }] },
	];
	function acme(blocks: boolean): ReadingsDataset {
		const data = withEntry(withEntry(exampleDataset(), "acme/zeta-1"), "acme/zeta-2");
		setRequest(readingOf(data, "acme/zeta-1")!, "messages", blocks ? MESSAGES : undefined);
		setRequest(readingOf(data, "acme/zeta-2")!, "responses", blocks ? RESPONSES : undefined);
		return data;
	}

	it("acme's zeta-1 on a Claude-executor account and acme/zeta-2 on a Codex API key: native, with the stated switches", async () => {
		const loaded = await load(acme(true), rows);
		const models = byId(loaded);
		expect(models["zeta-1"]).toMatchObject({ api: ANTHROPIC_MESSAGES_API, reasoning: true });
		expect(models["zeta-1"]!.compat).toEqual({
			forceAdaptiveThinking: true,
			supportsTemperature: false,
			supportsStrictTools: true,
			supportsMidConvoSystemMessages: true,
			supportsMidConvoToolChanges: true,
			supportsCacheControlOnTools: true,
			// acme's readings publish a 1-hour /cache_control/ttl on Messages.
			supportsLongCacheRetention: true,
		});
		expect(models["zeta-1"]!.thinkingLevelMap).toEqual({
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null,
		});
		expect(models["acme/zeta-2"]).toMatchObject({ api: OPENAI_RESPONSES_API });
		expect(models["acme/zeta-2"]!.compat).toEqual({
			supportsStrictMode: true,
			supportsOpenAIGrammarTools: true,
			supportsMidConvoSystemMessages: false,
			supportsAdditionalTools: true,
			supportsToolSearch: false,
			supportsExplicitPromptCacheMode: false,
			supportsLongCacheRetention: false,
		});
		expect(loaded.formatGaps).toEqual([]);
	});

	it("the same readings without request blocks: both on the Codex format, and each says why", async () => {
		const loaded = await load(acme(false), rows);
		expect(loaded.models.map((model) => [model.id, model.api])).toEqual([
			["zeta-1", undefined],
			["acme/zeta-2", undefined],
		]);
		expect(loaded.formatGaps).toEqual([
			{ id: "zeta-1", format: ANTHROPIC_MESSAGES_API },
			{ id: "acme/zeta-2", format: OPENAI_RESPONSES_API },
		]);
	});
});

/** A provider's served readings. */
const readingsOf = (data: ReadingsDataset, provider: string) => data.providers.get(provider)!.readings;

describe("8. no name heuristics: every model renamed at random registers the same", () => {
	it("gateway ids and providers.dev model ids both renamed: every switch, limit and price unchanged", async () => {
		const data = withEntry(exampleDataset(), "acme/zeta-1");
		setRequest(readingOf(data, "acme/zeta-1")!, "messages", claudeMessagesBlock("claude-opus-4-8"));
		const rows: GatewayRow[] = [
			{ id: "claude-opus-5-5", accounts: [onClaude("claude-subscription/claude-opus-5-5")] },
			{ id: "claude-opus-4-5", accounts: [onClaude("anthropic/claude-opus-4-5")] },
			{ id: "claude-haiku-4-5", accounts: [onClaude("anthropic/claude-haiku-4-5")] },
			{ id: "gpt-6.1-sol", accounts: [onKey("openai/gpt-6.1-sol")] },
			{ id: "zeta-1", accounts: [onClaude("acme/zeta-1")] },
			{ id: "gpt-6.2-sol", accounts: [{ provider: "codex", kind: "oauth", answered: ["openai/gpt-6.2-sol"] }] },
		];
		const before = await load(data, rows);

		const renamed = structuredClone(data);
		const renamedRows = rows.map((row) => {
			const [ref] = row.accounts[0]!.answered;
			const provider = ref!.slice(0, ref!.indexOf("/"));
			const model = `m-${randomUUID().slice(0, 8)}`;
			const shard = renamed.providers.get(provider)!;
			shard.readings = [...shard.readings, { ...structuredClone(readingOf(renamed, ref!)!), model, name: model }];
			return {
				id: `g-${randomUUID().slice(0, 8)}`,
				accounts: row.accounts.map((account) => ({ ...account, answered: [`${provider}/${model}`] })),
			};
		});
		const after = await load(renamed, renamedRows);

		const unnamed = (model: PiProviderModel) => {
			const {
				id: _id,
				name: _name,
				entries: _entries,
				route: _route,
				...rest
			} = asJson(model) as Record<string, unknown>;
			return rest;
		};
		expect(after.models.map(unnamed), JSON.stringify(renamedRows)).toEqual(before.models.map(unnamed));
		expect(after.models.map((model) => model.api)).toEqual([
			ANTHROPIC_MESSAGES_API,
			ANTHROPIC_MESSAGES_API,
			ANTHROPIC_MESSAGES_API,
			OPENAI_RESPONSES_API,
			ANTHROPIC_MESSAGES_API,
			undefined,
		]);
	});
});

describe("9. an open reader, and a dataset from before request facts", () => {
	it("keys a block does not know are ignored, inside a block and as an API of its own", async () => {
		const rows = [{ id: "opus", accounts: [onClaude("claude-subscription/claude-opus-5-5")] }];
		const reference = await load(exampleDataset(), rows);
		const data = exampleDataset();
		const reading = readingOf(data, "claude-subscription/claude-opus-5-5")!;
		setRequest(reading, "messages", {
			...reading.request!.messages,
			future_fact: { anything: [1, 2] },
			thinking_types: { ...(reading.request!.messages!.thinking_types as object), future_type: true },
		});
		setRequest(reading, "realtime", { tools_strict: "sometimes" });
		const loaded = await load(data, rows);
		expect(asJson(loaded.models)).toEqual(asJson(reference.models));
		expect(loaded.models[0]!.api).toBe(ANTHROPIC_MESSAGES_API);
	});

	it("an old dataset with no request facts: every model on the Codex format, and the refresh says why", async () => {
		const rows = [
			{ id: "claude-opus-5-5", accounts: [onClaude("claude-subscription/claude-opus-5-5")] },
			{ id: "gpt-6.1-sol", accounts: [onKey("openai/gpt-6.1-sol")] },
		];
		const loaded = await load(withoutRequests(exampleDataset()), rows);
		expect(loaded.models.map((model) => model.api)).toEqual([undefined, undefined]);
		expect(loaded.models.every((model) => model.entries?.length === 1)).toBe(true);
		expect(formatGapsReport(loaded.formatGaps)).toBe(
			[
				"Format: 2 models stay on the Codex format, where the gateway shapes each request, because the request facts providers.dev states for their entries are missing or disagree:",
				"• claude-opus-5-5: Claude Messages needs them.",
				"• gpt-6.1-sol: OpenAI Responses needs them.",
			].join("\n"),
		);
	});
});

describe("10. Decisions models still classify after the narrow import change", () => {
	it("a Decisions model registers as Pi's classifier, with no catalog read; Pi's own provider classifies it", async () => {
		const rows = [{ id: "decisions-1", accounts: [onKey("openai/gpt-6.1-sol")], decisions: true }];
		const loaded = await load(exampleDataset(), rows);
		const { registry, config } = await registeredInPi(loaded.models);
		expect(config.models).toMatchObject([{ type: "classifier", api: "openai-decisions", id: "decisions-1" }]);
		expect(registry.findOfType("classifier", "provimux", "decisions-1")).toMatchObject({ api: "openai-decisions" });
		// Pi's OpenAI provider, which the wrapper reads on the first call, has the classifier the wrapper calls.
		const openai = (await import("@earendil-works/pi-ai/providers/all"))
			.builtinProviders()
			.find((p) => p.id === "openai");
		expect(typeof openai?.classify).toBe("function");
		// End to end through Pi's CLI: "Decisions request keys in Pi's CLI" in cli.test.ts.
	});
});

/** The site's published v3 shards, cut to the models read here and copied verbatim (`fixtures/site-v3-request-blocks.json`). */
const SITE: {
	shards: Array<{ file: string; sha256: string; meta: Snapshot; data: { provider: string; readings: ReadingJSON[] } }>;
} = JSON.parse(readFileSync(new URL("./fixtures/site-v3-request-blocks.json", import.meta.url), "utf8"));
const siteShard = (provider: string) => SITE.shards.find((shard) => shard.data.provider === provider)!.data;
const providerOf = (ref: string) => ref.slice(0, ref.indexOf("/"));
const siteReading = (ref: string): ReadingJSON =>
	siteShard(providerOf(ref)).readings.find((reading) => `${providerOf(ref)}/${reading.model}` === ref)!;
/** The pinned examples with the site's readings in place of theirs: the request blocks as the site publishes them. */
function siteDataset(): ReadingsDataset {
	const data = exampleDataset();
	for (const { data: shard } of SITE.shards) withReadings(data, shard.provider, shard.readings);
	return data;
}

describe("11. the site's published request facts, read and registered as published", () => {
	it("the reader takes each shard as published; unknown facts read as null, a stated false or [] is kept", () => {
		for (const { meta, data } of SITE.shards) {
			expect(parseProviderReadingEnvelope({ meta, data }, data.provider).data.readings).toHaveLength(
				data.readings.length,
			);
		}
		const decoded = (ref: string) => decodeReading(providerOf(ref), siteReading(ref)).request;
		expect(siteReading("anthropic/claude-opus-5-5").request?.messages).toMatchObject({
			api_version: "2023-06-01",
			sources: { api_version: "providers.dev" },
		});
		expect(decoded("anthropic/claude-opus-5-5")).toEqual({
			messages: {
				api_version: "2023-06-01",
				thinking_types: { adaptive: true, enabled: false, between_tools: false, disabled: false },
				temperature: false,
				tools_strict: true,
				tools_updates: ["add", "remove", "replace"],
				tools_freeform: null,
				tools_search: true,
				system_updates: true,
				cache_targets: ["tools", "system", "messages"],
			},
		});
		expect(decoded("anthropic/claude-opus-4-6")?.messages).toMatchObject({ tools_updates: [], system_updates: null });
		expect(decoded("claude-subscription/claude-sonnet-4-5-20250929")).toEqual({
			messages: requestFacts({
				api_version: "2023-06-01",
				thinking_types: { adaptive: false, enabled: true, between_tools: false, disabled: true },
				temperature: true,
			}),
		});
		expect(decoded("openai/gpt-6.3-astra")).toEqual({
			responses: requestFacts({
				temperature: false,
				tools_strict: true,
				tools_updates: ["add", "remove", "replace"],
				tools_freeform: ["text", "lark", "regex"],
				tools_search: true,
			}),
		});
		const kimi = {
			"chat-completions": requestFacts({ temperature: false, tools_strict: true, tools_updates: ["add"] }),
		};
		expect([decoded("moonshotai/kimi-k3"), decoded("moonshotai-cn/kimi-k3")]).toEqual([kimi, kimi]);
		// Google AI Ultra: no limits and no request facts stated, and nothing taken from another client's catalog.
		for (const reading of siteShard("google-ai-ultra").readings) {
			expect([reading.model, reading.limits, reading.request]).toEqual([reading.model, undefined, undefined]);
			expect(decodeReading("google-ai-ultra", reading).limits).toEqual({ input_window: null, max_output: null });
		}
		expect(JSON.stringify(siteShard("google-ai-ultra"))).not.toContain('"pi.dev"');
	});

	/** Each Claude excerpt: its thinking, whether it takes a temperature, whether off is offered. */
	const CLAUDE: Array<[ref: string, thinking: "adaptive" | "budget", temperature: boolean, off: boolean]> = [
		["anthropic/claude-opus-5-5", "adaptive", false, false],
		["anthropic/claude-sonnet-5-5", "adaptive", false, false],
		["anthropic/claude-haiku-5-5", "adaptive", false, false],
		["anthropic/claude-opus-4-7", "adaptive", false, true],
		["anthropic/claude-opus-4-6", "adaptive", true, true],
		["anthropic/claude-sonnet-4-6", "adaptive", true, true],
		["anthropic/claude-opus-4-5", "budget", true, true],
		["anthropic/claude-haiku-4-5", "budget", true, true],
		["claude-subscription/claude-opus-5-5", "adaptive", false, false],
		["claude-subscription/claude-opus-4-6", "adaptive", true, true],
		["claude-subscription/claude-opus-4-5-20251101", "budget", true, true],
		["claude-subscription/claude-sonnet-4-5-20250929", "budget", true, true],
		["claude-subscription/claude-haiku-4-5-20251001", "budget", true, true],
	];

	it("Claude on Messages: adaptive 5.x and 4.6 or later, budget 4.5, a temperature only where stated for 2023-06-01; Pi sends nothing refused", async () => {
		const models = byId(
			await load(
				siteDataset(),
				CLAUDE.map(([ref]) => ({ id: ref, accounts: [onClaude(ref)] })),
			),
		);
		const sentTemperature: string[] = [];
		for (const [ref, thinking, temperature, off] of CLAUDE) {
			const model = models[ref]!;
			const offered = model.thinkingLevelMap?.off !== null;
			expect([
				ref,
				model.api,
				model.compat?.forceAdaptiveThinking,
				model.compat?.supportsTemperature,
				offered,
			]).toEqual([ref, ANTHROPIC_MESSAGES_API, thinking === "adaptive", temperature, off]);
			const facts = (id: string) => siteReading(id).request?.messages;
			for (const { level, body, error } of await claudeRequests(model, refusedBy(facts))) {
				expect([ref, level, error]).toEqual([ref, level, undefined]);
				if (body.temperature !== undefined) sentTemperature.push(ref);
			}
		}
		expect(sentTemperature).toEqual(CLAUDE.filter(([, , temperature]) => temperature).map(([ref]) => ref));
	});

	it("OpenAI keys: Astra and the healthcare models on openai-responses with the 30-minute explicit cache, so Pi asks for 30m, never 24h", async () => {
		const thirtyMinutes = [
			"openai/gpt-6.3-astra",
			"openai/gpt-6.3-astra-healthcare",
			"openai/gpt-6.2-sol-healthcare",
			"openai/gpt-6-luna-healthcare",
		];
		const refs = [...thirtyMinutes, "openai/gpt-5.5", "openai/gpt-realtime-2"];
		const loaded = await load(
			siteDataset(),
			refs.map((ref) => ({ id: ref, accounts: [onKey(ref)] })),
		);
		const models = byId(loaded);
		/** What Pi's real Responses adapter asks of the cache when a long retention is wanted. */
		const longCacheAsked = async (ref: string) => {
			const sent: Body[] = [];
			const result = await responsesStreamSimple(asPiModel(models[ref]!) as Model<"openai-responses">, USER_TURN, {
				apiKey: "not-a-credential",
				fetch: standIn(sent),
				sessionId: "request-facts",
				cacheRetention: "long",
			}).result();
			expect([ref, result.errorMessage]).toEqual([ref, undefined]);
			return [sent[0]!.prompt_cache_options, sent[0]!.prompt_cache_retention];
		};
		for (const ref of thirtyMinutes) {
			expect([ref, models[ref]!.api]).toEqual([ref, OPENAI_RESPONSES_API]);
			expect(models[ref]!.compat, ref).toMatchObject({
				supportsExplicitPromptCacheMode: true,
				supportsLongCacheRetention: true,
				supportsStrictMode: true,
				supportsOpenAIGrammarTools: true,
			});
			expect([ref, ...(await longCacheAsked(ref))]).toEqual([ref, { ttl: "30m" }, undefined]);
		}
		// gpt-5.5 publishes no retention control: Pi asks for neither 30 minutes nor 24 hours.
		expect(models["openai/gpt-5.5"]).toMatchObject({
			api: OPENAI_RESPONSES_API,
			compat: { supportsExplicitPromptCacheMode: false, supportsLongCacheRetention: false },
		});
		expect(await longCacheAsked("openai/gpt-5.5")).toEqual([undefined, undefined]);
		// A model with no request block (a realtime model): the Codex format, and the refresh says why.
		expect(models["openai/gpt-realtime-2"]!.api).toBeUndefined();
		expect(loaded.formatGaps).toEqual([{ id: "openai/gpt-realtime-2", format: OPENAI_RESPONSES_API }]);
	});

	it("Moonshot: only chat-completions facts are published, so every gateway route stays on the Codex format", async () => {
		const loaded = await load(siteDataset(), [
			{ id: "kimi-k3", accounts: [onKey("moonshotai/kimi-k3")] },
			{ id: "kimi-k3-cn", accounts: [onClaude("moonshotai-cn/kimi-k3")] },
			{
				id: "kimi-k3-compatible",
				accounts: [
					{
						provider: "openai-compatible-kimi",
						kind: "apikey",
						host: "api.moonshot.ai",
						answered: ["moonshotai/kimi-k3"],
					},
				],
			},
		]);
		expect(loaded.models.map((model) => [model.id, model.api, model.entries])).toEqual([
			["kimi-k3", undefined, ["moonshotai/kimi-k3"]],
			["kimi-k3-cn", undefined, ["moonshotai-cn/kimi-k3"]],
			["kimi-k3-compatible", undefined, ["moonshotai/kimi-k3"]],
		]);
		expect(loaded.formatGaps).toEqual([
			{ id: "kimi-k3", format: OPENAI_RESPONSES_API },
			{ id: "kimi-k3-cn", format: ANTHROPIC_MESSAGES_API },
		]);
	});

	it("Google AI Ultra: its login's models on the Codex format, window and output limit unknown", async () => {
		const loaded = await load(siteDataset(), [
			{
				id: "gemini-4-neon",
				accounts: [{ provider: "google-ultra", kind: "oauth", answered: ["google-ai-ultra/gemini-4-neon"] }],
			},
		]);
		const [neon] = loaded.models;
		expect([neon!.api, neon!.contextWindow, neon!.maxTokens, neon!.compat]).toEqual([
			undefined,
			0,
			0,
			{ supportsMaxOutputTokens: false },
		]);
		expect(loaded.formatGaps).toEqual([]);
	});
});

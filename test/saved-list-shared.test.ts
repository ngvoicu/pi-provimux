// Saved model lists use the readings v3 `VALUES_SOURCE` and Protocol-3 `route: GatewayAccount[]`.
// A list saved from earlier readings (v1 `provimux-models.json` or readings v2) is ignored cleanly without
// deleting or mutating legacy `providers-dev-data.json` on disk; saved lists reprice offline from
// `providers-dev-readings.json`.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_FORMATS, MODELS_CACHE_FILE_NAME, resolveEndpoints, VALUES_SOURCE } from "../extensions/config.ts";
import type { MappedModels, PiProviderModel } from "../extensions/model-map.ts";
import { loadModelsCache, resolveMappedModels, saveModelsCache } from "../extensions/models-cache.ts";
import { ReadingsClient, readingsCachePath } from "../extensions/readings/index.ts";
import { exampleDataset, providersDevAnswer, readingOf, setEffort, withEntry } from "./providers-dev-fixture.ts";
import { hasProtocol3Header, marker, provimuxList } from "./provimux-fixture.ts";

const BASE = "http://127.0.0.1:18599";
const KEY = "fixture-key";
const GLM = "zai-coding-plan/glm-5.3";
const dirs: string[] = [];

afterEach(() => {
	vi.unstubAllGlobals();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function heldReadingsDir(effort?: { updates: boolean | null; default: string | null }): Promise<string> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-saved-"));
	dirs.push(agentDir);
	const data = withEntry(exampleDataset(), GLM);
	setEffort(readingOf(data, GLM)!, { updates: effort?.updates ?? null, default: effort?.default ?? null });
	const client = new ReadingsClient({
		agentDir,
		fetch: (async (input, init) =>
			providersDevAnswer(data, String(input), undefined, 200, init) ??
			new Response("", { status: 404 })) as typeof fetch,
	});
	await client.ensureProviders(["zai-coding-plan"]);
	return agentDir;
}

function savedModel(overrides: Partial<PiProviderModel> = {}): PiProviderModel {
	return {
		id: "glm-5.3",
		name: "glm-5.3 · api.z.ai api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		compat: { supportsMidConvoEffort: false },
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
		route: [
			{
				provider: "openai-compatibility",
				kind: "apikey",
				priority: 0,
				host: "api.z.ai",
				forecast: {
					gateway_protocol: 3,
					account: marker("zai"),
					model: "glm-5.3",
					answered: [GLM],
					expected: GLM,
					adds: {},
					billing_mode: null,
				},
			},
		],
		...overrides,
	};
}

function saveList(agentDir: string, models: PiProviderModel[]): void {
	const endpoints = resolveEndpoints(BASE);
	const list: MappedModels = {
		models,
		fastModelIds: [],
		inferenceBaseUrl: endpoints.inferenceBaseUrl,
		modelsUrl: endpoints.modelsUrl,
		claudeMessages: "off",
		namesEntries: true,
		values: VALUES_SOURCE,
		formats: MODEL_FORMATS,
	};
	saveModelsCache(agentDir, list, Date.now(), KEY);
}

describe("saved model list, and lists saved from earlier readings", () => {
	it("uses the readings v3 VALUES_SOURCE marker and ignores lists saved from earlier readings", async () => {
		expect(VALUES_SOURCE).toBe("providers.dev readings v3, 1");
		const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-legacy-"));
		dirs.push(agentDir);
		const endpoints = resolveEndpoints(BASE);
		// Legacy v105.1.1 cache + legacy providers-dev-data.json
		const legacyDataPath = join(agentDir, "providers-dev-data.json");
		writeFileSync(legacyDataPath, '{"schema":1,"legacy":true}\n', "utf8");
		for (const earlier of ["providers.dev as published, 3", "providers.dev readings v2, 1"]) {
			saveModelsCache(
				agentDir,
				{
					models: [],
					fastModelIds: [],
					inferenceBaseUrl: endpoints.inferenceBaseUrl,
					modelsUrl: endpoints.modelsUrl,
					values: earlier as unknown as typeof VALUES_SOURCE,
					formats: MODEL_FORMATS,
				},
				Date.now(),
				KEY,
			);
			expect(loadModelsCache(agentDir, BASE, KEY), earlier).toBeNull();
		}

		// Online refresh writes a clean list and readings file (0600) while leaving legacy providers-dev-data.json untouched.
		const data = withEntry(exampleDataset(), GLM);
		vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const pd = providersDevAnswer(data, url, undefined, 200, init);
			if (pd) return pd;
			if (url.includes("client_version")) return Response.json({ models: [{ slug: "glm-5.3" }] });
			if (hasProtocol3Header(init?.headers)) {
				return Response.json(
					provimuxList([{ id: "glm-5.3", accounts: [{ provider: "zai", kind: "apikey", answered: [GLM] }] }]),
				);
			}
			return new Response("", { status: 404 });
		});
		const { loaded, fromCache } = await resolveMappedModels(agentDir, BASE, KEY);
		expect(fromCache).toBe(false);
		expect(loaded.models.map((m) => m.id)).toEqual(["glm-5.3"]);
		expect(readFileSync(legacyDataPath, "utf8")).toBe('{"schema":1,"legacy":true}\n');
		const readingsPath = readingsCachePath(agentDir);
		expect(existsSync(readingsPath)).toBe(true);
		expect(statSync(readingsPath).mode & 0o777).toBe(0o600);
	});

	it("reads a saved list offline and reprices from the held readings catalog", async () => {
		const agentDir = await heldReadingsDir({ updates: false, default: null });
		saveList(agentDir, [savedModel(), savedModel({ id: "glm-5.3-air", name: "glm-5.3-air" })]);
		const { loaded, fromCache } = await resolveMappedModels(agentDir, BASE, KEY, { offline: true });
		expect(fromCache).toBe(true);
		expect(loaded.models.map((model) => model.id)).toEqual(["glm-5.3", "glm-5.3-air"]);
		for (const model of loaded.models) {
			expect(model.cost.input).toBe(2);
			expect(model.cost.output).toBe(10);
			expect(model.thinkingLevelMap?.max).toBe("max");
			expect(model.contextWindow).toBe(200_000);
		}
		// Cache file remains valid JSON on disk.
		expect(JSON.parse(readFileSync(join(agentDir, MODELS_CACHE_FILE_NAME), "utf8")).values).toBe(VALUES_SOURCE);
	});
});

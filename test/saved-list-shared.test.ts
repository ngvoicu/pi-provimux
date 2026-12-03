// The saved model list is shared with 105.0.15 both ways: its mark is the same, so either version reads the other's
// list (offline, on a gateway that does not answer, in a window opened before an update). The one value 105.0.15 put
// there that this version does not use, the default effort it read from an entry's full record (models.dev's, `max` on
// the coding plans), and the switch with it, are never taken from a saved list: they are worked out again from
// providers.dev's answers held whenever a saved list is used.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type MappedModels,
	MODEL_FORMATS,
	MODELS_CACHE_FILE_NAME,
	type PiProviderModel,
	resolveEndpoints,
	resolveMappedModels,
	saveModelsCache,
	VALUES_SOURCE,
} from "../extensions/lib.ts";
import { fetchDataset } from "../extensions/providers-dev.ts";
import { gatewayRoute } from "../extensions/registered.ts";
import { exampleDataset, providersDevAnswer, withEntry } from "./providers-dev-fixture.ts";

const BASE = "http://127.0.0.1:18599";
const KEY = "fixture-key";
const GLM = "zai-coding-plan/glm-5.3";
const dirs: string[] = [];

afterEach(() => {
	vi.unstubAllGlobals();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Effort = { updates: boolean | null; default: string | null } | undefined;

/** An agent folder with providers.dev's answers held for glm-5.3, its summary's effort as given (undefined: none, before 1.28.0). */
async function heldWith(effort: Effort): Promise<string> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-provimux-shared-"));
	dirs.push(agentDir);
	const data = withEntry(exampleDataset(), GLM);
	const summary = data.summaries.find((one) => one.ref === GLM) as Record<string, unknown>;
	if (effort) summary.effort = { ...effort, default_from: null, apis: [] };
	else delete summary.effort;
	vi.stubGlobal(
		"fetch",
		async (input: unknown) => providersDevAnswer(data, String(input)) ?? new Response("", { status: 404 }),
	);
	await fetchDataset(agentDir, [GLM]);
	vi.unstubAllGlobals();
	return agentDir;
}

/** glm-5.3 as 105.0.15 saved it: models.dev's max from the full record, the switch false, a route that names it. */
function savedBy105015(overrides: Partial<PiProviderModel> = {}): PiProviderModel {
	return {
		id: "glm-5.3",
		name: "glm-5.3 · api.z.ai api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		reasoningDefault: "max",
		compat: { supportsMidConvoEffort: false },
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
		route: gatewayRoute("glm-5.3", [
			{
				provider: "openai-compatibility",
				kind: "apikey",
				host: "api.z.ai",
				answered: [GLM],
				expected: GLM,
				adds: {},
			},
		]),
		...overrides,
	} as PiProviderModel;
}

/** A list as 105.0.15 writes it: the same marks, its start notice's effortUnknown, no effortGaps. */
function save105015(agentDir: string, models: PiProviderModel[]): void {
	const endpoints = resolveEndpoints(BASE);
	const list = {
		models,
		fastModelIds: [],
		inferenceBaseUrl: endpoints.inferenceBaseUrl,
		modelsUrl: endpoints.modelsUrl,
		claudeMessages: "off",
		namesEntries: true,
		effortUnknown: ["claude-opus-5-5"],
		values: "providers.dev as published, 3",
		formats: MODEL_FORMATS,
	} as unknown as MappedModels;
	saveModelsCache(agentDir, list, Date.now(), KEY);
}

const offline = (agentDir: string) => resolveMappedModels(agentDir, BASE, KEY, { offline: true });

describe("a list saved by 105.0.15, read by this version", () => {
	it("is read as it is: its mark is this version's, unchanged", () => {
		expect(VALUES_SOURCE).toBe("providers.dev as published, 3");
	});

	it("offline: every model is registered; models.dev's max is not taken, the switch is providers.dev's", async () => {
		const agentDir = await heldWith({ updates: false, default: null });
		save105015(agentDir, [savedBy105015(), savedBy105015({ id: "glm-5.3-air", name: "glm-5.3-air" })]);
		const { loaded, fromCache } = await offline(agentDir);
		expect(fromCache).toBe(true);
		expect(loaded.models.map((model) => model.id)).toEqual(["glm-5.3", "glm-5.3-air"]);
		for (const model of loaded.models) {
			expect(model).not.toHaveProperty("reasoningDefault");
			expect(model.compat).toEqual({ supportsMidConvoEffort: false });
			// Everything else as saved.
			expect(model.thinkingLevelMap?.max).toBe("max");
			expect(model.contextWindow).toBe(200_000);
		}
		expect(loaded.effortGaps).toEqual([
			{ id: "glm-5.3", switchUnknown: false, defaultUnknown: true },
			{ id: "glm-5.3-air", switchUnknown: false, defaultUnknown: true },
		]);
		expect(loaded).not.toHaveProperty("effortUnknown");
	});

	it("a default and a switch providers.dev publishes are set, whatever was saved", async () => {
		const agentDir = await heldWith({ updates: true, default: "high" });
		save105015(agentDir, [savedBy105015()]);
		const [model] = (await offline(agentDir)).loaded.models;
		expect(model!.reasoningDefault).toBe("high");
		expect(model!.compat).toEqual({ supportsMidConvoEffort: true });
	});

	it("answers held from before 1.28.0 (no effort): both unknown, neither taken from the list", async () => {
		const agentDir = await heldWith(undefined);
		save105015(agentDir, [
			savedBy105015({ compat: { supportsMidConvoEffort: true, supportsMaxOutputTokens: false } }),
		]);
		const { loaded } = await offline(agentDir);
		const [model] = loaded.models;
		expect(model).not.toHaveProperty("reasoningDefault");
		// The other switches as saved.
		expect(model!.compat).toEqual({ supportsMaxOutputTokens: false });
		expect(loaded.effortGaps).toEqual([{ id: "glm-5.3", switchUnknown: true, defaultUnknown: true }]);
	});

	it("a model without levels carries neither", async () => {
		const agentDir = await heldWith({ updates: true, default: "high" });
		save105015(agentDir, [savedBy105015({ reasoning: false })]);
		const [model] = (await offline(agentDir)).loaded.models;
		expect(model).not.toHaveProperty("reasoningDefault");
		expect(model).not.toHaveProperty("compat");
	});

	it("online, a model the server stops listing is kept a while: its effort too is worked out again", async () => {
		const agentDir = await heldWith({ updates: false, default: null });
		save105015(agentDir, [savedBy105015()]);
		vi.stubGlobal("fetch", async (input: unknown) => {
			const url = String(input);
			if (url.startsWith("https://providers.dev/")) return new Response("", { status: 503 });
			if (url.includes("include=entries"))
				return Response.json({ contract: 2, data: [{ id: "other", accounts: [] }] });
			return Response.json({ models: [{ slug: "other", display_name: "other" }] });
		});
		const { loaded } = await resolveMappedModels(agentDir, BASE, KEY, { forceRefresh: true });
		const glm = loaded.models.find((model) => model.id === "glm-5.3");
		expect(glm?.stale).toBe(true);
		expect(glm).not.toHaveProperty("reasoningDefault");
		expect(glm!.compat).toEqual({ supportsMidConvoEffort: false });
	});
});

describe("a list saved by this version, read by 105.0.15", () => {
	it("is written with 105.0.15's marks, and holds the effort providers.dev publishes", async () => {
		const agentDir = await heldWith({ updates: false, default: null });
		save105015(agentDir, [savedBy105015()]);
		vi.stubGlobal("fetch", async (input: unknown) => {
			const url = String(input);
			if (url.startsWith("https://providers.dev/")) return new Response("", { status: 503 });
			if (url.includes("include=entries"))
				return Response.json({
					contract: 2,
					data: [
						{
							id: "glm-5.3",
							owned_by: "zhipu",
							accounts: [
								{
									provider: "openai-compatibility",
									kind: "apikey",
									host: "api.z.ai",
									answered: [{ entry: GLM, on: "2026-12-03" }],
									expected: GLM,
									adds: {},
								},
							],
						},
					],
				});
			return Response.json({ models: [{ slug: "glm-5.3", display_name: "glm-5.3" }] });
		});
		await resolveMappedModels(agentDir, BASE, KEY, { forceRefresh: true, replaceCache: true });
		const written = JSON.parse(readFileSync(join(agentDir, MODELS_CACHE_FILE_NAME), "utf8"));
		// What 105.0.15's reader asks of a saved list: these marks, the URLs, the arrays and the key's fingerprint.
		expect([written.values, written.formats]).toEqual(["providers.dev as published, 3", MODEL_FORMATS]);
		expect(Array.isArray(written.models) && Array.isArray(written.fastModelIds)).toBe(true);
		expect(typeof written.keyId).toBe("string");
		const glm = written.models.find((model: PiProviderModel) => model.id === "glm-5.3");
		expect(glm).not.toHaveProperty("reasoningDefault");
		// This version reads it back.
		expect((await offline(agentDir)).loaded.models.map((model) => model.id)).toEqual(["glm-5.3"]);
	});
});

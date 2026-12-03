import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FastModeController } from "../extensions/fast.ts";
import { registerFastCommands } from "../extensions/index.ts";
import { loadConfigFile, resolveFastDefault, saveConfigFile } from "../extensions/lib.ts";

function createCommandHarness(fastMode: FastModeController, currentModel: Model<Api>, agentDir: string) {
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const onStatusChange = vi.fn();
	const notify = vi.fn();
	const pi = {
		registerCommand: vi.fn((name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
			commands.set(name, options);
		}),
	} as unknown as ExtensionAPI;

	registerFastCommands({ pi, agentDir, providerId: "provimux", fastMode, onStatusChange });

	const ctx = {
		model: currentModel,
		ui: { notify },
	} as unknown as ExtensionCommandContext;

	return {
		command: (name = "fast") => {
			const command = commands.get(name);
			if (!command) throw new Error(`/${name} was not registered`);
			return command;
		},
		ctx,
		notify,
		onStatusChange,
	};
}

const supportedModel = {
	id: "gpt-5.6-sol",
	provider: "provimux",
} as Model<Api>;

const tempPaths: string[] = [];

function tempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provimux-fast-command-test-"));
	tempPaths.push(dir);
	return dir;
}

afterEach(() => {
	while (tempPaths.length > 0) {
		const path = tempPaths.pop();
		if (path) rmSync(path, { recursive: true, force: true });
	}
});

const RESTART_OFF =
	" Restart Pi to use it: until then this window keeps Fast mode off, for its requests and its prices.";

describe("speed commands: saved for the next start, the window keeps the mode it started with", () => {
	it("toggles Fast and persists the preference in the global config; the requests and prices of this window stay as started", async () => {
		const agentDir = tempAgentDir();
		saveConfigFile(agentDir, { baseUrl: "http://localhost:8317" });
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);

		await harness.command().handler("", harness.ctx);
		expect(fastMode.isEnabled()).toBe(false);
		expect(fastMode.getServiceTierFor(supportedModel.id)).toBeUndefined();
		expect(loadConfigFile(agentDir)).toEqual({ baseUrl: "http://localhost:8317", fast: true });
		expect(harness.onStatusChange).toHaveBeenCalledTimes(1);
		expect(harness.notify).toHaveBeenLastCalledWith(
			`Fast mode is on, saved for later starts: requests to gpt-5.6-sol ask the server for its priority service tier, which can cost more. Type /fast again to turn it off.${RESTART_OFF}`,
			"info",
		);

		// Back to the mode in use: nothing to restart for.
		await harness.command().handler("", harness.ctx);
		expect(fastMode.isEnabled()).toBe(false);
		expect(loadConfigFile(agentDir)).toEqual({ baseUrl: "http://localhost:8317", fast: false });
		expect(harness.onStatusChange).toHaveBeenCalledTimes(2);
		expect(harness.notify).toHaveBeenLastCalledWith(
			"Fast mode is off, saved for later starts: requests no longer ask for a faster service tier.",
			"info",
		);
		expect(harness.notify).not.toHaveBeenCalledWith(expect.anything(), "warning");
	});

	it("switches directly between Fast and Ultra Fast as saved, and turns the saved mode off", async () => {
		const agentDir = tempAgentDir();
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);

		for (const [name, preference] of [
			["fast", true],
			["ultrafast", "ultrafast"],
			["fast", true],
			["ultrafast", "ultrafast"],
			["ultrafast", false],
		] as const) {
			await harness.command(name).handler("", harness.ctx);
			expect(loadConfigFile(agentDir)).toEqual({ fast: preference });
			expect(fastMode.getPreference()).toBe(false);
		}
		expect(harness.notify).not.toHaveBeenCalledWith(expect.anything(), "warning");
	});

	it("toggles from what is saved now: another window's /ultrafast is what this one's /ultrafast turns off", async () => {
		const agentDir = tempAgentDir();
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);
		saveConfigFile(agentDir, { fast: "ultrafast" });

		await harness.command("ultrafast").handler("", harness.ctx);
		expect(loadConfigFile(agentDir)).toEqual({ fast: false });
	});

	it("a window started with Fast on keeps the priority tier and its prices after /fast turns it off", async () => {
		const agentDir = tempAgentDir();
		saveConfigFile(agentDir, { fast: true });
		const fastMode = new FastModeController(true);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);

		await harness.command("fast").handler("", harness.ctx);
		expect(loadConfigFile(agentDir)).toEqual({ fast: false });
		expect(fastMode.getServiceTierFor(supportedModel.id)).toBe("priority");
		expect(harness.notify).toHaveBeenLastCalledWith(
			"Fast mode is off, saved for later starts: requests no longer ask for a faster service tier. Restart Pi to use it: until then this window keeps Fast mode on, for its requests and its prices.",
			"info",
		);
	});

	it.each([
		["fast", true],
		["ultrafast", "ultrafast"],
	] as const)("restores /%s only for supported models after restart", async (name, preference) => {
		const agentDir = tempAgentDir();
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);

		await harness.command(name).handler("", harness.ctx);

		const previousFastEnv = process.env.PROVIMUX_FAST;
		try {
			delete process.env.PROVIMUX_FAST;
			const restoredPreference = resolveFastDefault(agentDir);
			expect(restoredPreference).toBe(preference);
			const restartedMode = new FastModeController(restoredPreference);
			restartedMode.setSupportedModelIds([supportedModel.id]);
			expect(restartedMode.getServiceTierFor(supportedModel.id)).toBe(preference === true ? "priority" : preference);
			expect(restartedMode.getServiceTierFor("unsupported-model")).toBeUndefined();
		} finally {
			if (previousFastEnv === undefined) {
				delete process.env.PROVIMUX_FAST;
			} else {
				process.env.PROVIMUX_FAST = previousFastEnv;
			}
		}
	});

	it("/ultrafast on a model whose entry offers the tier with no published price: on, and the price said unknown", async () => {
		const agentDir = tempAgentDir();
		const fastMode = new FastModeController(false);
		const priced = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
		fastMode.setServiceTiers([
			{
				id: supportedModel.id,
				serviceTiers: ["priority", "ultrafast"],
				tierCosts: { priority: priced, ultrafast: null },
			},
		]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);
		await harness.command("ultrafast").handler("", harness.ctx);
		expect(harness.notify).toHaveBeenLastCalledWith(
			`Ultra Fast mode is on, saved for later starts: requests to ${supportedModel.id} ask the server for its Ultra Fast service tier, which can cost more. providers.dev publishes no price for that tier on ${supportedModel.id}: price unknown, counted as 0. Type /ultrafast again to turn it off.${RESTART_OFF}`,
			"info",
		);
		// /fast: its price is published, nothing more is said.
		await harness.command("fast").handler("", harness.ctx);
		expect(harness.notify.mock.lastCall?.[0]).not.toContain("price unknown");
	});

	it.each(["fast", "ultrafast"])("rejects arguments to /%s", async (name) => {
		const agentDir = tempAgentDir();
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);

		await harness.command(name).handler("on", harness.ctx);

		expect(fastMode.isEnabled()).toBe(false);
		expect(loadConfigFile(agentDir)).toEqual({});
		expect(harness.notify).toHaveBeenCalledWith(
			`/${name} takes no arguments, so it did not run. Type /${name} on its own to turn ${name === "fast" ? "Fast" : "Ultra Fast"} mode on or off.`,
			"error",
		);
	});

	it.each([
		["fast", "Fast", true],
		["ultrafast", "Ultra Fast", "ultrafast"],
	] as const)("saves /%s while saying it is ineffective for an unsupported model", async (name, label, preference) => {
		const agentDir = tempAgentDir();
		const fastMode = new FastModeController(false);
		const harness = createCommandHarness(fastMode, supportedModel, agentDir);

		await harness.command(name).handler("", harness.ctx);

		expect(fastMode.isEnabled()).toBe(false);
		expect(fastMode.getServiceTierFor(supportedModel.id)).toBeUndefined();
		expect(loadConfigFile(agentDir)).toEqual({ fast: preference });
		expect(harness.onStatusChange).toHaveBeenCalledTimes(1);
		expect(harness.notify).toHaveBeenLastCalledWith(
			`${label} mode is on, saved for later starts, but the current model (gpt-5.6-sol) is not asked for the ${name === "fast" ? "priority" : "Ultra Fast"} tier (its providers.dev entry does not offer it, or it is sent in Claude's own format or with Pi's OpenAI Responses adapter), so its requests stay as they are. It applies to the Provimux models whose providers.dev entry offers that service tier, except those sent in Claude's own format or with Pi's OpenAI Responses adapter. Type /${name} again to turn it off.${RESTART_OFF}`,
			"warning",
		);

		await harness.command(name).handler("", harness.ctx);

		expect(fastMode.isEnabled()).toBe(false);
		expect(loadConfigFile(agentDir)).toEqual({ fast: false });
		expect(harness.onStatusChange).toHaveBeenCalledTimes(2);
		expect(harness.notify).toHaveBeenLastCalledWith(
			`${label} mode is off, saved for later starts: requests no longer ask for a faster service tier.`,
			"info",
		);
	});

	it("PROVIMUX_FAST decides the start, not a toggle: /fast saves on, and the environment still decides the next start", async () => {
		const agentDir = tempAgentDir();
		const config = { baseUrl: "http://localhost:8317", pause: true };
		saveConfigFile(agentDir, config);

		vi.stubEnv("PROVIMUX_FAST", "on");
		try {
			const fastMode = new FastModeController(resolveFastDefault(agentDir));
			fastMode.setSupportedModelIds([supportedModel.id]);
			const harness = createCommandHarness(fastMode, supportedModel, agentDir);

			await harness.command("ultrafast").handler("", harness.ctx);
			expect(loadConfigFile(agentDir)).toStrictEqual({ ...config, fast: "ultrafast" });
			expect(fastMode.getServiceTierFor(supportedModel.id)).toBe("priority");
			expect(harness.notify.mock.lastCall?.[0]).toContain(
				"Restart Pi to use it: until then this window keeps Fast mode on, for its requests and its prices.",
			);
			expect(resolveFastDefault(agentDir)).toBe(true);
			vi.stubEnv("PROVIMUX_FAST", undefined);
			expect(resolveFastDefault(agentDir)).toBe("ultrafast");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("does not change anything when the global config cannot be written", async () => {
		const agentDir = tempAgentDir();
		const invalidAgentDir = join(agentDir, "not-a-directory");
		writeFileSync(invalidAgentDir, "file", "utf8");
		const fastMode = new FastModeController(false);
		fastMode.setSupportedModelIds([supportedModel.id]);
		const harness = createCommandHarness(fastMode, supportedModel, invalidAgentDir);

		await harness.command().handler("", harness.ctx);

		expect(fastMode.isEnabled()).toBe(false);
		expect(harness.onStatusChange).not.toHaveBeenCalled();
		expect(harness.notify).toHaveBeenCalledWith(
			expect.stringMatching(/^Could not save Fast mode in provimux\.json: .*\. Nothing changed\.$/),
			"error",
		);
	});
});

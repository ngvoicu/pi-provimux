/**
 * Slash commands (`/pause`, `/continue`, `/fast`, `/ultrafast`, `/provimux-refresh`),
 * unknown-window compaction guard, pause request guard, and effort-gap report formatting.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	CONFIG_FILE_NAME,
	describeMissingConnection,
	isModelReferencedAsDefault,
	loadConfiguredDefaultSettings,
	PROVIDER_ID,
	PROVIDER_NAME,
	type ResolvedConnection,
	resolveConnectionStatus,
	saveConfigFile,
	UNKNOWN_WINDOW,
} from "./config.ts";
import { coreRatesText, type FastModeController, type FastPreference, type FastServiceTier } from "./fast.ts";
import type { EffortGap, FormatGap } from "./model-map.ts";
import type { RefreshResult } from "./oauth.ts";
import { type PauseController, readPauseSetting, waitForPauseToEnd } from "./pause.ts";
import { changeLines } from "./start.ts";

/** The refresh command. */
export const REFRESH_COMMAND = "provimux-refresh";
/** How a report of a list saved for the next start ends: a running Pi never registers it (`start.ts`). */
export const RESTART_TO_USE = "Restart Pi to use them: this window keeps the models and the values it started with.";

const NO_SWITCH = "a change of thinking level is sent as Pi always sends it, not as a mid-conversation switch";
const NO_DEFAULT = "each request carries the effort of the level you pick, as Pi builds it, and none is filled in";

/** One effort-gap bullet line for `/provimux-refresh`. */
export function effortGapLine(gap: EffortGap): string {
	const unknown =
		gap.switchUnknown && gap.defaultUnknown
			? "no mid-conversation effort switch and no default effort published"
			: gap.switchUnknown
				? "no mid-conversation effort switch published"
				: "no default effort published";
	const instead = [gap.switchUnknown ? NO_SWITCH : undefined, gap.defaultUnknown ? NO_DEFAULT : undefined]
		.filter((one): one is string => one !== undefined)
		.join("; ");
	return `• ${gap.id}: ${unknown}. Pi: ${instead}.`;
}

/** Paragraph of effort gaps for `/provimux-refresh`; empty when both switch and default are published. */
export function effortGapsReport(gaps: readonly EffortGap[] | undefined): string {
	if (!gaps || gaps.length === 0) return "";
	const models = gaps.length === 1 ? "1 model" : `${gaps.length} models`;
	return [
		`Effort: providers.dev publishes no effort switch or no default effort for ${models} (nothing is wrong: Pi behaves there as it always did):`,
		...gaps.map(effortGapLine),
	].join("\n");
}

const FORMAT_NAMES: Record<FormatGap["format"], string> = {
	"anthropic-messages": "Claude Messages",
	"openai-responses": "OpenAI Responses",
};

/** Paragraph of models kept on the Codex format for want of request facts, for `/provimux-refresh`; empty when none. */
export function formatGapsReport(gaps: readonly FormatGap[] | undefined): string {
	if (!gaps || gaps.length === 0) return "";
	const models = gaps.length === 1 ? "1 model stays" : `${gaps.length} models stay`;
	return [
		`Format: ${models} on the Codex format, where the gateway shapes each request, because the request facts providers.dev states for their entries are missing or disagree:`,
		...gaps.map((gap) => `• ${gap.id}: ${FORMAT_NAMES[gap.format]} needs them.`),
	].join("\n");
}

/** Cancel threshold-triggered auto-compaction on provider models whose window is unknown (`0`). */
export function registerUnknownWindowGuard(pi: ExtensionAPI, providerId: string): void {
	pi.on("session_before_compact", (event, ctx) => {
		const model = ctx.model;
		if (event.reason !== "threshold" || model?.provider !== providerId || model.api === "pi-virtual")
			return undefined;
		return model.contextWindow === UNKNOWN_WINDOW ? { cancel: true } : undefined;
	});
}

export function registerPauseCommands(options: {
	pi: ExtensionAPI;
	agentDir: string;
	pauseMode: PauseController;
}): void {
	const { pi, agentDir, pauseMode } = options;

	const setPause = async (
		enabled: boolean,
		commandName: string,
		args: string,
		ctx: ExtensionContext,
	): Promise<void> => {
		if (args.trim()) {
			ctx.ui.notify(
				`/${commandName} takes no arguments, so it did not run. Type /${commandName} on its own.`,
				"error",
			);
			return;
		}
		const wasPaused = readPauseSetting(agentDir, pauseMode.isEnabled());
		try {
			saveConfigFile(agentDir, { pause: enabled });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(
				`Could not save the pause in ${CONFIG_FILE_NAME}: ${message}. This window's pause stays as it was.`,
				"error",
			);
			return;
		}
		pauseMode.setEnabled(enabled);
		const text = enabled
			? wasPaused
				? "Requests were already paused. Type /continue to let them go."
				: "Requests are paused: each new request Pi sends to a model waits until you type /continue, in every Pi window with pi-provimux that shares this agent folder, also after a restart. An answer already streaming is not stopped."
			: wasPaused
				? "Requests continue: each window holding a request checks about every 0.2 seconds and then lets it go."
				: "Requests were not paused.";
		ctx.ui.notify(text, "info");
	};

	pi.registerCommand("pause", {
		description:
			"Hold each new model request Pi sends, in every Pi window with pi-provimux that shares this agent folder, until you type /continue",
		handler: async (args, ctx) => setPause(true, "pause", args, ctx),
	});
	pi.registerCommand("continue", {
		description: "Let the requests held by /pause go out again",
		handler: async (args, ctx) => setPause(false, "continue", args, ctx),
	});
}

export function registerPauseGuard(options: { pi: ExtensionAPI; agentDir: string; pauseMode: PauseController }): void {
	const { pi, agentDir, pauseMode } = options;
	let shutdown = new AbortController();
	pi.on("session_start", () => {
		if (shutdown.signal.aborted) shutdown = new AbortController();
	});
	pi.on("session_shutdown", () => {
		shutdown.abort();
	});
	pi.on("before_provider_request", async (event) => {
		const eventSignal = (event as { signal?: unknown } | undefined)?.signal;
		const signal =
			eventSignal instanceof AbortSignal ? AbortSignal.any([shutdown.signal, eventSignal]) : shutdown.signal;
		await waitForPauseToEnd(agentDir, pauseMode, signal);
	});
}

/** `/fast` and `/ultrafast`: switch service-tier preference immediately and persist for later starts. */
export function registerFastCommands(options: {
	pi: ExtensionAPI;
	agentDir: string;
	providerId: string;
	fastMode: FastModeController;
	onStatusChange?: (ctx: ExtensionContext) => void;
}): void {
	const { pi, agentDir, providerId, fastMode, onStatusChange } = options;

	const createCommand = (
		name: string,
		label: string,
		selected: Exclude<FastPreference, false>,
		description: string,
		otherLabel: string,
	) => ({
		description,
		handler: async (args: string, ctx: ExtensionContext) => {
			if (args.trim()) {
				ctx.ui.notify(
					`/${name} takes no arguments, so it did not run. Type /${name} on its own to turn ${label} mode on or off.`,
					"error",
				);
				return;
			}
			const previousPreference = fastMode.getPreference();
			const preference = previousPreference === selected ? false : selected;
			try {
				saveConfigFile(agentDir, { fast: preference });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`Could not save ${label} mode in ${CONFIG_FILE_NAME}: ${message}. ${label} mode stays as it was in this window.`,
					"error",
				);
				return;
			}
			fastMode.setPreference(preference);
			onStatusChange?.(ctx);

			const currentModel = ctx.model;
			const sent =
				currentModel !== undefined && currentModel.provider === providerId
					? fastMode.serviceTierUnder(currentModel.id, preference)
					: undefined;
			const tier = selected === "ultrafast" ? "Ultra Fast" : "priority";
			const unpriced =
				sent !== undefined && currentModel !== undefined ? tierPriceSaid(fastMode, currentModel.id, sent) : "";
			const instead =
				previousPreference !== false && preference !== false ? ` (in place of ${otherLabel} mode)` : "";
			if (preference === false) {
				ctx.ui.notify(
					`${label} mode is off, saved for later starts: requests no longer ask for a faster service tier.`,
					"info",
				);
			} else if (sent !== undefined && currentModel) {
				ctx.ui.notify(
					`${label} mode is on, saved for later starts${instead}: requests to ${currentModel.id} ask the server for its ${tier} service tier, which can cost more.${unpriced} Type /${name} again to turn it off.`,
					"info",
				);
			} else {
				const current = !currentModel
					? "no model is selected"
					: currentModel.provider !== providerId
						? `the current model (${currentModel.id}) is not a Provimux model, so its requests stay as they are`
						: fastMode.isTierSupportUnknown(currentModel.id)
							? `${label} is unavailable for the current model (${currentModel.id}): an account the server may answer it from names no providers.dev entry (or the entries it names disagree), so whether that account supports the ${tier} tier is unknown, and the tier is not sent`
							: `the current model (${currentModel.id}) is not asked for the ${tier} tier (its providers.dev entry does not offer it, or it is sent in Claude's own format or with Pi's OpenAI Responses adapter), so its requests stay as they are`;
				ctx.ui.notify(
					`${label} mode is on, saved for later starts${instead}, but ${current}. It applies to the Provimux models whose providers.dev entry offers that service tier, except those sent in Claude's own format or with Pi's OpenAI Responses adapter. Type /${name} again to turn it off.`,
					"warning",
				);
			}
		},
	});

	pi.registerCommand(
		"fast",
		createCommand(
			"fast",
			"Fast",
			true,
			"Turn Fast mode on or off, saved for later starts: asks for the server's priority service tier on Provimux models whose entry lists a service tier, which can cost more",
			"Ultra Fast",
		),
	);
	pi.registerCommand(
		"ultrafast",
		createCommand(
			"ultrafast",
			"Ultra Fast",
			"ultrafast",
			"Turn Ultra Fast mode on or off, saved for later starts: asks for the server's Ultra Fast service tier on Provimux models whose entry lists a service tier, which can cost more",
			"Fast",
		),
	);
}

export function registerRefreshCommand(options: {
	pi: ExtensionAPI;
	agentDir: string;
	onRefresh: (connection: ResolvedConnection) => Promise<RefreshResult | undefined>;
}): void {
	const { pi, agentDir, onRefresh } = options;
	pi.registerCommand(REFRESH_COMMAND, {
		description:
			"Read the model list from your Provimux server now, with every value from the providers.dev readings it holds, save it for the next start, and say what changed against the models in use",
		handler: async (args: string, ctx: ExtensionContext): Promise<void> => {
			if (args.trim()) {
				ctx.ui.notify(
					`/${REFRESH_COMMAND} takes no arguments, so it did not run. Type /${REFRESH_COMMAND} on its own.`,
					"error",
				);
				return;
			}
			const status = resolveConnectionStatus(agentDir);
			if (!status.connection) {
				ctx.ui.notify(
					status.invalidAddress || status.keyHeldFor || status.unboundKey
						? `${describeMissingConnection(status)} Until then there is no model list to read.`
						: `${PROVIDER_NAME} has no key set up (no apiKey in ${CONFIG_FILE_NAME}, no PROVIMUX_API_KEY), so there is no model list to read. Type /login ${PROVIDER_NAME} (or /login ${PROVIDER_ID}) and enter your server's address and key.`,
					"error",
				);
				return;
			}
			try {
				const result = await onRefresh(status.connection);
				if (!result) return;
				const notes = [effortGapsReport(result.effortGaps), formatGapsReport(result.formatGaps)]
					.filter((note) => note !== "")
					.map((note) => `\n${note}`)
					.join("");
				const lines = result.changes ? changeLines(result.changes) : [];
				const read = `Read ${result.modelCount} ${PROVIDER_NAME} models from ${result.modelsUrl} and saved them for the next start.`;
				const text =
					lines.length === 0
						? `${read} They are the models in use here, with the same values.${notes}`
						: `${read} Against the models in use here:\n${lines.join("\n")}${notes}\n${RESTART_TO_USE}`;
				ctx.ui.notify(text, "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(
					`Could not read the ${PROVIDER_NAME} models: ${message}. Nothing was saved, and the models in use are unchanged. Check that the server is running, or type /login ${PROVIDER_NAME} to change its address or key.`,
					"error",
				);
			}
		},
	});
}

/** Notify once when the active or configured default model is retained as stale from the saved cache. */
export function notifyStaleModelIfNeeded(
	ctx: ExtensionContext,
	agentDir: string,
	staleIds: readonly string[],
	lastNotified: string | undefined,
): { notified: string | undefined; staleContext: boolean } {
	try {
		const configured = loadConfiguredDefaultSettings(agentDir);
		const staleId = staleIds.find(
			(id) =>
				(ctx.model?.provider === PROVIDER_ID && ctx.model.id === id) ||
				isModelReferencedAsDefault(configured, id, PROVIDER_ID),
		);
		if (staleId) {
			if (lastNotified !== staleId) {
				ctx.ui.notify(
					`Model '${staleId}' was missing from the ${PROVIDER_NAME} server's list when its list was last read; Pi keeps it from the saved list for a while.`,
					"warning",
				);
			}
			return { notified: staleId, staleContext: false };
		}
		return { notified: undefined, staleContext: false };
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (msg.includes("is stale after session replacement or reload")) {
			return { notified: lastNotified, staleContext: true };
		}
		throw error;
	}
}

/**
 * The core prices a tier lacks beside others it states (`input`, `output` or `input or output`), and what Pi does
 * with them: shows 0, and an answer that uses one has no known total. Undefined when the tier is priced whole.
 */
function partialPrice(
	fastMode: FastModeController,
	modelId: string,
	tier: FastServiceTier,
): { missing: string; shown: string } | undefined {
	const rates = fastMode.tierRatesUnknown(modelId, tier);
	if (rates.length === 0) return undefined;
	const shown =
		rates.length > 1
			? "Pi shows 0 for the missing prices, and an answer that uses one has an unknown total."
			: "Pi shows 0 for the missing price, and an answer that uses it has an unknown total.";
	return { missing: coreRatesText(rates), shown };
}

/** What `/fast` or `/ultrafast` adds of the sent tier's price: none published, or only part of it; else nothing. */
function tierPriceSaid(fastMode: FastModeController, modelId: string, tier: FastServiceTier): string {
	if (fastMode.isTierPriceUnknown(modelId, tier)) {
		return ` providers.dev publishes no price for that tier on ${modelId}: price unknown, counted as 0.`;
	}
	const partial = partialPrice(fastMode, modelId, tier);
	return partial
		? ` providers.dev publishes no ${partial.missing} price for that tier on ${modelId}, only its other prices: ${partial.shown}`
		: "";
}

/**
 * Format the note on the requested service tier's price for `/provimux-route`: unpriced, or priced only in part;
 * undefined when priced whole / standard. A previous answer's price never changes it.
 */
export function routePriceNote(fastMode: FastModeController, modelId: string): string | undefined {
	const tier = fastMode.getServiceTierFor(modelId);
	if (!tier) return undefined;
	const label = tier === "ultrafast" ? "Ultra Fast" : "Fast";
	if (fastMode.isTierPriceUnknown(modelId, tier)) {
		return `Price unknown: this conversation's requests ask for the ${label} tier, and providers.dev publishes no price for it on ${modelId}. Pi counts them at 0.`;
	}
	const partial = partialPrice(fastMode, modelId, tier);
	if (!partial) return undefined;
	return `Price partly published: this conversation's requests ask for the ${label} tier, and providers.dev publishes no ${partial.missing} price for it on ${modelId}, only its other prices. ${partial.shown}`;
}

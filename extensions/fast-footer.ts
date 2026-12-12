import { type ExtensionAPI, type ExtensionContext, FooterComponent } from "@earendil-works/pi-coding-agent";
import type { ProactiveCompactionSettings } from "./auto-compact.ts";
import { UNKNOWN_WINDOW } from "./config.ts";
import { coreRatesText, type FastModeController, type FastServiceTier } from "./fast.ts";
import { PauseController } from "./pause.ts";
import {
	type FooterControllerLike,
	type FooterModelLike,
	installRuntimeFooterPatch,
	removeRuntimeFooterPatch,
} from "./runtime.ts";

const FAST_REFRESH_STATUS_KEY = "provimux-fast-refresh";
const ORANGE_TRUECOLOR = "\x1b[38;2;255;165;0m";
const ORANGE_256 = "\x1b[38;5;214m";
const FG_RESET = "\x1b[39m";

export function formatFastModelStatus(
	modelName: string,
	supportsReasoning: boolean,
	thinkingLevel: string,
	fastLabel?: string,
	pausedLabel?: string,
): string {
	let status = modelName;
	if (supportsReasoning) {
		status += thinkingLevel === "off" ? " • thinking off" : ` • ${thinkingLevel}`;
	}
	if (fastLabel) status += ` • ${fastLabel}`;
	if (pausedLabel) status += ` • ${pausedLabel}`;
	return status;
}

/** Colorize status labels in orange (distinct from yellow warning/fast). */
export function formatOrangeLabel(theme: { getColorMode: () => string } | undefined, text: string): string {
	if (!theme) return text;
	const ansi = theme.getColorMode() === "truecolor" ? ORANGE_TRUECOLOR : ORANGE_256;
	return `${ansi}${text}${FG_RESET}`;
}

const UNKNOWN_WINDOW_SHOWN = /(^|[^\d.])0\.0%\/0(?![\d.kM])/;

/** Replace Pi's `0.0%/0` unknown-window indicator with `?/unknown` (or `?/?` when tight) without changing line width. */
export function showUnknownWindow(lines: string[]): string[] {
	return lines.map((line) => {
		const match = UNKNOWN_WINDOW_SHOWN.exec(line);
		if (!match) return line;
		const start = match.index + match[1].length;
		const before = line.slice(0, start);
		const after = line.slice(start + "0.0%/0".length);
		const padding = /( {5,})/.exec(after);
		if (!padding) return `${before}?/?${"   "}${after}`;
		const at = padding.index;
		return `${before}?/unknown${after.slice(0, at)}${padding[1].slice(3)}${after.slice(at + padding[1].length)}`;
	});
}

/** Adds the active speed, price-unknown or missing-price, and paused labels to Pi's built-in footer (`runtime.footerPatch`). */
export class FastFooterController implements FooterControllerLike {
	private readonly providerId: string;
	private readonly fastMode: FastModeController;
	private readonly resolveCompactionSettings: () => ProactiveCompactionSettings | undefined;
	private readonly pauseMode: PauseController;
	readonly instanceId?: string;
	private activeContext: ExtensionContext | undefined;
	private patchInstalled = false;

	constructor(
		providerId: string,
		fastMode: FastModeController,
		resolveCompactionSettings: () => ProactiveCompactionSettings | undefined = () => undefined,
		pauseMode: PauseController = new PauseController(),
		instanceId?: string,
	) {
		this.providerId = providerId;
		this.fastMode = fastMode;
		this.resolveCompactionSettings = resolveCompactionSettings;
		this.pauseMode = pauseMode;
		this.instanceId = instanceId;
	}

	register(pi: ExtensionAPI): void {
		pi.on("session_start", (_event, ctx) => {
			if (ctx.mode !== "tui") return;
			this.activeContext = ctx;
			if (this.patchInstalled) return;
			installRuntimeFooterPatch(FooterComponent.prototype, this);
			this.patchInstalled = true;
		});
		pi.on("session_shutdown", () => {
			this.activeContext = undefined;
			if (!this.patchInstalled) return;
			removeRuntimeFooterPatch(this);
			this.patchInstalled = false;
		});
	}

	renderWith(
		originalRender: (width: number) => string[],
		_footer: unknown,
		model: FooterModelLike,
		thinkingLevel: string,
		autoCompactEnabled: boolean,
		width: number,
	): string[] {
		const originalId = model.id;
		const originalReasoning = model.reasoning;
		const originalContextWindow = model.contextWindow;
		const tier = this.getServiceTierFor(model);
		if (tier || this.isPaused() || this.isAnswerPriceUnknown(model)) {
			model.id = this.formatModelStatus(originalId, originalReasoning, thinkingLevel, tier);
			model.reasoning = false;
		}
		model.contextWindow = this.getDisplayContextWindow(originalContextWindow, autoCompactEnabled);
		try {
			const lines = originalRender(width);
			return originalContextWindow === UNKNOWN_WINDOW ? showUnknownWindow(lines) : lines;
		} finally {
			model.id = originalId;
			model.reasoning = originalReasoning;
			model.contextWindow = originalContextWindow;
		}
	}

	formatModelStatus(
		modelName: string,
		supportsReasoning: boolean,
		thinkingLevel: string,
		tier?: FastServiceTier,
	): string {
		const theme = this.activeContext?.ui.theme;
		const unpriced =
			(tier !== undefined && this.fastMode.isTierPriceUnknown(modelName, tier)) ||
			this.fastMode.isAnswerPriceUnknown(modelName);
		// A tier priced only in part: the missing core prices, before any answer settles.
		const missing = tier !== undefined && !unpriced ? this.fastMode.tierRatesUnknown(modelName, tier) : [];
		const prices = missing.length > 1 ? "prices" : "price";
		const partial = missing.length > 0 ? ` · ${coreRatesText(missing, "and")} ${prices} missing` : "";
		const label = tier
			? `${tier === "ultrafast" ? "Ultra Fast" : "fast"}${unpriced ? " · price unknown" : partial}`
			: unpriced
				? "price unknown"
				: undefined;
		const fastLabel = label ? (theme?.fg("warning", label) ?? label) : undefined;
		const pausedLabel = this.isPaused() ? formatOrangeLabel(theme, "paused") : undefined;
		return formatFastModelStatus(modelName, supportsReasoning, thinkingLevel, fastLabel, pausedLabel);
	}

	isProviderModel(model: FooterModelLike): boolean {
		return model.provider === this.providerId;
	}

	getServiceTierFor(model: FooterModelLike): FastServiceTier | undefined {
		return this.isProviderModel(model) ? this.fastMode.getServiceTierFor(model.id) : undefined;
	}

	isAnswerPriceUnknown(model: FooterModelLike): boolean {
		return this.isProviderModel(model) && this.fastMode.isAnswerPriceUnknown(model.id);
	}

	isPaused(): boolean {
		return this.pauseMode.isEnabled();
	}

	getDisplayContextWindow(contextWindow: number, autoCompactEnabled: boolean): number {
		const settings = this.resolveCompactionSettings();
		if (!autoCompactEnabled || !settings || !Number.isFinite(settings.reserveTokens) || settings.reserveTokens < 0) {
			return contextWindow;
		}
		const availableContextWindow = contextWindow - settings.reserveTokens;
		return availableContextWindow > 0 ? availableContextWindow : contextWindow;
	}

	refresh(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		ctx.ui.setStatus(FAST_REFRESH_STATUS_KEY, undefined);
	}
}

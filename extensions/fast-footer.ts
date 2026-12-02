import { type ExtensionAPI, type ExtensionContext, FooterComponent } from "@earendil-works/pi-coding-agent";
import type { ProactiveCompactionSettings } from "./auto-compact.ts";
import type { FastModeController, FastServiceTier } from "./fast.ts";
import { UNKNOWN_WINDOW } from "./lib.ts";
import { type PauseController, pauseController } from "./pause.ts";

const FAST_FOOTER_PATCH = Symbol.for("pi-provimux/fast-footer-patch");
const FAST_REFRESH_STATUS_KEY = "provimux-fast-refresh";
// Orange labels: truecolor #ffa500, xterm 214
const ORANGE_TRUECOLOR = "\x1b[38;2;255;165;0m";
const ORANGE_256 = "\x1b[38;5;214m";
const FG_RESET = "\x1b[39m";

interface MutableModel {
	id: string;
	provider: string;
	reasoning: boolean;
	contextWindow: number;
}

interface FooterSessionLike {
	state: {
		model?: MutableModel;
		thinkingLevel?: string;
	};
}

interface FooterComponentLike {
	session?: FooterSessionLike;
	autoCompactEnabled?: boolean;
}

interface FooterPatchState {
	controllers: Set<FastFooterController>;
	originalRender: FooterComponent["render"];
	patchedRender: FooterComponent["render"];
}

type PatchableFooterPrototype = FooterComponent & {
	[FAST_FOOTER_PATCH]?: FooterPatchState;
};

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
	if (fastLabel) {
		status += ` • ${fastLabel}`;
	}
	if (pausedLabel) {
		status += ` • ${pausedLabel}`;
	}
	return status;
}

/** Colorize status labels in orange (distinct from yellow warning/fast). */
export function formatOrangeLabel(theme: { getColorMode: () => string } | undefined, text: string): string {
	if (!theme) return text;
	const ansi = theme.getColorMode() === "truecolor" ? ORANGE_TRUECOLOR : ORANGE_256;
	return `${ansi}${text}${FG_RESET}`;
}

/**
 * Pi's footer for a model whose window is 0 (unknown): Pi knows no usage there (`getContextUsage` gives none) and prints
 * `0.0%/0`, as if the window were 0 tokens. It is shown as `?/unknown`: Pi's `?` for usage it does not know, and the
 * window unknown. The line keeps its width: the 3 more characters come out of the padding before the model status, or,
 * where there is none to spare, it reads `?/?`.
 */
const UNKNOWN_WINDOW_SHOWN = /(^|[^\d.])0\.0%\/0(?![\d.kM])/;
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

function installFooterPatch(controller: FastFooterController): void {
	const prototype = FooterComponent.prototype as PatchableFooterPrototype;
	let patchState = prototype[FAST_FOOTER_PATCH];
	if (!patchState) {
		const originalRender = prototype.render;
		patchState = {
			controllers: new Set(),
			originalRender,
			patchedRender(this: FooterComponent, width: number): string[] {
				const footer = this as unknown as FooterComponentLike;
				const session = footer.session;
				const model = session?.state.model;
				let activeController: FastFooterController | undefined;
				if (model) {
					for (const candidate of patchState?.controllers ?? []) {
						if (candidate.isProviderModel(model)) {
							activeController = candidate;
							break;
						}
					}
				}
				if (!model || !activeController) {
					return originalRender.call(this, width);
				}

				const originalId = model.id;
				const originalReasoning = model.reasoning;
				const originalContextWindow = model.contextWindow;
				const tier = activeController.getServiceTierFor(model);
				if (tier || activeController.isPaused() || activeController.isAnswerPriceUnknown(model)) {
					model.id = activeController.formatModelStatus(
						originalId,
						originalReasoning,
						session?.state.thinkingLevel ?? "off",
						tier,
					);
					model.reasoning = false;
				}
				model.contextWindow = activeController.getDisplayContextWindow(
					originalContextWindow,
					footer.autoCompactEnabled ?? false,
				);
				try {
					const lines = originalRender.call(this, width);
					return originalContextWindow === UNKNOWN_WINDOW ? showUnknownWindow(lines) : lines;
				} finally {
					model.id = originalId;
					model.reasoning = originalReasoning;
					model.contextWindow = originalContextWindow;
				}
			},
		};
		prototype[FAST_FOOTER_PATCH] = patchState;
		prototype.render = patchState.patchedRender;
	}
	patchState.controllers.add(controller);
}

function removeFooterPatch(controller: FastFooterController): void {
	const prototype = FooterComponent.prototype as PatchableFooterPrototype;
	const patchState = prototype[FAST_FOOTER_PATCH];
	if (!patchState) return;

	patchState.controllers.delete(controller);
	if (patchState.controllers.size > 0) return;
	if (prototype.render === patchState.patchedRender) {
		prototype.render = patchState.originalRender;
	}
	delete prototype[FAST_FOOTER_PATCH];
}

/** Adds the active speed label to pi's built-in model status without replacing the footer. */
export class FastFooterController {
	private activeContext: ExtensionContext | undefined;
	private patchInstalled = false;

	constructor(
		private readonly providerId: string,
		private readonly fastMode: FastModeController,
		private readonly resolveCompactionSettings: () => ProactiveCompactionSettings | undefined = () => undefined,
		private readonly pauseMode: PauseController = pauseController,
	) {}

	register(pi: ExtensionAPI): void {
		pi.on("session_start", (_event, ctx) => {
			if (ctx.mode !== "tui") return;
			this.activeContext = ctx;
			if (this.patchInstalled) return;
			installFooterPatch(this);
			this.patchInstalled = true;
		});
		pi.on("session_shutdown", () => {
			this.activeContext = undefined;
			if (!this.patchInstalled) return;
			removeFooterPatch(this);
			this.patchInstalled = false;
		});
	}

	formatModelStatus(
		modelName: string,
		supportsReasoning: boolean,
		thinkingLevel: string,
		tier?: FastServiceTier,
	): string {
		const theme = this.activeContext?.ui.theme;
		// A tier providers.dev publishes no price for, or a last answer whose entry is not in the data held: said, not
		// counted as 0 silently.
		const unpriced =
			(tier !== undefined && this.fastMode.isTierPriceUnknown(modelName, tier)) ||
			this.fastMode.isAnswerPriceUnknown(modelName);
		const label = tier
			? `${tier === "ultrafast" ? "Ultra Fast" : "fast"}${unpriced ? " · price unknown" : ""}`
			: unpriced
				? "price unknown"
				: undefined;
		const fastLabel = label ? (theme?.fg("warning", label) ?? label) : undefined;
		const pausedLabel = this.isPaused() ? formatOrangeLabel(theme, "paused") : undefined;
		return formatFastModelStatus(modelName, supportsReasoning, thinkingLevel, fastLabel, pausedLabel);
	}

	isProviderModel(model: MutableModel): boolean {
		return model.provider === this.providerId;
	}

	getServiceTierFor(model: MutableModel): FastServiceTier | undefined {
		return this.isProviderModel(model) ? this.fastMode.getServiceTierFor(model.id) : undefined;
	}

	isAnswerPriceUnknown(model: MutableModel): boolean {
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

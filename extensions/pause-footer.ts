/**
 * Pause indicator in the interactive footer (`paused · /continue` or `paused` in narrow terminals).
 * Subscribes natively to the instance's `PauseController` (no prototype monkey-patching or global symbol).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PauseController } from "./pause.ts";

export const PAUSE_STATUS_KEY = "provimux-pause";
/** From this terminal width on, the footer also says how to end the pause. */
export const PAUSE_WIDE_MIN_COLUMNS = 60;

/** The footer's text for a pause: `paused · /continue`, or `paused` in a narrow terminal. */
export function pauseStatusText(columns: number): string {
	return columns >= PAUSE_WIDE_MIN_COLUMNS ? "paused · /continue" : "paused";
}

const terminalColumns = (): number =>
	process.stdout.isTTY && process.stdout.columns > 0 ? process.stdout.columns : Number.POSITIVE_INFINITY;

/** Show the pause state in the interactive TUI footer, driven directly by `pauseMode.subscribe`. */
export function registerPauseFooter(
	pi: ExtensionAPI,
	pauseMode: PauseController,
	options: { columns?: () => number } = {},
): void {
	const columns = options.columns ?? terminalColumns;
	let active: ExtensionContext | undefined;
	let shown: string | undefined;
	let unfollow: (() => void) | undefined;

	const stop = (): void => {
		unfollow?.();
		unfollow = undefined;
		active = undefined;
		shown = undefined;
		process.stdout.off("resize", render);
	};

	function render(): void {
		const ctx = active;
		if (!ctx) return;
		try {
			const text = pauseMode.isEnabled() ? pauseStatusText(columns()) : undefined;
			if (text === shown) return;
			ctx.ui.setStatus(PAUSE_STATUS_KEY, text === undefined ? undefined : ctx.ui.theme.fg("warning", text));
			shown = text;
		} catch {
			try {
				ctx.ui.setStatus(PAUSE_STATUS_KEY, undefined);
			} catch {
				// Stale interface.
			}
			stop();
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		stop();
		active = ctx;
		render();
		if (active !== ctx) return;
		unfollow = pauseMode.subscribe(render);
		process.stdout.on("resize", render);
	});
	pi.on("session_shutdown", () => stop());
}

/** Per-instance pause state for request gating and elapsed-time accounting (zero module singletons). */
import { resolvePauseDefault } from "./config.ts";

export const PAUSE_POLL_INTERVAL_MS = 200;

export class PauseController {
	private enabled = false;
	private pauseStartedAtMs: number | undefined;
	private pausedDurationMs = 0;
	private readonly listeners = new Set<() => void>();

	constructor(enabled = false) {
		this.setEnabled(enabled);
	}

	/** Subscribe to `setEnabled` calls; listener faults are swallowed so display bugs never break request gating. */
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	setEnabled(enabled: boolean, now = Date.now()): void {
		if (enabled !== this.enabled) {
			if (enabled) {
				this.pauseStartedAtMs = now;
			} else if (this.pauseStartedAtMs !== undefined) {
				this.pausedDurationMs += Math.max(0, now - this.pauseStartedAtMs);
				this.pauseStartedAtMs = undefined;
			}
			this.enabled = enabled;
		}
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// Display faults never propagate out of the pause request guard.
			}
		}
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	getPausedDurationMs(now = Date.now()): number {
		if (this.pauseStartedAtMs === undefined) return this.pausedDurationMs;
		return this.pausedDurationMs + Math.max(0, now - this.pauseStartedAtMs);
	}

	getElapsedMs(startMs: number, pausedDurationAtStartMs: number, now = Date.now()): number {
		const pausedSinceStartMs = Math.max(0, this.getPausedDurationMs(now) - pausedDurationAtStartMs);
		return Math.max(0, now - startMs - pausedSinceStartMs);
	}
}

export function readPauseSetting(agentDir: string, fallback = false): boolean {
	try {
		return resolvePauseDefault(agentDir);
	} catch {
		return fallback;
	}
}

export async function waitForPauseToEnd(
	agentDir: string,
	controller: PauseController,
	signal?: AbortSignal,
): Promise<void> {
	while (!signal?.aborted) {
		const enabled = readPauseSetting(agentDir, controller.isEnabled());
		controller.setEnabled(enabled);
		if (!enabled) return;
		await new Promise<void>((resolve) => {
			if (signal?.aborted) return resolve();
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, PAUSE_POLL_INTERVAL_MS);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
}

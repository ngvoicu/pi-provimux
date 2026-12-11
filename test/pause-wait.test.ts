// waitForPauseToEnd: a paused request waits for the pause setting to clear, or for the caller to abort.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PauseController, waitForPauseToEnd } from "../extensions/pause.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("waitForPauseToEnd", () => {
	it("honors the caller's AbortSignal while paused", async () => {
		// waitForPauseToEnd stops immediately on abort while paused.
		const dir = makeTempDir("pipmx-pause-wait-");
		writeFileSync(join(dir, "provimux.json"), JSON.stringify({ pause: true }));
		const pause = new PauseController();
		pause.setEnabled(true);
		const ac = new AbortController();
		const t0 = Date.now();
		setTimeout(() => ac.abort(), 20);
		await waitForPauseToEnd(dir, pause, ac.signal);
		expect(Date.now() - t0).toBeLessThan(150);
	});
});

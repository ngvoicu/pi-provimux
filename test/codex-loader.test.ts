// The patched Codex module cache: where it lives, and how it is written and checked.
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	defaultCodexCacheDir,
	ensurePatchedModuleCache,
	ensureSecureCacheDir,
	writePatchedModuleCache,
} from "../extensions/codex-loader.ts";
import { canonicalDir } from "../extensions/readings/index.ts";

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

describe("the patched Codex module cache", () => {
	it("defaults under agentDir (or a per-UID tmpdir), rejects a symlinked directory, writes atomically with 0600, and replaces tampered files", () => {
		const agentDir = makeTempDir("pipmx-codex-agent-");
		expect(defaultCodexCacheDir(agentDir)).toBe(join(canonicalDir(agentDir), "tmp", "codex-cache"));
		const uid = typeof process.getuid === "function" ? String(process.getuid()) : "local";
		expect(defaultCodexCacheDir()).toBe(join(tmpdir(), `pi-provimux-${uid}`));

		const targetDir = makeTempDir("pipmx-codex-target-");
		const parent = makeTempDir("pipmx-codex-parent-");
		const linkDir = join(parent, "symlink-cache");
		symlinkSync(targetDir, linkDir);
		expect(() => ensureSecureCacheDir(linkDir)).toThrow(/insecure codex cache directory/i);

		const cacheDir = defaultCodexCacheDir(agentDir);
		mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
		chmodSync(cacheDir, 0o755);
		ensureSecureCacheDir(cacheDir);
		if (process.platform !== "win32") {
			expect(lstatSync(cacheDir).mode & 0o777).toBe(0o700);
		}

		const origPath = join(agentDir, "orig.js");
		writeFileSync(origPath, "export const x = 1;\n");
		const outPath = join(cacheDir, "patched.mjs");
		writePatchedModuleCache(outPath, "export const ok = 42;\n", origPath);
		expect(readdirSync(cacheDir)).toEqual(["patched.mjs"]);
		const st1 = lstatSync(outPath);
		if (process.platform !== "win32") expect(st1.mode & 0o777).toBe(0o600);

		// Matching SHA-256 keeps the existing file without rewriting.
		ensurePatchedModuleCache(outPath, "export const ok = 42;\n", origPath);
		expect(lstatSync(outPath).ino).toBe(st1.ino);

		// Truncated / tampered file is detected via SHA-256 and atomically replaced.
		writeFileSync(outPath, "export const ok = 'tampered';\n");
		ensurePatchedModuleCache(outPath, "export const ok = 42;\n", origPath);
		expect(readFileSync(outPath, "utf8")).toBe("export const ok = 42;\n");

		// Pre-planted symlink at outputPath is replaced atomically without modifying target.
		const victim = join(targetDir, "victim.mjs");
		writeFileSync(victim, "untouched");
		const linkOut = join(cacheDir, "linked.mjs");
		symlinkSync(victim, linkOut);
		ensurePatchedModuleCache(linkOut, "export const safe = true;\n", origPath);
		expect(lstatSync(linkOut).isSymbolicLink()).toBe(false);
		expect(readFileSync(linkOut, "utf8")).toBe("export const safe = true;\n");
		expect(readFileSync(victim, "utf8")).toBe("untouched");
	});
});

/**
 * pi-cache-keeper ships the same `readings/` files byte for byte; only `identity.ts` (the cache file name and its
 * temp-file prefix) is each package's own, and `fallback.ts` (the Provimux readings mirror) is this package's alone.
 * Both packages keep this list of SHA-256 sums next to their tests, so a change to a shared file here fails until the
 * list is updated, and the same list in the other package tells it to take the change. No sibling checkout is needed.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const READINGS_DIR = join(ROOT, "extensions", "readings");
const MANIFEST_PATH = join(ROOT, "test", "readings-shared.sha256");
const PACKAGE_OWN = new Set(["identity.ts", "fallback.ts"]);
const MANIFEST_LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+\.ts)$/;

const sha256Of = (file: string) =>
	createHash("sha256")
		.update(readFileSync(join(READINGS_DIR, file)))
		.digest("hex");

function sharedFiles(): string[] {
	return readdirSync(READINGS_DIR)
		.filter((file) => file.endsWith(".ts") && !PACKAGE_OWN.has(file))
		.sort();
}

function manifestLines(): string[] {
	const text = readFileSync(MANIFEST_PATH, "utf8");
	return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
}

describe("readings/ files shared with pi-cache-keeper", () => {
	it("lists each shared file once, sorted, as `<sha256>  <file>`", () => {
		const lines = manifestLines();
		for (const line of lines) expect(line).toMatch(MANIFEST_LINE);
		const files = lines.map((line) => MANIFEST_LINE.exec(line)?.[2]);
		expect(files).toEqual([...new Set(files)].sort());
	});

	it("names every readings/*.ts file but identity.ts and fallback.ts, and no other", () => {
		const listed = manifestLines().map((line) => MANIFEST_LINE.exec(line)?.[2]);
		expect(listed).toEqual(sharedFiles());
	});

	it("matches each shared file byte for byte", () => {
		const listed = manifestLines().map((line) => {
			const [, sum, file] = MANIFEST_LINE.exec(line) ?? [];
			return `${sum}  ${file}`;
		});
		expect(listed).toEqual(sharedFiles().map((file) => `${sha256Of(file)}  ${file}`));
	});
});

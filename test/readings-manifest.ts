/**
 * The check behind readings-shared-sync.test.ts: a `readings/` folder against the list of shared files and their
 * SHA-256 sums (`<sha256>  <file>` per line, sorted, as `shasum -a 256` prints them). Every problem is named, so a
 * missing, extra or changed file, or a stale or malformed list, fails with what to fix. Not a test file itself.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MANIFEST_LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+\.ts)$/;

/** The only files under `readings/` this package keeps of its own: never listed, never compared. */
export const PACKAGE_OWN: readonly string[] = ["fallback.ts", "identity.ts"];

export const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The list's file names and sums, and what is wrong with its text: a malformed, repeated, unsorted or own line. */
export function parseManifest(text: string, own: readonly string[] = PACKAGE_OWN) {
	const problems: string[] = [];
	const sums = new Map<string, string>();
	if (!text.endsWith("\n")) problems.push("the list does not end with a newline");
	const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
	let previous: string | undefined;
	for (const [index, line] of lines.entries()) {
		const match = MANIFEST_LINE.exec(line);
		if (!match) {
			problems.push(`line ${index + 1} is not \`<sha256>  <file>.ts\`: ${JSON.stringify(line)}`);
			continue;
		}
		const [, sum, file] = match as unknown as [string, string, string];
		if (own.includes(file)) problems.push(`line ${index + 1} lists ${file}, which is this package's own`);
		if (sums.has(file)) problems.push(`line ${index + 1} lists ${file} again`);
		else if (previous !== undefined && file < previous) problems.push(`line ${index + 1} (${file}) is out of order`);
		sums.set(file, sum);
		previous = file;
	}
	return { sums, problems };
}

/** Every way `dir` and the list disagree; empty when the folder holds exactly the listed files at the listed sums. */
export function manifestProblems(dir: string, text: string, own: readonly string[] = PACKAGE_OWN): string[] {
	const { sums, problems } = parseManifest(text, own);
	const files = readdirSync(dir)
		.filter((file) => file.endsWith(".ts"))
		.sort();
	for (const file of files) {
		if (!sums.has(file) && !own.includes(file))
			problems.push(`readings/${file} is not listed, and is not one of ours`);
	}
	for (const file of own) if (!files.includes(file)) problems.push(`readings/${file} (this package's own) is missing`);
	for (const [file, sum] of sums) {
		if (!files.includes(file)) problems.push(`readings/${file} is listed but missing`);
		else if (sha256Of(join(dir, file)) !== sum) {
			problems.push(
				`readings/${file} is not the listed file (changed here, or the list is stale): take the change in pi-cache-keeper and update the list in both packages`,
			);
		}
	}
	return problems;
}

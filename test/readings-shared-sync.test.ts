/**
 * pi-cache-keeper ships the same `readings/` files byte for byte; only `identity.ts` (the cache file name and its
 * temp-file prefix) is each package's own, and `fallback.ts` (the Provimux readings mirror) is this package's alone.
 * Both packages keep this list of SHA-256 sums next to their tests, so a change to a shared file here fails until the
 * list is updated, and the same list in the other package tells it to take the change. No sibling checkout is needed.
 * The check itself (readings-manifest.ts) is shown below to refuse a missing, extra or changed file and a stale list.
 */
import { appendFileSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MANIFEST_LINE, manifestProblems, PACKAGE_OWN, parseManifest } from "./readings-manifest.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const READINGS_DIR = join(ROOT, "extensions", "readings");
const MANIFEST_PATH = join(ROOT, "test", "readings-shared.sha256");
const manifestText = () => readFileSync(MANIFEST_PATH, "utf8");

describe("readings/ files shared with pi-cache-keeper", () => {
	it("lists each shared file once, sorted, as `<sha256>  <file>`, and never identity.ts or fallback.ts", () => {
		expect(PACKAGE_OWN).toEqual(["fallback.ts", "identity.ts"]);
		const { sums, problems } = parseManifest(manifestText());
		expect(problems).toEqual([]);
		expect(sums.size).toBeGreaterThan(0);
	});

	it("names every readings/*.ts file but identity.ts and fallback.ts, and matches each byte for byte", () => {
		expect(manifestProblems(READINGS_DIR, manifestText())).toEqual([]);
		const shared = readdirSync(READINGS_DIR).filter((file) => file.endsWith(".ts") && !PACKAGE_OWN.includes(file));
		expect([...parseManifest(manifestText()).sums.keys()]).toEqual(shared.sort());
	});
});

describe("the check refuses every break", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	/** A copy of this package's readings/ folder, which the list matches. */
	function copy(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-provimux-readings-"));
		dirs.push(dir);
		for (const file of readdirSync(READINGS_DIR)) copyFileSync(join(READINGS_DIR, file), join(dir, file));
		expect(manifestProblems(dir, manifestText())).toEqual([]);
		return dir;
	}

	it("a listed file missing", () => {
		const dir = copy();
		rmSync(join(dir, "profile-evidence.ts"));
		expect(manifestProblems(dir, manifestText())).toEqual(["readings/profile-evidence.ts is listed but missing"]);
	});

	it("an own file missing", () => {
		const dir = copy();
		rmSync(join(dir, "fallback.ts"));
		expect(manifestProblems(dir, manifestText())).toEqual(["readings/fallback.ts (this package's own) is missing"]);
	});

	it("an extra file nobody listed", () => {
		const dir = copy();
		writeFileSync(join(dir, "new-helper.ts"), "export {};\n");
		expect(manifestProblems(dir, manifestText())).toEqual([
			"readings/new-helper.ts is not listed, and is not one of ours",
		]);
	});

	it("a shared file one byte off, or a list whose sum is stale", () => {
		const dir = copy();
		const file = join(dir, "evaluate.ts");
		const bytes = readFileSync(file);
		bytes[bytes.length - 2] ^= 0x01;
		writeFileSync(file, bytes);
		const changed = manifestProblems(dir, manifestText());
		expect(changed).toHaveLength(1);
		expect(changed[0]).toMatch(
			/^readings\/evaluate\.ts is not the listed file \(changed here, or the list is stale\)/,
		);

		const fresh = copy();
		appendFileSync(join(fresh, "types.ts"), "// next\n");
		const stale = manifestText().replace(/^[0-9a-f]{64} {2}cache\.ts$/m, `${"0".repeat(64)}  cache.ts`);
		expect(manifestProblems(fresh, stale).map((problem) => problem.split(" ")[0])).toEqual([
			"readings/cache.ts",
			"readings/types.ts",
		]);
	});

	it("a malformed list", () => {
		const sum = "a".repeat(64);
		const cases: Array<[string, RegExp]> = [
			[`${sum}  b.ts\n${sum}  a.ts\n`, /line 2 \(a\.ts\) is out of order/],
			[`${sum}  a.ts\n${sum}  a.ts\n`, /line 2 lists a\.ts again/],
			[`${sum}  identity.ts\n`, /lists identity\.ts, which is this package's own/],
			[`${sum}  fallback.ts\n`, /lists fallback\.ts, which is this package's own/],
			[`${sum} a.ts\n`, /line 1 is not/],
			[`${sum}  a.ts`, /does not end with a newline/],
		];
		for (const [text, pattern] of cases) {
			expect(parseManifest(text).problems.join("\n")).toMatch(pattern);
		}
		expect(MANIFEST_LINE.test(`${sum}  a.ts`)).toBe(true);
	});
});

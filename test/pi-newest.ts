/**
 * The test suite on the newest released Pi, the other end of the peer range from the lockfile's (1.6.0, the floor).
 *
 *   node test/pi-newest.ts                          npm's latest @earendil-works/pi-coding-agent and pi-ai
 *   PI_NEWEST=1.6.1 node test/pi-newest.ts          another released Pi
 *   node test/pi-newest.ts test/effort-wire.test.ts  only these test files (vitest's own arguments)
 *
 * A copy of this tree (without node_modules and .git) in a temporary folder, the lockfile's dependencies with that
 * Pi in place of the lockfile's, install scripts off, then vitest there, with the temporary folder of the tests
 * (TMPDIR) inside that folder. The folder is removed at the end, whatever the result, so nothing is left behind; the
 * tree itself and its node_modules are not touched. Part of `npm run check`; needs the npm registry.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, quiet = false) =>
	execFileSync(command, args, {
		cwd,
		env,
		stdio: quiet ? ["ignore", "pipe", "inherit"] : "inherit",
		encoding: "utf8",
	});

const version =
	process.env.PI_NEWEST ||
	run(npm, ["view", "@earendil-works/pi-coding-agent@latest", "version"], root, process.env, true).trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a released Pi version: ${version}`);
const packages = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"];

const folder = mkdtempSync(join(tmpdir(), "pi-provimux-newest-pi-"));
let failed = false;
try {
	const tree = join(folder, "tree");
	const temporary = join(folder, "tmp");
	mkdirSync(temporary);
	// Everything the install and the tests write to a temporary folder goes inside this one, and goes with it.
	const env = { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary };
	const skipped = new Set(["node_modules", ".git", "coverage", "test-output"]);
	cpSync(root, tree, { recursive: true, filter: (source) => !skipped.has(basename(source)) });
	run(
		npm,
		[
			"install",
			"--no-save",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--loglevel=error",
			...packages.map((name) => `${name}@${version}`),
		],
		tree,
		env,
	);
	for (const name of packages) {
		const installed = JSON.parse(readFileSync(join(tree, "node_modules", name, "package.json"), "utf8")).version;
		if (installed !== version) throw new Error(`${name} is ${installed}, not ${version}`);
	}
	console.log(`The test suite on Pi ${version} (${packages.join(", ")})`);
	try {
		run(join(tree, "node_modules", ".bin", "vitest"), ["run", ...process.argv.slice(2)], tree, env);
	} catch {
		failed = true;
	}
} finally {
	rmSync(folder, { recursive: true, force: true });
}
if (failed) process.exit(1);

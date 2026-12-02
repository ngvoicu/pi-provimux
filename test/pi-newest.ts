/**
 * The test suite on the newest released Pi, the other end of the peer range from the lockfile's (1.6.0, the floor).
 *
 *   node test/pi-newest.ts            npm's latest @earendil-works/pi-coding-agent and pi-ai
 *   PI_NEWEST=1.7.0 node test/pi-newest.ts
 *
 * A copy of this tree (without node_modules and .git) in a temporary folder, the lockfile's dependencies with that
 * Pi in place of the lockfile's, install scripts off, then vitest there. The tree itself and its node_modules are not
 * touched. Part of `npm run check`; needs the npm registry.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command: string, args: string[], cwd: string, quiet = false) =>
	execFileSync(command, args, { cwd, stdio: quiet ? ["ignore", "pipe", "inherit"] : "inherit", encoding: "utf8" });

const version =
	process.env.PI_NEWEST || run(npm, ["view", "@earendil-works/pi-coding-agent@latest", "version"], root, true).trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a released Pi version: ${version}`);
const packages = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"];

const folder = mkdtempSync(join(tmpdir(), "pi-provimux-newest-pi-"));
try {
	const tree = join(folder, "tree");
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
	);
	for (const name of packages) {
		const installed = JSON.parse(readFileSync(join(tree, "node_modules", name, "package.json"), "utf8")).version;
		if (installed !== version) throw new Error(`${name} is ${installed}, not ${version}`);
	}
	console.log(`The test suite on Pi ${version} (${packages.join(", ")})`);
	run(join(tree, "node_modules", ".bin", "vitest"), ["run"], tree);
} finally {
	rmSync(folder, { recursive: true, force: true });
}

/**
 * Find the physical `openai-codex-responses.js` of `@earendil-works/pi-ai` that Pi runs: through the running
 * host's entry point, Pi's package folder, well-known `pi` launchers, module resolution, and install paths.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

const CODEX_DIST_SUBPATH = join("dist", "api", "openai-codex-responses.js");
const CODEX_MODULE_RELATIVE = join("node_modules", "@earendil-works", "pi-ai", CODEX_DIST_SUBPATH);
const NESTED_CODEX_MODULE_RELATIVE = join("node_modules", "@earendil-works", "pi-coding-agent", CODEX_MODULE_RELATIVE);

/** An entry file smaller than this is read as a launcher script and searched for the paths it names. */
const LAUNCHER_SCRIPT_MAX_BYTES = 8192;
/** A quoted absolute (`/…`, `C:\…`) or relative (`./…`, `../…`) path in a launcher script. */
const SCRIPT_PATH_LITERAL = /["'`]((\/|[A-Za-z]:[\\/]|\.{1,2}[\\/])[^"'`\r\n]+)["'`]/g;
/** `join(<home>, …)` in a launcher script, `<home>` being `homedir()`, `process.env.HOME` or `.USERPROFILE`. */
const SCRIPT_HOME_JOIN = /join\s*\(\s*(homedir\(\)|process\.env\.HOME\b|process\.env\.USERPROFILE\b)\s*,([^)]*)\)/g;
/** One quoted path segment among the arguments of a `join(…)`. */
const QUOTED_SEGMENT = /["'`]([^"'`\r\n]+)["'`]/g;
/** `~/…`, `$HOME/…` or `${HOME}/…` in a launcher script. */
const SCRIPT_SHELL_HOME_PATH = /["'`]?(?:~|\$HOME|\$\{HOME\})([\\/][^"'`\s\r\n]+)["'`]?/g;

const candidatePair = (base: string): [string, string] => [
	join(base, CODEX_MODULE_RELATIVE),
	join(base, NESTED_CODEX_MODULE_RELATIVE),
];

/** Well-known filesystem locations for `openai-codex-responses.js` on bundled hosts, in probe order. */
export function wellKnownCodexModuleCandidates(homeDirectory: string): string[] {
	return [
		...candidatePair(join(homeDirectory, ".pi", "agent", "npm")),
		...candidatePair(join(homeDirectory, ".bun", "install", "global")),
		join(homeDirectory, ".npm-global", CODEX_MODULE_RELATIVE),
		...candidatePair(join(homeDirectory, ".npm-global", "lib")),
		...candidatePair(join(homeDirectory, "Library", "pnpm", "global", "5")),
		...candidatePair(join(homeDirectory, ".local", "share", "pnpm", "global", "5")),
		...candidatePair(join("/usr", "local", "lib")),
		...candidatePair(join("/opt", "homebrew", "lib")),
	];
}

/** `pi` launchers in their usual install locations, in probe order. */
function wellKnownPiLaunchers(homeDirectory: string): string[] {
	return [
		join(homeDirectory, ".pi", "agent", "bin", "pi"),
		join(homeDirectory, ".bun", "bin", "pi"),
		join(homeDirectory, ".local", "bin", "pi"),
		join(homeDirectory, ".npm-global", "bin", "pi"),
		"/usr/local/bin/pi",
		"/opt/homebrew/bin/pi",
	];
}

/** `<installDir>/releases/<current-version>` of a managed Pi install, or `undefined` when no version is current. */
function currentReleaseDir(installDir: string): string | undefined {
	const currentVersionPath = join(installDir, "current-version");
	if (!existsSync(currentVersionPath)) return undefined;
	const currentVersion = readFileSync(currentVersionPath, "utf8").trim();
	if (!currentVersion) return undefined;
	return join(installDir, "releases", currentVersion);
}

/** The Codex module Node resolves from `realPath`: in `pi-ai`, or in the `pi-ai` that `pi-coding-agent` nests. */
function codexModuleResolvableFrom(realPath: string): string | undefined {
	const require = createRequire(pathToFileURL(realPath));
	for (const nodeModulesDir of require.resolve.paths("@earendil-works/pi-ai") ?? []) {
		const direct = join(nodeModulesDir, "@earendil-works", "pi-ai", CODEX_DIST_SUBPATH);
		if (existsSync(direct)) return direct;
		const nested = join(nodeModulesDir, "@earendil-works", "pi-coding-agent", CODEX_MODULE_RELATIVE);
		if (existsSync(nested)) return nested;
	}
	return undefined;
}

/** The home folders that `join(<homeExpression>, …)` in a launcher script may mean. */
function homesFor(homeExpression: string, defaultHome: string): string[] {
	if (homeExpression === "process.env.USERPROFILE") return [process.env.USERPROFILE || defaultHome];
	if (homeExpression === "process.env.HOME") return [process.env.HOME || defaultHome];
	return Array.from(new Set([homedir(), defaultHome].filter(Boolean)));
}

/** Queue each path the launcher script `content` names: path literals, then home joins, then shell home paths. */
function queuePathsNamedIn(content: string, realPath: string, queue: string[]): void {
	for (const match of content.matchAll(SCRIPT_PATH_LITERAL)) {
		const literal = match[1]?.trim();
		if (literal) queue.push(resolve(dirname(realPath), literal));
	}
	const defaultHome = process.env.HOME || process.env.USERPROFILE || homedir();
	for (const homeJoin of content.matchAll(SCRIPT_HOME_JOIN)) {
		const homes = homesFor(homeJoin[1] ?? "", defaultHome);
		const segments = [...(homeJoin[2] ?? "").matchAll(QUOTED_SEGMENT)]
			.map((segment) => segment[1]?.trim())
			.filter((segment): segment is string => Boolean(segment));
		if (segments.length === 0) continue;
		for (const home of homes) queue.push(join(home, ...segments));
	}
	for (const match of content.matchAll(SCRIPT_SHELL_HOME_PATH)) {
		const pathUnderHome = match[1]?.trim();
		if (pathUnderHome) queue.push(join(defaultHome, pathUnderHome.replace(/^[\\/]+/, "")));
	}
}

/**
 * Follow the file at `entryPath` (a `pi` launcher, a script, or a `package.json`) through symlinks, managed
 * installs, and the paths a launcher script names, to the `openai-codex-responses.js` it runs.
 */
export function resolveCodexModuleFromNodeEntry(entryPath: string): string | undefined {
	const visited = new Set<string>();
	const queue = [entryPath];
	while (queue.length > 0) {
		const current = queue.shift();
		if (!current || visited.has(current)) continue;
		visited.add(current);
		try {
			if (!existsSync(current)) continue;
			const realPath = realpathSync(current);
			const codexModule = codexModuleResolvableFrom(realPath);
			if (codexModule) return codexModule;
			const releaseDir = currentReleaseDir(join(dirname(dirname(realPath)), "install"));
			if (releaseDir) queue.push(join(releaseDir, "package.json"));
			if (statSync(realPath).size < LAUNCHER_SCRIPT_MAX_BYTES) {
				queuePathsNamedIn(readFileSync(realPath, "utf8"), realPath, queue);
			}
		} catch {
			// Ignore invalid or unavailable runtime entrypoints.
		}
	}
	return undefined;
}

function resolveManagedInstallCandidates(homeDirectory: string): string[] {
	try {
		const releaseDir = currentReleaseDir(join(homeDirectory, ".pi", "agent", "install"));
		return releaseDir ? candidatePair(releaseDir) : [];
	} catch {
		return [];
	}
}

/** The Codex module that the entry at `entryPath` runs, when that module exists on disk. */
function existingCodexModuleOf(entryPath: string): string | undefined {
	const codexModule = resolveCodexModuleFromNodeEntry(entryPath);
	return codexModule && existsSync(codexModule) ? codexModule : undefined;
}

const locatedAt = (path: string): { path: string; dir: string } => ({ path, dir: dirname(path) });

export interface ResolveOriginalCodexModulePathOptions {
	resolveSpecifier?: (specifier: string) => string;
	nodeEntry?: string | undefined;
	homeDirectory?: string | undefined;
}

/** Locate the physical `openai-codex-responses.js` used as the patch source. */
export function resolveOriginalCodexModulePath(options: ResolveOriginalCodexModulePathOptions = {}): {
	path: string;
	dir: string;
} {
	const nodeEntryGiven = "nodeEntry" in options;
	const resolverGiven = "resolveSpecifier" in options;
	const resolveSpecifier = options.resolveSpecifier ?? ((specifier: string) => import.meta.resolve(specifier));
	const nodeEntry = nodeEntryGiven ? options.nodeEntry : process.argv[1];
	const homeDirectory =
		"homeDirectory" in options ? options.homeDirectory : process.env.HOME || process.env.USERPROFILE;
	const candidates: string[] = [];

	if (nodeEntry) {
		const hostModule = existingCodexModuleOf(nodeEntry);
		if (hostModule) return locatedAt(hostModule);
	}
	if (!nodeEntryGiven && !resolverGiven) {
		try {
			const packageDir = getPackageDir();
			if (packageDir) {
				const hostModule = existingCodexModuleOf(join(packageDir, "package.json"));
				if (hostModule) return locatedAt(hostModule);
			}
		} catch {}
	}
	if (!nodeEntryGiven && homeDirectory) {
		for (const launcher of wellKnownPiLaunchers(homeDirectory)) {
			if (launcher === nodeEntry || !existsSync(launcher)) continue;
			const hostModule = existingCodexModuleOf(launcher);
			if (hostModule) return locatedAt(hostModule);
		}
	}
	try {
		candidates.push(fileURLToPath(resolveSpecifier("@earendil-works/pi-ai/api/openai-codex-responses")));
	} catch {}
	try {
		const piAiMain = fileURLToPath(resolveSpecifier("@earendil-works/pi-ai"));
		const besidePiAiMain = join(dirname(piAiMain), "api", "openai-codex-responses.js");
		candidates.push(besidePiAiMain);
		if (!existsSync(besidePiAiMain)) {
			const hostModule = resolveCodexModuleFromNodeEntry(piAiMain);
			if (hostModule) candidates.push(hostModule);
		}
	} catch {}
	if (!candidates.some((candidate) => candidate && existsSync(candidate))) {
		try {
			const codingAgentMain = fileURLToPath(resolveSpecifier("@earendil-works/pi-coding-agent"));
			const hostModule = resolveCodexModuleFromNodeEntry(codingAgentMain);
			if (hostModule) candidates.push(hostModule);
		} catch {}
	}
	if (homeDirectory) {
		candidates.push(...resolveManagedInstallCandidates(homeDirectory));
		candidates.push(...wellKnownCodexModuleCandidates(homeDirectory));
	}
	for (const path of candidates) {
		if (path && existsSync(path)) return locatedAt(path);
	}
	throw new Error(`Cannot resolve openai-codex-responses.js (tried: ${candidates.join(", ") || "none"})`);
}

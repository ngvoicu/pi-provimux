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

export function resolveCodexModuleFromNodeEntry(entryPath: string): string | undefined {
	const visited = new Set<string>();
	const queue = [entryPath];
	while (queue.length > 0) {
		const current = queue.shift();
		if (!current || visited.has(current)) continue;
		visited.add(current);
		try {
			if (!existsSync(current)) continue;
			const real = realpathSync(current);
			const require = createRequire(pathToFileURL(real));
			for (const nodeModulesDir of require.resolve.paths("@earendil-works/pi-ai") ?? []) {
				const direct = join(nodeModulesDir, "@earendil-works", "pi-ai", CODEX_DIST_SUBPATH);
				if (existsSync(direct)) return direct;
				const nested = join(nodeModulesDir, "@earendil-works", "pi-coding-agent", CODEX_MODULE_RELATIVE);
				if (existsSync(nested)) return nested;
			}
			const managedInstallDir = join(dirname(dirname(real)), "install");
			const managedCurrentVersionPath = join(managedInstallDir, "current-version");
			if (existsSync(managedCurrentVersionPath)) {
				const currentVersion = readFileSync(managedCurrentVersionPath, "utf8").trim();
				if (currentVersion) queue.push(join(managedInstallDir, "releases", currentVersion, "package.json"));
			}
			if (statSync(real).size < 8192) {
				const content = readFileSync(real, "utf8");
				for (const match of content.matchAll(/["'`]((\/|[A-Za-z]:[\\/]|\.{1,2}[\\/])[^"'`\r\n]+)["'`]/g)) {
					const ref = match[1]?.trim();
					if (ref) queue.push(resolve(dirname(real), ref));
				}
				const defaultHome = process.env.HOME || process.env.USERPROFILE || homedir();
				for (const homeJoinMatch of content.matchAll(
					/join\s*\(\s*(homedir\(\)|process\.env\.HOME\b|process\.env\.USERPROFILE\b)\s*,([^)]*)\)/g,
				)) {
					const baseExpr = homeJoinMatch[1] ?? "";
					const baseHomes =
						baseExpr === "process.env.USERPROFILE"
							? [process.env.USERPROFILE || defaultHome]
							: baseExpr === "process.env.HOME"
								? [process.env.HOME || defaultHome]
								: Array.from(new Set([homedir(), defaultHome].filter(Boolean)));
					const segments = [...(homeJoinMatch[2] ?? "").matchAll(/["'`]([^"'`\r\n]+)["'`]/g)]
						.map((m) => m[1]?.trim())
						.filter((s): s is string => Boolean(s));
					if (segments.length > 0) {
						for (const baseHome of baseHomes) queue.push(join(baseHome, ...segments));
					}
				}
				for (const shellHomeMatch of content.matchAll(/["'`]?(?:~|\$HOME|\$\{HOME\})([\\/][^"'`\s\r\n]+)["'`]?/g)) {
					const rel = shellHomeMatch[1]?.trim();
					if (rel) queue.push(join(defaultHome, rel.replace(/^[\\/]+/, "")));
				}
			}
		} catch {
			// Ignore invalid or unavailable runtime entrypoints.
		}
	}
	return undefined;
}

function resolveManagedInstallCandidates(homeDirectory: string): string[] {
	const installDir = join(homeDirectory, ".pi", "agent", "install");
	try {
		const currentVersionPath = join(installDir, "current-version");
		if (!existsSync(currentVersionPath)) return [];
		const currentVersion = readFileSync(currentVersionPath, "utf8").trim();
		if (!currentVersion) return [];
		return candidatePair(join(installDir, "releases", currentVersion));
	} catch {
		return [];
	}
}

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
	const resolveSpecifier = options.resolveSpecifier ?? ((specifier: string) => import.meta.resolve(specifier));
	const nodeEntry = "nodeEntry" in options ? options.nodeEntry : process.argv[1];
	const homeDirectory =
		"homeDirectory" in options ? options.homeDirectory : process.env.HOME || process.env.USERPROFILE;
	const candidates: string[] = [];

	if (nodeEntry) {
		const bundledHostModule = resolveCodexModuleFromNodeEntry(nodeEntry);
		if (bundledHostModule && existsSync(bundledHostModule)) {
			return { path: bundledHostModule, dir: dirname(bundledHostModule) };
		}
	}
	if (!("nodeEntry" in options) && !("resolveSpecifier" in options)) {
		try {
			const packageDir = getPackageDir();
			if (packageDir) {
				const bundledHostModule = resolveCodexModuleFromNodeEntry(join(packageDir, "package.json"));
				if (bundledHostModule && existsSync(bundledHostModule)) {
					return { path: bundledHostModule, dir: dirname(bundledHostModule) };
				}
			}
		} catch {}
	}
	if (!("nodeEntry" in options) && homeDirectory) {
		const wellKnownEntries = [
			join(homeDirectory, ".pi", "agent", "bin", "pi"),
			join(homeDirectory, ".bun", "bin", "pi"),
			join(homeDirectory, ".local", "bin", "pi"),
			join(homeDirectory, ".npm-global", "bin", "pi"),
			"/usr/local/bin/pi",
			"/opt/homebrew/bin/pi",
		];
		for (const entry of wellKnownEntries) {
			if (entry !== nodeEntry && existsSync(entry)) {
				const bundledHostModule = resolveCodexModuleFromNodeEntry(entry);
				if (bundledHostModule && existsSync(bundledHostModule)) {
					return { path: bundledHostModule, dir: dirname(bundledHostModule) };
				}
			}
		}
	}
	try {
		candidates.push(fileURLToPath(resolveSpecifier("@earendil-works/pi-ai/api/openai-codex-responses")));
	} catch {}
	try {
		const main = fileURLToPath(resolveSpecifier("@earendil-works/pi-ai"));
		const directCandidate = join(dirname(main), "api", "openai-codex-responses.js");
		candidates.push(directCandidate);
		if (!existsSync(directCandidate)) {
			const hostModule = resolveCodexModuleFromNodeEntry(main);
			if (hostModule) candidates.push(hostModule);
		}
	} catch {}
	if (!candidates.some((c) => c && existsSync(c))) {
		try {
			const hostModule = resolveCodexModuleFromNodeEntry(
				fileURLToPath(resolveSpecifier("@earendil-works/pi-coding-agent")),
			);
			if (hostModule) candidates.push(hostModule);
		} catch {}
	}
	if (homeDirectory) {
		candidates.push(...resolveManagedInstallCandidates(homeDirectory));
		candidates.push(...wellKnownCodexModuleCandidates(homeDirectory));
	}
	for (const path of candidates) {
		if (path && existsSync(path)) return { path, dir: dirname(path) };
	}
	throw new Error(`Cannot resolve openai-codex-responses.js (tried: ${candidates.join(", ") || "none"})`);
}

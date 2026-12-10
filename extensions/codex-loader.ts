/**
 * Import rewriting, cache path hashing, the secure module cache, and the base WebSocket transport patch
 * for `@earendil-works/pi-ai`'s `openai-codex-responses.js` module.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalDir } from "./readings/cache.ts";

export {
	type ResolveOriginalCodexModulePathOptions,
	resolveCodexModuleFromNodeEntry,
	resolveOriginalCodexModulePath,
	wellKnownCodexModuleCandidates,
} from "./codex-module-path.ts";

const IMPORT_FROM_SPECIFIER = /from\s+(["'])([^"']+)\1/g;

export const SERVICE_TIER_PRICING_PATCH = `function applyServiceTierPricing(usage, serviceTier, model) {
    // pi-provimux: the model's cost is providers.dev's price for the tier sent; nothing is multiplied.
    void usage;
    void serviceTier;
    void model;
}`;

export const EXTRACT_ACCOUNT_ID_PATCH = `function extractAccountId(token) {
    // CLIProxyAPI accepts plain API keys as well as ChatGPT JWTs.
    // Never throw: missing account id simply means no chatgpt-account-id header.
    try {
        const parts = token.split(".");
        if (parts.length !== 3)
            return "";
        const payload = JSON.parse(atob(parts[1]));
        const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
        return typeof accountId === "string" && accountId.trim() ? accountId : "";
    }
    catch {
        return "";
    }
}`;

function stripSourceMappingUrl(source: string): string {
	return source.replace(/^\/\/# sourceMappingURL=.*$/gm, "");
}

/** Rewrite relative and bare imports to absolute file URLs resolved from `originalPath`. */
export function rewritePatchedModuleImports(source: string, originalPath: string): string {
	const requireFromOriginal = createRequire(pathToFileURL(originalPath));
	const originalDir = dirname(originalPath);
	return stripSourceMappingUrl(
		source.replace(IMPORT_FROM_SPECIFIER, (full, _quote: string, specifier: string) => {
			if (specifier.startsWith("node:") || isBuiltin(specifier)) return full;
			if (specifier.startsWith(".")) {
				return `from ${JSON.stringify(pathToFileURL(join(originalDir, specifier)).href)}`;
			}
			const resolved = requireFromOriginal.resolve(specifier);
			return `from ${JSON.stringify(pathToFileURL(resolved).href)}`;
		}),
	);
}

/** Default private cache directory for patched Codex modules (under `agentDir/tmp/codex-cache` when known). */
export function defaultCodexCacheDir(agentDir?: string): string {
	if (agentDir?.trim()) return join(canonicalDir(agentDir), "tmp", "codex-cache");
	const uid = typeof process.getuid === "function" ? String(process.getuid()) : "local";
	return join(tmpdir(), `pi-provimux-${uid}`);
}

/** Create and verify a non-symlink, owner-only (`0o700`) cache directory. */
export function ensureSecureCacheDir(dir: string): void {
	let existing: ReturnType<typeof lstatSync> | undefined;
	try {
		existing = lstatSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isDirectory()) {
			throw new Error(`Refusing insecure codex cache directory: ${dir}`);
		}
	} else {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	const st = lstatSync(dir);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`Refusing insecure codex cache directory: ${dir}`);
	}
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		throw new Error(`Refusing codex cache directory owned by uid ${st.uid}: ${dir}`);
	}
	if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
		chmodSync(dir, 0o700);
	}
}

function writePatchedContentAtomic(outputPath: string, content: string): void {
	ensureSecureCacheDir(dirname(outputPath));
	const tmpPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
	const flags =
		constants.O_WRONLY |
		constants.O_CREAT |
		constants.O_EXCL |
		(typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
	let fd: number | undefined;
	try {
		fd = openSync(tmpPath, flags, 0o600);
		writeFileSync(fd, content, "utf8");
		closeSync(fd);
		fd = undefined;
		if (process.platform !== "win32") chmodSync(tmpPath, 0o600);
		renameSync(tmpPath, outputPath);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		try {
			unlinkSync(tmpPath);
		} catch {}
		throw error;
	}
}

/** Atomically write a patched `.mjs` module cache file (`0o600`) with rewritten absolute file URL imports. */
export function writePatchedModuleCache(outputPath: string, source: string, originalPath: string): void {
	writePatchedContentAtomic(outputPath, rewritePatchedModuleImports(source, originalPath));
}

/** Verify existing cached `.mjs` ownership and SHA-256, atomically writing or replacing it when absent or mismatched. */
export function ensurePatchedModuleCache(outputPath: string, source: string, originalPath: string): void {
	const content = rewritePatchedModuleImports(source, originalPath);
	ensureSecureCacheDir(dirname(outputPath));
	const expectedHash = createHash("sha256").update(content, "utf8").digest("hex");
	const readFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
	let fd: number | undefined;
	try {
		fd = openSync(outputPath, readFlags);
		const st = fstatSync(fd);
		const owned = typeof process.getuid !== "function" || st.uid === process.getuid();
		if (st.isFile() && owned) {
			const actualHash = createHash("sha256").update(readFileSync(fd)).digest("hex");
			closeSync(fd);
			fd = undefined;
			if (actualHash === expectedHash) {
				if (process.platform !== "win32" && (st.mode & 0o077) !== 0) chmodSync(outputPath, 0o600);
				return;
			}
		}
	} catch {
		// Missing, symlink, or unreadable: fall through to atomic write/replace.
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
	writePatchedContentAtomic(outputPath, content);
}

export function patchWebSocketTransport(source: string): string {
	const sessionIdExpression = String.raw`(?:options\?\.sessionId|cacheSessionId)`;
	const retryVariables = /let retriedWebSocketConnectionLimit\s*=\s*false;/;
	const connectionLimitRetry =
		/if \(!aborted && connectionLimitBeforeStart && !retriedWebSocketConnectionLimit\) \{\s*retriedWebSocketConnectionLimit = true;\s*continue;\s*\}/;
	const websocketFailureHandling = new RegExp(
		String.raw`if \(aborted \|\| \(isCodexNonTransportError\(error\) && !connectionLimitBeforeStart\)\) \{[\s\S]*?recordWebSocketFailure\((${sessionIdExpression}), error\);[\s\S]*?recordWebSocketSseFallback\(\1\);\s*break;`,
	);
	const idleTtlDefinition = "const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;";
	const transportDefinition = 'const transport = options?.transport || "auto";';

	if (!source.includes(idleTtlDefinition)) {
		throw new Error("openai-codex-responses source no longer defines SESSION_WEBSOCKET_CACHE_TTL_MS");
	}
	if (!source.includes(transportDefinition)) {
		throw new Error("openai-codex-responses source no longer defines transport");
	}
	for (const pattern of [retryVariables, connectionLimitRetry, websocketFailureHandling]) {
		if (!pattern.test(source)) {
			throw new Error("openai-codex-responses source no longer supports the WebSocket transport patch");
		}
	}

	return source
		.replace(
			transportDefinition,
			'const transport = (process.env.PROVIMUX_TRANSPORT || options?.transport || "auto");\n            options = options ? { ...options, transport } : { transport };',
		)
		.replace(
			retryVariables,
			`let websocketRetries = 0;
                const maxWebSocketRetries = Number.isFinite(options?.maxRetries)
                    ? Math.min(Math.max(0, Math.floor(options.maxRetries)), 5)
                    : 3;`,
		)
		.replace(connectionLimitRetry, "")
		.replace(
			websocketFailureHandling,
			(
				_match,
				activeSessionId: string,
			) => `if (aborted || (isCodexNonTransportError(error) && !connectionLimitBeforeStart)) {
                            throw error;
                        }
                        if (!websocketStarted && websocketRetries < maxWebSocketRetries) {
                            websocketRetries++;
                            continue;
                        }
                        appendAssistantMessageDiagnostic(output, createAssistantMessageDiagnostic("provider_transport_failure", error, {
                            configuredTransport: transport,
                            fallbackTransport: websocketStarted ? undefined : "sse",
                            eventsEmitted: websocketStarted,
                            phase: websocketStarted ? "after_message_stream_start" : "before_message_stream_start",
                            requestBytes: new TextEncoder().encode(bodyJson).byteLength,
                        }));
                        recordWebSocketFailure(${activeSessionId}, error);
                        if (websocketStarted) {
                            throw error;
                        }
                        recordWebSocketSseFallback(${activeSessionId});
                        break;`,
		)
		.replace(
			idleTtlDefinition,
			'const SESSION_WEBSOCKET_CACHE_TTL_MS = (() => { const raw = Number.parseInt(process.env.PROVIMUX_WS_IDLE_TTL_MS || "", 10); return Number.isFinite(raw) && raw > 0 && raw <= 2147483647 ? raw : 30 * 60 * 1000; })();',
		);
}

export function computePatchedModuleCachePath(
	originalPath: string,
	patchedSource: string,
	cacheDir: string = defaultCodexCacheDir(),
): string {
	const hash = createHash("sha1")
		.update("resolved-imports-v3\n")
		.update(originalPath)
		.update("\n")
		.update(patchedSource)
		.digest("hex")
		.slice(0, 16);
	return join(cacheDir, `openai-codex-responses-cpa-${hash}.mjs`);
}

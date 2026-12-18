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
/** `O_NOFOLLOW` where the platform has it, so opening a symlink fails instead of following it. */
const NO_FOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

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

const sha256Hex = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

/** Close `descriptor`, ignoring a failure: the caller already has an error or a result to report. */
function closeQuietly(descriptor: number): void {
	try {
		closeSync(descriptor);
	} catch {}
}

/** Rewrite relative and bare imports to absolute file URLs resolved from `originalPath`. */
export function rewritePatchedModuleImports(source: string, originalPath: string): string {
	const requireFromOriginal = createRequire(pathToFileURL(originalPath));
	const originalDir = dirname(originalPath);
	return stripSourceMappingUrl(
		source.replace(IMPORT_FROM_SPECIFIER, (statement, _quote: string, specifier: string) => {
			if (specifier.startsWith("node:") || isBuiltin(specifier)) return statement;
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
	const userId = typeof process.getuid === "function" ? String(process.getuid()) : "local";
	return join(tmpdir(), `pi-provimux-${userId}`);
}

/** Create and verify a non-symlink, owner-only (`0o700`) cache directory. */
export function ensureSecureCacheDir(directory: string): void {
	let existing: ReturnType<typeof lstatSync> | undefined;
	try {
		existing = lstatSync(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isDirectory()) {
			throw new Error(`Refusing insecure codex cache directory: ${directory}`);
		}
	} else {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
	}
	const stats = lstatSync(directory);
	if (stats.isSymbolicLink() || !stats.isDirectory()) {
		throw new Error(`Refusing insecure codex cache directory: ${directory}`);
	}
	if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
		throw new Error(`Refusing codex cache directory owned by uid ${stats.uid}: ${directory}`);
	}
	if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
		chmodSync(directory, 0o700);
	}
}

function writePatchedContentAtomic(outputPath: string, content: string): void {
	ensureSecureCacheDir(dirname(outputPath));
	const temporaryPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
	const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
	let descriptor: number | undefined;
	try {
		descriptor = openSync(temporaryPath, createFlags, 0o600);
		writeFileSync(descriptor, content, "utf8");
		closeSync(descriptor);
		descriptor = undefined;
		if (process.platform !== "win32") chmodSync(temporaryPath, 0o600);
		renameSync(temporaryPath, outputPath);
	} catch (error) {
		if (descriptor !== undefined) closeQuietly(descriptor);
		try {
			unlinkSync(temporaryPath);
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
	const expectedHash = sha256Hex(content);
	const readFlags = constants.O_RDONLY | NO_FOLLOW;
	let descriptor: number | undefined;
	try {
		descriptor = openSync(outputPath, readFlags);
		const stats = fstatSync(descriptor);
		const owned = typeof process.getuid !== "function" || stats.uid === process.getuid();
		if (stats.isFile() && owned) {
			const actualHash = sha256Hex(readFileSync(descriptor));
			closeSync(descriptor);
			descriptor = undefined;
			if (actualHash === expectedHash) {
				if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) chmodSync(outputPath, 0o600);
				return;
			}
		}
	} catch {
		// Missing, symlink, or unreadable: fall through to atomic write/replace.
	} finally {
		if (descriptor !== undefined) closeQuietly(descriptor);
	}
	writePatchedContentAtomic(outputPath, content);
}

/**
 * Pi's SSE path compresses the request body on this line; the transport patch skips it for a pinned Keeper send. Not
 * required: where it is gone, `keeperSendsUncompressed` tells the bridge whether the body still leaves plain.
 */
const SSE_COMPRESSION = "const compressedBody = compressRequestBodyZstd(bodyJson);";

/**
 * Whether `patchWebSocketTransport` makes a pinned Keeper send leave this `openai-codex-responses` source with its JSON
 * body uncompressed: the compression line it rewrites is there exactly once, or the source compresses nothing at all.
 * A Pi that compresses some other way reads as false, so the bridge does not offer the Codex format to Keeper's fetch.
 */
export function keeperSendsUncompressed(source: string): boolean {
	const compressionLines = source.split(SSE_COMPRESSION).length - 1;
	if (compressionLines > 0) return compressionLines === 1;
	return !/zstd|content-encoding/i.test(source);
}

/**
 * The transport patch: `PROVIMUX_TRANSPORT` overrides the caller's transport, WebSocket retries follow `maxRetries`, the
 * idle socket lifetime follows `PROVIMUX_WS_IDLE_TTL_MS`. A send flagged `__pmxKeeperSse` (a pinned Keeper send) always
 * goes over HTTP SSE with its JSON body uncompressed, whatever the environment says: Keeper's fetch reads and checks
 * that body, and a WebSocket send would never reach the fetch at all.
 */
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
			'const transport = (options?.__pmxKeeperSse === true ? "sse" : (process.env.PROVIMUX_TRANSPORT || options?.transport || "auto"));\n            options = options ? { ...options, transport } : { transport };',
		)
		.replace(
			SSE_COMPRESSION,
			"const compressedBody = options?.__pmxKeeperSse === true ? null : compressRequestBodyZstd(bodyJson);",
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

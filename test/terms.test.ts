/**
 * Regression guard for `X1` virtual-models terminology and retired legacy protocol / API strings
 * across `README.md`, `extensions/**\/*.ts`, and active `docs/` pages.
 *
 * Intentionally excludes `docs/FOLLOWING.md`, `docs/design/`, and released historical sections of `CHANGELOG.md`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ALLOWED_README_NOTE = "(called Serve only my names before Provimux 8.1.15-pmx.2)";
const PROVIMUX_VIRTUAL_MODELS_URL =
	"https://github.com/ngvoicu/provimux/blob/main/.github/README.md#serve-only-virtual-models";

const EXCLUDED_DOC_PATHS = new Set(["docs/FOLLOWING.md"]);
const EXCLUDED_DOC_PREFIXES = ["docs/design/"];

const FORBIDDEN_ALL: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
	{ label: "legacy only-my-names term", pattern: /only[- ]my[- ]names/i },
	{ label: "draft rename version 8.1.8-pmx.5", pattern: /8\.1\.8-pmx\.5/ },
	{ label: "retired model-upstreams event", pattern: /model-upstreams:/i },
	{ label: "retired include=accounts|entries query", pattern: /include=(?:accounts|entries)\b/i },
	{ label: "retired providers.dev /api/v1/ path", pattern: /\/api\/v1\//i },
	{ label: "retired providers.dev /api/v2 path", pattern: /\/api\/v2\b/i },
	{ label: "retired Provimux readings v2 mirror", pattern: /provimux\/readings\/v2\b/i },
	{ label: "retired bridge v3 channel", pattern: /provimux:bridge:v3\b/i },
	{ label: "retired bridge v4 channel", pattern: /provimux:bridge:v4\b/i },
	{ label: "retired runtime v3/v4 symbol", pattern: /pi-provimux\.runtime\.v[34]\b/i },
];

const FORBIDDEN_DOCS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
	{ label: "retired '(a pool)' wording", pattern: /\(a pool\)/i },
	{ label: "external-router misuse of 'virtual model'", pattern: /virtual model's routed model/i },
];

function collectFiles(dir: string, extension: string, shouldSkip: (relPosix: string) => boolean): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		const rel = relative(ROOT, full).replaceAll("\\", "/");
		if (shouldSkip(rel)) continue;
		if (entry.isDirectory()) {
			out.push(...collectFiles(full, extension, shouldSkip));
		} else if (entry.isFile() && entry.name.endsWith(extension)) {
			out.push(rel);
		}
	}
	return out.sort();
}

function stripSingleAllowedReadmeNote(text: string): string {
	const idx = text.indexOf(ALLOWED_README_NOTE);
	if (idx === -1) return text;
	return `${text.slice(0, idx)}${text.slice(idx + ALLOWED_README_NOTE.length)}`;
}

function findViolations(
	relPath: string,
	text: string,
	rules: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }>,
): string[] {
	const findings: string[] = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		for (const rule of rules) {
			const match = rule.pattern.exec(line);
			if (match) findings.push(`${relPath}:${i + 1}: ${rule.label} (${JSON.stringify(match[0])})`);
		}
	}
	return findings;
}

describe("terminology and legacy-surface guard", () => {
	const extensionFiles = collectFiles(join(ROOT, "extensions"), ".ts", () => false);
	const activeDocFiles = collectFiles(
		join(ROOT, "docs"),
		".md",
		(rel) => EXCLUDED_DOC_PATHS.has(rel) || EXCLUDED_DOC_PREFIXES.some((prefix) => rel.startsWith(prefix)),
	);

	it("discovers production extensions and active user docs", () => {
		expect(extensionFiles.length).toBeGreaterThan(0);
		expect(activeDocFiles).toContain("docs/logins.md");
		expect(activeDocFiles).toContain("docs/reference.md");
		expect(activeDocFiles).not.toContain("docs/FOLLOWING.md");
		expect(activeDocFiles.every((file) => !file.startsWith("docs/design/"))).toBe(true);
	});

	it("links README.md to the verified Provimux virtual-models heading and config key", () => {
		const readme = readFileSync(join(ROOT, "README.md"), "utf8");
		expect(readme).toContain(PROVIMUX_VIRTUAL_MODELS_URL);
		expect(readme).toContain("models.only-virtual-models");
		const occurrences = readme.split(ALLOWED_README_NOTE).length - 1;
		expect(occurrences).toBeLessThanOrEqual(1);
	});

	it("forbids legacy terminology and wire strings across README.md, extensions/, and active docs/", () => {
		const violations: string[] = [];

		const readmeRaw = readFileSync(join(ROOT, "README.md"), "utf8");
		const readmeChecked = stripSingleAllowedReadmeNote(readmeRaw);
		violations.push(...findViolations("README.md", readmeChecked, [...FORBIDDEN_ALL, ...FORBIDDEN_DOCS]));

		for (const rel of activeDocFiles) {
			const text = readFileSync(join(ROOT, rel), "utf8");
			violations.push(...findViolations(rel, text, [...FORBIDDEN_ALL, ...FORBIDDEN_DOCS]));
		}

		for (const rel of extensionFiles) {
			const text = readFileSync(join(ROOT, rel), "utf8");
			violations.push(...findViolations(rel, text, FORBIDDEN_ALL));
		}

		expect(violations).toEqual([]);
	});

	it("keeps CHANGELOG.md 105.1.2 aligned on 8.1.15-pmx.2 without draft rename version", () => {
		const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
		const start = changelog.indexOf("## 105.1.2\n");
		expect(start).toBeGreaterThanOrEqual(0);
		const nextHeading = changelog.indexOf("\n## ", start + 1);
		const section = nextHeading === -1 ? changelog.slice(start) : changelog.slice(start, nextHeading);
		expect(section).toContain("8.1.15-pmx.2");
		expect(section).toContain("models.only-virtual-models");
		expect(section).not.toMatch(/8\.1\.8-pmx\.5/);
		expect(section).not.toMatch(/only[- ]my[- ]names/i);
	});
});

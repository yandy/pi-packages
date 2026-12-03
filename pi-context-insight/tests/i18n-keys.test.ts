import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DICT } from "../src/i18n";

// Resolved from this file, not process.cwd(): the monorepo root runs the same test file.
const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/**
 * Every module that can emit a key — the whole `src` tree, not just `render/`: warnings are
 * produced in `report.ts` and `family.ts`, and a key missing there reaches the document as a
 * raw key string. The dictionaries themselves are excluded (they define keys, not use them).
 */
function sourceFiles(): Array<{ file: string; source: string }> {
	return readdirSync(SRC_DIR, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => join(entry.parentPath, entry.name))
		.filter((path) => {
			const rel = relative(SRC_DIR, path).replaceAll("\\", "/");
			return !rel.startsWith("i18n/");
		})
		.map((path) => ({ file: relative(SRC_DIR, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }));
}

const KEY_PREFIX_PATTERN =
	/^(anchor|bar|browser|cache|cardMeta|cat|chip|cmds|context|cost|detail|doc|empty|event|events|family|files|flag|kpi|label|notes|overview|print|rail|speed|table|timeline|timing|tokens|toggle|usage|warn|warning)\./;

/**
 * Keys assembled at runtime cannot be found as literals: `key: `anchor.${id}`` or `` `cat.${id}` ``.
 * Families are derived from the source, so a new dynamic family needs only its template literal.
 */
function dynamicFamilies(sources: ReadonlyArray<{ source: string }>): { prefixes: string[]; suffixes: string[] } {
	const prefixes = new Set<string>();
	const suffixes = new Set<string>();
	for (const { source } of sources) {
		for (const match of source.matchAll(/`([a-zA-Z][\w.]*)\.\$\{/g)) prefixes.add(match[1] ?? "");
		for (const match of source.matchAll(/`\$\{[^}`]+\}\.([a-zA-Z][\w.]*)`/g)) suffixes.add(match[1] ?? "");
	}
	return { prefixes: [...prefixes], suffixes: [...suffixes] };
}

describe("i18n key coverage", () => {
	it("every key literal used by a source module exists in both dicts", () => {
		const missing: string[] = [];
		for (const { file, source } of sourceFiles()) {
			for (const match of source.matchAll(/key:\s*"([a-zA-Z][\w.]*)"/g)) {
				const key = match[1] ?? "";
				if (DICT.en[key] === undefined || DICT.zh[key] === undefined) missing.push(`${file}: ${key}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("every dynamic category key a source module builds is defined", () => {
		const dict = DICT.en;
		const ids = [
			"systemBase", "systemTools", "systemProject", "systemSkills", "systemDocs", "systemOther",
			"toolDefinitions", "user", "injected", "skillInjections", "compaction", "reasoning",
			"answers", "toolCalls", "toolResults", "unattributed",
		];
		const missing = ids.filter((id) => dict[`cat.${id}`] === undefined);
		expect(missing).toEqual([]);
		expect(dict["browser.system"]).toBeDefined();
		for (const seg of ["model", "tools", "other"]) expect(dict[`timing.${seg}`]).toBeDefined();
	});

	it("every dictionary key referenced as a label map value is defined", () => {
		const missing: string[] = [];
		for (const { file, source } of sourceFiles()) {
			for (const match of source.matchAll(/"([a-z][a-zA-Z]+\.[a-zA-Z][\w.]*)"/g)) {
				const key = match[1] ?? "";
				if (!key.includes(".")) continue;
				// Only bare key-shaped literals are judged; ordinary strings with dots are not keys.
				if (!KEY_PREFIX_PATTERN.test(key)) continue;
				if (DICT.en[key] === undefined || DICT.zh[key] === undefined) missing.push(`${file}: ${key}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("every dictionary key is referenced by a module or a dynamic family", () => {
		const sources = sourceFiles();
		const { prefixes, suffixes } = dynamicFamilies(sources);
		const referenced = new Set<string>();
		for (const { source } of sources) {
			for (const match of source.matchAll(/"([a-zA-Z][\w.]*\.[\w.]+)"/g)) referenced.add(match[1] ?? "");
		}
		const unused = Object.keys(DICT.en).filter(
			(key) =>
				!referenced.has(key) &&
				!prefixes.some((prefix) => key.startsWith(`${prefix}.`)) &&
				!suffixes.some((suffix) => key.endsWith(`.${suffix}`)),
		);
		expect(unused).toEqual([]);
	});

	it("both dictionaries define the same keys", () => {
		expect(Object.keys(DICT.en).sort()).toEqual(Object.keys(DICT.zh).sort());
	});
});

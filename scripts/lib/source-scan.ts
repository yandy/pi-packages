import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Source extensions that can participate in a workspace build or runtime. */
export const SOURCE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** Collect `index.ts` plus supported source files under `src/`, recursively. */
export function collectSourceFiles(workspaceDir: string): string[] {
	const files: string[] = [];
	const indexPath = join(workspaceDir, "index.ts");
	if (existsSync(indexPath)) files.push(indexPath);
	const srcDir = join(workspaceDir, "src");
	if (!existsSync(srcDir)) return files;

	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (SOURCE_EXTENSIONS.test(entry.name)) files.push(full);
		}
	};
	walk(srcDir);
	return files;
}

const MODULE_PATTERNS: Array<{ pattern: RegExp; specifierIndex: number }> = [
	{ pattern: /\bfrom\s*(["'])([^"']+)\1/g, specifierIndex: 2 },
	{ pattern: /(?<![\w$.])import\s*\(\s*(["'])([^"']+)\1\s*(?=[),])/g, specifierIndex: 2 },
	{ pattern: /(?<![\w$.])import\s*\(\s*`([^`]*)`\s*(?=[),])/g, specifierIndex: 1 },
	{ pattern: /(?<![\w$.])import\s*(["'])([^"']+)\1/g, specifierIndex: 2 },
	{ pattern: /(?<![\w$.])require\s*\(\s*(["'])([^"']+)\1\s*\)/g, specifierIndex: 2 },
];

/**
 * Mark comments, quoted strings and template raw text as non-code. Code inside
 * template interpolations remains visible so real nested imports are still found.
 */
function createCodeMask(source: string): Uint8Array {
	const mask = new Uint8Array(source.length);
	mask.fill(1);
	const blank = (start: number, end: number): Uint8Array => mask.fill(0, start, end);

	function scanQuoted(start: number, quote: string): number {
		let index = start + 1;
		while (index < source.length) {
			if (source[index] === "\\") index += 2;
			else if (source[index] === quote) {
				index++;
				break;
			} else index++;
		}
		blank(start, index);
		return index;
	}

	function scanTemplate(start: number): number {
		let rawStart = start;
		let index = start + 1;
		while (index < source.length) {
			if (source[index] === "\\") {
				index += 2;
				continue;
			}
			if (source[index] === "`") {
				blank(rawStart, index + 1);
				return index + 1;
			}
			if (source[index] === "$" && source[index + 1] === "{") {
				blank(rawStart, index + 2);
				index = scanCode(index + 2, true);
				rawStart = index;
				continue;
			}
			index++;
		}
		blank(rawStart, source.length);
		return source.length;
	}

	function scanCode(start: number, stopAtBrace: boolean): number {
		let index = start;
		let braceDepth = 0;
		while (index < source.length) {
			const char = source[index];
			const next = source[index + 1];
			if (char === "/" && next === "/") {
				let end = index + 2;
				while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++;
				blank(index, end);
				index = end;
				continue;
			}
			if (char === "/" && next === "*") {
				const closing = source.indexOf("*/", index + 2);
				const end = closing === -1 ? source.length : closing + 2;
				blank(index, end);
				index = end;
				continue;
			}
			if (char === '"' || char === "'") {
				index = scanQuoted(index, char);
				continue;
			}
			if (char === "`") {
				index = scanTemplate(index);
				continue;
			}
			if (stopAtBrace && char === "{") braceDepth++;
			else if (stopAtBrace && char === "}") {
				if (braceDepth === 0) return index + 1;
				braceDepth--;
			}
			index++;
		}
		return index;
	}

	scanCode(0, false);
	return mask;
}

/**
 * Return every statically determinable module specifier in source order.
 * Comments and unrelated strings cannot produce phantom specifiers. A template
 * containing `${` is skipped because its value depends on runtime evaluation.
 */
export function extractModuleSpecifiers(source: string): string[] {
	const codeMask = createCodeMask(source);
	const found: Array<{ index: number; specifier: string }> = [];

	for (const { pattern, specifierIndex } of MODULE_PATTERNS) {
		for (const match of source.matchAll(pattern)) {
			if (codeMask[match.index] === 0) continue;
			const specifier = match[specifierIndex];
			if (specifier.includes("${")) continue;
			found.push({ index: match.index, specifier });
		}
	}

	return found.sort((a, b) => a.index - b.index).map(({ specifier }) => specifier);
}

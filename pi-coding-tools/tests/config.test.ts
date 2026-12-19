import { describe, expect, it } from "vitest";
import { type CodingToolsConfig, resolveConfig } from "../src/config";

const NAMESPACE = "pi-coding-tools";

const BOOLEAN_KEYS = [
	"ast_grep_search",
	"ast_grep_replace",
	"lsp_symbols",
	"lsp_hover",
	"lsp_navigate",
] as const;

const baseTrue: CodingToolsConfig = {
	ast_grep_search: true,
	ast_grep_replace: true,
	lsp_symbols: true,
	lsp_hover: true,
	lsp_navigate: true,
};

function settingsWith(namespaceValue: unknown): unknown {
	return { extensionSettings: { [NAMESPACE]: namespaceValue } };
}

function resolve(namespaceValue: unknown): CodingToolsConfig {
	return resolveConfig(settingsWith(namespaceValue));
}

describe("resolveConfig", () => {
	it("returns all-true defaults when settings or the namespace are absent", () => {
		expect(resolveConfig({})).toEqual(baseTrue);
		expect(resolveConfig({ extensionSettings: {} })).toEqual(baseTrue);
		expect(resolveConfig(undefined)).toEqual(baseTrue);
		expect(resolveConfig(null)).toEqual(baseTrue);
	});

	it("returns defaults when the namespace is not an object", () => {
		for (const value of [null, [], "lsp_hover", 1, true]) {
			expect(resolve(value)).toEqual(baseTrue);
		}
	});

	it("preserves an explicit false for each tool switch", () => {
		for (const key of BOOLEAN_KEYS) {
			const cfg = resolve({ [key]: false });
			expect(cfg[key]).toBe(false);
		}
	});

	it("ignores non-boolean tool values and falls back to true", () => {
		for (const invalid of ["false", 0, null, 1, {}, []]) {
			for (const key of BOOLEAN_KEYS) {
				const cfg = resolve({ [key]: invalid });
				expect(cfg[key]).toBe(true);
			}
		}
	});

	it("parses lsp.disabled only as a boolean", () => {
		expect(resolve({ lsp: { disabled: true } }).lsp?.disabled).toBe(true);
		expect(resolve({ lsp: { disabled: false } }).lsp?.disabled).toBe(false);

		for (const invalid of ["true", 1, 0, null, {}, []]) {
			expect(resolve({ lsp: { disabled: invalid } }).lsp?.disabled).toBeUndefined();
		}
	});

	it("ignores a malformed lsp section", () => {
		for (const invalid of [null, "lsp", 1, true, []]) {
			expect(resolve({ lsp: invalid }).lsp).toBeUndefined();
		}
	});

	it("keeps a valid command array and disabled override for a built-in server", () => {
		const cfg = resolve({
			lsp: {
				servers: {
					clangd: {
						command: ["clangd-18", "--background-index"],
						disabled: true,
					},
				},
			},
		});
		expect(cfg.lsp?.servers?.clangd).toEqual({
			command: ["clangd-18", "--background-index"],
			disabled: true,
		});
	});

	it("drops invalid command values while preserving a valid sibling disabled flag", () => {
		for (const command of ["clangd", ["clangd", 1], 42, null]) {
			const override = resolve({ lsp: { servers: { clangd: { command, disabled: true } } } }).lsp
				?.servers?.clangd;
			expect(override?.command).toBeUndefined();
			expect(override?.disabled).toBe(true);
		}
	});

	it("drops a non-boolean disabled value while preserving a valid command", () => {
		const override = resolve({
			lsp: { servers: { pyright: { command: ["pyright-langserver", "--stdio"], disabled: "true" } } },
		}).lsp?.servers?.pyright;
		expect(override?.command).toEqual(["pyright-langserver", "--stdio"]);
		expect(override?.disabled).toBeUndefined();
	});

	it("drops unknown server ids and malformed overrides while keeping valid built-in overrides", () => {
		const cfg = resolve({
			lsp: {
				servers: {
					"not-a-builtin": { disabled: true },
					"malformed-unknown": null,
					jdtls: { command: "jdtls" },
					clangd: { disabled: true },
					pyright: { command: ["pyright-langserver", "--stdio"] },
				},
			},
		});

		expect(Object.keys(cfg.lsp?.servers ?? {})).toEqual(["clangd", "pyright"]);
		expect(cfg.lsp?.servers?.clangd?.disabled).toBe(true);
		expect(cfg.lsp?.servers?.pyright?.command).toEqual(["pyright-langserver", "--stdio"]);
	});

	it("ignores unknown fields and other extension namespaces", () => {
		const cfg = resolveConfig({
			extensionSettings: {
				"pi-coding-tools": { lsp_hover: false, unknown: { nested: true } },
				"pi-web-tools": { lsp_hover: false, websearch: { provider: "exa" } },
			},
		});
		expect(cfg.lsp_hover).toBe(false);
		expect(cfg.lsp_symbols).toBe(true);
		expect(cfg).not.toHaveProperty("unknown");
	});

	it("keeps no cache between snapshots", () => {
		expect(resolve({ lsp_hover: false }).lsp_hover).toBe(false);
		expect(resolve({ lsp_hover: true }).lsp_hover).toBe(true);
		expect(resolve({}).lsp_hover).toBe(true);
	});
});

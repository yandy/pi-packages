import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadLayeredConfig, type LayeredConfigSource } from "../src/config.js";

interface TestConfig {
	name?: string;
	count?: number;
}

function sanitize(raw: unknown): Partial<TestConfig> {
	if (!raw || typeof raw !== "object") return {};
	const r = raw as Record<string, unknown>;
	const out: Partial<TestConfig> = {};
	if (typeof r.name === "string") out.name = r.name;
	if (typeof r.count === "number") out.count = r.count;
	return out;
}

const FILENAME = "test-config.json";
const CONFIG_DIR_NAME = ".pi";

describe("loadLayeredConfig", () => {
	let agentDir: string;
	let cwd: string;
	let globalFile: string;
	let projectFile: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-config-global-"));
		cwd = mkdtempSync(join(tmpdir(), "pi-config-project-"));
		globalFile = join(agentDir, FILENAME);
		projectFile = join(cwd, CONFIG_DIR_NAME, FILENAME);
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true, maxRetries: 3 });
		rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
	});

	function writeGlobal(obj: unknown): void {
		writeFileSync(globalFile, JSON.stringify(obj));
	}

	function writeProject(obj: unknown): void {
		mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(projectFile, JSON.stringify(obj));
	}

	function load(overrides: Partial<LayeredConfigSource<TestConfig>> = {}): Partial<TestConfig> {
		return loadLayeredConfig<TestConfig>({
			agentDir,
			cwd,
			configDirName: CONFIG_DIR_NAME,
			filename: FILENAME,
			sanitize,
			...overrides,
		});
	}

	describe("missing files", () => {
		it("returns {} when both layers are absent", () => {
			expect(load()).toEqual({});
		});

		it("stays silent without onInvalid when files are simply missing", () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				expect(load()).toEqual({});
				expect(warn).not.toHaveBeenCalled();
			} finally {
				warn.mockRestore();
			}
		});
	});

	describe("single-layer loading", () => {
		it("loads the global layer when no project file exists", () => {
			writeGlobal({ name: "global", count: 10 });
			expect(load()).toEqual({ name: "global", count: 10 });
		});

		it("loads the project layer when no global file exists", () => {
			writeProject({ name: "project" });
			expect(load()).toEqual({ name: "project" });
		});
	});

	describe("project overrides global", () => {
		it("merges with project winning on conflicts", () => {
			writeGlobal({ name: "global", count: 10 });
			writeProject({ name: "project", count: 20 });
			expect(load()).toEqual({ name: "project", count: 20 });
		});

		it("keeps global keys not overridden by project", () => {
			writeGlobal({ name: "global", count: 10 });
			writeProject({ count: 99 });
			expect(load()).toEqual({ name: "global", count: 99 });
		});
	});

	describe("custom merge", () => {
		it("uses the provided merge function instead of the default shallow spread", () => {
			writeGlobal({ name: "global", count: 1 });
			writeProject({ name: "project" });
			const merged = load({
				merge: (global, project) => ({ name: `${global.name}+${project.name}`, count: global.count }),
			});
			expect(merged).toEqual({ name: "global+project", count: 1 });
		});

		it("still receives both layers when one is missing", () => {
			const seen: Array<[Partial<TestConfig>, Partial<TestConfig>]> = [];
			writeGlobal({ name: "global" });
			const merged = load({
				merge: (global, project) => {
					seen.push([global, project]);
					return { ...global, ...project };
				},
			});
			expect(seen).toEqual([[{ name: "global" }, {}]]);
			expect(merged).toEqual({ name: "global" });
		});
	});

	describe("sanitize", () => {
		it("passes parsed JSON through sanitize", () => {
			writeGlobal({ name: "valid", extraField: "ignored" });
			expect(load()).toEqual({ name: "valid" });
		});

		it("returns {} for a layer whose JSON sanitizes to nothing", () => {
			writeGlobal({ unrecognised: true });
			expect(load()).toEqual({});
		});
	});

	describe("malformed JSON", () => {
		it("falls back to {} and reports the global layer through onInvalid", () => {
			writeFileSync(globalFile, "not valid {{{{");
			const invalid: Array<{ layer: "global" | "project"; path: string; error: unknown }> = [];
			expect(load({ onInvalid: (info) => invalid.push(info) })).toEqual({});
			expect(invalid).toHaveLength(1);
			expect(invalid[0].layer).toBe("global");
			expect(invalid[0].path).toBe(globalFile);
			expect(invalid[0].error).toBeInstanceOf(SyntaxError);
		});

		it("falls back to {} and reports the project layer through onInvalid", () => {
			mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(projectFile, "also invalid {{{");
			const invalid: Array<{ layer: "global" | "project"; path: string; error: unknown }> = [];
			expect(load({ onInvalid: (info) => invalid.push(info) })).toEqual({});
			expect(invalid).toHaveLength(1);
			expect(invalid[0].layer).toBe("project");
			expect(invalid[0].path).toBe(projectFile);
		});

		it("reports once per bad file (two malformed files → two calls)", () => {
			writeFileSync(globalFile, "bad1");
			mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(projectFile, "bad2");
			const invalid: string[] = [];
			load({ onInvalid: (info) => invalid.push(info.layer) });
			expect(invalid).toEqual(["global", "project"]);
		});

		it("keeps the global layer when only the project file is malformed", () => {
			writeGlobal({ name: "global" });
			mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(projectFile, "invalid");
			const invalid: string[] = [];
			expect(load({ onInvalid: (info) => invalid.push(info.layer) })).toEqual({ name: "global" });
			expect(invalid).toEqual(["project"]);
		});
	});

	describe("read errors", () => {
		it("falls back to {} and reports a layer that exists but cannot be read", () => {
			// 同名目录：existsSync 为 true，readFileSync 抛 EISDIR。
			mkdirSync(globalFile, { recursive: true });
			const invalid: Array<{ layer: "global" | "project"; path: string; error: unknown }> = [];
			expect(load({ onInvalid: (info) => invalid.push(info) })).toEqual({});
			expect(invalid).toHaveLength(1);
			expect(invalid[0].layer).toBe("global");
			expect(invalid[0].path).toBe(globalFile);
			expect(invalid[0].error).toBeInstanceOf(Error);
		});
	});

	describe("sanitize throwing", () => {
		it("treats the layer as absent and reports the thrown error", () => {
			writeGlobal({ name: "global" });
			const boom = new Error("sanitize boom");
			const invalid: Array<{ layer: "global" | "project"; path: string; error: unknown }> = [];
			const result = load({
				sanitize: () => {
					throw boom;
				},
				onInvalid: (info) => invalid.push(info),
			});
			expect(result).toEqual({});
			expect(invalid).toHaveLength(1);
			expect(invalid[0].layer).toBe("global");
			expect(invalid[0].error).toBe(boom);
		});
	});

	describe("without onInvalid", () => {
		it("silently returns {} for a malformed file", () => {
			writeFileSync(globalFile, "boom {{{");
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				expect(load()).toEqual({});
				expect(warn).not.toHaveBeenCalled();
			} finally {
				warn.mockRestore();
			}
		});
	});

	describe("configDirName", () => {
		it("reads the project layer from the configured directory name", () => {
			const customDir = join(cwd, ".myapp");
			mkdirSync(customDir, { recursive: true });
			writeFileSync(join(customDir, FILENAME), JSON.stringify({ name: "custom" }));
			// 默认目录里的文件不应被读到。
			writeProject({ name: "default" });
			expect(load({ configDirName: ".myapp" })).toEqual({ name: "custom" });
		});

		it("does not read <cwd>/.pi when a custom directory name is given", () => {
			writeProject({ name: "default" });
			expect(load({ configDirName: ".myapp" })).toEqual({});
		});
	});
});

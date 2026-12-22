import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	canonicalProjectConfigDir,
	protectedConfigDirName,
	ProtectedRootUnsafeError,
	projectConfigDir,
} from "../../src/protected";

describe("projectConfigDir", () => {
	it("uses the injected config directory name beneath the workspace", () => {
		expect(projectConfigDir("/ws", { configDirName: ".pi" })).toBe(join("/ws", ".pi"));
		expect(projectConfigDir("/ws", { configDirName: ".agent" })).toBe(join("/ws", ".agent"));
	});

	it("derives the default from the host CONFIG_DIR_NAME exactly", () => {
		expect(CONFIG_DIR_NAME.length).toBeGreaterThan(0);
		expect(projectConfigDir("/ws")).toBe(join("/ws", CONFIG_DIR_NAME));
		expect(protectedConfigDirName()).toBe(CONFIG_DIR_NAME);
	});

	it("rejects empty and path-like names instead of protecting the workspace or root", () => {
		for (const configDirName of ["", "a/b", "a\\b", ".", ".."]) {
			expect(protectedConfigDirName({ configDirName })).toBeNull();
			expect(projectConfigDir("/ws", { configDirName })).toBeNull();
		}
	});
});

describe("canonicalProjectConfigDir", () => {
	it("keeps missing workspace and config tails beneath the real existing ancestor", () => {
		const existingAncestor = realpathSync.native(tmpdir());
		const workspaceRoot = join(existingAncestor, "missing-workspace");
		expect(canonicalProjectConfigDir(workspaceRoot, { configDirName: "missing-config" })).toBe(
			join(workspaceRoot, "missing-config"),
		);
	});

	it("returns null for an unsafe config directory name", () => {
		expect(canonicalProjectConfigDir("/ws", { configDirName: ".." })).toBeNull();
	});
});

describe("ProtectedRootUnsafeError", () => {
	it("identifies the unsafe path and fails closed before command execution", () => {
		const error = new ProtectedRootUnsafeError("/ws/.pi");
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("ProtectedRootUnsafeError");
		expect(error.message).toContain("/ws/.pi");
		expect(error.message).toContain("refusing to run the command");
	});
});

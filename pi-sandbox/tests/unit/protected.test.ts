import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectConfigDir } from "../../src/protected";

describe("projectConfigDir", () => {
	it("uses the injected config directory name beneath the workspace", () => {
		expect(projectConfigDir("/ws", { configDirName: ".pi" })).toBe(join("/ws", ".pi"));
		expect(projectConfigDir("/ws", { configDirName: ".agent" })).toBe(join("/ws", ".agent"));
	});

	it("derives the default from the host CONFIG_DIR_NAME", () => {
		expect(projectConfigDir("/ws")).toBe(join("/ws", CONFIG_DIR_NAME));
	});

	it("rejects empty and path-like names instead of protecting the workspace or root", () => {
		expect(projectConfigDir("/ws", { configDirName: "" })).toBeNull();
		expect(projectConfigDir("/ws", { configDirName: "a/b" })).toBeNull();
		expect(projectConfigDir("/ws", { configDirName: "a\\b" })).toBeNull();
		expect(projectConfigDir("/ws", { configDirName: "." })).toBeNull();
		expect(projectConfigDir("/ws", { configDirName: ".." })).toBeNull();
	});
});

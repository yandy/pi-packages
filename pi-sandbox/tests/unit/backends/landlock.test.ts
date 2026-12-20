import { describe, expect, it } from "vitest";
import { landlockBackend, landlockProfileArgs } from "../../../src/backends/landlock";
import { prefixOf, readOnly as ro, TEMP, WS, workspaceWrite as wsWrite } from "./helpers";

describe("landlockProfileArgs", () => {
	it("read-only: ro / plus rw /dev/null", () => {
		expect(landlockProfileArgs(ro)).toEqual(["--ro", "/", "--rw", "/dev/null"]);
	});
	it("workspace-write adds the session temp root and the workspace to rw", () => {
		expect(landlockProfileArgs(wsWrite)).toEqual(["--ro", "/", "--rw", "/dev/null", "--rw", TEMP, "--rw", WS]);
	});
	it("grants GPU devices read-write in both confined modes", () => {
		const gpuDevices = ["/dev/nvidia0", "/dev/dri"];
		expect(landlockProfileArgs({ ...ro, gpuDevices })).toEqual([
			"--ro", "/", "--rw", "/dev/null", "--rw", "/dev/nvidia0", "--rw", "/dev/dri",
		]);
		expect(landlockProfileArgs({ ...wsWrite, gpuDevices })).toEqual([
			"--ro", "/", "--rw", "/dev/null", "--rw", "/dev/nvidia0", "--rw", "/dev/dri", "--rw", TEMP, "--rw", WS,
		]);
	});
	it("额外根追加到 rw 列表，仅 workspace-write", () => {
		const extras = { ...wsWrite, extraRoots: ["/srv/a", "/srv/b"] };
		expect(landlockProfileArgs(extras)).toEqual([
			"--ro", "/", "--rw", "/dev/null", "--rw", TEMP, "--rw", WS, "--rw", "/srv/a", "--rw", "/srv/b",
		]);
		expect(landlockProfileArgs({ ...ro, extraRoots: ["/srv/a"] })).toEqual(landlockProfileArgs(ro));
	});
});

describe("landlockBackend", () => {
	it("uses the injected launcher path", () => {
		expect(prefixOf(landlockBackend, ro, { launcherPath: () => "/opt/landlock-run" })).toEqual([
			"/opt/landlock-run", "--ro", "/", "--rw", "/dev/null",
		]);
	});

	it("ignores protectedProjectRoot because allow-list rules cannot subtract a child tree", () => {
		expect(landlockProfileArgs({ ...wsWrite, protectedProjectRoot: `${WS}/.pi` })).toEqual(landlockProfileArgs(wsWrite));
		expect(landlockBackend.supportsProjectConfig).toBe(false);
	});

	it("the probe verdict is the enforcement carried by the selection", () => {
		expect(landlockBackend.probe?.({ launcherPath: () => "/opt/landlock-run", probeLandlock: () => "partial" }, 7)).toBe("partial");
		expect(landlockBackend.probe?.({ launcherPath: () => "/opt/landlock-run", probeLandlock: () => "unusable" }, 7)).toBe("unusable");
		expect(landlockBackend.enforcement).toBe("full");
	});
});

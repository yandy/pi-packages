import { describe, expect, it } from "vitest";
import { bubblewrapBackend } from "../../../src/backends/bubblewrap";
import { seatbeltBackend } from "../../../src/backends/seatbelt";
import type { BackendHooks, RunnerPolicy } from "../../../src/backends/types";

const policy: RunnerPolicy = {
	mode: "workspace-write",
	workspaceRoot: "/work",
	tempRoot: "/tmp/session",
	extraRoots: ["/opt/cache"],
	protectedProjectRoot: { lexicalPath: "/work/.pi", canonicalPath: "/real/config" },
	probeTimeoutMs: 5000,
};
const hooks: BackendHooks = {
	nodeExecutable: "/usr/bin/node",
	runnerPath: "/pkg/mxc-runner.js",
	probePath: "/pkg/mxc-probe.js",
	existsSync: () => true,
};

describe.each([
	["bubblewrap", "linux", bubblewrapBackend],
	["seatbelt", "darwin", seatbeltBackend],
] as const)("%s backend", (kind, platform, backend) => {
	it("is the sole definition for its host and grants configured roots and tool storage", () => {
		expect(backend.kind).toBe(kind);
		expect(backend.platforms).toEqual([platform]);
		expect(backend.supportsProjectConfig).toBe(true);
		expect(backend.processExtraRoots).toEqual({ toolStorage: true, configuredDirs: true });
		expect(backend.fenceExtraRoots).toEqual({ toolStorage: true, configuredDirs: true });
	});

	it("uses the same helper argv contract without a Windows runtime gate", () => {
		const prepared = backend.prepare({ ...hooks, runtimeVersions: { node: "25.0.0" } });
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		const argv = prepared.argvPrefix(policy);
		expect(argv.slice(0, 4)).toEqual(["/usr/bin/node", "/pkg/mxc-runner.js", "--backend", kind]);
		expect(argv).toContain("--protected-canonical");
		expect(argv).not.toContain("base-container");
	});

	it("uses SDK platform support through the generic probe boundary", () => {
		expect(backend.probe({ ...hooks, probe: () => ({ usable: true }) }, 5000)).toBe(backend.enforcement);
		expect(backend.probe({ ...hooks, probe: () => ({ usable: false }) }, 5000)).toBe("unusable");
	});
});

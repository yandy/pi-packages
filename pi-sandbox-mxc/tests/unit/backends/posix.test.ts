import { describe, expect, it, vi } from "vitest";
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
	it("is the sole definition for its host and grants configured roots", () => {
		expect(backend.kind).toBe(kind);
		expect(backend.platforms).toEqual([platform]);
		expect(backend.supportsProjectConfig).toBe(true);
		expect(backend.processExtraRoots).toEqual({ configuredDirs: true });
		expect(backend.fenceExtraRoots).toEqual({ configuredDirs: true });
	});

	it.each(["24.0.0", "25.0.0"])(
		"allows baseline Node %s and uses helper argv without Windows tier/deny-path gates",
		(node) => {
			const prepared = backend.prepare({ ...hooks, runtimeVersions: { node } });
			expect(prepared.ok).toBe(true);
			if (!prepared.ok) return;
			const argv = prepared.argvPrefix(policy);
			expect(argv.slice(0, 4)).toEqual(["/usr/bin/node", "/pkg/mxc-runner.js", "--backend", kind]);
			expect(argv).toContain("--protected-canonical");
			expect(argv).not.toContain("base-container");
		},
	);

	it.each([
		["Node 23", { node: "23.11.1" }],
		["Bun", { node: "24.0.0", bun: "1.3.0" }],
	])("rejects %s before helper preparation or probing", (_label, runtimeVersions) => {
		expect(backend.prepare({ ...hooks, runtimeVersions }).ok).toBe(false);
		const probe = vi.fn(() => ({ usable: true }));
		expect(backend.probe({ ...hooks, runtimeVersions, probe }, 5000)).toMatchObject({ enforcement: "unusable" });
		expect(probe).not.toHaveBeenCalled();
	});

	it("uses SDK platform support through the generic probe boundary", () => {
		expect(backend.probe({ ...hooks, probe: () => ({ usable: true }) }, 5000)).toEqual({
			enforcement: backend.enforcement,
		});
		expect(backend.probe({ ...hooks, probe: () => ({ usable: false, detail: "unavailable reason" }) }, 5000)).toEqual({
			enforcement: "unusable",
			detail: "unavailable reason",
		});
	});
});

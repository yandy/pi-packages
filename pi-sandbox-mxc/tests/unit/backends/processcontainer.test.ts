import { describe, expect, it, vi } from "vitest";
import type { BackendHooks, RunnerPolicy } from "../../../src/backends/types";
import { processcontainerBackend } from "../../../src/backends/processcontainer";

const policy: RunnerPolicy = {
	mode: "workspace-write",
	workspaceRoot: "C:\\work",
	tempRoot: "D:\\Temp\\session",
	extraRoots: ["E:\\one", "F:\\two"],
	protectedProjectRoot: {
		lexicalPath: "C:\\work\\.pi",
		canonicalPath: "D:\\real-config",
	},
	probeTimeoutMs: 1234,
};

const hooks: BackendHooks = {
	nodeExecutable: "C:\\node.exe",
	runnerPath: "C:\\pkg\\mxc-runner.js",
	probePath: "C:\\pkg\\mxc-probe.js",
	runtimeVersions: { node: "26.8.0" },
	existsSync: () => true,
};

describe("ProcessContainer backend", () => {
	it("declares the only Windows mechanism and MXC-only failure protocol", () => {
		expect(processcontainerBackend.kind).toBe("processcontainer");
		expect(processcontainerBackend.platforms).toEqual(["win32"]);
		expect(processcontainerBackend.supportsProjectConfig).toBe(true);
		expect(processcontainerBackend.processExtraRoots).toEqual({ configuredDirs: true });
		expect(processcontainerBackend.fenceExtraRoots).toEqual({ configuredDirs: true });
		expect(processcontainerBackend.failureRules).toEqual([
			{ allowedExitCodes: [127], fatalSignatures: ["sandbox-mxc-run: "] },
			{ allowedExitCodes: [125], fatalSignatures: ["sandbox-mxc-result-unknown: "] },
		]);
	});

	it("prepares the full helper prefix with lexical and canonical protected paths", () => {
		const prepared = processcontainerBackend.prepare(hooks);
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		expect(prepared.argvPrefix(policy)).toEqual([
			"C:\\node.exe",
			"C:\\pkg\\mxc-runner.js",
			"--backend",
			"processcontainer",
			"--workspace",
			"C:\\work",
			"--temp",
			"D:\\Temp\\session",
			"--mode",
			"workspace-write",
			"--probe-timeout",
			"1234",
			"--writable",
			"E:\\one",
			"--writable",
			"F:\\two",
			"--protected",
			"C:\\work\\.pi",
			"--protected-canonical",
			"D:\\real-config",
		]);
	});

	it("omits write-only flags in read-only mode", () => {
		const prepared = processcontainerBackend.prepare(hooks);
		if (!prepared.ok) throw new Error(prepared.detail);
		expect(prepared.argvPrefix({ ...policy, mode: "read-only" })).not.toEqual(
			expect.arrayContaining(["--writable", "--protected", "--protected-canonical"]),
		);
	});

	it.each([
		[{ runtimeVersions: { node: "24.20.0" } }, "old Node"],
		[{ runtimeVersions: { node: "25.0.0" } }, "Node 25"],
		[{ runtimeVersions: { node: "26.8.0", bun: "1.3.0" } }, "Bun"],
		[{ nodeExecutable: undefined }, "missing node"],
		[{ existsSync: (path: string) => !path.includes("runner") }, "missing runner"],
		[{ existsSync: (path: string) => !path.includes("probe") }, "missing probe"],
	])("fails preparation for $1", (override) => {
		expect(processcontainerBackend.prepare({ ...hooks, ...override }).ok).toBe(false);
	});

	it("turns helper resolution and probe exceptions into unavailable results", () => {
		const broken: BackendHooks = {
			...hooks,
			existsSync: () => {
				throw new Error("filesystem failed");
			},
		};
		expect(processcontainerBackend.prepare(broken).ok).toBe(false);
		expect(processcontainerBackend.probe(broken, 100)).toMatchObject({
			enforcement: "unusable",
			detail: expect.any(String),
		});
		expect(
			processcontainerBackend.probe(
				{ ...hooks, probe: () => {
					throw new Error("probe failed");
				} },
				100,
			),
		).toEqual({ enforcement: "unusable", detail: "probe failed" });
	});

	it("rejects an invalid probe budget instead of making an unbounded call", () => {
		const probe = vi.fn(() => ({ usable: true }));
		expect(processcontainerBackend.probe({ ...hooks, probe }, 0)).toMatchObject({ enforcement: "unusable" });
		expect(probe).not.toHaveBeenCalled();
	});

	it("forwards the exact probe timeout and backend to an injected verdict", () => {
		const probe = vi.fn(() => ({ usable: true }));
		expect(processcontainerBackend.probe({ ...hooks, probe }, 4321)).toEqual({
			enforcement: processcontainerBackend.enforcement,
		});
		expect(probe).toHaveBeenCalledExactlyOnceWith("processcontainer", 4321);
	});

	it("returns unusable with the probe detail and deduped warnings", () => {
		const result = processcontainerBackend.probe(
			{
				...hooks,
				probe: () => ({ usable: false, detail: "report error", warnings: ["one", "one", "two"] }),
			},
			4321,
		);
		expect(result).toEqual({
			enforcement: "unusable",
			detail: "report error",
			warnings: ["one", "two"],
		});
	});
});

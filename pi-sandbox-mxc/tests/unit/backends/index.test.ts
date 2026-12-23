import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backendFor, chainFor, selectRunner } from "../../../src/backends";
import type { Backend, BackendHooks } from "../../../src/backends/types";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function helperFiles(output: string) {
	const dir = mkdtempSync(join(tmpdir(), "sandbox-mxc-backend-"));
	tempDirs.push(dir);
	const runnerPath = join(dir, "mxc-runner.js");
	const probePath = join(dir, "mxc-probe.js");
	writeFileSync(runnerPath, "export {};\n");
	writeFileSync(probePath, `process.stdout.write(${JSON.stringify(output)});\n`);
	return { runnerPath, probePath };
}

function usableOutput(backend: Backend): string {
	const base = { available: true, backend, platformSupported: true, backendAvailable: true };
	if (backend === "processcontainer") {
		return `${JSON.stringify({ ...base, tier: "base-container", denyPaths: true })}\n`;
	}
	return `${JSON.stringify(backend === "bubblewrap" ? { ...base, network: true } : base)}\n`;
}

function hooksFor(platform: NodeJS.Platform, backend: Backend, output = usableOutput(backend)): BackendHooks {
	return {
		platform,
		nodeExecutable: process.execPath,
		...helperFiles(output),
		runtimeVersions: { node: "26.8.0" },
	};
}

describe("backend registry", () => {
	it("contains exactly one MXC backend per supported host and no alternate chain", () => {
		expect(chainFor("win32").map((backend) => backend.kind)).toEqual(["processcontainer"]);
		expect(chainFor("linux").map((backend) => backend.kind)).toEqual(["bubblewrap"]);
		expect(chainFor("darwin").map((backend) => backend.kind)).toEqual(["seatbelt"]);
		expect(chainFor("freebsd")).toEqual([]);
		expect(backendFor("bubblewrap").kind).toBe("bubblewrap");
		expect(() => backendFor("other" as Backend)).toThrow(/unknown sandbox backend/);
	});

	it.each([
		["win32", "processcontainer"],
		["linux", "bubblewrap"],
		["darwin", "seatbelt"],
	] as const)("selects %s only after its real spawnSync host probe succeeds", (platform, backend) => {
		expect(selectRunner(5000, hooksFor(platform, backend))).toEqual({
			runner: backend,
			enforcement: backendFor(backend).enforcement,
		});
	});

	it.each(["", "not json\n", `${JSON.stringify({ available: true, backend: "bubblewrap" })}\n`])(
		"returns unavailable with a bounded detail for empty, malformed or contradictory probe output: %s",
		(output) => {
			expect(selectRunner(5000, hooksFor("linux", "bubblewrap", output))).toMatchObject({
				runner: "unavailable",
				detail: expect.any(String),
			});
		},
	);

	it("passes successful probe warnings through to the selected runner", () => {
		const hooks = hooksFor("linux", "bubblewrap");
		const selected = selectRunner(5000, {
			...hooks,
			probe: () => ({ usable: true, warnings: ["one", "one", "two"] }),
		});
		expect(selected).toEqual({
			runner: "bubblewrap",
			enforcement: "partial",
			warnings: ["one", "two"],
		});
	});

	it("carries successful helper detail and warnings through the real parse path", () => {
		const output = `${JSON.stringify({
			available: true,
			backend: "bubblewrap",
			platformSupported: true,
			backendAvailable: true,
			network: true,
			detail: "reduced\u0000 isolation\n detail",
			warnings: ["one", "one", "line\nbreak"],
		})}\n`;
		const selected = selectRunner(5000, hooksFor("linux", "bubblewrap", output));
		expect(selected).toEqual({
			runner: "bubblewrap",
			enforcement: "partial",
			detail: "reduced isolation detail",
			warnings: ["one", "line break"],
		});
	});

	it("preserves probe failure detail and warnings on the unavailable selection", () => {
		const hooks = hooksFor("linux", "bubblewrap");
		const selected = selectRunner(5000, {
			...hooks,
			probe: () => ({ usable: false, detail: "missing tools", warnings: ["missing tools"] }),
		});
		expect(selected).toEqual({
			runner: "unavailable",
			detail: "missing tools",
			warnings: ["missing tools"],
		});
	});

	it("bounds the host probe and does not try another backend after a timeout", () => {
		const files = helperFiles("");
		writeFileSync(files.probePath, "setInterval(() => {}, 1000);\n");
		expect(selectRunner(100, { platform: "linux", nodeExecutable: process.execPath, ...files })).toMatchObject({
			runner: "unavailable",
			detail: expect.stringContaining("timed out"),
		});
	}, 10_000);

	it("does not probe when helper preparation fails", () => {
		const probe = vi.fn(() => ({ usable: true }));
		expect(
			selectRunner(5000, {
				platform: "win32",
				nodeExecutable: "C:\\node.exe",
				runnerPath: "C:\\missing-runner.js",
				probePath: "C:\\missing-probe.js",
				runtimeVersions: { node: "26.8.0" },
				existsSync: () => false,
				probe,
			}),
		).toMatchObject({
			runner: "unavailable",
			detail: expect.stringContaining("helper runtime is unavailable"),
		});
		expect(probe).not.toHaveBeenCalled();
	});

	it("returns unavailable on an unsupported host", () => {
		expect(selectRunner(5000, { platform: "freebsd" })).toEqual({ runner: "unavailable" });
	});
});

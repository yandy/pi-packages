import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { safeDetail } from "../../../src/runtime/cli.js";
import { mxcRunnerMain, parseMxcArgs, prepareProtectedRoot } from "../../../src/runtime/mxc-runner.js";

const WINDOWS_ENV = {
	SystemRoot: "C:\\Windows",
	localappdata: "C:\\Users\\test\\AppData\\Local",
	SystemDrive: "C:",
	PRIVATE_VALUE: "environment-secret",
};

function windowsArgs(extra: string[] = [], command = ["node.exe", "-e", "0"]) {
	return [
		"--backend", "processcontainer",
		"--workspace", "C:\\work",
		"--temp", "D:\\Temp\\session",
		"--mode", "workspace-write",
		...extra,
		"--", ...command,
	];
}

function linuxArgs(command = ["node", "-e", "0"]) {
	return [
		"--backend", "bubblewrap",
		"--workspace", "/work",
		"--temp", "/tmp/session",
		"--mode", "workspace-write",
		"--", ...command,
	];
}

function makeDeps(overrides: {
	spawnError?: unknown;
	waitError?: unknown;
	waitResult?: unknown;
	prepareError?: unknown;
	importError?: unknown;
	requestProbeResult?: { error?: NodeJS.ErrnoException; status: number | null; stdout: string };
} = {}) {
	const calls: string[] = [];
	const stderr = { write: vi.fn(() => true) };
	const child = {
		wait: vi.fn(async () => {
			calls.push("wait");
			if (overrides.waitError !== undefined) throw overrides.waitError;
			return overrides.waitResult ?? { exitCode: 23, timedOut: false };
		}),
		dispose: vi.fn(() => { calls.push("dispose"); }),
	};
	const sdk = {
		spawnWithExtendedOptions: vi.fn(async () => {
			calls.push("spawn");
			if (overrides.spawnError !== undefined) throw overrides.spawnError;
			return child;
		}),
	};
	const requestProbeSpawn = vi.fn((_program: string, _args: string[], _options: { input: string }) => {
		calls.push("request-probe");
		return overrides.requestProbeResult ?? {
			status: 0,
			stdout: `${JSON.stringify({
				available: true,
				backend: "processcontainer",
				request: true,
				tier: "base-container",
				denyPaths: true,
			})}\n`,
		};
	});
	const deps = {
		cwd: "C:\\work\\nested",
		environment: WINDOWS_ENV,
		listVolumeRoots: vi.fn(() => {
			calls.push("volumes");
			return ["C:\\"];
		}),
		validateDirectory: vi.fn(),
		discoverBubblewrapReadonlyRoots: vi.fn(() => ["/bin", "/home", "/tmp", "/usr"]),
		prepareProtectedRoot: vi.fn((root: { lexicalPath: string; canonicalPath: string }) => {
			calls.push("prepare");
			if (overrides.prepareError !== undefined) throw overrides.prepareError;
			return root;
		}),
		importSdk: vi.fn(async () => {
			calls.push("import");
			if (overrides.importError !== undefined) throw overrides.importError;
			return sdk;
		}),
		probePath: "C:\\pkg\\mxc-probe.js",
		spawnSync: requestProbeSpawn,
		stderr,
	};
	return { calls, child, sdk, requestProbeSpawn, stderr, deps };
}

describe("MXC runner argv", () => {
	it("parses all flags and preserves every command token after -- verbatim", () => {
		const command = ["node.exe", "--backend", "child-value", "--", "literal"];
		expect(parseMxcArgs(windowsArgs([
			"--writable", "E:\\one",
			"--writable", "F:\\two",
			"--protected", "C:\\work\\.pi",
			"--protected-canonical", "D:\\real-config",
			"--probe-timeout", "1234",
		], command))).toEqual({
			backend: "processcontainer",
			workspace: "C:\\work",
			temp: "D:\\Temp\\session",
			mode: "workspace-write",
			writables: ["E:\\one", "F:\\two"],
			protectedRoot: { lexicalPath: "C:\\work\\.pi", canonicalPath: "D:\\real-config" },
			probeTimeoutMs: 1234,
			command,
		});
	});

	it("rejects malformed argv before preparation or SDK import", async () => {
		const fixture = makeDeps();
		await expect(mxcRunnerMain(["--workspace"], fixture.deps as never)).resolves.toBe(127);
		expect(fixture.deps.prepareProtectedRoot).not.toHaveBeenCalled();
		expect(fixture.deps.importSdk).not.toHaveBeenCalled();
		expect(() => parseMxcArgs(windowsArgs(["--probe-timeout", "0"]))).toThrow(/positive finite number/);
		expect(() => parseMxcArgs(linuxArgs([]))).toThrow(/missing command/);
	});
});

describe("protected-root preparation", () => {
	it("creates a missing directory and refreshes its canonical path before probing", () => {
		const mkdir = vi.fn();
		const lstat = vi.fn(() => ({ isDirectory: () => true, isSymbolicLink: () => false }));
		const realpath = vi.fn(() => "D:\\fresh-real-config");
		expect(prepareProtectedRoot(
			{ lexicalPath: "C:\\work\\.pi", canonicalPath: "C:\\work\\.pi" },
			{ mkdir, lstat, realpath },
		)).toEqual({ lexicalPath: "C:\\work\\.pi", canonicalPath: "D:\\fresh-real-config" });
		expect(mkdir).toHaveBeenCalledWith("C:\\work\\.pi", { recursive: true });
		expect(lstat).toHaveBeenCalledWith("C:\\work\\.pi");
		expect(realpath).toHaveBeenCalledWith("C:\\work\\.pi");
	});

	it("rejects traversal and relative roots before creating anything", () => {
		const mkdir = vi.fn();
		const deps = {
			mkdir,
			lstat: vi.fn(),
			realpath: vi.fn(),
		};
		expect(() => prepareProtectedRoot({
			lexicalPath: "C:\\work\\.pi\\..\\outside",
			canonicalPath: "C:\\work\\outside",
		}, deps)).toThrow(/must not contain/);
		expect(() => prepareProtectedRoot({ lexicalPath: "relative/.pi", canonicalPath: "relative/.pi" }, deps)).toThrow(
			/absolute POSIX path/,
		);
		expect(mkdir).not.toHaveBeenCalled();
	});

	it("keeps a symlink alias and rejects a non-directory object", () => {
		const root = { lexicalPath: "/work/.pi", canonicalPath: "/work/.pi" };
		expect(prepareProtectedRoot(root, {
			mkdir: vi.fn(),
			lstat: vi.fn(() => ({ isDirectory: () => false, isSymbolicLink: () => true })),
			realpath: vi.fn(() => "/real/config"),
		}).canonicalPath).toBe("/real/config");
		expect(() => prepareProtectedRoot(root, {
			mkdir: vi.fn(),
			lstat: vi.fn(() => ({ isDirectory: () => false, isSymbolicLink: () => false })),
			realpath: vi.fn(),
		})).toThrow(/not a directory or symlink/);
	});
});

describe("MXC single-attempt lifecycle", () => {
	it("prepares, probes the full request through stdin, inherits stdio, waits, disposes and mirrors exit", async () => {
		const fixture = makeDeps();
		const code = await mxcRunnerMain(windowsArgs([
			"--writable", "E:\\extra",
			"--protected", "C:\\work\\.pi",
			"--protected-canonical", "D:\\real-config",
			"--probe-timeout", "1234",
		]), fixture.deps as never);
		expect(code).toBe(23);
		expect(fixture.calls).toEqual(["prepare", "volumes", "import", "request-probe", "spawn", "wait", "dispose"]);
		expect(fixture.deps.discoverBubblewrapReadonlyRoots).not.toHaveBeenCalled();
		const [request, options] = fixture.sdk.spawnWithExtendedOptions.mock.calls[0];
		expect(options).toEqual({ stdio: "inherit" });
		expect(request).toMatchObject({
			workingDirectory: "C:\\work\\nested",
			filesystem: {
				readonlyPaths: ["C:\\", "D:\\", "E:\\"],
				readwritePaths: ["C:\\work", "D:\\Temp\\session", "E:\\extra"],
				deniedPaths: ["C:\\work\\.pi", "D:\\real-config"],
				clearPolicyOnExit: true,
			},
		});
		expect(request).not.toHaveProperty("timeoutMs");
		const [program, args, spawnOptions] = fixture.requestProbeSpawn.mock.calls[0];
		expect(program).toBe(process.execPath);
		expect(args).toEqual(["C:\\pkg\\mxc-probe.js", "--backend", "processcontainer", "--request"]);
		expect(spawnOptions).toMatchObject({ timeout: 1234, encoding: "utf8", windowsHide: true });
		expect(JSON.parse(spawnOptions.input)).toEqual(request);
		expect(args.join(" ")).not.toContain("environment-secret");
		expect(fixture.stderr.write).not.toHaveBeenCalled();
	});

	it("runs POSIX without the Windows request probe or drive enumeration", async () => {
		const fixture = makeDeps();
		fixture.deps.cwd = "/work";
		fixture.deps.environment = { PATH: "/usr/bin" };
		await expect(mxcRunnerMain(linuxArgs(), fixture.deps as never)).resolves.toBe(23);
		expect(fixture.deps.listVolumeRoots).not.toHaveBeenCalled();
		expect(fixture.requestProbeSpawn).not.toHaveBeenCalled();
		expect(fixture.deps.discoverBubblewrapReadonlyRoots).toHaveBeenCalledWith(["/work", "/tmp/session"]);
		const [request] = fixture.sdk.spawnWithExtendedOptions.mock.calls[0];
		expect(request.filesystem.readonlyPaths).toEqual(["/bin", "/home", "/tmp", "/usr"]);
		expect(fixture.sdk.spawnWithExtendedOptions).toHaveBeenCalledOnce();
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
	});

	it("keeps every top-level root read-only in read-only mode", async () => {
		const fixture = makeDeps();
		fixture.deps.cwd = "/work";
		fixture.deps.environment = { PATH: "/usr/bin" };
		const args = [
			"--backend", "bubblewrap",
			"--workspace", "/work",
			"--temp", "/tmp/session",
			"--mode", "read-only",
			"--", "node", "-e", "0",
		];
		await expect(mxcRunnerMain(args, fixture.deps as never)).resolves.toBe(23);
		expect(fixture.deps.discoverBubblewrapReadonlyRoots).toHaveBeenCalledWith([]);
		const [request] = fixture.sdk.spawnWithExtendedOptions.mock.calls[0];
		expect(request.filesystem).toMatchObject({
			readonlyPaths: ["/bin", "/home", "/tmp", "/usr"],
			readwritePaths: [],
			deniedPaths: [],
		});
	});

	it("does not import the SDK or spawn when write-root discovery rejects an alias", async () => {
		const fixture = makeDeps();
		fixture.deps.discoverBubblewrapReadonlyRoots = vi.fn(() => {
			throw new Error("Bubblewrap write root must not replace the backend-managed /dev or /proc mount");
		});
		await expect(mxcRunnerMain(linuxArgs(), fixture.deps as never)).resolves.toBe(127);
		expect(fixture.deps.importSdk).not.toHaveBeenCalled();
		expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
		expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/backend-managed/u));
	});

	it("spawns the unconditional probe entry by default", async () => {
		const fixture = makeDeps();
		const deps = { ...fixture.deps, probePath: undefined };
		await expect(mxcRunnerMain(windowsArgs(), deps as never)).resolves.toBe(23);
		const [, args] = fixture.requestProbeSpawn.mock.calls[0];
		expect(args[0]).toBe(fileURLToPath(new URL("../../../src/runtime/mxc-probe-entry.js", import.meta.url)));
	});

	it("prepares a missing protected root before import/probe and never spawns when it fails", async () => {
		const fixture = makeDeps({ prepareError: new Error("protected preparation failed") });
		await expect(mxcRunnerMain(windowsArgs([
			"--protected", "C:\\work\\.pi",
			"--protected-canonical", "C:\\work\\.pi",
		]), fixture.deps as never)).resolves.toBe(127);
		expect(fixture.calls).toEqual(["prepare"]);
		expect(fixture.deps.importSdk).not.toHaveBeenCalled();
		expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
		expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/^sandbox-mxc-run: /));
	});

	it.each([
		["timeout", { error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), status: null, stdout: "" }],
		["nonzero", { status: 17, stdout: "" }],
		["empty", { status: 0, stdout: "" }],
		["malformed", { status: 0, stdout: "not json\n" }],
		["contradictory", { status: 0, stdout: JSON.stringify({
			available: true,
			backend: "processcontainer",
			request: true,
			tier: "base-container",
			denyPaths: false,
		}) }],
	] as const)("fails before spawn when request probe is %s", async (_name, requestProbeResult) => {
		const fixture = makeDeps({ requestProbeResult });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(127);
		expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
	});

	it("fails closed on SDK import failure without a spawn attempt", async () => {
		const fixture = makeDeps({ importError: new Error("SDK missing") });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(127);
		expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
	});

	it("never retries after the SDK spawn was attempted", async () => {
		const fixture = makeDeps({ spawnError: new Error("unknown") });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(127);
		expect(fixture.sdk.spawnWithExtendedOptions).toHaveBeenCalledTimes(1);
		expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/^sandbox-mxc-run: /));
	});

	it("uses 125 when a started process loses its terminal result", async () => {
		const fixture = makeDeps({ waitError: new Error("lost") });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(125);
		expect(fixture.sdk.spawnWithExtendedOptions).toHaveBeenCalledOnce();
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/^sandbox-mxc-result-unknown: /));
		expect(fixture.stderr.write).not.toHaveBeenCalledWith(expect.stringContaining("NOT executed"));
	});

	it("uses 125 for a malformed terminal result and still disposes", async () => {
		const fixture = makeDeps({ waitResult: { timedOut: false } });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(125);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
	});

	it("mirrors a nonzero workload exit and does not label it a runner failure", async () => {
		const fixture = makeDeps({ waitResult: { exitCode: 42, timedOut: false } });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(42);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		expect(fixture.stderr.write).not.toHaveBeenCalled();
	});

	it("forwards string workload warnings once after wait with a stable single-line prefix", async () => {
		const fixture = makeDeps({ waitResult: { exitCode: 7, timedOut: false } });
		let reads = 0;
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			get: () => {
				reads += 1;
				fixture.calls.push("warnings");
				return ["resolver pin failed", "bad\ncontrol", { native: "native-warning-secret" }, 42];
			},
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(7);
		expect(reads).toBe(1);
		expect(fixture.calls.slice(-3)).toEqual(["wait", "warnings", "dispose"]);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		const output = fixture.stderr.write.mock.calls.map(([line]) => line).join("");
		expect(output).toBe(
			"\n[sandbox-mxc-warning] resolver pin failed\n" +
				"\n[sandbox-mxc-warning] bad control\n",
		);
		expect(output).not.toContain("native-warning-secret");
	});

	it("scrubs and bounds each workload warning to one 500-character detail", async () => {
		const fixture = makeDeps();
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			value: [`${"x".repeat(600)}\u0000native-warning-secret`],
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(23);
		const output = fixture.stderr.write.mock.calls.map(([line]) => line).join("");
		expect(output).toBe(`\n[sandbox-mxc-warning] ${"x".repeat(500)}\n`);
	});

	it("emits nothing for empty/control-only warnings and keeps the error fallback for genuine errors", async () => {
		const fixture = makeDeps({ waitResult: { exitCode: 8, timedOut: false } });
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			value: ["", "   ", "\u0000\u001b\u009f"],
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(8);
		expect(fixture.stderr.write).not.toHaveBeenCalled();
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		expect(safeDetail("\u0000")).toBe("unknown MXC helper failure");
	});

	it("dedupes sanitized workload warnings and keeps only the first five distinct strings in order", async () => {
		const fixture = makeDeps({ waitResult: { exitCode: 6, timedOut: false } });
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			value: [
				"",
				"   ",
				"\u0000\u001b\u009f",
				{ native: "ignored" },
				42,
				" alpha ",
				"alpha\u0000",
				"beta",
				"gamma",
				"delta",
				"epsilon",
				"zeta",
			],
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(6);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		const output = fixture.stderr.write.mock.calls.map(([line]) => line).join("");
		expect(output.split("\n").filter((line) => line.length > 0)).toEqual([
			"[sandbox-mxc-warning] alpha",
			"[sandbox-mxc-warning] beta",
			"[sandbox-mxc-warning] gamma",
			"[sandbox-mxc-warning] delta",
			"[sandbox-mxc-warning] epsilon",
		]);
		expect(output).not.toContain("zeta");
		expect(output).not.toContain("unknown MXC helper failure");
		expect(output).not.toContain("native");
	});

	it("preserves the original result-unknown diagnostic when wait rejects and warnings/output also fail", async () => {
		const fixture = makeDeps({ waitError: new Error("terminal result lost") });
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			get: () => {
				throw new Error("warnings unavailable");
			},
		});
		fixture.stderr.write.mockImplementation(() => {
			throw new Error("stderr closed");
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(125);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		expect(fixture.stderr.write).toHaveBeenCalledOnce();
		expect(fixture.stderr.write).toHaveBeenCalledWith("sandbox-mxc-result-unknown: terminal result lost\n");
	});

	it("ignores unreadable workload warnings without changing the exit code or skipping dispose", async () => {
		const fixture = makeDeps({ waitResult: { exitCode: 9, timedOut: false } });
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			get: () => {
				throw new Error("warnings unavailable");
			},
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(9);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
		expect(fixture.stderr.write).not.toHaveBeenCalled();
	});

	it("ignores warning stream write failures and still disposes with the workload exit code", async () => {
		const fixture = makeDeps({ waitResult: { exitCode: 11, timedOut: false } });
		Object.defineProperty(fixture.child, "warnings", {
			configurable: true,
			value: ["resolver pin failed"],
		});
		fixture.stderr.write.mockImplementation(() => {
			throw new Error("stderr closed");
		});
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(11);
		expect(fixture.child.dispose).toHaveBeenCalledOnce();
	});

	it("keeps environment and native error details out of diagnostics", async () => {
		const error = Object.assign(new Error("spawn rejected"), { details: { native: "native-detail-secret" } });
		const fixture = makeDeps({ spawnError: error });
		await expect(mxcRunnerMain(windowsArgs(), fixture.deps as never)).resolves.toBe(127);
		const diagnostics = fixture.stderr.write.mock.calls.map(([line]) => line).join("");
		expect(diagnostics).toContain("spawn rejected");
		expect(diagnostics).not.toContain("native-detail-secret");
		expect(diagnostics).not.toContain("environment-secret");
		expect(diagnostics).not.toContain("PRIVATE_VALUE");
	});
});

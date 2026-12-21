import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { confine } from "../../../src/confine";
import { DEFAULT_SANDBOX_CONFIG, resetSandboxConfigCache } from "../../../src/config";
import { resolveWorkspaceConfig } from "../../../src/workspace-config";
import { mxcRunnerMain, parseMxcArgs, prepareProtectedRoot } from "../../../src/win32/mxc-runner.js";

const OK_PROBE = {
	tier: "base-container",
	warnings: [],
	probes: { baseContainerSupportsDenyPaths: true },
};
const ENV = {
	SYSTEMROOT: "C:\\Windows",
	LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
	TEMP: "C:\\temp",
	SystemDrive: "C:",
};
const BASE_ARGS = [
	"--workspace", "C:\\ws",
	"--temp", "C:\\temp",
	"--mode", "workspace-write",
	"--", "node.exe", "-e", "0",
];
const READ_ONLY_ARGS = BASE_ARGS.map((token) => token === "workspace-write" ? "read-only" : token);

function runnerArgs(extra: string[] = [], command: string[] = ["node.exe", "-e", "0"]): string[] {
	return [
		"--workspace", "C:\\ws",
		"--temp", "C:\\temp",
		"--mode", "workspace-write",
		...extra,
		"--", ...command,
	];
}

function makeDeps(overrides: {
	hostProbe?: unknown;
	requestProbe?: unknown;
	requestProbeResult?: { error?: NodeJS.ErrnoException; status: number | null; stdout: string };
	importSdk?: () => Promise<unknown>;
	spawnError?: unknown;
	waitError?: unknown;
	protectedRealPath?: string;
	prepareError?: unknown;
} = {}) {
	const calls: string[] = [];
	const stderr = { write: vi.fn(() => true) };
	const child = {
		wait: vi.fn(async () => {
			calls.push("wait");
			if (overrides.waitError !== undefined) throw overrides.waitError;
			return { exitCode: 23, timedOut: true };
		}),
		dispose: vi.fn(() => { calls.push("dispose"); }),
	};
	const sdk = {
		probe: vi.fn(() => {
			calls.push("host-probe");
			return overrides.hostProbe ?? OK_PROBE;
		}),
		spawnWithExtendedOptions: vi.fn(async () => {
			calls.push("spawn");
			if (overrides.spawnError !== undefined) throw overrides.spawnError;
			return child;
		}),
	};
	const requestProbeSpawn = vi.fn((_program: string, _args: string[], _options: { input: string }) => {
		calls.push("request-probe");
		if (overrides.requestProbeResult !== undefined) return overrides.requestProbeResult;
		return {
			status: 0,
			stdout: JSON.stringify(overrides.requestProbe ?? {
				available: true,
				tier: "base-container",
				denyPaths: true,
			}),
		};
	});
	const aclMain = vi.fn(async () => 71);
	const importSdk = overrides.importSdk ?? (async () => {
		calls.push("import");
		return sdk;
	});
	const deps = {
		cwd: "C:\\ws\\nested",
		environment: ENV,
		driveApi: { getLogicalDrives: () => 4, getDriveTypeW: () => 3 },
		validateDirectory: vi.fn(),
		prepareProtectedRoot: vi.fn((root: string) => {
			calls.push("prepare");
			if (overrides.prepareError !== undefined) throw overrides.prepareError;
			return { path: root, realPath: overrides.protectedRealPath ?? root };
		}),
		importSdk,
		aclMain,
		probePath: "C:\\pkg\\src\\win32\\mxc-probe.js",
		spawnSync: requestProbeSpawn,
		stderr,
	};
	return { calls, child, sdk, requestProbeSpawn, aclMain, stderr, deps };
}

describe("MXC runner argv", () => {
	it("parses every TS-seam flag and preserves command tokens verbatim", () => {
		expect(parseMxcArgs(runnerArgs([
			"--writable", "D:\\one",
			"--writable", "E:\\two",
			"--protected", "C:\\ws\\.pi",
			"--no-acl-fallback",
			"--probe-timeout", "1234",
		], ["node.exe", "--protected", "child-value", "--no-acl-fallback"]))).toEqual({
			workspace: "C:\\ws",
			temp: "C:\\temp",
			mode: "workspace-write",
			writables: ["D:\\one", "E:\\two"],
			protectedRoot: "C:\\ws\\.pi",
			noAclFallback: true,
			probeTimeoutMs: 1234,
			command: "node.exe",
			args: ["--protected", "child-value", "--no-acl-fallback"],
		});
		expect(parseMxcArgs(BASE_ARGS).noAclFallback).toBe(false);
		expect(parseMxcArgs(BASE_ARGS).protectedRoot).toBeUndefined();
		expect(parseMxcArgs(BASE_ARGS).probeTimeoutMs).toBe(5000);
	});

	it("rejects malformed argv before any command can run", () => {
		expect(() => parseMxcArgs(["--workspace", "C:\\ws"])).toThrow(/missing --temp/);
		expect(() => parseMxcArgs(["--no-acl-fallback", "yes", ...BASE_ARGS])).toThrow(/unknown argument: yes/);
		expect(() => parseMxcArgs(["--workspace", "C:\\ws", "--temp", "C:\\temp", "--mode", "bad", "--", "x"]))
			.toThrow(/unknown mode/);
		expect(() => parseMxcArgs(runnerArgs(["--probe-timeout", "0"]))).toThrow(/positive finite number/);
	});
});

describe("protected-root preparation", () => {
	it("creates a missing root and returns lexical plus real paths", () => {
		const mkdir = vi.fn();
		const lstat = vi.fn(() => ({ isDirectory: () => true, isSymbolicLink: () => false }));
		const realpath = vi.fn(() => "D:\\real\\.pi");
		expect(prepareProtectedRoot("C:/ws/.pi", { mkdir, lstat, realpath })).toEqual({
			path: "C:\\ws\\.pi",
			realPath: "D:\\real\\.pi",
		});
		expect(mkdir).toHaveBeenCalledWith("C:\\ws\\.pi", { recursive: true });
		expect(lstat).toHaveBeenCalledWith("C:\\ws\\.pi");
		expect(realpath).toHaveBeenCalledWith("C:\\ws\\.pi");
	});

	it("keeps a reparse point in place and adds its resolved target as an alias", () => {
		const mkdir = vi.fn();
		const lstat = vi.fn(() => ({ isDirectory: () => false, isSymbolicLink: () => true }));
		const realpath = vi.fn(() => "D:\\outside-target");
		expect(prepareProtectedRoot("C:\\ws\\.pi", { mkdir, lstat, realpath }).realPath).toBe("D:\\outside-target");
		expect(mkdir).toHaveBeenCalledOnce();
		expect(realpath).toHaveBeenCalledOnce();
	});

	it("fails closed for a non-directory, non-reparse object", () => {
		expect(() => prepareProtectedRoot("C:\\ws\\.pi", {
			mkdir: vi.fn(),
			lstat: vi.fn(() => ({ isDirectory: () => false, isSymbolicLink: () => false })),
			realpath: vi.fn(),
		})).toThrow(/not a directory or reparse point/);
	});
});

describe("MXC runner lifecycle and fallback", () => {
	it("probes host then request, inherits stdio, waits, disposes and preserves the exit code", async () => {
		const fixture = makeDeps({ protectedRealPath: "D:\\real\\.pi" });
		const code = await mxcRunnerMain(runnerArgs([
			"--writable", "E:\\extra",
			"--protected", "C:\\ws\\.pi",
			"--probe-timeout", "1234",
		]), fixture.deps as never);
		expect(code).toBe(23);
		expect(fixture.calls).toEqual(["prepare", "import", "host-probe", "request-probe", "spawn", "wait", "dispose"]);
		expect(fixture.sdk.spawnWithExtendedOptions).toHaveBeenCalledWith(expect.objectContaining({
			workingDirectory: "C:\\ws\\nested",
			filesystem: expect.objectContaining({
				readwritePaths: ["C:\\ws", "C:\\temp", "E:\\extra"],
				deniedPaths: ["C:\\ws\\.pi", "D:\\real\\.pi"],
			}),
		}), { stdio: "inherit" });
		expect(fixture.requestProbeSpawn).toHaveBeenCalledWith(
			process.execPath,
			["C:\\pkg\\src\\win32\\mxc-probe.js", "--request"],
			expect.objectContaining({
				timeout: 1234,
				encoding: "utf8",
				windowsHide: true,
				maxBuffer: 1024 * 1024,
			}),
		);
		const probeOptions = fixture.requestProbeSpawn.mock.calls[0][2];
		expect(JSON.parse(probeOptions.input)).toEqual(fixture.sdk.spawnWithExtendedOptions.mock.calls[0][0]);
		expect(fixture.aclMain).not.toHaveBeenCalled();
		expect(fixture.stderr.write).not.toHaveBeenCalled();
	});

	it("allows read-only in-process ACL fallback with only ACL-safe argv", async () => {
		const fixture = makeDeps({ importSdk: async () => { throw new Error("DLL missing"); } });
		const code = await mxcRunnerMain(READ_ONLY_ARGS, fixture.deps as never);
		expect(code).toBe(71);
		expect(fixture.aclMain).toHaveBeenCalledWith([
			"--workspace", "C:\\ws",
			"--temp", "C:\\temp",
			"--mode", "read-only",
			"--", "node.exe", "-e", "0",
		]);
		expect(fixture.stderr.write).not.toHaveBeenCalled();
	});

	it("handles host and request probe failures before spawn according to the fallback gate", async () => {
		const host = makeDeps({ hostProbe: { error: "host unavailable", warnings: [], probes: {} } });
		await expect(mxcRunnerMain(READ_ONLY_ARGS, host.deps as never)).resolves.toBe(71);
		expect(host.aclMain).toHaveBeenCalledOnce();
		expect(host.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();

		const readOnly = makeDeps({ requestProbe: { error: "policy incompatible", warnings: [], probes: {} } });
		await expect(mxcRunnerMain(READ_ONLY_ARGS, readOnly.deps as never)).resolves.toBe(71);
		expect(readOnly.aclMain).toHaveBeenCalledOnce();
		expect(readOnly.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();

		const protectedWrite = makeDeps({ requestProbe: { error: "policy incompatible", warnings: [], probes: {} } });
		await expect(mxcRunnerMain(runnerArgs(["--protected", "C:\\ws\\.pi"]), protectedWrite.deps as never)).resolves.toBe(127);
		expect(protectedWrite.aclMain).not.toHaveBeenCalled();
		expect(protectedWrite.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
		expect(protectedWrite.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/^windows-mxc-run: .*policy incompatible/));
	});

	it.each([
		["timeout", {
			error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }),
			status: null,
			stdout: "",
		}],
		["nonzero exit", { status: 17, stdout: "" }],
		["malformed output", { status: 0, stdout: "not json\n" }],
	] as const)("treats request-probe %s as pre-spawn failure in both modes", async (_name, requestProbeResult) => {
		const protectedWrite = makeDeps({ requestProbeResult });
		await expect(mxcRunnerMain(runnerArgs(["--protected", "C:\\ws\\.pi"]), protectedWrite.deps as never)).resolves.toBe(127);
		expect(protectedWrite.aclMain).not.toHaveBeenCalled();
		expect(protectedWrite.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();

		const readOnly = makeDeps({ requestProbeResult });
		await expect(mxcRunnerMain(READ_ONLY_ARGS, readOnly.deps as never)).resolves.toBe(71);
		expect(readOnly.aclMain).toHaveBeenCalledOnce();
		expect(readOnly.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
	});

	it("fails closed for preparation, import and host failures with a protected root even without the flag", async () => {
		const failures: Array<Parameters<typeof makeDeps>[0]> = [
			{ prepareError: new Error("protected root unavailable") },
			{ importSdk: async () => { throw new Error("DLL missing"); } },
			{ hostProbe: { error: "offline", warnings: [], probes: {} } },
		];
		for (const failure of failures) {
			const fixture = makeDeps(failure);
			await expect(mxcRunnerMain(runnerArgs(["--protected", "C:\\ws\\.pi"]), fixture.deps as never)).resolves.toBe(127);
			expect(fixture.aclMain).not.toHaveBeenCalled();
			expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
			expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringContaining("protected root requires MXC"));
		}
	});

	it("fails closed for --no-acl-fallback even without a protected root", async () => {
		const fixture = makeDeps({ importSdk: async () => { throw new Error("DLL missing"); } });
		await expect(mxcRunnerMain(runnerArgs(["--no-acl-fallback"]), fixture.deps as never)).resolves.toBe(127);
		expect(fixture.aclMain).not.toHaveBeenCalled();
		expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
	});

	it("fails closed with a protected root and --no-acl-fallback", async () => {
		const failures: Array<Parameters<typeof makeDeps>[0]> = [
			{ prepareError: new Error("protected root unavailable") },
			{ importSdk: async () => { throw new Error("DLL missing"); } },
			{ hostProbe: { error: "offline", warnings: [], probes: {} } },
		];
		for (const failure of failures) {
			const fixture = makeDeps(failure);
			await expect(mxcRunnerMain(runnerArgs([
				"--protected", "C:\\ws\\.pi",
				"--no-acl-fallback",
			]), fixture.deps as never)).resolves.toBe(127);
			expect(fixture.aclMain).not.toHaveBeenCalled();
			expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringContaining("fallback is disabled"));
		}
	});

	it("never retries through ACL after a spawn attempt, including wait failure", async () => {
		const spawn = makeDeps({ spawnError: new Error("spawn failed") });
		await expect(mxcRunnerMain(BASE_ARGS, spawn.deps as never)).resolves.toBe(127);
		expect(spawn.aclMain).not.toHaveBeenCalled();
		expect(spawn.sdk.spawnWithExtendedOptions).toHaveBeenCalledOnce();

		const wait = makeDeps({ waitError: new Error("wait failed") });
		await expect(mxcRunnerMain(BASE_ARGS, wait.deps as never)).resolves.toBe(127);
		expect(wait.aclMain).not.toHaveBeenCalled();
		expect(wait.child.dispose).toHaveBeenCalledOnce();
	});

	it("reports ACL fallback failures with the ACL signature", async () => {
		const fixture = makeDeps({ importSdk: async () => { throw new Error("DLL missing"); } });
		fixture.aclMain.mockRejectedValueOnce(new Error("grant failed"));
		await expect(mxcRunnerMain(READ_ONLY_ARGS, fixture.deps as never)).resolves.toBe(127);
		expect(fixture.stderr.write).toHaveBeenCalledWith("windows-acl-run: grant failed\n");
	});

	it.skipIf(process.platform !== "win32")("keeps absent project config protected when .pi contains extensions and preparation fails", async () => {
		const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-absent-project-config-")));
		const workspace = join(dir, "workspace");
		const temp = join(dir, "temp");
		const protectedRoot = join(workspace, CONFIG_DIR_NAME);
		const extension = join(protectedRoot, "extensions", "bootstrap.ts");
		mkdirSync(join(protectedRoot, "extensions"), { recursive: true });
		mkdirSync(temp);
		writeFileSync(extension, "export {};\n");
		vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
		resetSandboxConfigCache();
		try {
			const selected = { runner: "windows-mxc" as const, enforcement: "partial" as const };
			const resolution = resolveWorkspaceConfig({
				cwd: workspace,
				projectTrusted: true,
				platform: "win32",
				globalConfig: { ...DEFAULT_SANDBOX_CONFIG, mode: "workspace-write", probeTimeoutMs: 1234 },
				selected,
			});
			expect(resolution.projectState).toBe("absent");
			const confined = confine(["pwsh.exe", "-Command", "Write-Output should-not-run"], "workspace-write", workspace, {
				tempRoot: temp,
				probeTimeoutMs: resolution.config.probeTimeoutMs,
				selected,
				hooks: { windowsMxcRung: () => ({ node: "C:\\node.exe", runner: "C:\\mxc-runner.js", probe: "C:\\mxc-probe.js" }) },
			});
			expect(confined.argv).toContain("--protected");
			expect(confined.argv).toContain(protectedRoot);
			expect(confined.argv).toContain("--no-acl-fallback");

			const fixture = makeDeps({ prepareError: new Error("protected root preparation failed") });
			await expect(mxcRunnerMain(confined.argv.slice(2), fixture.deps as never)).resolves.toBe(127);
			expect(fixture.aclMain).not.toHaveBeenCalled();
			expect(fixture.sdk.spawnWithExtendedOptions).not.toHaveBeenCalled();
			expect(existsSync(extension)).toBe(true);
		} finally {
			vi.unstubAllEnvs();
			resetSandboxConfigCache();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns 127 with the MXC signature for malformed argv without invoking ACL", async () => {
		const fixture = makeDeps();
		await expect(mxcRunnerMain(["--workspace"], fixture.deps as never)).resolves.toBe(127);
		expect(fixture.aclMain).not.toHaveBeenCalled();
		expect(fixture.stderr.write).toHaveBeenCalledWith(expect.stringMatching(/^windows-mxc-run: missing value/));
	});
});

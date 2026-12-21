import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import {
	nodeExecutableOnPath,
	windowsAclAvailability,
	windowsAclBackend,
	windowsAclRunnerArgv,
} from "../../../src/backends/windows-acl";
import { resolveWindowsNode } from "../../../src/backends/windows-runtime";
import { windowsMxcBackend } from "../../../src/backends/windows-mxc";
import { prefixOf, readOnly as ro, TEMP, WS, workspaceWrite as wsWrite } from "./helpers";

describe("windowsAclAvailability", () => {
	it("requires a runner file, a resolvable koffi, and a node executable", () => {
		const dir = mkdtempSync(join(tmpdir(), "sbx-rung-"));
		const runner = join(dir, "runner.js");
		writeFileSync(runner, "// runner\n");
		expect(windowsAclAvailability({ nodeExecutable: "C:\\node.exe", windowsRunnerPath: runner, koffiResolvable: () => true }))
			.toEqual({ node: "C:\\node.exe", runner });
		expect(windowsAclAvailability({ nodeExecutable: "C:\\node.exe", windowsRunnerPath: runner, koffiResolvable: () => false })).toBeUndefined();
		expect(windowsAclAvailability({ nodeExecutable: undefined, windowsRunnerPath: runner, koffiResolvable: () => true })).toBeUndefined();
		expect(windowsAclAvailability({ nodeExecutable: "C:\\node.exe", windowsRunnerPath: join(dir, "missing.js"), koffiResolvable: () => true })).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
	});

	it.skipIf(process.versions.bun !== undefined)("keeps the Node runtime execPath ahead of the PATH fallback", () => {
		const dir = mkdtempSync(join(tmpdir(), "sbx-execpath-"));
		const runner = join(dir, "runner.js");
		writeFileSync(runner, "// runner\n");
		// 真实 Node 运行时（非 bun）不需要 PATH 上的 node.exe。
		expect(windowsAclAvailability({ windowsRunnerPath: runner, koffiResolvable: () => true })).toEqual({
			node: process.execPath,
			runner,
		});
		rmSync(dir, { recursive: true, force: true });
	});

	it("resolveWindowsNode treats an own nodeExecutable property as authoritative", () => {
		expect(resolveWindowsNode({ nodeExecutable: "C:\\custom\\node.exe" })).toBe("C:\\custom\\node.exe");
		expect(resolveWindowsNode({ nodeExecutable: undefined })).toBeUndefined();
	});

	/**
	 * bun / 打包运行时的回退：候选来自共享 PATH 枚举器（win32 语义），逐项走 exists 验收，
	 * 跳过不存在的候选，首个有效候选列即停。注入 env/exists 只为不依赖宿主 PATH 与真实
	 * Windows 文件系统；生产调用不传参。
	 */
	describe("nodeExecutableOnPath", () => {
		it("checks every shared candidate with exists and stops at the first hit", () => {
			const probed: string[] = [];

			const found = nodeExecutableOnPath({
				env: { PATH: ["C:\\missing", "C:\\tools", "C:\\later"].join(";") },
				exists: (path) => {
					probed.push(path);
					return path === win32.join("C:\\tools", "node.exe");
				},
			});

			expect(found).toBe(win32.join("C:\\tools", "node.exe"));
			// node.exe 已带扩展名：每个目录一个候选，命中即停，不会再探后面的目录。
			expect(probed).toEqual([win32.join("C:\\missing", "node.exe"), win32.join("C:\\tools", "node.exe")]);
		});

		it("returns undefined after probing every candidate when none exists", () => {
			const probed: string[] = [];

			const found = nodeExecutableOnPath({
				env: { PATH: ["C:\\a", "C:\\b"].join(";") },
				exists: (path) => {
					probed.push(path);
					return false;
				},
			});

			expect(found).toBeUndefined();
			expect(probed).toEqual([win32.join("C:\\a", "node.exe"), win32.join("C:\\b", "node.exe")]);
		});
	});
});

describe("windowsAclRunnerArgv", () => {
	const availability = { node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" };

	it("prefixes node/runner and pins workspace, the session temp root and mode", () => {
		expect(windowsAclRunnerArgv(wsWrite, availability)).toEqual([
			"C:\\node.exe",
			"C:\\pkg\\src\\win32\\runner.js",
			"--workspace",
			WS,
			"--temp",
			TEMP,
			"--mode",
			"workspace-write",
		]);
		expect(windowsAclRunnerArgv(ro, availability).slice(-2)).toEqual(["--mode", "read-only"]);
	});

	it("ignores protectedProjectRoot in the runner argv", () => {
		expect(windowsAclRunnerArgv({ ...wsWrite, protectedProjectRoot: `${WS}/.pi` }, availability))
			.toEqual(windowsAclRunnerArgv(wsWrite, availability));
	});

	it("emits every configured --writable root in workspace-write and none in read-only", () => {
		const extras = { ...wsWrite, extraRoots: ["/srv/a", "/srv/b"] };
		expect(windowsAclRunnerArgv(extras, availability)).toEqual([
			availability.node, availability.runner, "--workspace", WS, "--temp", TEMP,
			"--writable", "/srv/a", "--writable", "/srv/b", "--mode", "workspace-write",
		]);
		expect(prefixOf(windowsAclBackend, extras, { windowsAclRung: () => availability })).toContain("--writable");
		expect(windowsAclRunnerArgv({ ...ro, extraRoots: ["/srv/a"] }, availability)).not.toContain("--writable");
	});
});

describe("windowsAclBackend", () => {
	it("prepare takes the hook verdict as authoritative and otherwise fails with the unavailable detail", () => {
		const availability = { node: "C:\\node.exe", runner: "C:\\pkg\\src\\win32\\runner.js" };
		expect(prefixOf(windowsAclBackend, ro, { windowsAclRung: () => availability })).toEqual(windowsAclRunnerArgv(ro, availability));
		expect(windowsAclBackend.prepare({ windowsAclRung: () => undefined })).toEqual({
			ok: false,
			detail: "win32 runner is not resolvable (missing runner file, koffi, or a node executable)",
		});
	});

	it("declares the partial enforcement, the four denial dialects, and the exit-127 failure gate", () => {
		expect(windowsAclBackend.enforcement).toBe("partial");
		expect(windowsAclBackend.denialSignatures).toEqual([
			"access is denied", "access to the path", "permission denied", "operation not permitted",
		]);
		expect(windowsAclBackend.failureRules).toEqual([{ allowedExitCodes: [127], fatalSignatures: ["windows-acl-run: "] }]);
	});

	it("shares the Windows tool-storage wording with MXC and points users to extraWritableDirs", () => {
		expect(windowsAclBackend.toolStorageStatusLine).toBe(windowsMxcBackend.toolStorageStatusLine);
		expect(windowsAclBackend.toolStorageIgnoredWarning).toBe(windowsMxcBackend.toolStorageIgnoredWarning);
		expect(windowsAclBackend.toolStorageIgnoredWarning).toContain("extraWritableDirs");
		expect(windowsAclBackend.toolStorageIgnoredWarning).not.toMatch(/low integrity/i);
		expect(windowsMxcBackend.toolStorageIgnoredWarning).not.toMatch(/low integrity/i);
	});

	it("does not support project config because it has no nested deny ACL yet", () => {
		expect(windowsAclBackend.supportsProjectConfig).toBe(false);
	});

	it("grants configured dirs on both sides, with no file-tools-only suffix or Low-label rationale", () => {
		expect(windowsAclBackend.processExtraRoots).toEqual({ toolStorage: false, configuredDirs: true });
		expect(windowsAclBackend.fenceExtraRoots).toEqual({ toolStorage: false, configuredDirs: true });
		expect(windowsAclBackend.extraWritableStatusSuffix).toBeUndefined();
		expect(windowsAclBackend.discoversGpuDevices).toBe(false);
	});
});

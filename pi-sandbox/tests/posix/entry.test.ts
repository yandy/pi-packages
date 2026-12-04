// pi-sandbox/tests/posix/entry.test.ts
/**
 * Off-Windows mirrors of the two real entries in `tests/win32/entry.test.ts`.
 *
 * 入口是真实进程：它在 argv 校验之后就会解析 Win32 绑定表，非 Windows 上必须 fail-closed，
 * 所以这两条只能在非 Windows 上验证；Windows 上本目录被 `vitest.config.ts` 整目录排除。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_FAILURE_EXIT, RUNNER_SIGNATURE } from "../../src/win32/cli.js";

const RELEASE = fileURLToPath(new URL("../../src/win32/release.js", import.meta.url));

// requireDirectory 走真实文件系统：workspace / --temp 根必须是真实存在的目录，
// 否则失败的会是 argv 校验而不是「非 Windows 上没有 Win32 绑定表」这一条契约。
let root = "";
let WS = "";
let TMP = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sandbox-posix-entry-"));
	WS = mkdtempSync(join(root, "ws-"));
	TMP = mkdtempSync(join(root, "tmp-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("real entry points off Windows", () => {
	it("runs main through a symlinked entry point (realpath guard)", () => {
		const runner = fileURLToPath(new URL("../../src/win32/runner.js", import.meta.url));
		const symlink = join(root, "runner-symlink.js");
		symlinkSync(runner, symlink);
		const result = spawnSync(
			process.execPath,
			[symlink, "--workspace", WS, "--temp", TMP, "--mode", "read-only", "--", "pwsh"],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(RUNNER_FAILURE_EXIT);
		expect(result.stderr).toContain(`${RUNNER_SIGNATURE}: `);
	});

	it("fails closed with the signature line", () => {
		const result = spawnSync(process.execPath, [RELEASE, tmpdir()], { encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr.startsWith("windows-acl-release: ")).toBe(true);
	});
});

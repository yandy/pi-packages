// pi-sandbox/tests/win32/entry.test.ts
/**
 * The two real-entry contracts, moved out of `tests/unit/win32/runner.test.ts`
 * and `tests/unit/win32/release.test.ts` so that a real child process lives in the
 * Windows-only directory instead of behind a per-case platform guard.
 *
 * Both entries are spawned (never imported): they resolve the Win32 binding
 * table before doing anything, so their exit codes and output contract can only
 * be observed on Windows. The off-Windows mirrors live in
 * `tests/posix/entry.test.ts`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_FAILURE_EXIT, RUNNER_SIGNATURE } from "../../src/win32/cli.js";

const RELEASE = fileURLToPath(new URL("../../src/win32/release.js", import.meta.url));

// 入口是真实进程：--temp 必须指到真实存在的目录，缺 workspace、放过期夹具都要有自己的根。
let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sandbox-win32-entry-"));
	// The one temp root above is also the `--temp` root of the runner case.
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("real entry points", () => {
	it("prints exactly one signature line and exits 127 as the entry point", () => {
		const runner = fileURLToPath(new URL("../../src/win32/runner.js", import.meta.url));
		const missing = join(root, "missing-workspace");
		const result = spawnSync(process.execPath, [runner, "--workspace", missing, "--temp", root, "--mode", "read-only", "--", "echo"], { encoding: "utf8" });
		expect(result.status).toBe(RUNNER_FAILURE_EXIT);
		expect(result.stderr).toBe(`${RUNNER_SIGNATURE}: --workspace is not an existing directory: ${missing}\n`);
	});

	it("mirrors the exit code and prints one JSON line as the entry point", () => {
		const plain = join(root, "plain-"); mkdirSync(plain);
		const result = spawnSync(process.execPath, [RELEASE, plain], { encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(JSON.parse(result.stdout.trim())).toEqual({ path: realpathSync.native(plain), error: "not a sandbox authorization root" });
	});
});

// pi-sandbox/tests/posix/confine.test.ts
/**
 * The two `confine` cases that only hold on POSIX: they hand a symlinked
 * workspace / session temp root to `confine` and assert the profile carries the
 * realpath spelling. Creating a symlink needs a privilege on Windows, so the
 * platform requirement is answered by this directory (Windows excludes
 * `tests/posix/**` in `vitest.config.ts`) instead of by a per-case guard.
 * The Windows-side link/junction resolution lives in `tests/win32/e2e.test.ts`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confine } from "../../src/confine";

const noGpuDevices = () => [] as const;
/** 会话 temp 根（spec 2026-12-02 §2）：由 confine 调用方显式传入，profile 按真实路径授予。 */
const TEMP = "/session/temp";

describe("confine", () => {
	it("canonicalizes the workspace root before building the profile", () => {
		// mkdtemp 真实目录 + symlink 根（dir/real 与 dir/link→real）：旧版传 /tmp 在多数系统上
		// 已是 canonical，去掉 canonicalPath 的变异照样绿；symlink 根让断言真正承重。
		const dir = mkdtempSync(join(tmpdir(), "confine-"));
		try {
			mkdirSync(join(dir, "real"));
			symlinkSync(join(dir, "real"), join(dir, "link"));
			const realRoot = realpathSync.native(join(dir, "real"));
			const result = confine(["true"], "workspace-write", join(dir, "link"), {
				tempRoot: TEMP,
				selected: { runner: "bwrap", enforcement: "full" },
				hooks: { discoverGpuDevices: noGpuDevices },
			});
			// bwrap 的 workspace bind 是「源=目标」对（--bind <root> <root>）：两处都必须是
			// realpath，symlink 拼写不得残留在 argv（去掉 canonicalPath 的变异下两断言皆红）。
			const bindIdx = result.argv.indexOf(realRoot);
			expect(bindIdx).toBeGreaterThan(-1);
			expect(result.argv[bindIdx + 1]).toBe(realRoot);
			expect(result.argv).not.toContain(join(dir, "link"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("canonicalizes the session temp root before building the profile", () => {
		// 同上：tempRoot 经 symlink 拼写传入，argv 里的 bind 必须是 realpath。工作区另用一个真实目录，
		// 让「temp 根的 bind」与「工作区的 bind」在 argv 里各自可辨。
		const dir = mkdtempSync(join(tmpdir(), "confine-"));
		try {
			mkdirSync(join(dir, "real"));
			mkdirSync(join(dir, "ws"));
			symlinkSync(join(dir, "real"), join(dir, "link"));
			const realTemp = realpathSync.native(join(dir, "real"));
			const realWs = realpathSync.native(join(dir, "ws"));
			const result = confine(["true"], "workspace-write", realWs, {
				tempRoot: join(dir, "link"),
				selected: { runner: "bwrap", enforcement: "full" },
				hooks: { discoverGpuDevices: noGpuDevices },
			});
			expect(result.argv).toEqual([
				"bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
				"--bind", realTemp, realTemp, "--bind", realWs, realWs,
				"--tmpfs", join(realWs, ".pi"), "--remount-ro", join(realWs, ".pi"), "--", "true",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

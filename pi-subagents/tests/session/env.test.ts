import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectEnv } from "../../src/session/env";
import type { ShellExec } from "../../src/types";

/**
 * 子进程的 git 环境：剔除所有继承的 `GIT_*` 变量。
 *
 * git 优先采用 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` / `GIT_CONFIG_*` 等变量，
 * 外层进程（例如带着这些变量的 shell）运行测试时，一条 `git init` 就会写进宿主的真实仓库，
 * 在那里留下 `core.worktree`、`[user]`、分支和提交。测试必须从干净的 git 环境出发。
 */
function gitEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

/**
 * 在 `cwd` 建一个带空提交的临时仓库；`branch` 非空时先切到该分支。
 *
 * 身份写在仓库本地 `user.name` / `user.email` —— 不依赖宿主的 `~/.gitconfig`（CI runner 上没有）。
 */
function initTempRepo(cwd: string, branch?: string): void {
	const steps = ["git init", "git config user.email test@test.com", "git config user.name Test"];
	if (branch !== undefined) steps.push(`git checkout -b ${branch}`);
	steps.push("git commit --allow-empty -m init");
	execSync(steps.join(" && "), { cwd, stdio: "pipe", env: gitEnv() });
}

/** ShellExec stub that shells out via child_process. */
function mockExec(): ShellExec {
	return async (command, args, options) => {
		try {
			const stdout = execSync(`${command} ${args.join(" ")}`, {
				cwd: options?.cwd,
				env: gitEnv(),
				encoding: "utf-8",
				stdio: ["pipe", "pipe", "pipe"],
				timeout: options?.timeout,
			});
			return { stdout, stderr: "", code: 0 };
		} catch (err: any) {
			return { stdout: "", stderr: err.stderr ?? "", code: err.status ?? 1 };
		}
	};
}

describe("detectEnv", () => {
	it("detects git repo in current project", async () => {
		const env = await detectEnv(mockExec(), process.cwd());
		expect(env.isGitRepo).toBe(true);
		expect(env.platform).toBe(process.platform);
	});

	it("returns branch name when on a branch", async () => {
		// Create a temp repo on a known branch to test branch detection
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-branch-"));
		try {
			initTempRepo(tmpDir, "test-branch");
			const env = await detectEnv(mockExec(), tmpDir);
			expect(env.isGitRepo).toBe(true);
			expect(env.branch).toBe("test-branch");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("ignores GIT_DIR / GIT_WORK_TREE inherited from the parent process", async () => {
		// 外层 shell 带着 git 环境变量运行测试时（沙箱里的会话进程就会这样），
		// 不隔离的 `git init` 会写进宿主的真实仓库：留下 core.worktree、[user]、分支和提交。
		const hostDir = mkdtempSync(join(tmpdir(), "pi-env-host-"));
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-branch-"));
		try {
			execSync("git init", { cwd: hostDir, stdio: "pipe", env: gitEnv() });
			const hostConfig = join(hostDir, ".git", "config");
			const before = readFileSync(hostConfig, "utf-8");
			process.env.GIT_DIR = join(hostDir, ".git");
			process.env.GIT_WORK_TREE = tmpDir;
			try {
				initTempRepo(tmpDir);
			} finally {
				delete process.env.GIT_DIR;
				delete process.env.GIT_WORK_TREE;
			}
			expect(existsSync(join(tmpDir, ".git"))).toBe(true);
			expect(readFileSync(hostConfig, "utf-8")).toBe(before);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
			rmSync(hostDir, { recursive: true, force: true });
		}
	});

	it("detects non-git directory", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-test-"));
		try {
			const env = await detectEnv(mockExec(), tmpDir);
			expect(env.isGitRepo).toBe(false);
			expect(env.branch).toBe("");
			expect(env.platform).toBe(process.platform);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { resolveCheckTarget } from "../../scripts/lib/check-target.ts";
import { readWorkspaceDirs } from "../../scripts/lib/workspaces.ts";

const tempRoots: string[] = [];
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const checkScript = join(repoRoot, "scripts", "check.ts");

function runCheck(args: string[], cwd = repoRoot) {
	return spawnSync(process.execPath, [checkScript, ...args], {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
	});
}

function makeRepo(): string {
	const repoRoot = mkdtempSync(join(tmpdir(), "pi-check-target-"));
	tempRoots.push(repoRoot);
	writeFileSync(join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - app\n  - missing\n");
	mkdirSync(join(repoRoot, "app"));
	writeFileSync(join(repoRoot, "app", "package.json"), JSON.stringify({ name: "app" }));
	return repoRoot;
}

afterEach(() => {
	for (const repoRoot of tempRoots.splice(0)) rmSync(repoRoot, { recursive: true, force: true, maxRetries: 3 });
});

describe("resolveCheckTarget", () => {
	it("defaults to the all-workspaces target even from a package cwd", () => {
		const repoRoot = makeRepo();

		expect(resolveCheckTarget(repoRoot, join(repoRoot, "app"), undefined)).toBe(".");
	});

	it("maps an explicit dot at the repository root to the all-workspaces target", () => {
		const repoRoot = makeRepo();

		expect(resolveCheckTarget(repoRoot, repoRoot, ".")).toBe(".");
	});

	it("maps an explicit dot in a package cwd to that workspace", () => {
		const repoRoot = makeRepo();

		expect(resolveCheckTarget(repoRoot, join(repoRoot, "app"), ".")).toBe("app");
	});

	it("accepts a workspace directory relative to the repository root", () => {
		const repoRoot = makeRepo();

		expect(resolveCheckTarget(repoRoot, repoRoot, "app")).toBe("app");
	});

	it("rejects a target outside the repository", () => {
		const repoRoot = makeRepo();

		expect(() => resolveCheckTarget(repoRoot, repoRoot, "../outside")).toThrow();
	});

	it("rejects a directory that is not a registered workspace", () => {
		const repoRoot = makeRepo();

		expect(() => resolveCheckTarget(repoRoot, repoRoot, "unknown")).toThrow();
	});

	it("rejects a registered target whose package manifest is missing", () => {
		const repoRoot = makeRepo();

		expect(() => resolveCheckTarget(repoRoot, repoRoot, "missing")).toThrow(/package\.json/);
	});
});

describe("readWorkspaceDirs target selection", () => {
	it("does not require manifests from unselected workspaces", () => {
		const fixture = makeRepo();

		expect(readWorkspaceDirs(fixture, { target: "app" })).toEqual(["app"]);
	});
});

describe("check CLI target", () => {
	it("checks only the named workspace from the repository root", () => {
		const result = runCheck(["host-deps", "--target", "pi-shared"]);
		const output = `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ""}`;

		expect(result.status, output).toBe(0);
		expect(result.stdout).toContain("检查通过：1 个 workspace");
	});

	it("resolves a dot target from the package cwd", () => {
		const result = runCheck(["host-deps", "--target", "."], join(repoRoot, "pi-shared"));
		const output = `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ""}`;

		expect(result.status, output).toBe(0);
		expect(result.stdout).toContain("检查通过：1 个 workspace");
	});

	it("runs every custom check through the all subcommand", () => {
		const result = runCheck(["all", "--target", "pi-shared"]);
		const output = `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ""}`;

		expect(result.status, output).toBe(0);
		expect(result.stdout).toContain("依赖声明检查通过");
		expect(result.stdout).toContain("宿主提供包检查通过");
		expect(result.stdout).toContain("LICENSE 约定校验通过");
		expect(result.stdout).toContain("共享包依赖检查通过");
		expect(result.stdout).toContain("跳过：pi-shared");
	});

	it("fails for an unknown target instead of scanning every workspace", () => {
		const result = runCheck(["host-deps", "--target", "unknown"]);
		const output = `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ""}`;

		expect(result.status).not.toBe(0);
		expect(output).toContain("未知 target");
	});
});

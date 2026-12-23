import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveCheckTarget } from "../../scripts/lib/check-target.ts";
import { readWorkspaceDirs } from "../../scripts/lib/workspaces.ts";

const tempRoots: string[] = [];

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
});

describe("readWorkspaceDirs target selection", () => {
	it("does not require manifests from unselected workspaces", () => {
		const repoRoot = makeRepo();

		expect(readWorkspaceDirs(repoRoot, { target: "app" })).toEqual(["app"]);
	});
});

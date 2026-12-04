// pi-sandbox/tests/posix/tool-storage-materialize.test.ts
/**
 * The `materializeToolStorageRoots` cases that only hold on POSIX: every one of
 * them builds a real symlink and asserts the resolved target / the credential
 * boundary behind it. Creating a symlink needs a privilege on Windows, so the
 * platform requirement is answered by this directory (Windows excludes
 * `tests/posix/**` in `vitest.config.ts`) instead of by a per-case guard.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolStoragePlan } from "../../src/tool-storage/detect";
import {
	materializeToolStorageRoots,
	resetToolStorageWarnings,
	unsafeToolStorageRoot,
} from "../../src/tool-storage/materialize";

let dir: string;
let home: string;
let agentDir: string;
let workspace: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tool-storage-materialize-"));
	home = join(dir, "home");
	agentDir = join(dir, "agent");
	workspace = join(dir, "workspace");
	for (const path of [home, agentDir, workspace]) mkdirSync(path, { recursive: true });
	resetToolStorageWarnings();
});

afterEach(() => {
	resetToolStorageWarnings();
	rmSync(dir, { recursive: true, force: true });
});

function plan(paths: string[], overrides: Partial<ToolStoragePlan> = {}): ToolStoragePlan {
	return {
		// Fixture paths come from the host's path module, so the platform must match the host.
		platform: process.platform === "win32" ? "win32" : "linux",
		home,
		agentDir,
		workspaceRoot: workspace,
		sharedRoots: [home],
		profiles: [],
		roots: paths.map((path) => ({ profile: "uv", path })),
		...overrides,
	};
}

describe("materializeToolStorageRoots", () => {
	it("deduplicates a symlink onto its safe real directory", () => {
		const real = join(dir, "storage");
		const link = join(dir, "storage-link");
		mkdirSync(real);
		symlinkSync(real, link);
		expect(materializeToolStorageRoots(plan([link, real]), { warn: () => {} })).toEqual([realpathSync.native(real)]);
	});

	it("rejects a safe-looking symlink whose real target is a credential directory", () => {
		const target = join(home, ".ssh");
		const link = join(dir, "safe-looking-cache");
		mkdirSync(target);
		symlinkSync(target, link);
		expect(unsafeToolStorageRoot(link, plan([]))).toBeNull();
		expect(materializeToolStorageRoots(plan([link]), { warn: () => {} })).toEqual([]);
	});

	it("rejects a dangerous symlink ancestor before creating a missing leaf", () => {
		const target = join(home, ".ssh");
		const link = join(dir, "credential-link");
		const missingLeaf = join(link, "cache");
		mkdirSync(target);
		symlinkSync(target, link);
		const mkdir = vi.fn((path: string) => mkdirSync(path, { recursive: true }));
		expect(materializeToolStorageRoots(plan([missingLeaf]), {
			mkdir: mkdir as unknown as typeof mkdirSync,
			warn: () => {},
		})).toEqual([]);
		expect(mkdir).not.toHaveBeenCalled();
		expect(exists(join(target, "cache"))).toBe(false);
	});

	it("rejects the real target of a credential directory that is itself a symlink", () => {
		const realCredentials = join(dir, "real-credentials");
		mkdirSync(realCredentials);
		symlinkSync(realCredentials, join(home, ".ssh"));
		expect(materializeToolStorageRoots(plan([realCredentials]), { warn: () => {} })).toEqual([]);
	});

	it("checks real targets against a symlinked home and agent directory", () => {
		const realHome = join(dir, "real-home");
		const realAgent = join(dir, "real-agent");
		const linkedHome = join(dir, "linked-home");
		const linkedAgent = join(dir, "linked-agent");
		mkdirSync(join(realHome, ".ssh"), { recursive: true });
		mkdirSync(realAgent);
		symlinkSync(realHome, linkedHome);
		symlinkSync(realAgent, linkedAgent);
		const credentials = join(dir, "credentials-cache");
		const agentCache = join(dir, "agent-cache");
		symlinkSync(join(realHome, ".ssh"), credentials);
		symlinkSync(realAgent, agentCache);
		const symlinkedPlan = plan([credentials, agentCache], { home: linkedHome, agentDir: linkedAgent });
		expect(materializeToolStorageRoots(symlinkedPlan, { warn: () => {} })).toEqual([]);
	});
});

function exists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writableRoots } from "../../src/policy";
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

describe("automatic materialization capability", () => {
	it("is a no-op for a Windows plan and never calls mkdir", () => {
		const mkdir = vi.fn();
		const windowsPlan = plan(["C:\\Users\\Alice\\AppData\\Local\\uv\\cache"], {
			platform: "win32",
			home: "C:\\Users\\Alice",
			agentDir: "C:\\Users\\Alice\\.pi\\agent",
			workspaceRoot: "D:\\work\\project",
			sharedRoots: ["C:\\Users\\Alice\\AppData\\Local"],
		});
		expect(
			materializeToolStorageRoots(windowsPlan, {
				mkdir: mkdir as unknown as typeof mkdirSync,
				warn: () => {},
			}),
		).toEqual([]);
		expect(mkdir).not.toHaveBeenCalled();
	});
});

describe("explicit extra writable roots", () => {
	it("remain in the writable policy independently of automatic storage materialization", () => {
		const explicit = join(dir, "explicit-tool-cache");
		mkdirSync(explicit);
		const roots = writableRoots("workspace-write", workspace, join(dir, "session"), [explicit]);
		expect(roots).toContain(realpathSync.native(explicit));
	});
});

describe("unsafeToolStorageRoot", () => {
	it("rejects filesystem roots, home and its ancestors, but allows a normal child", () => {
		expect(unsafeToolStorageRoot("/", plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(dir, plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(home, plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(join(home, ".cache", "uv"), plan([]))).toBeNull();
	});

	it("rejects the agent directory, its children and ancestors on path boundaries", () => {
		expect(unsafeToolStorageRoot(agentDir, plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(join(agentDir, "cache"), plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(dir, plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(`${agentDir}-cache`, plan([]))).toBeNull();
	});

	it("rejects a shared base itself but permits its named tool child", () => {
		const shared = join(dir, "shared");
		expect(unsafeToolStorageRoot(shared, plan([], { sharedRoots: [shared] }))).not.toBeNull();
		expect(unsafeToolStorageRoot(join(shared, "uv"), plan([], { sharedRoots: [shared] }))).toBeNull();
	});

	it.each([".ssh", ".aws", ".gnupg", ".docker", ".kube", ".config", ".pi"])("rejects %s and its children", (name) => {
		expect(unsafeToolStorageRoot(join(home, name), plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(join(home, name, "cache"), plan([]))).not.toBeNull();
		expect(unsafeToolStorageRoot(join(home, `${name}-cache`), plan([]))).toBeNull();
	});

	it("rejects relative paths", () => {
		expect(unsafeToolStorageRoot("cache/uv", plan([]))).not.toBeNull();
	});

	it("uses Windows case-insensitive, separator-insensitive containment", () => {
		const windowsPlan = plan([], {
			platform: "win32",
			home: "C:\\Users\\Alice",
			agentDir: "C:\\Users\\Alice\\.pi\\agent",
			workspaceRoot: "D:\\work\\project",
			sharedRoots: ["C:\\Users\\Alice\\AppData\\Local"],
		});
		expect(unsafeToolStorageRoot("C:\\", windowsPlan)).not.toBeNull();
		expect(unsafeToolStorageRoot("c:/users/alice", windowsPlan)).not.toBeNull();
		expect(unsafeToolStorageRoot("C:/Users/Alice/AppData/Local", windowsPlan)).not.toBeNull();
		expect(unsafeToolStorageRoot("C:\\Users\\Alice\\.config\\tool", windowsPlan)).not.toBeNull();
		expect(unsafeToolStorageRoot("C:\\Users\\Alice\\AppData\\Local\\uv\\cache", windowsPlan)).toBeNull();
		expect(unsafeToolStorageRoot("D:\\cache", windowsPlan)).toBeNull();
	});
});

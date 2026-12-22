// POSIX-only detection guarantees: executable bits and XDG runtime ownership/mode.
/**
 * The tool storage detection cases that only hold on POSIX: they depend on the
 * POSIX executable bit, on the absence of `PATHEXT`-style fallback, or on the
 * ownership / mode checks of `usablePnpmRuntimeRoot`. The platform requirement
 * is answered by this directory (Windows excludes `tests/posix/**` in
 * `vitest.config.ts`) instead of by a per-case guard.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	detectToolStorage,
	usablePnpmRuntimeRoot,
	type ToolStorageDetectDeps,
} from "../../src/tool-storage/detect";

let dir: string;
let home: string;
let agentDir: string;
let workspace: string;
let bin: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tool-storage-detect-"));
	home = join(dir, "home");
	agentDir = join(dir, "agent");
	workspace = join(dir, "workspace");
	bin = join(dir, "bin");
	for (const path of [home, agentDir, workspace, bin]) mkdirSync(path, { recursive: true });
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function detect(env: NodeJS.ProcessEnv, deps: ToolStorageDetectDeps = {}) {
	return detectToolStorage(workspace, { env, home, agentDir, uid: 1000, ...deps });
}

describe("tool storage detection", () => {
	it("does not search the workspace when POSIX PATH is missing", () => {
		const path = join(workspace, "uv");
		writeFileSync(path, "");
		chmodSync(path, 0o755);

		expect(detect({}).profiles).toEqual([]);
	});

	it("does not treat a non-executable POSIX file as a PATH entry", () => {
		const path = join(bin, "uv");
		writeFileSync(path, "");
		chmodSync(path, 0o644);
		expect(detect({ PATH: bin }).profiles).toEqual([]);
	});
});

describe("usablePnpmRuntimeRoot", () => {
	it("accepts only an absolute, owned, accessible, non-group/world-writable POSIX directory", () => {
		const uid = process.getuid?.() ?? null;
		if (uid === null) return;
		const runtime = join(dir, "runtime");
		mkdirSync(runtime, { mode: 0o700 });
		expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: runtime }, "linux", uid)).toBe(runtime);
		expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: runtime }, "linux", uid + 1)).toBeNull();
		expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: runtime }, "linux", null)).toBeNull();
		expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: "relative" }, "linux", uid)).toBeNull();
		expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: join(dir, "missing") }, "linux", uid)).toBeNull();
		for (const mode of [0o777, 0o770, 0o500, 0o600]) {
			chmodSync(runtime, mode);
			expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: runtime }, "linux", uid)).toBeNull();
		}
	});
});

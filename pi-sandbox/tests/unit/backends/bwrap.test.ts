import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawnSync: spawnSyncMock }));

import { bwrapBackend, bwrapProfileArgs, defaultProbeBwrap } from "../../../src/backends/bwrap";
import { ProtectedRootUnsafeError } from "../../../src/protected";
import { readOnly as ro, TEMP, WS, workspaceWrite as wsWrite } from "./helpers";

describe("bwrapProfileArgs", () => {
	it("read-only: ro-bind root, dev, pid namespace, die-with-parent", () => {
		expect(bwrapProfileArgs(ro)).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
		]);
	});
	it("binds GPU devices immediately after the private dev mount", () => {
		const gpuDevices = ["/dev/nvidia0", "/dev/dri"];
		expect(bwrapProfileArgs({ ...ro, gpuDevices })).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev",
			"--dev-bind-try", "/dev/nvidia0", "/dev/nvidia0",
			"--dev-bind-try", "/dev/dri", "/dev/dri",
			"--unshare-pid", "--proc", "/proc", "--die-with-parent",
		]);
	});
	it("workspace-write binds the session temp root and the workspace rw, verbatim", () => {
		expect(bwrapProfileArgs(wsWrite)).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
			"--bind", TEMP, TEMP, "--bind", WS, WS,
		]);
	});
	it("paths with spaces/quotes/backslashes pass through as single argv entries (no shell quoting)", () => {
		const weird = { mode: "workspace-write" as const, workspaceRoot: `/a b/"c"\\d`, tempRoot: TEMP };
		const args = bwrapProfileArgs(weird);
		expect(args.slice(-2)).toEqual([`/a b/"c"\\d`, `/a b/"c"\\d`]);
	});
	it("每个额外根一条 rw bind，仅 workspace-write", () => {
		const extras = { ...wsWrite, extraRoots: ["/srv/a", "/srv/b"] };
		expect(bwrapProfileArgs(extras)).toEqual([
			"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent",
			"--bind", TEMP, TEMP, "--bind", WS, WS,
			"--bind", "/srv/a", "/srv/a", "--bind", "/srv/b", "/srv/b",
		]);
		expect(bwrapProfileArgs({ ...ro, extraRoots: ["/srv/a"] })).toEqual(bwrapProfileArgs(ro));
	});
});

describe("protected project config root", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bwrap-protected-"));
	});

	it("ro-binds an existing root after every rw bind", () => {
		const pi = join(dir, ".pi");
		mkdirSync(pi);
		const args = bwrapProfileArgs({
			...wsWrite,
			workspaceRoot: dir,
			extraRoots: [join(dir, "extra")],
			protectedProjectRoot: pi,
		});
		expect(args.slice(-3)).toEqual(["--ro-bind", pi, pi]);
		expect(args.lastIndexOf("--bind")).toBeLessThan(args.lastIndexOf("--ro-bind"));
	});

	it("uses a read-only tmpfs when the root is missing", () => {
		const pi = join(dir, ".pi");
		const args = bwrapProfileArgs({ ...wsWrite, workspaceRoot: dir, protectedProjectRoot: pi });
		expect(args.slice(-4)).toEqual(["--tmpfs", pi, "--remount-ro", pi]);
	});

	it("does not inspect or append protection in read-only mode", () => {
		const pi = join(dir, "missing", ".pi");
		expect(bwrapProfileArgs({ ...ro, protectedProjectRoot: pi })).toEqual(bwrapProfileArgs(ro));
	});

	it("fails closed when the root is a symlink", () => {
		const pi = join(dir, ".pi");
		const target = join(dir, "target");
		mkdirSync(target);
		symlinkSync(target, pi, "dir");
		expect(() => bwrapProfileArgs({ ...wsWrite, workspaceRoot: dir, protectedProjectRoot: pi }))
			.toThrow(ProtectedRootUnsafeError);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});
});

describe("bwrapBackend", () => {
	it("accepts the project config layer because it can protect the nested root", () => {
		expect(bwrapBackend.supportsProjectConfig).toBe(true);
	});
});

describe("defaultProbeBwrap", () => {
	beforeEach(() => {
		spawnSyncMock.mockReset();
		spawnSyncMock.mockReturnValue({ status: 0 });
	});

	it("probes --dev-bind-try support with /dev/null instead of discovered GPUs", () => {
		expect(defaultProbeBwrap(123)).toBe(true);

		expect(spawnSyncMock).toHaveBeenCalledWith("bwrap", [
			"--ro-bind", "/", "/", "--dev", "/dev",
			"--dev-bind-try", "/dev/null", "/dev/null",
			"--unshare-pid", "--proc", "/proc", "--die-with-parent", "--", "true",
		], {
			timeout: 123,
			stdio: "ignore",
		});
	});

	it("a failed probe is unusable", () => {
		spawnSyncMock.mockReturnValue({ status: 1 });
		expect(defaultProbeBwrap(123)).toBe(false);
	});
});

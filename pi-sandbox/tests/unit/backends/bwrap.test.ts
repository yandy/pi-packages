import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawnSync: spawnSyncMock }));

import { bwrapProfileArgs, defaultProbeBwrap } from "../../../src/backends/bwrap";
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

import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostFor as sharedHostFor } from "@yandy0725/pi-shared/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostFor, UnsupportedWindowsShellError } from "../../src/host";

describe("shared adapter", () => {
	it.each(["win32", "linux"] as const)(
		"builds on the shared adapter instead of a second implementation: %s",
		(platform) => {
			const host = hostFor(platform);
			const shared = sharedHostFor(platform);
			expect(host.paths).toBe(shared.paths);
			expect(host.dirs).toBe(shared.dirs);
			expect(host.envValue).toBe(shared.envValue);
		},
	);

	it("memoizes the composed adapter per platform", () => {
		expect(hostFor("linux")).toBe(hostFor("linux"));
		expect(hostFor("win32")).toBe(hostFor("win32"));
	});
});

describe("shells", () => {
	it("win32 confines powershell only, refuses bash, and registers the powershell tool", () => {
		const windows = hostFor("win32");
		expect(windows.confinableShells).toEqual(["powershell"]);
		expect(windows.refusedShells).toEqual(["bash"]);
		expect(windows.registerPowerShellTool).toBe(true);
	});

	it("posix confines bash, refuses nothing, and registers no powershell tool", () => {
		const linux = hostFor("linux");
		expect(linux.confinableShells).toEqual(["bash", "powershell"]);
		expect(linux.refusedShells).toEqual([]);
		expect(linux.registerPowerShellTool).toBe(false);
	});

	it("win32 explains a refused shell with the powershell guidance", () => {
		const error = hostFor("win32").unsupportedShellError("bash");
		expect(error).toBeInstanceOf(UnsupportedWindowsShellError);
		expect(error.message).toContain("[sandbox: bash is not supported on Windows]");
		expect(error.message).toContain("use the powershell tool instead of bash — the command was NOT executed.");
		expect(error.message).toContain('"danger-full-access" remains the only explicit bypass.');
	});
});

describe("process control", () => {
	const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

	afterEach(() => {
		kill.mockReset();
		kill.mockImplementation(() => true);
	});

	function fakeChild(pid: number | undefined) {
		return { pid, kill: vi.fn(() => true) } as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
	}

	it("win32: no process group, kill only the direct child (the Job closes with it)", () => {
		const windows = hostFor("win32");
		expect(windows.spawnDetached).toBe(false);
		const child = fakeChild(4242);
		windows.killTree(child, "SIGKILL");
		expect(kill).not.toHaveBeenCalled();
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
	});

	it("posix: detached spawn, kill the process group first and fall back to the child", () => {
		const linux = hostFor("linux");
		expect(linux.spawnDetached).toBe(true);
		const child = fakeChild(4242);
		linux.killTree(child, "SIGTERM");
		expect(kill).toHaveBeenCalledExactlyOnceWith(-4242, "SIGTERM");
		expect(child.kill).not.toHaveBeenCalled();

		kill.mockImplementation(() => {
			throw new Error("ESRCH");
		});
		linux.killTree(child, "SIGTERM");
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");

		const groupless = fakeChild(undefined);
		linux.killTree(groupless, "SIGTERM");
		expect(groupless.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
	});
});

describe("temp", () => {
	it("derives the session temp base directory from the platform convention", () => {
		expect(hostFor("win32").tempBaseDir()).toBe(join(tmpdir(), "pi-sandbox"));
		const uid = process.getuid?.() ?? 0;
		expect(hostFor("linux").tempBaseDir()).toBe(join(tmpdir(), `pi-sandbox-${uid}`));
	});
});

describe("executability", () => {
	let dir: string;
	let plain: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-sandbox-host-exec-"));
		plain = join(dir, "tool");
		writeFileSync(plain, "");
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("win32: a regular file is executable (the extension decides, on any host)", () => {
		expect(hostFor("win32").isExecutable(plain)).toBe(true);
		expect(hostFor("win32").isExecutable(join(dir, "missing"))).toBe(false);
	});
});

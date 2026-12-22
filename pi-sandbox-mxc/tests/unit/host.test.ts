import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hostFor as sharedHostFor } from "@yandy0725/pi-shared/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectHost, hostFor, UnsupportedShellError, UnsupportedWindowsShellError } from "../../src/host";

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

	it("detects once and composes the matching shared adapter", () => {
		const detected = detectHost();
		expect(detectHost()).toBe(detected);
		expect(detected.paths).toBe(sharedHostFor(detected.platform).paths);
	});
});

describe("shell policy", () => {
	it("win32 confines powershell only, refuses bash, and registers the powershell tool", () => {
		const windows = hostFor("win32");
		expect(windows.confinableShells).toEqual(["powershell"]);
		// The tool layer registers refused shells with exposure "hidden" so the built-in
		// unconfined bash cannot remain reachable under its default name.
		expect(windows.refusedShells).toEqual(["bash"]);
		expect(windows.registerPowerShellTool).toBe(true);
	});

	it("posix confines bash and powershell, refuses nothing, and registers no powershell tool", () => {
		const linux = hostFor("linux");
		expect(linux.confinableShells).toEqual(["bash", "powershell"]);
		expect(linux.refusedShells).toEqual([]);
		expect(linux.registerPowerShellTool).toBe(false);
	});

	it("win32 explains a refused shell with the powershell guidance", () => {
		const error = hostFor("win32").unsupportedShellError("bash");
		expect(error).toBeInstanceOf(UnsupportedWindowsShellError);
		expect(error.message).toContain("[sandbox: bash is not supported on Windows]");
		expect(error.message).toContain("pi-sandbox-mxc");
		expect(error.message).toContain("use the powershell tool instead of bash — the command was NOT executed.");
		expect(error.message).toContain('"danger-full-access" remains the only explicit bypass.');
	});

	it("posix names only its confinable shells", () => {
		const error = hostFor("linux").unsupportedShellError("cmd");
		expect(error).toBeInstanceOf(UnsupportedShellError);
		expect(error.message).toContain("[sandbox: cmd is not supported in confined modes]");
		expect(error.message).toContain("pi-sandbox-mxc");
		expect(error.message).toContain("bash powershell");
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

	it("win32 confined mode kills only the direct helper; MXC closes the workload tree with it", () => {
		const windows = hostFor("win32");
		expect(windows.spawnDetached).toBe(false);
		const child = fakeChild(4242);
		windows.killConfinedHelper(child, "SIGKILL");
		expect(kill).not.toHaveBeenCalled();
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
	});

	it("win32 danger mode uses shared tree termination with direct-child fallback", () => {
		const treeKill = vi.fn(() => true);
		const windows = { ...hostFor("win32"), treeKill };
		const child = fakeChild(4242);
		windows.killTree(child, "SIGKILL");
		expect(treeKill).toHaveBeenCalledExactlyOnceWith(4242, "SIGKILL");
		expect(child.kill).not.toHaveBeenCalled();

		treeKill.mockReturnValue(false);
		windows.killTree(child, "SIGTERM");
		expect(treeKill).toHaveBeenLastCalledWith(4242, "SIGTERM");
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
	});

	it("posix kills the process group first and falls back to the child", () => {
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
	it("uses pi-sandbox-mxc as the session temp base name", () => {
		expect(hostFor("win32").tempBaseDir()).toBe(join(tmpdir(), "pi-sandbox-mxc"));
		const uid = process.getuid?.() ?? 0;
		expect(hostFor("linux").tempBaseDir()).toBe(join(tmpdir(), `pi-sandbox-mxc-${uid}`));
	});
});

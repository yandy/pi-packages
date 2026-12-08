import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectHost, hostFor, posixPaths, UnsupportedWindowsShellError, win32Paths } from "../../src/host";

describe("path semantics", () => {
	it("win32: normalizes separators and dot segments, strips trailing separators, folds case", () => {
		expect(win32Paths.caseSensitive).toBe(false);
		expect(win32Paths.key("C:\\A\\\\b\\")).toBe("c:\\a\\b");
		expect(win32Paths.key("C:\\work\\..\\x")).toBe("c:\\x");
		expect(win32Paths.key("C:\\")).toBe("c:");
	});

	it("win32: the drive root is inside itself, a bare drive letter is not", () => {
		expect(win32Paths.isSameOrUnder("C:\\", "C:\\")).toBe(true);
		expect(win32Paths.isSameOrUnder("C:/", "C:\\")).toBe(true);
		expect(win32Paths.isSameOrUnder("C:", "C:\\")).toBe(false);
	});

	it("posix: normalizes and strips trailing separators, keeps case", () => {
		expect(posixPaths.caseSensitive).toBe(true);
		expect(posixPaths.key("/a//b/")).toBe("/a/b");
		expect(posixPaths.key("/")).toBe("");
		expect(posixPaths.key("/A/")).toBe("/A");
	});

	it.each([
		["C:/work/demo/a", "C:\\Work\\Demo\\", true],
		["C:\\work\\demo2", "C:\\work\\demo", false],
		["C:\\work\\demo", "C:\\work\\demo", true],
		["C:\\work", "C:\\", true],
		["C:work", "C:\\", false],
		["C:", "C:\\", false],
		["\\\\srv\\share\\d\\x", "\\\\srv\\share", true],
		["\\\\srv\\share2\\x", "\\\\srv\\share", false],
	])("win32: isSameOrUnder(%j, %j) is %j", (child, root, expected) => {
		expect(win32Paths.isSameOrUnder(child, root)).toBe(expected);
	});

	it.each([
		["/a/b", "/a", true],
		["/a/b", "/a/b", true],
		["/a", "/", true],
		["/ab", "/a", false],
		["/A", "/a", false],
	])("posix: isSameOrUnder(%j, %j) is %j", (child, root, expected) => {
		expect(posixPaths.isSameOrUnder(child, root)).toBe(expected);
	});
});

describe("hostFor", () => {
	it("returns one object per platform and detectHost resolves the running platform", () => {
		expect(hostFor("win32")).toBe(hostFor("win32"));
		expect(hostFor("linux")).toBe(hostFor("linux"));
		expect(hostFor("linux")).not.toBe(hostFor("darwin"));
		expect(detectHost()).toBe(hostFor(process.platform));
		expect(detectHost().paths).toBe(hostFor(process.platform).paths);
	});
});

describe("environment", () => {
	it("win32: falls back to a case-insensitive name, exact match first", () => {
		const windows = hostFor("win32");
		expect(windows.envValue({ Path: "x" }, "PATH")).toBe("x");
		expect(windows.envValue({ PATH: "exact", Path: "folded" }, "PATH")).toBe("exact");
		expect(windows.envValue({ OTHER: "y" }, "PATH")).toBeUndefined();
	});

	it("posix: only the exact name", () => {
		expect(hostFor("linux").envValue({ Path: "x" }, "PATH")).toBeUndefined();
		expect(hostFor("linux").envValue({ PATH: "x" }, "PATH")).toBe("x");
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

describe("uid namespaces", () => {
	it("exist only on POSIX platforms, whatever the host process can do", () => {
		expect(hostFor("linux").hasUids).toBe(true);
		expect(hostFor("darwin").hasUids).toBe(true);
		expect(hostFor("win32").hasUids).toBe(false);
	});
});

describe("temp", () => {
	it("derives the session temp base directory from the platform convention", () => {
		expect(hostFor("win32").tempBaseDir()).toBe(join(tmpdir(), "pi-sandbox"));
		const user = process.getuid?.() ?? "user";
		expect(hostFor("linux").tempBaseDir()).toBe(join(tmpdir(), `pi-sandbox-${user}`));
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

	it("win32: a regular file is executable (the extension decides)", () => {
		expect(hostFor("win32").isExecutable(plain)).toBe(true);
		expect(hostFor("win32").isExecutable(join(dir, "missing"))).toBe(false);
	});

	it("posix: the execute bit decides", () => {
		const linux = hostFor("linux");
		expect(linux.isExecutable(plain)).toBe(false);
		chmodSync(plain, 0o755);
		expect(linux.isExecutable(plain)).toBe(true);
	});
});

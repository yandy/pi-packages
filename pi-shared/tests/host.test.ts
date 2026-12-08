import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { detectHost, hostFor, posixPaths, terminateTree, win32Paths } from "../src/host.js";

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

describe("identity", () => {
	it("`detectHost().arch` is the running architecture", () => {
		expect(detectHost().arch).toBe(process.arch);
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

describe("uid namespaces", () => {
	it("exist only on POSIX platforms, whatever the host process can do", () => {
		expect(hostFor("linux").hasUids).toBe(true);
		expect(hostFor("darwin").hasUids).toBe(true);
		expect(hostFor("win32").hasUids).toBe(false);
	});
});

describe("temp", () => {
	it("`userTempDir` follows the platform convention", () => {
		expect(hostFor("win32").userTempDir("pkg")).toBe(join(tmpdir(), "pkg"));
		expect(hostFor("linux").userTempDir("pkg")).toBe(join(tmpdir(), `pkg-${process.getuid?.() ?? 0}`));
	});
});

describe("executable names", () => {
	it("win32 appends .exe, POSIX keeps the name", () => {
		expect(hostFor("win32").executableName("ast-grep")).toBe("ast-grep.exe");
		expect(hostFor("linux").executableName("ast-grep")).toBe("ast-grep");
	});
});

describe("executability", () => {
	let dir: string;
	let plain: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-shared-host-exec-"));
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

describe("tree termination", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function fakeChild(pid: number | undefined) {
		return { pid, kill: vi.fn(() => true) } as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
	}

	it("`terminateTree` reports false without a pid", () => {
		expect(terminateTree({ pid: undefined } as ChildProcess, "SIGKILL")).toBe(false);
	});

	it("posix `treeKill` signals the process group and reports whether it succeeded", () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);

		expect(hostFor("linux").treeKill(4242, "SIGTERM")).toBe(true);
		expect(kill).toHaveBeenCalledExactlyOnceWith(-4242, "SIGTERM");

		kill.mockImplementation(() => {
			throw new Error("ESRCH");
		});
		expect(hostFor("linux").treeKill(4242, "SIGTERM")).toBe(false);
	});

	it("posix `killTree` falls back to the child when the group cannot be signalled", () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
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

	it("`killTree` falls back to the child when treeKill fails", () => {
		const host = { ...hostFor("win32"), treeKill: () => false };
		const child = fakeChild(7);

		host.killTree(child, "SIGKILL");

		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
	});
});

describe("host contract", () => {
	it.each(["linux", "darwin", "win32"] as const)("%s matches the host contract", (platform) => {
		const host = hostFor(platform);

		expect(host.platform).toBe(platform);
		expect([
			["/", ":"],
			["\\", ";"],
		]).toContainEqual([host.paths.impl.sep, host.dirs.listDelimiter]);
		// POSIX 适配器报告运行进程的 uid，win32 恒为 null；运行在 Windows 上的 POSIX 适配器没有 uid 可取
		// （`process.getuid` 不存在），同样为 null。
		expect(host.uid).toBe(host.hasUids ? (process.getuid?.() ?? null) : null);
		if (host.hasUids && process.getuid !== undefined) {
			expect(typeof host.uid).toBe("number");
		}

		const child = { pid: undefined, kill: vi.fn() };
		host.killTree(child as unknown as ChildProcess, "SIGKILL");
		expect(child.kill).toHaveBeenCalledOnce();
	});
});

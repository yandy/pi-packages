import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	buildWindowsCommandLine,
	detectHost,
	hostFor,
	posixPaths,
	quoteWindowsShellArg,
	terminateTree,
	win32Paths,
} from "../src/host.js";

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

describe("command spellings", () => {
	it("posix: one spelling, PATHEXT ignored", () => {
		expect(hostFor("linux").commandSpellings("pnpm", {})).toEqual(["pnpm"]);
		expect(hostFor("linux").commandSpellings("pnpm", { PATHEXT: ".CMD;.EXE" })).toEqual(["pnpm"]);
	});

	it("win32: the bare name first, then every default PATHEXT spelling", () => {
		expect(hostFor("win32").commandSpellings("pnpm", {})).toEqual([
			"pnpm",
			"pnpm.COM",
			"pnpm.EXE",
			"pnpm.BAT",
			"pnpm.CMD",
		]);
	});

	it("win32: a custom PATHEXT skips blank and repeated extensions", () => {
		expect(hostFor("win32").commandSpellings("pnpm", { PATHEXT: ".PS1;;.ps1;.BAT" })).toEqual([
			"pnpm",
			"pnpm.PS1",
			"pnpm.BAT",
		]);
	});

	it("win32: a command that already has an extension is used verbatim", () => {
		expect(hostFor("win32").commandSpellings("playwright.cmd", { PATHEXT: ".EXE" })).toEqual(["playwright.cmd"]);
	});
});

describe("PATH lookup", () => {
	it("win32 probes the cwd when PATH is unset, POSIX does not", () => {
		expect(hostFor("win32").searchesCwdWhenPathIsUnset).toBe(true);
		expect(hostFor("linux").searchesCwdWhenPathIsUnset).toBe(false);
		expect(hostFor("darwin").searchesCwdWhenPathIsUnset).toBe(false);
	});

	it("win32: absolute PATH entries, then the cwd itself, then relative entries against the cwd", () => {
		expect(
			hostFor("win32").pathCandidates("pnpm.exe", {
				env: { PATH: ["C:\\abs", "", "rel\\bin"].join(";") },
				cwd: "C:\\work",
			}),
		).toEqual([
			win32.join("C:\\abs", "pnpm.exe"),
			win32.join("C:\\work", "pnpm.exe"),
			win32.join("C:\\work\\rel\\bin", "pnpm.exe"),
		]);
	});

	it("posix: one candidate per absolute PATH entry and no cwd entry", () => {
		expect(hostFor("linux").pathCandidates("uv", { env: { PATH: "/opt/a:/usr/bin" }, cwd: "/work" })).toEqual([
			posix.join("/opt/a", "uv"),
			posix.join("/usr/bin", "uv"),
		]);
	});
});

describe("resolveCommand", () => {
	it("a name with a path separator is tested as that file", () => {
		const linux = hostFor("linux");
		expect(linux.resolveCommand("/opt/x/tool", { isExecutable: (path) => path === "/opt/x/tool" })).toBe(
			"/opt/x/tool",
		);
		expect(linux.resolveCommand("/opt/x/tool", { isExecutable: () => false })).toBeUndefined();
	});

	it("returns undefined when POSIX PATH is unset", () => {
		expect(hostFor("linux").resolveCommand("node", { env: {} })).toBeUndefined();
	});

	it("returns the first executable candidate in probe order", () => {
		expect(
			hostFor("linux").resolveCommand("uv", {
				env: { PATH: "/a:/b" },
				cwd: "/work",
				isExecutable: (path) => path === "/b/uv",
			}),
		).toBe("/b/uv");
	});

	it("win32 prefers an extensioned candidate over the bare name", () => {
		expect(
			hostFor("win32").resolveCommand("srv", {
				env: { PATH: "C:\\npm" },
				cwd: "C:\\",
				isExecutable: (path) => !path.endsWith("\\srv"),
			}),
		).toBe("C:\\npm\\srv.COM");
	});

	it("win32 falls back to the bare name when nothing else is executable", () => {
		expect(
			hostFor("win32").resolveCommand("srv", {
				env: { PATH: "C:\\npm" },
				cwd: "C:\\",
				isExecutable: (path) => path.endsWith("\\srv"),
			}),
		).toBe("C:\\npm\\srv");
	});

	it("uses its own executability test by default", () => {
		expect(hostFor(process.platform).resolveCommand("pi-shared-no-such-command")).toBeUndefined();
	});
});

describe("launch", () => {
	it("posix: the file and its arguments as they are", () => {
		expect(hostFor("linux").launch("/opt/srv", ["--stdio"])).toEqual({
			file: "/opt/srv",
			args: ["--stdio"],
			options: {},
		});
	});

	it("win32: an .exe is launched as it is", () => {
		const launched = hostFor("win32").launch("C:\\T\\srv.exe", ["--stdio"]);

		expect(launched.file).toBe("C:\\T\\srv.exe");
		expect(launched.args).toEqual(["--stdio"]);
		expect(launched.options).toEqual({});
	});

	it("win32: a .cmd goes through ComSpec with a quoted command line", () => {
		const launched = hostFor("win32").launch("C:\\Tools\\srv.cmd", ["--stdio", "a b"]);

		expect(launched.file).toBe(process.env.ComSpec ?? "cmd.exe");
		expect(launched.args).toEqual(["/d", "/s", "/c", '""C:\\Tools\\srv.cmd" "--stdio" "a b""']);
		expect(launched.options).toEqual({ windowsVerbatimArguments: true });
	});

	it("win32: the .bat extension is matched case-insensitively", () => {
		const launched = hostFor("win32").launch("C:\\T\\SRV.BAT", []);

		expect(launched.file).toBe(process.env.ComSpec ?? "cmd.exe");
	});
});

describe("Windows shell argument quoting", () => {
	it.each([
		{ name: "empty argument", argument: "", expected: '""' },
		{ name: "plain argument", argument: "plain", expected: '"plain"' },
		{
			name: "spaces",
			argument: "C:\\Users\\John Doe\\Temp",
			expected: '"C:\\Users\\John Doe\\Temp"',
		},
		{ name: "internal quotes", argument: 'say "hello"', expected: '"say ""hello"""' },
		{
			name: "backslashes before an internal quote",
			argument: String.raw`a\"b`,
			expected: String.raw`"a\\""b"`,
		},
		{ name: "trailing backslash", argument: "C:\\Temp\\", expected: '"C:\\Temp\\\\"' },
		{ name: "cmd metacharacters", argument: "a & b ^ c | d", expected: '"a & b ^ c | d"' },
	])("quotes $name", ({ argument, expected }) => {
		expect(quoteWindowsShellArg(argument)).toBe(expected);
	});

	it("quotes the command and every argument in one command line", () => {
		expect(buildWindowsCommandLine("C:\\Program Files\\nodejs\\node.exe", ["-e", "process.exit(3)"])).toBe(
			'"C:\\Program Files\\nodejs\\node.exe" "-e" "process.exit(3)"',
		);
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
		if (process.getuid === undefined) {
			expect(host.uid).toBeNull();
		} else if (host.hasUids) {
			expect(host.uid).toBe(process.getuid());
		} else {
			expect(host.uid).toBeNull();
		}
		expect(host.spawnDetached).toBe(platform !== "win32");

		const child = { pid: undefined, kill: vi.fn() };
		host.killTree(child as unknown as ChildProcess, "SIGKILL");
		expect(child.kill).toHaveBeenCalledOnce();
	});

	it.each(["linux", "darwin", "win32"] as const)("%s launches a non-shim file unchanged", (platform) => {
		// win32 只对 .cmd / .bat 垫片改成经 cmd.exe；其余文件与 POSIX 一样原样交给 spawn。
		const file = platform === "win32" ? "C:\\T\\srv.exe" : "/opt/srv";

		expect(hostFor(platform).launch(file, ["--stdio"])).toEqual({ file, args: ["--stdio"], options: {} });
	});

	it.each(["linux", "darwin", "win32"] as const)(
		"%s tests only that file when the name carries a path separator",
		(platform) => {
			const host = hostFor(platform);
			const name = platform === "win32" ? "C:\\T\\srv.exe" : "/opt/tool";

			expect(host.resolveCommand(name, { isExecutable: (path) => path === name })).toBe(name);
			expect(host.resolveCommand(name, { isExecutable: () => false })).toBeUndefined();
		},
	);
});

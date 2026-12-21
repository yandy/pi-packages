import { describe, expect, it } from "vitest";
import {
	buildContainerRequest,
	buildFilesystemPolicy,
	isWithinWindowsPath,
} from "../../../src/win32/mxc-policy.js";

const FIXED = 3;
const REMOVABLE = 2;
const REMOTE = 4;
const ENV = {
	SystemRoot: "C:\\Windows",
	localappdata: "C:\\Users\\test\\AppData\\Local",
	TEMP: "D:\\session-temp",
	TMP: "D:\\session-temp",
	TMPDIR: "D:\\session-temp",
	Path: "C:\\Windows\\System32",
	PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
	SystemDrive: "C:",
};

function policy(overrides: Record<string, unknown> = {}) {
	return buildFilesystemPolicy({
		workspace: "C:\\ws",
		temp: "D:\\session-temp",
		mode: "workspace-write",
		writables: [],
		cwd: "C:\\ws",
		systemDrive: "C:",
		...overrides,
	});
}

describe("Windows path containment", () => {
	it("compares case-insensitively on complete path segments", () => {
		expect(isWithinWindowsPath("c:/WS/.pi", "C:\\ws\\.PI")).toBe(true);
		expect(isWithinWindowsPath("C:\\ws\\.pi\\child", "c:/ws/.pi")).toBe(true);
		expect(isWithinWindowsPath("C:\\ws\\.pix", "C:\\ws\\.pi")).toBe(false);
		expect(isWithinWindowsPath("C:\\ws\\.pi-child", "C:\\ws\\.pi")).toBe(false);
		expect(isWithinWindowsPath("C:\\ws", "C:\\ws\\.pi")).toBe(false);
		expect(isWithinWindowsPath("C:\\", "C:\\")).toBe(true);
		expect(isWithinWindowsPath("C:\\anything", "C:\\")).toBe(true);
		expect(isWithinWindowsPath("\\\\SERVER\\Share\\Dir", "\\\\server\\share")).toBe(true);
		expect(isWithinWindowsPath("\\\\server\\share2\\dir", "\\\\server\\share")).toBe(false);
	});
});

describe("MXC filesystem policy", () => {
	it("grants workspace, temp and extras only in workspace-write mode", () => {
		const write = policy({
			workspace: "c:/Work/./space",
			temp: "D:/Temp/Session/../Session",
			writables: ["E:/Extra", "c:\\WORK\\space", "E:\\extra\\"],
		});
		expect(write.readwritePaths).toEqual(["c:\\Work\\space", "D:\\Temp\\Session", "E:\\Extra"]);

		const read = policy({ mode: "read-only", writables: ["E:\\Extra"], protectedRoot: "C:\\ws\\.pi" });
		expect(read.readwritePaths).toEqual([]);
		expect(read.deniedPaths).toEqual([]);
	});

	it("denies lexical and real protected roots and filters RW aliases beneath either", () => {
		const result = policy({
			protectedRoot: "C:\\ws\\.pi",
			protectedRealPath: "D:\\Config\\Project",
			writables: [
				"c:/WS/.PI",
				"C:\\ws\\.pi\\nested",
				"C:\\ws\\.pix",
				"C:\\ws",
				"d:\\config\\project\\child",
				"D:\\config",
				"E:\\elsewhere",
			],
		});
		expect(result.deniedPaths).toEqual(["C:\\ws\\.pi", "D:\\Config\\Project"]);
		expect(result.readwritePaths).toEqual([
			"C:\\ws",
			"D:\\session-temp",
			"C:\\ws\\.pix",
			"D:\\config",
			"E:\\elsewhere",
		]);
		// The protected root's ancestor stays RW; the more-specific deny is the boundary.
		expect(result.readwritePaths).toContain("C:\\ws");
		expect(result.readwritePaths).not.toContain("C:\\ws\\.pi\\nested");
	});

	it("deduplicates lexical and realpath spellings case-insensitively", () => {
		const result = policy({
			protectedRoot: "C:\\ws\\.pi",
			protectedRealPath: "c:/WS/.PI/",
			writables: ["C:\\ws\\.pi", "c:/ws/.pi/child"],
		});
		expect(result.deniedPaths).toEqual(["C:\\ws\\.pi"]);
		expect(result.readwritePaths).toEqual(["C:\\ws", "D:\\session-temp"]);
	});

	it("includes local fixed/removable volumes and only explicit remote roots", () => {
		const roots: Record<string, number> = {
			"C:\\": FIXED,
			"D:\\": FIXED,
			"E:\\": REMOTE,
			"F:\\": REMOVABLE,
			"G:\\": REMOTE,
		};
		// C,D,E,F,G bits. E is explicit through an extra root; G is only a mapped drive.
		const logicalDrives = (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6);
		const result = policy({
			workspace: "D:\\work",
			temp: "\\\\Server\\Share\\temp",
			cwd: "C:\\work\\nested",
			writables: ["E:\\explicit"],
			logicalDrives,
			getDriveType: (root: string) => roots[root] ?? 0,
		});
		expect(result.readonlyPaths).toEqual([
			"C:\\",
			"D:\\",
			"E:\\",
			"F:\\",
			"\\\\Server\\Share\\",
		]);
		expect(result.readonlyPaths).not.toContain("G:\\");
	});

	it("normalizes separators and rejects drive-relative or root-only paths", () => {
		expect(() => policy({ workspace: "C:relative" })).toThrow(/workspace.*absolute/i);
		expect(() => policy({ workspace: "\\missing-drive" })).toThrow(/workspace.*absolute/i);
		expect(() => policy({ cwd: "relative" })).toThrow(/cwd.*absolute/i);
		expect(() => policy({ writables: ["relative"] })).toThrow(/writable.*absolute/i);
	});
});

describe("MXC container request", () => {
	it("uses Win32 quoting and the exact D6 network/UI/containment posture", () => {
		const filesystem = policy({ protectedRoot: "C:\\ws\\.pi", protectedRealPath: "D:\\real\\.pi" });
		const request = buildContainerRequest({
			command: "C:\\Program Files\\Node\\node.exe",
			args: ["-e", "console.log(\"a b\")", "trailing\\"],
			cwd: "C:\\ws",
			environment: ENV,
			filesystem,
		});
		expect(request.command).toBe(
			"\"C:\\Program Files\\Node\\node.exe\" -e \"console.log(\\\"a b\\\")\" \"trailing\\\\\"",
		);
		expect(request.workingDirectory).toBe("C:\\ws");
		expect(request.filesystem).toEqual({ ...filesystem, clearPolicyOnExit: true });
		expect(request.network).toEqual({
			egress: { default: "allow" },
			ingress: { default: "allow", hostLoopback: "allow" },
		});
		expect(request.ui).toEqual({ disable: false, clipboard: "none", allowInputInjection: false });
		expect(request.containment).toEqual({
			type: "processcontainer",
			config: {
				capabilities: ["registryRead"],
				ui: {
					isolation: "desktop",
					desktopSystemControl: false,
					systemSettings: "none",
					ime: false,
				},
			},
		});
		expect(request).not.toHaveProperty("timeoutMs");
		expect(request).not.toHaveProperty("inheritDefaultEnvironment");
	});

	it("preserves the environment while canonicalizing required key casing", () => {
		const request = buildContainerRequest({
			command: "node.exe",
			args: [],
			cwd: "C:\\ws",
			environment: ENV,
			filesystem: policy(),
		});
		const environment = request.environment as Record<string, string | undefined>;
		expect(environment.SYSTEMROOT).toBe("C:\\Windows");
		expect(environment.LOCALAPPDATA).toBe("C:\\Users\\test\\AppData\\Local");
		expect(environment.TEMP).toBe(ENV.TEMP);
		expect(environment.TMP).toBe(ENV.TMP);
		expect(environment.TMPDIR).toBe(ENV.TMPDIR);
		expect(environment.Path).toBe(ENV.Path);
		expect(environment.PSModulePath).toBe(ENV.PSModulePath);
		expect(Object.keys(environment).filter((key) => key.toUpperCase() === "SYSTEMROOT")).toEqual(["SYSTEMROOT"]);
		expect(Object.keys(environment).filter((key) => key.toUpperCase() === "LOCALAPPDATA")).toEqual(["LOCALAPPDATA"]);
	});

	it.each(["SYSTEMROOT", "LOCALAPPDATA"])("fails clearly when %s is missing", (required) => {
		const environment = { ...ENV };
		for (const key of Object.keys(environment)) {
			if (key.toUpperCase() === required) delete environment[key as keyof typeof ENV];
		}
		expect(() => buildContainerRequest({
			command: "node.exe",
			args: [],
			cwd: "C:\\ws",
			environment,
			filesystem: policy(),
		})).toThrow(new RegExp(required));
	});
});

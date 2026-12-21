import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import {
	detectToolStorage,
	resetToolStoragePlanCache,
	usablePnpmRuntimeRoot,
	type ToolStorageDetectDeps,
} from "../../src/tool-storage/detect";

const workspace = "/work/project";
const home = "/home/alice";
const agentDir = "/home/alice/.pi/agent";

function detect(
	env: NodeJS.ProcessEnv,
	commands: readonly string[] = [],
	files: readonly string[] = [],
	deps: Partial<ToolStorageDetectDeps> = {},
) {
	const commandNames = new Set(commands);
	const fileNames = new Set(files);
	return detectToolStorage(workspace, {
		platform: "linux",
		env,
		home,
		agentDir,
		uid: 1000,
		isExecutable: (candidate) => commandNames.has(posix.basename(candidate)),
		isFile: (candidate) => fileNames.has(candidate),
		...deps,
	});
}

describe("POSIX tool storage detection", () => {
	it("returns an empty plan for an empty PATH", () => {
		const plan = detect({ PATH: "" });
		expect(plan.profiles).toEqual([]);
		expect(plan.roots).toEqual([]);
		expect(plan.sharedRoots).toContain(home);
	});

	it("detects uv without executing the candidate", () => {
		const plan = detect({ PATH: "/tools" }, ["uv"]);
		expect(plan.profiles).toEqual(["uv"]);
		expect(plan.roots.map((root) => root.path)).toEqual([
			posix.join(home, ".cache", "uv"),
			posix.join(home, ".local", "share", "uv", "python"),
		]);
	});

	it("detects vcpkg and Playwright", () => {
		const plan = detect({ PATH: "/tools" }, ["vcpkg", "playwright"]);
		expect(plan.profiles).toEqual(["vcpkg", "playwright"]);
	});

	it.each(["playwright", "playwright-cli"])("detects the standalone %s CLI on PATH", (name) => {
		expect(detect({ PATH: "/tools" }, [name]).profiles).toEqual(["playwright"]);
	});

	it("distinguishes a local Playwright launcher from a generic npx launcher", () => {
		const local = posix.join(workspace, "node_modules", ".bin", "playwright");
		expect(detect({ PATH: "/tools" }, ["npx"]).profiles).toEqual(["npm"]);
		expect(detect({ PATH: "/tools" }, ["npx"], [local]).profiles).toEqual(["npm", "playwright"]);
	});

	it("detects pip through a Python launcher", () => {
		expect(detect({ PATH: "/tools" }, ["python"]).profiles).toEqual(["pip"]);
	});

	it("activates Corepack, pnpm, and Yarn for a Corepack shim", () => {
		expect(detect({ PATH: "/tools" }, ["corepack"]).profiles).toEqual(["corepack", "pnpm", "yarn"]);
	});

	it("detects fixed Maven and Gradle wrapper files in the workspace", () => {
		const mvnw = posix.join(workspace, "mvnw");
		const gradlew = posix.join(workspace, "gradlew");
		expect(detect({ PATH: "" }, [], [mvnw, gradlew]).profiles).toEqual(["maven", "gradle"]);
	});

	it("keeps profile order stable and deduplicates shared root paths", () => {
		const shared = "/shared/cache";
		const plan = detect(
			{ PATH: "/tools", PIP_CACHE_DIR: shared, UV_CACHE_DIR: shared },
			["uv", "pip"],
		);
		expect(plan.profiles).toEqual(["pip", "uv"]);
		expect(plan.roots.map((root) => root.path)).toEqual([
			shared,
			posix.join(home, ".local", "share", "uv", "python"),
		]);
	});

	it("resolves a relative PATH entry against the canonical workspace", () => {
		const seen: string[] = [];
		const plan = detect(
			{ PATH: "bin" },
			[],
			[],
			{
				isExecutable: (candidate) => {
					seen.push(candidate);
					return candidate === posix.join(workspace, "bin", "uv");
				},
			},
		);
		expect(plan.profiles).toEqual(["uv"]);
		expect(seen).toContain(posix.join(workspace, "bin", "uv"));
	});
});

describe("Windows automatic storage boundary", () => {
	it("returns no detected profiles or roots even when tools are present", () => {
		const plan = detectToolStorage("D:\\work\\project", {
			platform: "win32",
			env: { PATH: "C:\\tools", PATHEXT: ".CMD;.EXE" },
			home: "C:\\Users\\Alice",
			agentDir: "C:\\Users\\Alice\\.pi\\agent",
			uid: 1000,
			isExecutable: () => true,
			isFile: () => true,
		});
		expect(plan.profiles).toEqual([]);
		expect(plan.roots).toEqual([]);
		expect(plan.platform).toBe("win32");
		expect(win32.isAbsolute(plan.home)).toBe(true);
	});

	it("does not select an XDG runtime root on Windows", () => {
		expect(usablePnpmRuntimeRoot({ XDG_RUNTIME_DIR: "C:\\run" }, "win32", 1000)).toBeNull();
	});

});

describe("plan cache reset", () => {
	it("can be reset without affecting detection", () => {
		resetToolStoragePlanCache();
		expect(detect({ PATH: "" }).profiles).toEqual([]);
	});
});

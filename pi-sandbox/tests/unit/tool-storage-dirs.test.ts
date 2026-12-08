import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { type DirContext, hostFor } from "../../src/host";

const HOME = { linux: "/home/u", darwin: "/Users/u", win32: "C:\\Users\\u" } as const;

function context(platform: "linux" | "darwin" | "win32", env: NodeJS.ProcessEnv = {}): DirContext {
	return { env, home: HOME[platform] };
}

describe("directory conventions", () => {
	it("linux: caches follow XDG_CACHE_HOME or ~/.cache; data and state follow XDG or ~/.local", () => {
		const dirs = hostFor("linux").dirs;
		expect(dirs.libraryCache(context("linux"), "pip")).toBe("/home/u/.cache/pip");
		expect(dirs.dotCache(context("linux"), "uv")).toBe("/home/u/.cache/uv");
		expect(dirs.homeDotCache(context("linux"), "node", "corepack")).toBe("/home/u/.cache/node/corepack");
		expect(dirs.homeDotCache(context("linux", { XDG_CACHE_HOME: "/xdg" }), "node")).toBe("/home/u/.cache/node");
		expect(dirs.data(context("linux"), "uv", "python")).toBe("/home/u/.local/share/uv/python");
		expect(dirs.state(context("linux"), "pnpm")).toBe("/home/u/.local/state/pnpm");
		expect(dirs.userLibrary(context("linux"), "pnpm", "store")).toBe("/home/u/.local/share/pnpm/store");
	});

	it("darwin: the system cache and library directories replace ~/.cache and ~/.local/share", () => {
		const dirs = hostFor("darwin").dirs;
		expect(dirs.libraryCache(context("darwin"), "pip")).toBe("/Users/u/Library/Caches/pip");
		expect(dirs.dotCache(context("darwin"), "uv")).toBe("/Users/u/.cache/uv");
		expect(dirs.data(context("darwin"), "uv", "python")).toBe("/Users/u/.local/share/uv/python");
		expect(dirs.userLibrary(context("darwin"), "pnpm", "store")).toBe("/Users/u/Library/pnpm/store");
	});

	it("darwin: systemCache never reads XDG, while libraryCache does", () => {
		const dirs = hostFor("darwin").dirs;
		const env = { XDG_CACHE_HOME: "/xdg-cache" };
		expect(dirs.systemCache(context("darwin", env), "ms-playwright")).toBe("/Users/u/Library/Caches/ms-playwright");
		expect(dirs.libraryCache(context("darwin", env), "pip")).toBe("/xdg-cache/pip");
	});

	it("linux: systemCache follows XDG_CACHE_HOME or ~/.cache", () => {
		const dirs = hostFor("linux").dirs;
		expect(dirs.systemCache(context("linux"), "go-build")).toBe("/home/u/.cache/go-build");
		expect(dirs.systemCache(context("linux", { XDG_CACHE_HOME: "/xdg-cache" }), "go-build")).toBe("/xdg-cache/go-build");
	});

	it("XDG variables override the defaults only when absolute; userLibrary ignores them", () => {
		const dirs = hostFor("linux").dirs;
		const env = { XDG_CACHE_HOME: "/xdg-cache", XDG_DATA_HOME: "/xdg-data", XDG_STATE_HOME: "/xdg-state" };
		expect(dirs.libraryCache(context("linux", env), "pip")).toBe("/xdg-cache/pip");
		expect(dirs.dotCache(context("linux", env), "uv")).toBe("/xdg-cache/uv");
		expect(dirs.data(context("linux", env), "pip")).toBe("/xdg-data/pip");
		expect(dirs.state(context("linux", env), "pnpm")).toBe("/xdg-state/pnpm");
		expect(dirs.userLibrary(context("linux", env), "pnpm", "store")).toBe("/home/u/.local/share/pnpm/store");
		expect(dirs.libraryCache(context("linux", { XDG_CACHE_HOME: "relative" }), "pip")).toBe("/home/u/.cache/pip");
	});

	it("win32: everything lives under LOCALAPPDATA / APPDATA; the POSIX conventions do not exist", () => {
		const dirs = hostFor("win32").dirs;
		const ctx = context("win32");
		expect(dirs.libraryCache(ctx, "pip")).toBeUndefined();
		expect(dirs.systemCache(ctx, "ms-playwright")).toBeUndefined();
		expect(dirs.homeDotCache(ctx, "node")).toBeUndefined();
		expect(dirs.dotCache(ctx, "uv")).toBeUndefined();
		expect(dirs.data(ctx, "pip")).toBeUndefined();
		expect(dirs.state(ctx, "pnpm")).toBeUndefined();
		expect(dirs.localAppData(ctx, "npm-cache")).toBe(win32.join(HOME.win32, "AppData", "Local", "npm-cache"));
		expect(dirs.roamingAppData(ctx, "uv", "data")).toBe(win32.join(HOME.win32, "AppData", "Roaming", "uv", "data"));
		expect(dirs.userLibrary(ctx, "pnpm", "store")).toBe(win32.join(HOME.win32, "AppData", "Local", "pnpm", "store"));
	});

	it("win32: LOCALAPPDATA / APPDATA overrides are read case-insensitively and must be absolute", () => {
		const dirs = hostFor("win32").dirs;
		const env = { LocalAppData: "D:\\Local", APPDATA: "D:\\Roaming\\" };
		expect(dirs.localAppData(context("win32", env), "npm-cache")).toBe(win32.join("D:\\Local", "npm-cache"));
		expect(dirs.roamingAppData(context("win32", env), "uv")).toBe(win32.join("D:\\Roaming", "uv"));
		expect(dirs.userLibrary(context("win32", env), "pnpm", "store")).toBe(win32.join("D:\\Local", "pnpm", "store"));
		expect(dirs.localAppData(context("win32", { LOCALAPPDATA: "relative" }), "x")).toBe(
			win32.join(HOME.win32, "AppData", "Local", "x"),
		);
	});

	it("the POSIX-only AppData functions are undefined off win32 and vice versa", () => {
		expect(hostFor("linux").dirs.localAppData(context("linux"))).toBeUndefined();
		expect(hostFor("darwin").dirs.roamingAppData(context("darwin"))).toBeUndefined();
	});

	it("list delimiter: ':' on POSIX, ';' on win32", () => {
		expect(hostFor("linux").dirs.listDelimiter).toBe(":");
		expect(hostFor("darwin").dirs.listDelimiter).toBe(":");
		expect(hostFor("win32").dirs.listDelimiter).toBe(";");
	});

	it("the XDG runtime directory is a POSIX convention", () => {
		expect(hostFor("linux").dirs.runtimeRoot({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000");
		expect(hostFor("linux").dirs.runtimeRoot({})).toBeUndefined();
		expect(hostFor("win32").dirs.runtimeRoot({ XDG_RUNTIME_DIR: "C:\\run" })).toBeUndefined();
	});

	it("uid exists only where the OS has uids", () => {
		expect(hostFor("win32").uid).toBeNull();
		expect(hostFor("linux").uid).toBe(process.getuid?.() ?? null);
	});
});

describe("posix.join agreement", () => {
	it("the POSIX conventions spell paths with forward slashes", () => {
		expect(hostFor("linux").dirs.libraryCache(context("linux"), "a", "b")).toBe(posix.join("/home/u", ".cache", "a", "b"));
	});
});

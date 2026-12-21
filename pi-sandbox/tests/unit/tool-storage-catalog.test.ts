import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import {
	TOOL_STORAGE_PROFILES,
	type ToolStorageContext,
	type ToolStoragePlatform,
	type ToolStorageProfileId,
} from "../../src/tool-storage/catalog";

const HOMES = {
	linux: "/home/alice",
	darwin: "/Users/alice",
} as const;

const WORKSPACES = {
	linux: "/work/project",
	darwin: "/work/project",
} as const;

function at(platform: ToolStoragePlatform, ...segments: string[]): string {
	return posix.join(HOMES[platform], ...segments);
}

function context(platform: ToolStoragePlatform, env: NodeJS.ProcessEnv = {}, overrides: Partial<ToolStorageContext> = {}): ToolStorageContext {
	return {
		platform,
		env,
		home: HOMES[platform],
		workspaceRoot: WORKSPACES[platform],
		uid: 1000,
		pnpmRuntimeRoot: null,
		...overrides,
	};
}

function paths(id: ToolStorageProfileId, platform: ToolStoragePlatform, env: NodeJS.ProcessEnv = {}, overrides: Partial<ToolStorageContext> = {}): string[] {
	const profile = TOOL_STORAGE_PROFILES.find((candidate) => candidate.id === id);
	if (profile === undefined) throw new Error(`missing profile ${id}`);
	return profile.roots(context(platform, env, overrides)).map((root) => root.path);
}

const DEFAULTS: Array<{
	id: ToolStorageProfileId;
	platform: ToolStoragePlatform;
	expected: string[];
}> = [
	{ id: "pip", platform: "linux", expected: [at("linux", ".cache", "pip")] },
	{ id: "pip", platform: "darwin", expected: [at("darwin", "Library", "Caches", "pip")] },
	,
	{ id: "uv", platform: "linux", expected: [at("linux", ".cache", "uv"), at("linux", ".local", "share", "uv", "python")] },
	{ id: "uv", platform: "darwin", expected: [at("darwin", ".cache", "uv"), at("darwin", ".local", "share", "uv", "python")] },
	,
	{ id: "npm", platform: "linux", expected: [at("linux", ".npm")] },
	{ id: "npm", platform: "darwin", expected: [at("darwin", ".npm")] },
	,
	{ id: "corepack", platform: "linux", expected: [at("linux", ".cache", "node", "corepack")] },
	{ id: "corepack", platform: "darwin", expected: [at("darwin", ".cache", "node", "corepack")] },
	,
	{ id: "pnpm", platform: "linux", expected: [at("linux", ".local", "share", "pnpm", "store"), at("linux", ".cache", "pnpm"), at("linux", ".local", "state", "pnpm")] },
	{ id: "pnpm", platform: "darwin", expected: [at("darwin", "Library", "pnpm", "store"), at("darwin", "Library", "Caches", "pnpm"), at("darwin", ".local", "state", "pnpm")] },
	{ id: "yarn", platform: "linux", expected: [at("linux", ".cache", "yarn"), at("linux", ".yarn", "berry")] },
	{ id: "yarn", platform: "darwin", expected: [at("darwin", "Library", "Caches", "Yarn"), at("darwin", ".yarn", "berry")] },
	,
	{ id: "bun", platform: "linux", expected: [at("linux", ".bun", "install", "cache")] },
	{ id: "bun", platform: "darwin", expected: [at("darwin", ".bun", "install", "cache")] },
	,
	{ id: "go", platform: "linux", expected: [at("linux", "go", "pkg", "mod"), at("linux", ".cache", "go-build")] },
	{ id: "go", platform: "darwin", expected: [at("darwin", "go", "pkg", "mod"), at("darwin", "Library", "Caches", "go-build")] },
	,
	{ id: "maven", platform: "linux", expected: [at("linux", ".m2", "repository"), at("linux", ".m2", "wrapper", "dists")] },
	{ id: "maven", platform: "darwin", expected: [at("darwin", ".m2", "repository"), at("darwin", ".m2", "wrapper", "dists")] },
	,
	{ id: "gradle", platform: "linux", expected: [at("linux", ".gradle", "caches"), at("linux", ".gradle", "daemon"), at("linux", ".gradle", "jdks"), at("linux", ".gradle", "wrapper", "dists")] },
	{ id: "gradle", platform: "darwin", expected: [at("darwin", ".gradle", "caches"), at("darwin", ".gradle", "daemon"), at("darwin", ".gradle", "jdks"), at("darwin", ".gradle", "wrapper", "dists")] },
	,
	{ id: "vcpkg", platform: "linux", expected: [at("linux", ".cache", "vcpkg", "archives"), at("linux", ".cache", "vcpkg", "registries"), at("linux", ".cache", "vcpkg", "downloads")] },
	{ id: "vcpkg", platform: "darwin", expected: [at("darwin", ".cache", "vcpkg", "archives"), at("darwin", ".cache", "vcpkg", "registries"), at("darwin", ".cache", "vcpkg", "downloads")] },
	,
	{ id: "playwright", platform: "linux", expected: [at("linux", ".cache", "ms-playwright")] },
	{ id: "playwright", platform: "darwin", expected: [at("darwin", "Library", "Caches", "ms-playwright")] },
	,
];

describe("tool storage catalog defaults", () => {
	it.each(DEFAULTS)("resolves $id on $platform", ({ id, platform, expected }) => {
		expect(paths(id, platform)).toEqual(expected);
	});

	;
});

describe("tool storage path overrides", () => {
	it("honors uv's exact cache and managed-Python overrides", () => {
		const cache = at("linux", "custom-cache");
		const python = at("linux", "custom-python");
		expect(paths("uv", "linux", { UV_CACHE_DIR: cache, UV_PYTHON_INSTALL_DIR: python })).toEqual([cache, python]);
	});

	it("applies XDG base directories before uv and pip defaults", () => {
		const cache = at("darwin", "xdg-cache");
		const data = at("darwin", "xdg-data");
		expect(paths("uv", "darwin", { XDG_CACHE_HOME: cache, XDG_DATA_HOME: data })).toEqual([
			posix.join(cache, "uv"),
			posix.join(data, "uv", "python"),
		]);
		expect(paths("pip", "darwin", { XDG_CACHE_HOME: cache })).toEqual([posix.join(cache, "pip")]);
	});

	it("uses PNPM_HOME for the store before XDG_DATA_HOME and resolves cache/state independently", () => {
		const home = at("linux", "pnpm-home");
		const data = at("linux", "xdg-data");
		const cache = at("linux", "xdg-cache");
		const state = at("linux", "xdg-state");
		expect(paths("pnpm", "linux", { PNPM_HOME: home, XDG_DATA_HOME: data, XDG_CACHE_HOME: cache, XDG_STATE_HOME: state })).toEqual([
			posix.join(home, "store"),
			posix.join(cache, "pnpm"),
			posix.join(state, "pnpm"),
		]);
		expect(paths("pnpm", "linux", { XDG_DATA_HOME: data })[0]).toBe(posix.join(data, "pnpm", "store"));
	});

	it.each(["npm_config_cache", "NPM_CONFIG_CACHE"])("honors npm's %s", (name) => {
		const cache = at("linux", "custom-npm");
		expect(paths("npm", "linux", { [name]: cache })).toEqual([cache]);
	});

	it("honors Corepack, Yarn, Bun, and Gradle storage overrides", () => {
		const custom = at("linux", "custom");
		expect(paths("corepack", "linux", { COREPACK_HOME: custom })).toEqual([custom]);
		expect(paths("yarn", "linux", { YARN_CACHE_FOLDER: `${custom}-classic`, YARN_GLOBAL_FOLDER: `${custom}-berry` })).toEqual([`${custom}-classic`, `${custom}-berry`]);
		expect(paths("bun", "linux", { BUN_INSTALL_CACHE_DIR: custom })).toEqual([custom]);
		expect(paths("gradle", "linux", { GRADLE_USER_HOME: custom })).toEqual([
			posix.join(custom, "caches"),
			posix.join(custom, "daemon"),
			posix.join(custom, "jdks"),
			posix.join(custom, "wrapper", "dists"),
		]);
	});

	it("resolves a relative tool-specific override against the workspace", () => {
		expect(paths("bun", "linux", { BUN_INSTALL_CACHE_DIR: "relative-cache" })).toEqual([posix.join(WORKSPACES.linux, "relative-cache")]);
	});

	it("ignores a relative XDG path", () => {
		expect(paths("pip", "linux", { XDG_CACHE_HOME: "relative-cache" })).toEqual([at("linux", ".cache", "pip")]);
	});
});

describe("vcpkg and Playwright storage", () => {
	it("adds only manifest working roots below VCPKG_ROOT", () => {
		const root = at("linux", "vcpkg-instance");
		expect(paths("vcpkg", "linux", { VCPKG_ROOT: root })).toEqual([
			at("linux", ".cache", "vcpkg", "archives"),
			at("linux", ".cache", "vcpkg", "registries"),
			posix.join(root, "downloads"),
			posix.join(root, "buildtrees"),
			posix.join(root, "packages"),
		]);
	});

	it("honors independent vcpkg cache and download overrides", () => {
		const root = at("linux", "vcpkg-instance");
		const binary = at("linux", "custom-binary");
		const registries = at("linux", "custom-registries");
		const downloads = at("linux", "custom-downloads");
		expect(paths("vcpkg", "linux", {
			VCPKG_ROOT: root,
			VCPKG_DEFAULT_BINARY_CACHE: binary,
			X_VCPKG_REGISTRIES_CACHE: registries,
			VCPKG_DOWNLOADS: downloads,
		})).toEqual([
			binary,
			registries,
			downloads,
			posix.join(root, "buildtrees"),
			posix.join(root, "packages"),
		]);
	});

	it("honors an absolute PLAYWRIGHT_BROWSERS_PATH", () => {
		const browsers = at("linux", "custom-browsers");
		expect(paths("playwright", "linux", { PLAYWRIGHT_BROWSERS_PATH: browsers })).toEqual([browsers]);
	});

	it("resolves a relative Playwright override from INIT_CWD", () => {
		const initCwd = at("linux", "launcher-cwd");
		expect(paths("playwright", "linux", {
			INIT_CWD: initCwd,
			PLAYWRIGHT_BROWSERS_PATH: "relative-browsers",
		})).toEqual([posix.join(initCwd, "relative-browsers")]);
	});

	it("resolves a relative Playwright override from the workspace without INIT_CWD", () => {
		expect(paths("playwright", "linux", { PLAYWRIGHT_BROWSERS_PATH: "relative-browsers" }))
			.toEqual([posix.join(WORKSPACES.linux, "relative-browsers")]);
	});

	it("does not turn PLAYWRIGHT_BROWSERS_PATH=0 into a writable root", () => {
		expect(paths("playwright", "linux", { PLAYWRIGHT_BROWSERS_PATH: "0" })).toEqual([]);
	});

	it("applies XDG to Linux vcpkg and Playwright caches", () => {
		const cache = at("linux", "xdg-cache");
		expect(paths("vcpkg", "linux", { XDG_CACHE_HOME: cache })).toEqual([
			posix.join(cache, "vcpkg", "archives"),
			posix.join(cache, "vcpkg", "registries"),
			posix.join(cache, "vcpkg", "downloads"),
		]);
		expect(paths("playwright", "linux", { XDG_CACHE_HOME: cache })).toEqual([posix.join(cache, "ms-playwright")]);
	});

	it("keeps vcpkg and Playwright macOS cache conventions distinct", () => {
		const cache = at("darwin", "xdg-cache");
		expect(paths("vcpkg", "darwin", { XDG_CACHE_HOME: cache })).toEqual([
			posix.join(cache, "vcpkg", "archives"),
			posix.join(cache, "vcpkg", "registries"),
			posix.join(cache, "vcpkg", "downloads"),
		]);
		expect(paths("playwright", "darwin", { XDG_CACHE_HOME: cache })).toEqual([
			at("darwin", "Library", "Caches", "ms-playwright"),
		]);
	});

	it.each(["vcpkg", "playwright"] as const)("ignores a relative XDG path for %s", (id) => {
		const expected = id === "vcpkg"
			? [at("linux", ".cache", "vcpkg", "archives"), at("linux", ".cache", "vcpkg", "registries"), at("linux", ".cache", "vcpkg", "downloads")]
			: [at("linux", ".cache", "ms-playwright")];
		expect(paths(id, "linux", { XDG_CACHE_HOME: "relative-cache" })).toEqual(expected);
	});
});

describe("Go, Maven, and pnpm lock boundaries", () => {
	it("uses GOMODCACHE/GOCACHE exactly and the first GOPATH entry by default", () => {
		const first = at("linux", "go-one");
		const second = at("linux", "go-two");
		const mod = at("linux", "custom-mod");
		const build = at("linux", "custom-build");
		expect(paths("go", "linux", { GOPATH: `${first}:${second}` })[0]).toBe(posix.join(first, "pkg", "mod"));
		expect(paths("go", "linux", { GOMODCACHE: mod, GOCACHE: build })).toEqual([mod, build]);
	});

	it.each(["off", "relative-cache"])("does not turn GOCACHE=%s into a writable root", (value) => {
		expect(paths("go", "linux", { GOCACHE: value })).toEqual([at("linux", "go", "pkg", "mod")]);
	});

	it("uses MAVEN_USER_HOME only for wrapper distributions", () => {
		const custom = at("linux", "maven-home");
		expect(paths("maven", "linux", { MAVEN_USER_HOME: custom })).toEqual([
			at("linux", ".m2", "repository"),
			posix.join(custom, "wrapper", "dists"),
		]);
	});

	it("adds only UID-qualified pnpm lock children below a qualified POSIX runtime root", () => {
		const runtime = "/run/user/1000";
		expect(paths("pnpm", "linux", {}, { pnpmRuntimeRoot: runtime })).toEqual([
			at("linux", ".local", "share", "pnpm", "store"),
			at("linux", ".cache", "pnpm"),
			at("linux", ".local", "state", "pnpm"),
			posix.join(runtime, "pnpm-store-operation-locks-1000"),
			posix.join(runtime, "pnpm-dir-locks-1000"),
			posix.join(runtime, "pnpm-verify-deps-install-locks-1000"),
			posix.join(runtime, "pnpm-modules-swaps-1000"),
			posix.join(runtime, "pnpm-wasm-sqlite-1000"),
		]);
		expect(paths("pnpm", "linux", {}, { pnpmRuntimeRoot: runtime, uid: null })).toHaveLength(3);
	});
});

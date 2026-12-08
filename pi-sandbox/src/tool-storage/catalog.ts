import { posix } from "node:path";
import { hostFor } from "../host";
import { envValue, pathApi, type ToolStoragePlatform } from "./paths";

export type { ToolStoragePlatform } from "./paths";

export type ToolStorageProfileId =
	| "pip"
	| "uv"
	| "npm"
	| "corepack"
	| "pnpm"
	| "yarn"
	| "bun"
	| "go"
	| "maven"
	| "gradle"
	| "vcpkg"
	| "playwright";

export interface ToolStorageContext {
	platform: ToolStoragePlatform;
	env: NodeJS.ProcessEnv;
	home: string;
	workspaceRoot: string;
	uid: number | null;
	/** An XDG runtime root whose ownership and permissions were validated by detection. */
	pnpmRuntimeRoot: string | null;
}

export interface ToolStorageRoot {
	profile: ToolStorageProfileId;
	path: string;
}

export interface ToolStorageProfileDefinition {
	id: ToolStorageProfileId;
	commands: readonly string[];
	wrappers?: readonly string[];
	roots(context: ToolStorageContext): ToolStorageRoot[];
}

function env(context: ToolStorageContext, name: string): string | undefined {
	return envValue(context.env, context.platform, name);
}

/** Tool-specific paths may be relative to the project; XDG paths cannot. */
function overridePath(context: ToolStorageContext, value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const path = pathApi(context.platform);
	return path.isAbsolute(value) ? path.normalize(value) : path.resolve(context.workspaceRoot, value);
}

function overrideEnv(context: ToolStorageContext, name: string): string | undefined {
	return overridePath(context, env(context, name));
}

/** XDG 变量只接受绝对路径：相对取值按未设置处理。 */
function xdg(
	context: ToolStorageContext,
	name: "XDG_CACHE_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME",
): string | undefined {
	const value = env(context, name);
	const path = pathApi(context.platform);
	return value !== undefined && path.isAbsolute(value) ? path.normalize(value) : undefined;
}

function roots(profile: ToolStorageProfileId, paths: readonly (string | undefined)[]): ToolStorageRoot[] {
	return paths.filter((path): path is string => path !== undefined).map((path) => ({ profile, path }));
}

function pipRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const dirs = hostFor(context.platform).dirs;
	const cache =
		overrideEnv(context, "PIP_CACHE_DIR") ??
		dirs.libraryCache(context, "pip") ??
		dirs.localAppData(context, "pip", "Cache");
	return roots("pip", [cache]);
}

function uvRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const dirs = hostFor(context.platform).dirs;
	const cache =
		overrideEnv(context, "UV_CACHE_DIR") ?? dirs.dotCache(context, "uv") ?? dirs.localAppData(context, "uv", "cache");
	const python =
		overrideEnv(context, "UV_PYTHON_INSTALL_DIR") ??
		dirs.data(context, "uv", "python") ??
		dirs.roamingAppData(context, "uv", "data", "python");
	return roots("uv", [cache, python]);
}

function npmRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const overridden = overridePath(context, env(context, "npm_config_cache") ?? env(context, "NPM_CONFIG_CACHE"));
	return roots("npm", [
		overridden ??
			hostFor(context.platform).dirs.localAppData(context, "npm-cache") ??
			pathApi(context.platform).join(context.home, ".npm"),
	]);
}

function corepackRoots(context: ToolStorageContext): ToolStorageRoot[] {
	return roots("corepack", [
		overrideEnv(context, "COREPACK_HOME") ??
			hostFor(context.platform).dirs.localAppData(context, "node", "corepack") ??
			posix.join(context.home, ".cache", "node", "corepack"),
	]);
}

const PNPM_LOCK_NAMES = [
	"pnpm-store-operation-locks",
	"pnpm-dir-locks",
	"pnpm-verify-deps-install-locks",
	"pnpm-modules-swaps",
	"pnpm-wasm-sqlite",
] as const;

function pnpmRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const path = pathApi(context.platform);
	const dirs = hostFor(context.platform).dirs;
	const pnpmHome = overrideEnv(context, "PNPM_HOME");
	const data = xdg(context, "XDG_DATA_HOME");
	const store =
		pnpmHome !== undefined
			? path.join(pnpmHome, "store")
			: data !== undefined
				? path.join(data, "pnpm", "store")
				: dirs.userLibrary(context, "pnpm", "store");
	const cacheBase = xdg(context, "XDG_CACHE_HOME");
	const cache =
		cacheBase !== undefined
			? path.join(cacheBase, "pnpm")
			: (dirs.libraryCache(context, "pnpm") ?? dirs.localAppData(context, "pnpm-cache"));
	const stateBase = xdg(context, "XDG_STATE_HOME");
	const state =
		stateBase !== undefined
			? path.join(stateBase, "pnpm")
			: (dirs.state(context, "pnpm") ?? dirs.localAppData(context, "pnpm-state"));
	// 锁目录：Windows 在 LOCALAPPDATA（单用户命名空间，锁名不分片）；POSIX 用通过准入检查的 XDG 运行目录，锁名按 uid 分片。
	const lockRoot =
		dirs.localAppData(context) ??
		(context.pnpmRuntimeRoot !== null && context.uid !== null ? context.pnpmRuntimeRoot : null);
	const scoped = hostFor(context.platform).uid !== null;
	const locks =
		lockRoot === null ? [] : PNPM_LOCK_NAMES.map((name) => path.join(lockRoot, scoped ? `${name}-${context.uid}` : name));
	return roots("pnpm", [store, cache, state, ...locks]);
}

/** Yarn classic 的缓存目录名随平台而异（工具自身的行为）：linux 小写，macOS 与 Windows 大写。 */
const YARN_CLASSIC_DIR: Partial<Record<ToolStoragePlatform, string>> = { linux: "yarn", darwin: "Yarn" };

function yarnRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const path = pathApi(context.platform);
	const dirs = hostFor(context.platform).dirs;
	const classic =
		overrideEnv(context, "YARN_CACHE_FOLDER") ??
		dirs.systemCache(context, YARN_CLASSIC_DIR[context.platform] ?? "yarn") ??
		dirs.localAppData(context, "Yarn", "Cache");
	const berry = overrideEnv(context, "YARN_GLOBAL_FOLDER") ?? path.join(context.home, ".yarn", "berry");
	return roots("yarn", [classic, berry]);
}

function bunRoots(context: ToolStorageContext): ToolStorageRoot[] {
	return roots("bun", [
		overrideEnv(context, "BUN_INSTALL_CACHE_DIR") ??
			pathApi(context.platform).join(context.home, ".bun", "install", "cache"),
	]);
}

function goRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const path = pathApi(context.platform);
	const dirs = hostFor(context.platform).dirs;
	let mod = overrideEnv(context, "GOMODCACHE");
	if (mod === undefined) {
		const goPath = env(context, "GOPATH")
			?.split(dirs.listDelimiter)
			.find((entry) => entry.length > 0);
		const base = overridePath(context, goPath) ?? path.join(context.home, "go");
		mod = path.join(base, "pkg", "mod");
	}
	const goCache = env(context, "GOCACHE");
	let build: string | undefined;
	if (goCache !== undefined && goCache !== "off") {
		// Go rejects relative GOCACHE values rather than resolving them against the project.
		build = path.isAbsolute(goCache) ? path.normalize(goCache) : undefined;
	} else if (goCache === undefined) {
		build = dirs.systemCache(context, "go-build") ?? dirs.localAppData(context, "go-build");
	}
	return roots("go", [mod, build]);
}

function mavenRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const path = pathApi(context.platform);
	const wrapperHome = overrideEnv(context, "MAVEN_USER_HOME") ?? path.join(context.home, ".m2");
	return roots("maven", [path.join(context.home, ".m2", "repository"), path.join(wrapperHome, "wrapper", "dists")]);
}

function gradleRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const path = pathApi(context.platform);
	const base = overrideEnv(context, "GRADLE_USER_HOME") ?? path.join(context.home, ".gradle");
	return roots("gradle", [
		path.join(base, "caches"),
		path.join(base, "daemon"),
		path.join(base, "jdks"),
		path.join(base, "wrapper", "dists"),
	]);
}

function vcpkgRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const path = pathApi(context.platform);
	const dirs = hostFor(context.platform).dirs;
	const cacheBase = dirs.dotCache(context) ?? dirs.localAppData(context);
	if (cacheBase === undefined) throw new Error("no cache directory convention on this platform");
	const cache = path.join(cacheBase, "vcpkg");
	const root = overrideEnv(context, "VCPKG_ROOT");
	const binary = overrideEnv(context, "VCPKG_DEFAULT_BINARY_CACHE") ?? path.join(cache, "archives");
	const registries = overrideEnv(context, "X_VCPKG_REGISTRIES_CACHE") ?? path.join(cache, "registries");
	const downloads = overrideEnv(context, "VCPKG_DOWNLOADS") ?? path.join(root ?? cache, "downloads");
	return roots("vcpkg", [
		binary,
		registries,
		downloads,
		root === undefined ? undefined : path.join(root, "buildtrees"),
		root === undefined ? undefined : path.join(root, "packages"),
	]);
}

function playwrightRoots(context: ToolStorageContext): ToolStorageRoot[] {
	const overridden = env(context, "PLAYWRIGHT_BROWSERS_PATH");
	if (overridden === "0") return [];
	const path = pathApi(context.platform);
	if (overridden !== undefined) {
		const initCwd = overrideEnv(context, "INIT_CWD");
		return roots("playwright", [path.resolve(initCwd ?? context.workspaceRoot, overridden)]);
	}
	const dirs = hostFor(context.platform).dirs;
	return roots("playwright", [
		dirs.systemCache(context, "ms-playwright") ?? dirs.localAppData(context, "ms-playwright"),
	]);
}

export const TOOL_STORAGE_PROFILES: readonly ToolStorageProfileDefinition[] = [
	{ id: "pip", commands: ["pip", "pip3", "python", "python3", "py"], roots: pipRoots },
	{ id: "uv", commands: ["uv"], roots: uvRoots },
	{ id: "npm", commands: ["npm", "npx"], roots: npmRoots },
	{ id: "corepack", commands: ["corepack", "pnpm", "yarn"], roots: corepackRoots },
	{ id: "pnpm", commands: ["pnpm", "pnpx", "corepack"], roots: pnpmRoots },
	{ id: "yarn", commands: ["yarn", "yarnpkg", "corepack"], roots: yarnRoots },
	{ id: "bun", commands: ["bun", "bunx"], roots: bunRoots },
	{ id: "go", commands: ["go"], roots: goRoots },
	{ id: "maven", commands: ["mvn"], wrappers: ["mvnw", "mvnw.cmd"], roots: mavenRoots },
	{ id: "gradle", commands: ["gradle"], wrappers: ["gradlew", "gradlew.bat"], roots: gradleRoots },
	{ id: "vcpkg", commands: ["vcpkg"], roots: vcpkgRoots },
	{
		id: "playwright",
		commands: ["playwright", "playwright-cli"],
		wrappers: [
			"node_modules/.bin/playwright",
			"node_modules/.bin/playwright.cmd",
			"node_modules/.bin/playwright.ps1",
			"node_modules/.bin/playwright-cli",
			"node_modules/.bin/playwright-cli.cmd",
			"node_modules/.bin/playwright-cli.ps1",
			".venv/bin/playwright",
			"venv/bin/playwright",
			".venv/Scripts/playwright.exe",
			"venv/Scripts/playwright.exe",
		],
		roots: playwrightRoots,
	},
];

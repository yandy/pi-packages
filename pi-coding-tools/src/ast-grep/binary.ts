import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { detectHost, type Host } from "@yandy0725/pi-shared/host";
import { enumeratePathCandidates } from "@yandy0725/pi-shared/path-exec";

const MIN_BINARY_SIZE_BYTES = 10_000;

export const INSTALL_HINT = [
	"ast-grep binary not found.",
	"",
	"Install options:",
	"  npm install -g @ast-grep/cli",
	"  cargo install ast-grep --locked",
	"  brew install ast-grep",
].join("\n");

function isValidBinary(filePath: string): boolean {
	try {
		return statSync(filePath).size > MIN_BINARY_SIZE_BYTES;
	} catch {
		return false;
	}
}

const PLATFORM_PACKAGE_MAP: Record<string, string> = {
	"darwin-arm64": "@ast-grep/cli-darwin-arm64",
	"darwin-x64": "@ast-grep/cli-darwin-x64",
	"linux-arm64": "@ast-grep/cli-linux-arm64-gnu",
	"linux-x64": "@ast-grep/cli-linux-x64-gnu",
	"win32-x64": "@ast-grep/cli-win32-x64-msvc",
	"win32-arm64": "@ast-grep/cli-win32-arm64-msvc",
};

/** 平台与架构组合对应的 ast-grep 平台包名；未知组合返回 null。 */
export function platformPackageFor(platform: string, arch: string): string | null {
	return PLATFORM_PACKAGE_MAP[`${platform}-${arch}`] ?? null;
}

/** 目标平台对应的 ast-grep 平台包名；未知平台返回 null（导出仅供单测）。 */
export function getPlatformPackageName(host: Host = detectHost()): string | null {
	return platformPackageFor(host.platform, host.arch);
}

/** 解析 ast-grep 路径的可注入依赖：目标平台与 PATH 环境，缺省时读当前进程。 */
export interface AstGrepLookupDeps {
	host?: Host;
	env?: NodeJS.ProcessEnv;
}

function findOnPath(binaryName: string, deps: AstGrepLookupDeps): string | null {
	const candidates = enumeratePathCandidates(binaryName, { env: deps.env, platform: deps.host?.platform });
	for (const candidate of candidates) {
		if (existsSync(candidate) && isValidBinary(candidate)) return candidate;
	}
	return null;
}

// ast-grep binary naming: cargo/brew/Linux ships `ast-grep`;
// @ast-grep/cli npm package internal shim is named `sg`.
// sg is NOT searched on PATH — it collides with Unix sg(1) (switch-group).
// The sg shim is still found via findBinaryInCliPackage() (package-internal).
function findBinaryInCliPackage(host: Host): string | null {
	try {
		const require = createRequire(import.meta.url);
		const cliPackageJsonPath = require.resolve("@ast-grep/cli/package.json");
		const cliDirectory = dirname(cliPackageJsonPath);
		const p = join(cliDirectory, host.executableName("sg"));
		if (existsSync(p) && isValidBinary(p)) return p;
	} catch {}
	return null;
}

/**
 * 平台 npm 包里的 `ast-grep` 二进制。
 *
 * 解析起点是 `@ast-grep/cli` 所在目录，而不是本包目录：平台包是该包的 optional 依赖，
 * 在 pnpm 的 isolated 布局下与它做邻居（只在 `.pnpm/` 里），从本包目录的解析链走不进去，
 * `require.resolve` 会直接抛错；npm 时代能成是因为它是平铺到仓库根的。
 *
 * `cliDirectory` 仅供单测注入具体布局，生产调用不传。
 */
export function findBinaryInPlatformPackage(cliDirectory?: string, host: Host = detectHost()): string | null {
	const platformPackage = getPlatformPackageName(host);
	if (platformPackage === null) return null;
	try {
		const require = createRequire(import.meta.url);
		const from = cliDirectory ?? dirname(require.resolve("@ast-grep/cli/package.json"));
		const packageJsonPath = require.resolve(`${platformPackage}/package.json`, { paths: [from] });
		const packageDirectory = dirname(packageJsonPath);
		const p = join(packageDirectory, host.executableName("ast-grep"));
		if (existsSync(p) && isValidBinary(p)) return p;
	} catch {}
	return null;
}

export function findAstGrepPathSync(deps: AstGrepLookupDeps = {}): string | null {
	const host = deps.host ?? detectHost();
	// 1. PATH: only ast-grep (sg collides with Unix switch-group command)
	// 不预先拼扩展名：平台相关的 PATHEXT 展开在 enumeratePathCandidates 里做。
	const onPath = findOnPath("ast-grep", deps);
	if (onPath) return onPath;
	// 2. @ast-grep/cli 包内 sg shim
	const inCli = findBinaryInCliPackage(host);
	if (inCli) return inCli;
	// 3. 平台 npm 包（二进制名 ast-grep）
	const inPlatform = findBinaryInPlatformPackage(undefined, host);
	if (inPlatform) return inPlatform;
	return null;
}

let resolved: string | null = null;

export async function getAstGrepPath(): Promise<string | null> {
	if (resolved && existsSync(resolved)) return resolved;
	const p = findAstGrepPathSync();
	if (p) resolved = p;
	return p;
}

export function resetResolvedForTests(): void {
	resolved = null;
}

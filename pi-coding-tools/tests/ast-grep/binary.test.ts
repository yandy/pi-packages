import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectHost, hostFor } from "@yandy0725/pi-shared/host";
import {
	findAstGrepPathSync,
	findBinaryInPlatformPackage,
	getPlatformPackageName,
	platformPackageFor,
	resetResolvedForTests,
} from "../../src/ast-grep/binary";

/** 与 `binary.ts` 的 `isValidBinary` 阈值一致：小于 10KB 的是 JS 壳，不是真二进制。 */
const MIN_BINARY_SIZE_BYTES = 10_000;

describe("platformPackageFor", () => {
	it.each<[string, string, string | null]>([
		["darwin", "arm64", "@ast-grep/cli-darwin-arm64"],
		["darwin", "x64", "@ast-grep/cli-darwin-x64"],
		["linux", "arm64", "@ast-grep/cli-linux-arm64-gnu"],
		["linux", "x64", "@ast-grep/cli-linux-x64-gnu"],
		["win32", "x64", "@ast-grep/cli-win32-x64-msvc"],
		["win32", "arm64", "@ast-grep/cli-win32-arm64-msvc"],
		["win32", "x86", null],
		["freebsd", "x64", null],
	])("maps %s-%s to %s", (platform, arch, expected) => {
		expect(platformPackageFor(platform, arch)).toBe(expected);
	});
});

// 为什么不在真实 checkout 上断言 `findAstGrepPathSync() !== null`：vitest 的解析环境
// 比运行时宽松（它把 `node_modules/.pnpm/node_modules` 放进了解析链），所以在测试里
// 「解析得到」并不说明用户 `pi install` 之后也解析得到——那正是这条回归骗过测试的方式。
// 因此这里用临时目录构造布局，钉住「以 @ast-grep/cli 目录为起点解析平台包」这件事本身。
describe("ast-grep 平台包解析", () => {
	let dir: string;

	beforeEach(() => {
		// require.resolve 返回真实路径（macOS 的 /var 是 /private/var 的符号链接），
		// 测试夹具先 canonical 化，避免期望值停留在 symlink 拼写。
		dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ast-grep-resolve-")));
		resetResolvedForTests();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("以 @ast-grep/cli 目录为起点解析平台包里的二进制", () => {
		const platformPackage = getPlatformPackageName();
		// 有平台映射的平台才谈得上这一级；其余平台（未知组合）直接跳过。
		if (platformPackage === null) return;

		const cliDir = join(dir, "node_modules", "@ast-grep", "cli");
		const platformDir = join(dir, "node_modules", platformPackage);
		mkdirSync(cliDir, { recursive: true });
		mkdirSync(platformDir, { recursive: true });
		writeFileSync(join(platformDir, "package.json"), JSON.stringify({ name: platformPackage, version: "0.0.0" }));

		const binaryName = detectHost().executableName("ast-grep");
		const binaryPath = join(platformDir, binaryName);
		writeFileSync(binaryPath, Buffer.alloc(MIN_BINARY_SIZE_BYTES + 1));

		expect(findBinaryInPlatformPackage(cliDir)).toBe(binaryPath);
	});

	// win32 只映射 x64 与 arm64 两个架构；其余架构上无法构造这条布局。
	it("win32 在平台包里找 .exe 名字", () => {
		const platformPackage = getPlatformPackageName(hostFor("win32"));
		if (platformPackage === null) return;

		const cliDir = join(dir, "node_modules", "@ast-grep", "cli");
		const platformDir = join(dir, "node_modules", platformPackage);
		mkdirSync(cliDir, { recursive: true });
		mkdirSync(platformDir, { recursive: true });
		writeFileSync(join(platformDir, "package.json"), JSON.stringify({ name: platformPackage, version: "0.0.0" }));

		const binaryPath = join(platformDir, "ast-grep.exe");
		writeFileSync(binaryPath, Buffer.alloc(MIN_BINARY_SIZE_BYTES + 1));

		expect(findBinaryInPlatformPackage(cliDir, hostFor("win32"))).toBe(binaryPath);

		// 负样本：同一棵树里只有无扩展名的 ast-grep 时，win32 不认它。
		const bareCliDir = join(dir, "bare", "node_modules", "@ast-grep", "cli");
		const barePlatformDir = join(dir, "bare", "node_modules", platformPackage);
		mkdirSync(bareCliDir, { recursive: true });
		mkdirSync(barePlatformDir, { recursive: true });
		writeFileSync(join(barePlatformDir, "package.json"), JSON.stringify({ name: platformPackage, version: "0.0.0" }));
		writeFileSync(join(barePlatformDir, "ast-grep"), Buffer.alloc(MIN_BINARY_SIZE_BYTES + 1));

		expect(findBinaryInPlatformPackage(bareCliDir, hostFor("win32"))).toBeNull();
	});

	// 第二条钉的是「这个 checkout 真的装上了二进制」：两个 integration 套件的入口是
	// `describe.skipIf(findAstGrepPathSync() === null)`，解析不到时它们静默 skip、CI 假绿。
	// vitest 的解析链比运行时宽松（含 .pnpm/node_modules），所以上面那条负责钉解析起点，
	// 这条负责钉「二进制存在」。
	it("在本 checkout 里解析出真实二进制", () => {
		resetResolvedForTests();
		const path = findAstGrepPathSync();
		expect(path).not.toBeNull();
		expect(statSync(path as string).size).toBeGreaterThan(MIN_BINARY_SIZE_BYTES);
	});

	it("POSIX PATH 缺失时不把 cwd 中的 ast-grep 当作 PATH 命中", () => {
		const fromCwd = join(dir, "ast-grep");
		writeFileSync(fromCwd, Buffer.alloc(MIN_BINARY_SIZE_BYTES + 1));

		expect(findAstGrepPathSync({ host: hostFor("linux"), env: {} })).not.toBe(fromCwd);
	});

	// PATH 候选枚举已迁到共享 `./path-exec`；验收策略（exists + 最小体积）仍留在本包，
	// 这条钉住迁移没把它降级成「存在即可」。
	it("跳过 PATH 上体积不足的候选，继续找下一个目录", () => {
		const small = join(dir, "small");
		const big = join(dir, "big");
		mkdirSync(small, { recursive: true });
		mkdirSync(big, { recursive: true });
		writeFileSync(join(small, "ast-grep"), Buffer.alloc(16));
		const binary = join(big, "ast-grep");
		writeFileSync(binary, Buffer.alloc(MIN_BINARY_SIZE_BYTES + 1));
		vi.stubEnv("PATH", [small, big].join(delimiter));
		try {
			expect(findAstGrepPathSync()).toBe(binary);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

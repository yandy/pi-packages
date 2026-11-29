import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	findAstGrepPathSync,
	findBinaryInPlatformPackage,
	getPlatformPackageName,
	resetResolvedForTests,
} from "../../src/ast-grep/binary";

/** 与 `binary.ts` 的 `isValidBinary` 阈值一致：小于 10KB 的是 JS 壳，不是真二进制。 */
const MIN_BINARY_SIZE_BYTES = 10_000;

// 为什么不在真实 checkout 上断言 `findAstGrepPathSync() !== null`：vitest 的解析环境
// 比运行时宽松（它把 `node_modules/.pnpm/node_modules` 放进了解析链），所以在测试里
// 「解析得到」并不说明用户 `pi install` 之后也解析得到——那正是这条回归骗过测试的方式。
// 因此这里用临时目录构造布局，钉住「以 @ast-grep/cli 目录为起点解析平台包」这件事本身。
describe("ast-grep 平台包解析", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ast-grep-resolve-"));
		resetResolvedForTests();
	});

	afterEach(() => {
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

		const binaryName = process.platform === "win32" ? "ast-grep.exe" : "ast-grep";
		const binaryPath = join(platformDir, binaryName);
		writeFileSync(binaryPath, Buffer.alloc(MIN_BINARY_SIZE_BYTES + 1));

		 expect(findBinaryInPlatformPackage(cliDir)).toBe(binaryPath);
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
});

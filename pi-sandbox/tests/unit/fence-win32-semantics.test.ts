// pi-sandbox/tests/unit/fence-win32-semantics.test.ts
/**
 * Windows 路径语义下的词法围栏：注入 `win32Paths`，所以在任何宿主上都执行。用例喂给 `isWithinRoots`
 * 的是字面 `C:\…` 路径（不依赖真实文件系统）：分隔符归一、盘根边界、盘符相对路径与大小写折叠。
 * 依赖真实 NTFS 行为（大小写不敏感的文件系统、junction、短文件名）的用例在 `tests/win32/e2e.test.ts`。
 */
import { describe, expect, it } from "vitest";
import { isWithinRoots } from "../../src/fence";
import { win32Paths } from "../../src/host";

describe("win32 containment", () => {
	// win32 字面 fixture 一律用真机上不会存在的 C:\__pi_sandbox_fixture__…：若 C:\work\demo
	// 真存在，dev/ino 身份回退会命中仅大小写不同的拼写，case-sensitive 断言会假性失败。
	it("normalizes / to \\ and bounds on the platform separator", () => {
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\Demo\\a.txt", ["C:\\__pi_sandbox_fixture__\\demo"], win32Paths)).toBe(true);
		expect(isWithinRoots("C:/__pi_sandbox_fixture__/Demo/a.txt", ["C:\\__pi_sandbox_fixture__\\demo"], win32Paths)).toBe(true);
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\demo2", ["C:\__pi_sandbox_fixture__\\demo"], win32Paths)).toBe(false);
	});

	it("treats the bare drive letter as the drive root only when a separator follows", () => {
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\demo", ["C:\\"], win32Paths)).toBe(true); // 盘根：去尾成 "C:" 后由分隔符继续
		expect(isWithinRoots("C:work", ["C:\\"], win32Paths)).toBe(false); // 盘相对路径不是盘根子路径
		expect(isWithinRoots("C:", ["C:\\"], win32Paths)).toBe(false);
	});

	it("matches the project config root case-insensitively without accepting prefix siblings", () => {
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\Demo\\.PI\\settings.json", ["C:\\__pi_sandbox_fixture__\\demo\\.pi"], win32Paths)).toBe(true);
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\Demo\\.pix\\settings.json", ["C:\\__pi_sandbox_fixture__\\demo\\.pi"], win32Paths)).toBe(false);
	});

	it("keeps siblings apart when one name is a prefix of the other", () => {
		// UNC 正向由词法快路径命中，不触碰网络文件系统。负向用例改用不存在的本地 fixture：
		// 词法不命中后的身份回退只查询本地路径，不能访问 \\srv\share 这类真实网络位置。
		expect(isWithinRoots("\\\\srv\\share\\d\\x", ["\\\\srv\\share"], win32Paths)).toBe(true);
		expect(
			isWithinRoots(
				"C:\\__pi_sandbox_fixture__\\share2\\x",
				["C:\\__pi_sandbox_fixture__\\share"],
				win32Paths,
			),
		).toBe(false);
	});
});

// pi-sandbox/tests/win32/fence.test.ts
/**
 * The containment case that only holds on Windows: it feeds `isWithinRoots`
 * literal `C:\…` spellings and relies on the host separator being `\`, which is
 * exactly what the fence policy does on win32. Off Windows `\` is an ordinary
 * filename character, so the same assertions would encode a different question;
 * the whole directory is excluded there by `vitest.config.ts` and the case
 * carries no platform guard.
 */
import { describe, expect, it } from "vitest";
import { isWithinRoots } from "../../src/fence";

describe("win32 containment", () => {
	// win32 字面 fixture 一律用真机上不会存在的 C:\__pi_sandbox_fixture__…：若 C:\work\demo
	// 真存在，dev/ino 身份回退会命中仅大小写不同的拼写，case-sensitive 断言会假性失败。
	it("normalizes / to \\ and bounds on the platform separator (win32)", () => {
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\Demo\\a.txt", ["C:\\__pi_sandbox_fixture__\\demo"], false)).toBe(true);
		expect(isWithinRoots("C:/__pi_sandbox_fixture__/Demo/a.txt", ["C:\\__pi_sandbox_fixture__\\demo"], false)).toBe(true);
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\demo2", ["C:\\__pi_sandbox_fixture__\\demo"], false)).toBe(false);
		expect(isWithinRoots("C:\\__pi_sandbox_fixture__\\demo", ["C:\\"], false)).toBe(true); // 盘根：去尾成 "C:" 后由分隔符继续
		expect(isWithinRoots("C:work", ["C:\\"], false)).toBe(false); // 盘相对路径不是盘根子路径
	});
});

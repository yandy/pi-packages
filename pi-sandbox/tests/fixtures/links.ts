// pi-sandbox/tests/fixtures/links.ts
import { symlinkSync } from "node:fs";

/**
 * 目录符号链接夹具：Windows 上创建目录 symlink 需要特权，改用同义的 junction——
 * 两者都是被测代码不跟随的 reparse point。
 */
export function symlinkOrJunction(target: string, link: string): void {
	symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

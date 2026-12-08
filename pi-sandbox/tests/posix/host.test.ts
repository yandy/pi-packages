// pi-sandbox/tests/posix/host.test.ts
/**
 * 只有 POSIX 才成立的宿主事实：可执行性由执行位决定。Windows 上 `accessSync(X_OK)` 不检查执行位
 * （任何存在的文件都通过），所以这条断言依赖真实的 POSIX 文件系统；Windows 一侧见 `tests/unit/host.test.ts`。
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostFor } from "../../src/host";

describe("executability", () => {
	let dir: string;
	let plain: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-sandbox-host-exec-"));
		plain = join(dir, "tool");
		writeFileSync(plain, "");
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("posix: the execute bit decides", () => {
		const linux = hostFor("linux");
		expect(linux.isExecutable(plain)).toBe(false);
		chmodSync(plain, 0o755);
		expect(linux.isExecutable(plain)).toBe(true);
	});
});

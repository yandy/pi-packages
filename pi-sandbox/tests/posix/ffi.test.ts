// pi-sandbox/tests/posix/ffi.test.ts
/**
 * The one `win32/ffi` path case that only holds off Windows: `toNtPath` /
 * `fromNtPath` must leave POSIX paths untouched.
 *
 * `tests/posix/` so the platform requirement is answered by the
 * directory (Windows excludes the whole directory in `vitest.config.ts`) instead
 * of by a `process.platform` guard on the case. The win32 spellings live in
 * `tests/win32/ffi.test.ts`, the cross-platform byte-level cases in
 * `tests/unit/win32/ffi.test.ts`.
 */
import { describe, expect, it } from "vitest";
import * as ffi from "../../src/win32/ffi.js";

describe("win32 ffi helpers off win32", () => {
	it("refuses to load the Win32 binding table", () => {
		// 绑定表要先加载 kernel32.dll：非 Windows 宿主上必须抛错而不是加载失败的 DLL。Windows 上的正例在 tests/win32/ffi.test.ts。
		expect(() => ffi.win32SyncBindings()).toThrowError(/only available on win32 hosts/);
	});

	it("leaves paths untouched off win32", () => {
		expect(ffi.toNtPath("/tmp/a b")).toBe("/tmp/a b");
		expect(ffi.fromNtPath("/tmp/a b")).toBe("/tmp/a b");
	});
});

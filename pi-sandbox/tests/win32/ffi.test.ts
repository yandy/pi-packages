// pi-sandbox/tests/win32/ffi.test.ts
/**
 * The two `win32/ffi` cases that only hold on Windows: NT path spelling and the
 * real `kernel32.dll` binding table. Off Windows `toNtPath` / `fromNtPath` leave
 * paths untouched and `win32SyncBindings()` must throw, so the platform
 * requirement is answered by this directory (non-Windows excludes
 * `tests/win32/**` in `vitest.config.ts`) instead of by a per-case guard. The
 * off-Windows mirror lives in `tests/posix/ffi.test.ts`, the cross-platform
 * byte-level cases in `tests/unit/win32/ffi.test.ts`.
 */
import { describe, expect, it } from "vitest";
import * as ffi from "../../src/win32/ffi.js";

describe("win32 ffi helpers", () => {
	it("spells drive and UNC paths for the handle APIs", () => {
		expect(ffi.toNtPath("C:\\a b\\c")).toBe(String.raw`\\?\C:\a b\c`);
		expect(ffi.toNtPath("\\\\srv\\share\\d")).toBe(String.raw`\\?\UNC\srv\share\d`);
		expect(ffi.toNtPath(String.raw`\\?\C:\x`)).toBe(String.raw`\\?\C:\x`);
		expect(ffi.fromNtPath(String.raw`\\?\UNC\srv\share\d`)).toBe("\\\\srv\\share\\d");
		expect(ffi.fromNtPath(String.raw`\\?\C:\x`)).toBe("C:\\x");
	});
	it("binds the handle-based security calls", () => {
		const api = ffi.win32SyncBindings();
		for (const name of ["getSecurityInfo", "setSecurityInfo", "getSecurityDescriptorControl"]) {
			expect(api).toHaveProperty(name, expect.any(Function));
		}
	});
});

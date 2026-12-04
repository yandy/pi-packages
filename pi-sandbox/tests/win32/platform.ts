// pi-sandbox/tests/win32/platform.ts
/**
 * Platform grouping for the win32 backend's tests.
 *
 * The `win32-*.test.ts` files are mostly cross-platform on purpose: they drive
 * the modules through the fake binding table in `./fake-acl.ts` (or through
 * injected deps), so they verify ACL bytes, SID derivation, the walker, the
 * release algorithm and the label plumbing on every host — cheap coverage that
 * catches logic errors before Windows CI ever runs.
 *
 * Only two kinds of case need a named group:
 *  - a case that spawns a real entry (`runner.js`, `release.js`) or otherwise
 *    needs the real Win32 API must live in {@link describeRealWin32}: off
 *    Windows those entry points fail before writing their contract (for
 *    example `release.js` resolves the binding table first and then writes only
 *    to stderr), so running them elsewhere asserts nothing about the product;
 *  - a case that pins the non-Windows fail-closed behavior of the same modules
 *    lives in {@link describePosix}.
 *
 * Keeping the decision at describe level (instead of `it.skipIf` scattered
 * across a file) is what makes a new case hard to leave unguarded.
 * @module
 */

import { describe } from "vitest";

/** Cases that need the real Win32 API or a real entry point; skipped off Windows. */
export const describeRealWin32 = process.platform === "win32" ? describe : describe.skip;

/** Cases that pin the non-Windows fail-closed behavior of the win32 modules. */
export const describePosix = process.platform === "win32" ? describe.skip : describe;

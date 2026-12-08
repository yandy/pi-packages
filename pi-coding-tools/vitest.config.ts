import { defineConfig } from "vitest/config";

// Platform assumptions live in directories: tests/win32 only makes sense on Windows and
// tests/posix only on POSIX, while every other directory runs on both. Cases therefore never
// gate themselves with it.skipIf(process.platform …).
const platformExclude = process.platform === "win32" ? ["tests/posix/**"] : ["tests/win32/**"];

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		// Overriding the default exclude means keeping these two entries, or tests under
		// dependency directories get collected as well.
		exclude: ["**/node_modules/**", "**/dist/**", ...platformExclude],
	},
});

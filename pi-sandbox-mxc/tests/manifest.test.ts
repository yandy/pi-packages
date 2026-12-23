import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { PackageManifest } from "../../scripts/lib/workspaces.ts";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

function readManifest(): PackageManifest {
	return JSON.parse(readFileSync(resolve(PACKAGE_DIR, "package.json"), "utf8")) as PackageManifest;
}

describe("package manifest", () => {
	it("points every declared extension entry at an existing file", () => {
		const pkg = readManifest();
		const entries = (pkg.pi?.extensions ?? []) as string[];
		expect(entries.length).toBeGreaterThan(0);

		for (const entry of entries) {
			expect(existsSync(resolve(PACKAGE_DIR, entry)), `missing pi extension entry: ${entry}`).toBe(true);
		}
	});
});

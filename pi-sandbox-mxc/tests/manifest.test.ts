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
	it("declares the public package, repository and extension entry", () => {
		const pkg = readManifest();

		expect(pkg.name).toBe("@yandy0725/pi-sandbox-mxc");
		expect(pkg.version).toBe("0.1.0");
		expect(pkg.private).not.toBe(true);
		expect(pkg.license).toBe("MIT");
		expect(pkg.type).toBe("module");
		expect(pkg.publishConfig).toEqual({ access: "public" });
		expect(pkg.repository).toEqual({
			type: "git",
			url: "https://github.com/yandy/pi-packages",
			directory: "pi-sandbox-mxc",
		});
		expect(pkg.keywords).toEqual(expect.arrayContaining(["pi-package"]));
		expect(pkg.pi?.extensions).toEqual(["./index.ts"]);

		for (const entry of (pkg.pi?.extensions ?? []) as string[]) {
			expect(existsSync(resolve(PACKAGE_DIR, entry)), `missing pi extension entry: ${entry}`).toBe(true);
		}
	});

	it("ships the extension sources and standard package scripts", () => {
		const pkg = readManifest();
		expect(pkg.files).toEqual(expect.arrayContaining(["index.ts", "src/"]));

		const scripts = pkg.scripts as Record<string, string>;
		for (const name of ["test", "test:watch", "typecheck", "lint", "format"]) {
			expect(scripts[name], `missing script: ${name}`).toEqual(expect.any(String));
		}
	});

	it("pins MXC and declares the narrow Windows volume adapter dependency", () => {
		const pkg = readManifest();
		expect(pkg.dependencies).toMatchObject({
			"@microsoft/mxc-sdk": "1.2.0",
			koffi: "^3.5.0",
		});
		expect(pkg.peerDependencies).toMatchObject({
			"@earendil-works/pi-coding-agent": ">=1.5.0",
			typebox: "*",
		});
	});

	it("pairs the private shared devDependency with bundleDependencies", () => {
		const pkg = readManifest();
		expect(pkg.devDependencies?.["@yandy0725/pi-shared"]).toBe("workspace:*");
		expect(pkg.bundleDependencies).toEqual(expect.arrayContaining(["@yandy0725/pi-shared"]));
		expect(pkg.dependencies?.["@yandy0725/pi-shared"]).toBeUndefined();
	});
});

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { readWorkspaceDirs } from "../../scripts/lib/workspaces.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function readScripts(dir: string): Record<string, string> | undefined {
	const manifest = JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8")) as {
		scripts?: Record<string, string>;
	};
	return manifest.scripts;
}

describe("workspace target check scripts", () => {
	it("exposes one aggregated check entry point in every workspace", () => {
		for (const dir of readWorkspaceDirs(repoRoot)) {
			const script = readScripts(dir)?.check;
			const scriptPath = script?.split(" ")[1];
			if (scriptPath !== undefined) {
				expect(existsSync(resolve(repoRoot, dir, scriptPath)), `${dir} ${scriptPath}`).toBe(true);
			}
			expect(script, `${dir} check`).toBe("node ../scripts/check.ts all --target .");
		}

		expect(readScripts(".")?.check).toBe("node scripts/check.ts all");
	});
});

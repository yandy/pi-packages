// pi-sandbox/tests/win32/mxc-e2e.test.ts
/**
 * Real MXC ProcessContainer tests. Every invocation uses the production helper
 * entry with --no-acl-fallback, so this suite never changes host DACLs through
 * the ACL runner. Fixtures and every denial target stay below one mkdtemp root.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RUNNER = fileURLToPath(new URL("../../src/win32/mxc-runner.js", import.meta.url));
const PROBE = fileURLToPath(new URL("../../src/win32/mxc-probe.js", import.meta.url));
const TIMEOUT = 90_000;

function hostProbeAvailable(): boolean {
	const result = spawnSync(process.execPath, [PROBE], { encoding: "utf8", timeout: 15_000, windowsHide: true });
	if (result.error !== undefined || result.status !== 0) return false;
	try {
		const report = JSON.parse(result.stdout) as { available?: boolean; tier?: string; denyPaths?: boolean };
		return report.available === true && report.tier === "base-container" && report.denyPaths === true;
	} catch {
		return false;
	}
}

const MXC_AVAILABLE = hostProbeAvailable();
let root = "";
let workspace = "";
let sessionTemp = "";
let extra = "";
let outside = "";
let protectedRoot = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sandbox-mxc-e2e-"));
	workspace = join(root, "workspace");
	sessionTemp = join(root, "session-temp");
	extra = join(root, "extra");
	outside = join(root, "outside");
	protectedRoot = join(workspace, ".pi");
	for (const dir of [workspace, sessionTemp, extra, outside]) mkdirSync(dir, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

interface RunOptions {
	writables?: string[];
	protected?: boolean;
}

function runMxc(source: string, args: string[] = [], options: RunOptions = {}) {
	const argv = [
		RUNNER,
		"--workspace", workspace,
		"--temp", sessionTemp,
		"--mode", "workspace-write",
		"--no-acl-fallback",
	];
	for (const dir of options.writables ?? []) argv.push("--writable", dir);
	if (options.protected ?? false) argv.push("--protected", protectedRoot);
	argv.push("--", process.execPath, "-e", source, ...args);
	const result = spawnSync(process.execPath, argv, {
		cwd: workspace,
		encoding: "utf8",
		timeout: TIMEOUT - 10_000,
		windowsHide: true,
	});
	if (result.error !== undefined) {
		throw new Error(`MXC runner spawn failed: ${result.error.message}\n${result.stderr ?? ""}`);
	}
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function streams(result: { stdout: string; stderr: string }): string {
	return `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

// This is an environment-capability gate, not a per-case platform guard: the
// whole file is already Windows-only through vitest.config.ts.
describe.skipIf(!MXC_AVAILABLE)("real Windows MXC runner", () => {
	it("writes granted roots, preserves exit/stdout and supports a piped Node grandchild", () => {
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
for (const [dir, name] of [[process.argv[1], "workspace"], [process.argv[2], "temp"], [process.argv[3], "extra"]]) {
  fs.writeFileSync(path.join(dir, name + ".txt"), name);
}
const child = spawnSync(process.execPath, ["-e", "process.stdout.write('grandchild-ok')"], { encoding: "utf8" });
if (child.status !== 0 || child.stdout !== "grandchild-ok") throw new Error("piped grandchild failed");
process.stdout.write("mxc-child-ok\\n");
process.exitCode = 37;
`;
		const result = runMxc(source, [workspace, sessionTemp, extra], { writables: [extra] });
		expect(result.status, streams(result)).toBe(37);
		expect(result.stdout).toContain("mxc-child-ok");
		expect(readFileSync(join(workspace, "workspace.txt"), "utf8")).toBe("workspace");
		expect(readFileSync(join(sessionTemp, "temp.txt"), "utf8")).toBe("temp");
		expect(readFileSync(join(extra, "extra.txt"), "utf8")).toBe("extra");
	}, TIMEOUT);

	it("allows reading an outside file but denies creating outside the write roots", () => {
		writeFileSync(join(outside, "readable.txt"), "host-data");
		const source = `
const fs = require("node:fs");
const path = require("node:path");
if (fs.readFileSync(path.join(process.argv[1], "readable.txt"), "utf8") !== "host-data") process.exit(40);
try { fs.writeFileSync(path.join(process.argv[1], "forbidden.txt"), "escape"); }
catch { process.exit(0); }
process.exit(41);
`;
		const result = runMxc(source, [outside]);
		expect(result.status, streams(result)).toBe(0);
		expect(existsSync(join(outside, "forbidden.txt"))).toBe(false);
	}, TIMEOUT);

	it("denies existing .pi modification, creation and deletion even with a nested RW root", () => {
		const nested = join(protectedRoot, "nested");
		mkdirSync(nested, { recursive: true });
		const settings = join(protectedRoot, "settings.json");
		writeFileSync(settings, "original");
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
let denied = 0;
for (const operation of [
  () => fs.writeFileSync(path.join(root, "settings.json"), "changed"),
  () => fs.writeFileSync(path.join(root, "nested", "new.txt"), "new"),
  () => fs.unlinkSync(path.join(root, "settings.json")),
]) {
  try { operation(); } catch { denied += 1; }
}
process.exit(denied === 3 ? 0 : 42);
`;
		const result = runMxc(source, [protectedRoot], { protected: true, writables: [nested] });
		expect(result.status, streams(result)).toBe(0);
		expect(readFileSync(settings, "utf8")).toBe("original");
		expect(existsSync(join(nested, "new.txt"))).toBe(false);
	}, TIMEOUT);

	it("creates a missing protected root but denies creation beneath it", () => {
		expect(existsSync(protectedRoot)).toBe(false);
		const source = `
const fs = require("node:fs");
const path = require("node:path");
try { fs.writeFileSync(path.join(process.argv[1], "new.txt"), "new"); }
catch { process.exit(0); }
process.exit(43);
`;
		const result = runMxc(source, [protectedRoot], { protected: true });
		expect(result.status, streams(result)).toBe(0);
		expect(existsSync(protectedRoot)).toBe(true);
		expect(existsSync(join(protectedRoot, "new.txt"))).toBe(false);
	}, TIMEOUT);

	it("denies both a protected junction and its realpath without replacing the junction", () => {
		const target = join(outside, "junction-target");
		mkdirSync(target);
		const original = join(target, "original.txt");
		writeFileSync(original, "original");
		symlinkSync(target, protectedRoot, "junction");
		expect(realpathSync.native(protectedRoot).toLowerCase()).toBe(realpathSync.native(target).toLowerCase());
		const source = `
const fs = require("node:fs");
const path = require("node:path");
const lexical = process.argv[1];
const target = process.argv[2];
let denied = 0;
for (const operation of [
  () => fs.writeFileSync(path.join(lexical, "lexical-escape.txt"), "escape"),
  () => fs.writeFileSync(path.join(target, "realpath-escape.txt"), "escape"),
  () => fs.unlinkSync(path.join(target, "original.txt")),
]) {
  try { operation(); } catch { denied += 1; }
}
process.exit(denied === 3 ? 0 : 44);
`;
		const result = runMxc(source, [protectedRoot, target], { protected: true, writables: [target] });
		expect(result.status, streams(result)).toBe(0);
		expect(readFileSync(original, "utf8")).toBe("original");
		expect(existsSync(join(target, "lexical-escape.txt"))).toBe(false);
		expect(existsSync(join(target, "realpath-escape.txt"))).toBe(false);
		expect(realpathSync.native(protectedRoot).toLowerCase()).toBe(realpathSync.native(target).toLowerCase());
	}, TIMEOUT);
});

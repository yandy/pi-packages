import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backendFor, type BackendHooks } from "../../src/backends";
import {
	assertShellAllowed,
	classifyDenial,
	classifyRunnerFailure,
	confine,
	SandboxUnavailableError,
} from "../../src/confine";
import { hostFor, UnsupportedWindowsShellError } from "../../src/host";

const selected = { runner: "bubblewrap", enforcement: "partial" } as const;
const hooks: BackendHooks = {
	nodeExecutable: "/usr/bin/node",
	runnerPath: "/pkg/mxc-runner.js",
	probePath: "/pkg/mxc-probe.js",
	existsSync: () => true,
};

let root: string;
let workspace: string;
let tempRoot: string;
let extra: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sandbox-mxc-confine-"));
	workspace = join(root, "workspace");
	tempRoot = join(root, "temp");
	extra = join(root, "extra");
	for (const dir of [workspace, tempRoot, extra]) mkdirSync(dir);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function flagValue(argv: readonly string[], flag: string): string | undefined {
	const index = argv.indexOf(flag);
	return index < 0 ? undefined : argv[index + 1];
}

describe("confine", () => {
	it("canonicalizes roots and appends the original argv after the selected backend prefix", () => {
		const original = ["bash", "-c", "printf '%s' \"a b\"", "--", "literal"] as const;
		const result = confine(original, "workspace-write", workspace, {
			tempRoot,
			extraRoots: [extra, realpathSync.native(extra)],
			probeTimeoutMs: 1234,
			selected,
			hooks,
		});

		const canonicalWorkspace = realpathSync.native(workspace);
		const protectedLexical = join(workspace, CONFIG_DIR_NAME);
		const protectedCanonical = join(canonicalWorkspace, CONFIG_DIR_NAME);
		expect(result.argv.slice(0, 4)).toEqual(["/usr/bin/node", "/pkg/mxc-runner.js", "--backend", "bubblewrap"]);
		expect(flagValue(result.argv, "--workspace")).toBe(canonicalWorkspace);
		expect(flagValue(result.argv, "--temp")).toBe(realpathSync.native(tempRoot));
		expect(flagValue(result.argv, "--probe-timeout")).toBe("1234");
		expect(result.argv.filter((token) => token === "--writable")).toHaveLength(1);
		expect(flagValue(result.argv, "--writable")).toBe(realpathSync.native(extra));
		expect(flagValue(result.argv, "--protected")).toBe(protectedLexical);
		expect(flagValue(result.argv, "--protected-canonical")).toBe(protectedCanonical);
		expect(result.argv.slice(-original.length - 1)).toEqual(["--", ...original]);
		expect(result.enforcement).toBe("partial");
		expect(result.runnerFailureRules).toEqual(backendFor("bubblewrap").failureRules);
	});

	it("preserves both protected spellings when the workspace itself is an alias", () => {
		const workspaceAlias = join(root, "workspace-alias");
		symlinkSync(workspace, workspaceAlias, process.platform === "win32" ? "junction" : "dir");
		const result = confine(["bash", "-c", "true"], "workspace-write", workspaceAlias, {
			tempRoot,
			selected,
			hooks,
		});

		const canonicalWorkspace = realpathSync.native(workspace);
		expect(flagValue(result.argv, "--workspace")).toBe(canonicalWorkspace);
		expect({
			lexicalPath: flagValue(result.argv, "--protected"),
			canonicalPath: flagValue(result.argv, "--protected-canonical"),
		}).toEqual({
			lexicalPath: join(workspaceAlias, CONFIG_DIR_NAME),
			canonicalPath: join(canonicalWorkspace, CONFIG_DIR_NAME),
		});
	});

	it("fails closed instead of lexically collapsing unsafe workspace parent segments", () => {
		const unsafeWorkspace = `${workspace}${sep}..${sep}outside`;
		expect(() =>
			confine(["bash", "-c", "true"], "workspace-write", unsafeWorkspace, {
				tempRoot,
				selected,
				hooks,
			}),
		).toThrowError(SandboxUnavailableError);
	});

	it("keeps read-only policy free of writable and protected-root grants", () => {
		const result = confine(["bash", "-c", "true"], "read-only", workspace, {
			tempRoot,
			extraRoots: [extra],
			selected,
			hooks,
		});
		expect(flagValue(result.argv, "--workspace")).toBe(realpathSync.native(workspace));
		expect(flagValue(result.argv, "--temp")).toBe(realpathSync.native(tempRoot));
		expect(result.argv).not.toContain("--writable");
		expect(result.argv).not.toContain("--protected");
		expect(result.argv).not.toContain("--protected-canonical");
	});

	it("fails closed with MXC availability guidance and never suggests bwrap", () => {
		let thrown: unknown;
		try {
			confine(["true"], "read-only", workspace, { tempRoot, selected: { runner: "unavailable" }, hooks });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SandboxUnavailableError);
		const message = (thrown as Error).message;
		expect(message).toContain("SANDBOX_UNAVAILABLE");
		expect(message).toContain("@microsoft/mxc-sdk");
		expect(message).toContain("danger-full-access");
		expect(message).toContain("NOT executed");
		expect(message).not.toMatch(/bwrap/iu);
	});

	it("uses host wording and includes the selected probe detail when the runner is unavailable", () => {
		let thrown: unknown;
		try {
			confine(["true"], "read-only", workspace, {
				tempRoot,
				selected: { runner: "unavailable", detail: "bubblewrap missing network tools" },
				hooks,
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SandboxUnavailableError);
		const message = (thrown as Error).message;
		expect(message).toContain("no usable MXC sandbox runner");
		expect(message).toContain("bubblewrap missing network tools");
		expect(message).toContain("NOT executed");
		expect(message).not.toContain("failed before confirming workload startup");
	});

	it("turns selected backend preparation failure into a host-phase SandboxUnavailableError with detail", () => {
		let thrown: unknown;
		try {
			confine(["true"], "workspace-write", workspace, {
				tempRoot,
				selected,
				hooks: { ...hooks, existsSync: () => false },
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SandboxUnavailableError);
		const message = (thrown as Error).message;
		expect(message).toContain("helper runtime is unavailable");
		expect(message).toContain("no usable MXC sandbox runner");
		expect(message).not.toContain("failed before confirming workload startup");
	});
});

describe("failure and denial classification", () => {
	const rules = backendFor("bubblewrap").failureRules;

	it("requires the helper exit code as well as its signature", () => {
		expect(classifyRunnerFailure(127, "sandbox-mxc-run: admission failed", rules)).toBe(
			"sandbox-mxc-run: admission failed",
		);
		expect(classifyRunnerFailure(125, "sandbox-mxc-result-unknown: wait failed", rules)).toBe(
			"sandbox-mxc-result-unknown: wait failed",
		);
		expect(classifyRunnerFailure(42, "sandbox-mxc-run: workload text", rules)).toBeUndefined();
		expect(classifyRunnerFailure(127, "ordinary workload failure", rules)).toBeUndefined();
		expect(classifyRunnerFailure(0, "sandbox-mxc-run: stale text", rules)).toBeUndefined();
		expect(classifyRunnerFailure(null, "sandbox-mxc-run: killed", rules)).toBeUndefined();
	});

	it("classifies denial only as a nonzero-output label", () => {
		expect(classifyDenial(1, "touch: Permission denied", ["permission denied"])).toBe(true);
		expect(classifyDenial(0, "Permission denied", ["permission denied"])).toBe(false);
		expect(classifyDenial(null, "Permission denied", ["permission denied"])).toBe(false);
		expect(classifyDenial(1, "exit 1", ["permission denied"])).toBe(false);
	});
});

describe("shell admission", () => {
	it("refuses Windows bash only in confined modes", () => {
		expect(() => assertShellAllowed("bash", hostFor("win32"), "workspace-write")).toThrowError(
			UnsupportedWindowsShellError,
		);
		expect(() => assertShellAllowed("bash", hostFor("win32"), "read-only")).toThrowError(
			UnsupportedWindowsShellError,
		);
		expect(() => assertShellAllowed("bash", hostFor("win32"), "danger-full-access")).not.toThrow();
		expect(() => assertShellAllowed("bash", hostFor("linux"), "workspace-write")).not.toThrow();
	});
});

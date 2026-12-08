import { describe, expect, it } from "vitest";
import { BACKENDS, backendFor, customRunnerBackend, type SandboxBackend } from "../../../src/backends";
import { writableRoots } from "../../../src/policy";
import { prefixOf, TEMP, WS } from "./helpers";

/**
 * 后端契约：对每一个后端定义（含一个自定义 runner 实例）跑同一组不变量。
 * 各后端自己的 argv 字面量、探测与注入缝在同目录的 <kind>.test.ts 里。
 */
const EXTRA_ROOTS = ["/srv/extra"];
const POLICIES = {
	"read-only": { mode: "read-only" as const, workspaceRoot: WS, tempRoot: TEMP, extraRoots: EXTRA_ROOTS },
	"workspace-write": { mode: "workspace-write" as const, workspaceRoot: WS, tempRoot: TEMP, extraRoots: EXTRA_ROOTS },
};
const CUSTOM = customRunnerBackend({ runnerCommand: ["myrunner"], runnerFailureSignatures: ["myrunner: "] });
const BACKEND_CASES: readonly (readonly [string, SandboxBackend])[] = [
	...BACKENDS.map((backend) => [backend.kind, backend] as const),
	["custom-runner", CUSTOM],
];

const isSingleLine = (text: string) => text.length > 0 && !/[\r\n]/u.test(text);

describe.each(BACKEND_CASES)("backend contract: %s", (_name, backend) => {
	it("the prefix precedes '--' and the command, and is identical for the same policy twice", () => {
		const first = prefixOf(backend, POLICIES["workspace-write"]);
		const second = prefixOf(backend, POLICIES["workspace-write"]);
		expect(first).toEqual(second);
		const argv = [...first, "--", "prog", "--flag"];
		expect(argv.slice(-3)).toEqual(["--", "prog", "--flag"]);
	});

	it("workspace-write: every root the process-side capability allows appears in the prefix", () => {
		const prefix = JSON.stringify(prefixOf(backend, POLICIES["workspace-write"]));
		const granted = writableRoots("workspace-write", WS, TEMP, backend.processExtraRoots.configuredDirs ? EXTRA_ROOTS : []);
		for (const root of granted) expect(prefix).toContain(JSON.stringify(root).slice(1, -1));
	});

	it("read-only: no extra root reaches the process", () => {
		const prefix = JSON.stringify(prefixOf(backend, POLICIES["read-only"]));
		for (const root of EXTRA_ROOTS) expect(prefix).not.toContain(root);
	});

	it("declares a non-empty lowercase single-line denial dialect", () => {
		expect(backend.denialSignatures.length).toBeGreaterThan(0);
		for (const signature of backend.denialSignatures) {
			expect(signature).toBe(signature.toLowerCase());
			expect(isSingleLine(signature)).toBe(true);
		}
	});

	it("declares at least one failure rule, each with a single-line fatal signature", () => {
		expect(backend.failureRules.length).toBeGreaterThan(0);
		for (const rule of backend.failureRules) {
			expect(rule.fatalSignatures.length).toBeGreaterThan(0);
			for (const signature of rule.fatalSignatures) expect(isSingleLine(signature)).toBe(true);
		}
	});
});

describe("backend registry", () => {
	it("every platform backend is reachable by its kind", () => {
		for (const backend of BACKENDS) expect(backendFor(backend.kind)).toBe(backend);
	});

	it("the custom runner shares the bwrap capability rows", () => {
		const bwrap = backendFor("bwrap");
		expect(CUSTOM.processExtraRoots).toEqual(bwrap.processExtraRoots);
		expect(CUSTOM.fenceExtraRoots).toEqual(bwrap.fenceExtraRoots);
	});
});

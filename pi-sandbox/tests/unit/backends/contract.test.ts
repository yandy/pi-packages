import { describe, expect, it } from "vitest";
import {
	BACKENDS,
	backendFor,
	customRunnerBackend,
	type BackendHooks,
	type PlatformBackend,
	type SandboxBackend,
} from "../../../src/backends";
import { confine } from "../../../src/confine";
import { writableRoots } from "../../../src/policy";
import { prefixOf, TEMP, WS } from "./helpers";

/**
 * 后端契约：对每一个后端定义（含一个自定义 runner 实例）跑同一组不变量。
 * 各后端自己的 argv 字面量、探测与注入缝在同目录的 <kind>.test.ts 里。
 */
const EXTRA_ROOTS = ["/srv/extra"];
const POLICIES = {
	"read-only": { mode: "read-only" as const, workspaceRoot: WS, tempRoot: TEMP, probeTimeoutMs: 5000, extraRoots: EXTRA_ROOTS },
	"workspace-write": { mode: "workspace-write" as const, workspaceRoot: WS, tempRoot: TEMP, probeTimeoutMs: 5000, extraRoots: EXTRA_ROOTS },
};
const CUSTOM = customRunnerBackend({ runnerCommand: ["myrunner"], runnerFailureSignatures: ["myrunner: "] });
const BACKEND_CASES: readonly (readonly [string, SandboxBackend])[] = [
	...BACKENDS.map((backend) => [backend.kind, backend] as const),
	["custom-runner", CUSTOM],
];

const isSingleLine = (text: string) => text.length > 0 && !/[\r\n]/u.test(text);

describe.each(BACKEND_CASES)("backend contract: %s", (_name, backend) => {
	const hooks: BackendHooks = {
		discoverGpuDevices: () => [],
		windowsAclRung: () => ({ node: "node", runner: "runner.js" }),
		windowsMxcRung: () => ({ node: "node", runner: "mxc-runner.js", probe: "mxc-probe.js" }),
	};

	it("confine composes the backend prefix, '--' and the command, and carries its dialect and failure rules", () => {
		// 经真实的 confine 编排断言，而不是自己拼接 '--'：编排回归（漏拼、错序、读错字段）必须在这里变红。
		const opts =
			backend === CUSTOM
				? { tempRoot: TEMP, runnerCommand: ["myrunner"], runnerFailureSignatures: ["myrunner: "], hooks }
				: { tempRoot: TEMP, selected: { runner: (backend as PlatformBackend).kind, enforcement: backend.enforcement }, hooks };
		const confined = confine(["prog", "--flag"], "read-only", WS, opts);
		expect(confined.argv.slice(-3)).toEqual(["--", "prog", "--flag"]);
		expect(confined.argv.slice(0, -3)).toEqual(prefixOf(backend, POLICIES["read-only"], hooks));
		expect(confined.enforcement).toBe(backend.enforcement);
		// 自定义 runner 的后端由 confine 按配置重新构造，所以比较内容而不是引用。
		expect(confined.denialSignatures).toEqual(backend.denialSignatures);
		expect(confined.runnerFailureRules).toEqual(backend.failureRules);
		// 同一策略两次构造的前缀相同。
		expect(prefixOf(backend, POLICIES["workspace-write"], hooks)).toEqual(prefixOf(backend, POLICIES["workspace-write"], hooks));
	});

	it("workspace-write: every root the process-side capability allows appears in the prefix", () => {
		const prefix = JSON.stringify(prefixOf(backend, POLICIES["workspace-write"], hooks));
		const granted = writableRoots("workspace-write", WS, TEMP, backend.processExtraRoots.configuredDirs ? EXTRA_ROOTS : []);
		for (const root of granted) expect(prefix).toContain(JSON.stringify(root).slice(1, -1));
	});

	it("read-only: no extra root reaches the process", () => {
		const prefix = JSON.stringify(prefixOf(backend, POLICIES["read-only"], hooks));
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

describe("windows-mxc contract specifics", () => {
	it("keeps the '--' command boundary, exit-127 gate, both runner signatures and every writable root", () => {
		const backend = backendFor("windows-mxc");
		const hooks: BackendHooks = {
			windowsMxcRung: () => ({ node: "node", runner: "mxc-runner.js", probe: "mxc-probe.js" }),
		};
		const selected = { runner: "windows-mxc" as const, enforcement: backend.enforcement };
		const confined = confine(["prog", "--flag"], "workspace-write", WS, {
			tempRoot: TEMP,
			selected,
			hooks,
			extraRoots: EXTRA_ROOTS,
		});
		expect(confined.argv.slice(-3)).toEqual(["--", "prog", "--flag"]);
		expect(confined.argv).toContain("--writable");
		expect(confined.argv).toContain(EXTRA_ROOTS[0]);
		expect(confined.argv).toContain("--protected");
		expect(confined.runnerFailureRules).toEqual([{
			allowedExitCodes: [127],
			fatalSignatures: ["windows-mxc-run: ", "windows-acl-run: "],
		}]);

		const readOnly = confine(["prog"], "read-only", WS, { tempRoot: TEMP, selected, hooks, extraRoots: EXTRA_ROOTS });
		expect(readOnly.argv).not.toContain("--writable");
		expect(readOnly.argv).not.toContain("--protected");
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

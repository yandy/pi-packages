// pi-sandbox/tests/posix/integration.test.ts
/**
 * 真实 bwrap / landlock 的端到端约束：写工作区、拒 /etc、额外可写根。本目录在 Windows 上整目录排除
 * （`vitest.config.ts`）——Windows 的受限命令只支持 pwsh，真机行为由 `tests/win32/e2e.test.ts` 覆盖。
 * 没有可用 runner 的 POSIX 宿主上整组跳过。
 */
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSandboxBashOps } from "../../src/bash-ops";
import { resetRunnerCache, selectRunner } from "../../src/backends";
import type { ConfinedSandboxMode } from "../../src/policy";
import { DEFAULT_SANDBOX_CONFIG } from "../../src/config";
import { detectHost } from "../../src/host";
import { createPermissionState } from "../../src/permission";
import { createSandboxTools } from "../../src/tools";
import { createSessionTemp, type SessionTemp } from "../../src/session-temp";
import { getToolStoragePlan, resetToolStoragePlanCache } from "../../src/tool-storage/detect";
import { resetToolStorageWarnings } from "../../src/tool-storage/materialize";

resetRunnerCache();
const selected = selectRunner(5000);
const hooks = { discoverGpuDevices: () => [] };

const skipConfinedBashCases = selected.runner === "unavailable";
describe.skipIf(skipConfinedBashCases)(`real confinement via ${selected.runner}`, () => {
	let ws: string;
	/** 会话 temp 根的基目录（仓库树内，工作区与 /tmp 之外）与默认会话的根。 */
	let tempBase: string;
	let sessionTemp: SessionTemp;
	let tempRoot: string;

	beforeAll(() => {
		ws = realpathSync.native(mkdtempSync(join(tmpdir(), "sbx-int-")));
		tempBase = realpathSync.native(mkdtempSync(join(process.cwd(), ".sbx-int-temp-")));
		sessionTemp = createSessionTemp({ _baseDir: tempBase });
		tempRoot = sessionTemp.ensure("integration");
	});
	afterAll(() => {
		rmSync(ws, { recursive: true, force: true });
		rmSync(tempBase, { recursive: true, force: true });
		rmSync(`/etc/sbx-escape-${process.pid}`, { force: true }); // 仅在沙箱失效且 root 运行时才会存在，尽力清理
		rmSync(`/etc/sbx-int-extra-escape-${process.pid}`, { force: true }); // 同上，额外可写根用例的逃逸目标
	});

	async function runAt(root: string, mode: ConfinedSandboxMode, command: string, extraRoots?: string[]) {
		const ops = createSandboxBashOps({ tempRoot, mode, workspaceRoot: root, extraRoots, hooks });
		const chunks: Buffer[] = [];
		const result = await ops.exec(command, root, { onData: (b) => chunks.push(b) });
		return { ...result, text: chunks.map((c) => c.toString()).join("") };
	}

	async function run(mode: ConfinedSandboxMode, command: string, extraRoots?: string[]) {
		return runAt(ws, mode, command, extraRoots);
	}

	it("workspace-write: write inside the workspace succeeds", async () => {
		const r = await run("workspace-write", "touch inside.txt && echo ok");
		expect(r.exitCode).toBe(0);
		expect(r.text).toContain("ok");
	});

	it.skipIf(selected.runner !== "bwrap")("workspace-write: existing project config dir stays read-only even with an extra grant", async () => {
		const pi = join(ws, CONFIG_DIR_NAME);
		mkdirSync(pi, { recursive: true });
		const denied = await run(
			"workspace-write",
			`touch ${shellQuote(join(pi, "settings.json"))}`,
			[pi],
		);
		expect(denied.exitCode).not.toBe(0);
		expect(denied.text).toContain("[sandbox: file access denied under workspace-write mode]");

		const sibling = await run("workspace-write", "touch sibling-after-pi.txt && echo ok");
		expect(sibling.exitCode).toBe(0);
		expect(sibling.text).toContain("ok");
	});

	it.skipIf(selected.runner !== "bwrap")("workspace-write: a missing project config dir cannot be created through the read-only tmpfs", async () => {
		const otherWs = realpathSync.native(mkdtempSync(join(tmpdir(), "sbx-int-missing-pi-")));
		const pi = join(otherWs, CONFIG_DIR_NAME);
		try {
			expect(existsSync(pi)).toBe(false);
			const denied = await runAt(
				otherWs,
				"workspace-write",
				`touch ${shellQuote(join(pi, "settings.json"))}`,
			);
			expect(denied.exitCode).not.toBe(0);
			expect(denied.text).toContain("[sandbox: file access denied under workspace-write mode]");
		} finally {
			rmSync(otherWs, { recursive: true, force: true });
		}
	});

	it("workspace-write: write outside (to /etc) is denied and carries the marker", async () => {
		const r = await run("workspace-write", `touch /etc/sbx-escape-${process.pid}`);
		expect(r.exitCode).not.toBe(0);
		expect(r.text).toContain("[sandbox: file access denied under workspace-write mode]");
		expect(r.text).toContain("[sandbox: escalation available");
	});

	it("workspace-write: read outside the workspace succeeds (the core goal)", async () => {
		const r = await run("workspace-write", "cat /etc/hosts");
		expect(r.exitCode).toBe(0);
		expect(r.text).toContain("localhost");
	});

	it("read-only: write inside the workspace is denied too", async () => {
		const r = await run("read-only", "touch ro.txt");
		expect(r.exitCode).not.toBe(0);
		expect(r.text).toContain("[sandbox: file access denied under read-only mode]");
	});

	/**
	 * 额外可写根的夹具必须落在“默认授予根之外”才对 granting 有分辨力：workspace-write 的默认授予根
	 * 只有工作区（在 /tmp 下）与会话 temp 根（tempBase，仓库树内另一个 mkdtemp 目录）。夹具放包/仓库
	 * 目录树内（vitest cwd = 包目录）：宿主可写，而沙箱内仅由 `--ro-bind / /` 只读挂载——只有显式
	 * extraRoots 才能把它翻转为可写。
	 */
	function repoTreeExtraDir(): string {
		return realpathSync.native(mkdtempSync(join(process.cwd(), ".sbx-int-extra-")));
	}

	it("workspace-write: 额外可写根可写，根外仍拒", async () => {
		const extra = repoTreeExtraDir();
		const outside = `/etc/sbx-int-extra-escape-${process.pid}`;
		try {
			// 分辨力锚点：同一目录、同一命令，不传 extraRoots 必须先被拒……
			const bare = createSandboxBashOps({ tempRoot, mode: "workspace-write", workspaceRoot: ws, hooks });
			const bareChunks: Buffer[] = [];
			const bareDenied = await bare.exec(`touch ${extra}/ok.txt`, ws, { onData: (b) => bareChunks.push(b) });
			expect(bareDenied.exitCode).not.toBe(0);
			expect(bareChunks.map((c) => c.toString()).join("")).toContain(
				"[sandbox: file access denied under workspace-write mode]",
			);

			// ……经 extraRoots 授予后同一条命令成功：翻转结果的正是这次 grant。
			const ops = createSandboxBashOps({ tempRoot, mode: "workspace-write", workspaceRoot: ws, extraRoots: [extra], hooks });
			const chunks: Buffer[] = [];
			const ok = await ops.exec(`touch ${extra}/ok.txt && echo ok`, ws, { onData: (b) => chunks.push(b) });
			expect(ok.exitCode).toBe(0);
			expect(chunks.map((c) => c.toString()).join("")).toContain("ok");

			// 根外（/etc，仍是 ro-bind）仍拒：grant 不是整盘放行。
			const deniedChunks: Buffer[] = [];
			const denied = await ops.exec(`touch ${outside}`, ws, { onData: (b) => deniedChunks.push(b) });
			expect(denied.exitCode).not.toBe(0);
			expect(deniedChunks.map((c) => c.toString()).join("")).toContain(
				"[sandbox: file access denied under workspace-write mode]",
			);
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	});

	function shellQuote(value: string): string {
		return `'${value.replaceAll("'", `'\\''`)}'`;
	}

	function toolText(result: unknown): string {
		return (result as { content: Array<{ text?: string }> }).content.map((item) => item.text ?? "").join("\n");
	}

	function toolStorageFixture(mode: "workspace-write" | "read-only" = "workspace-write") {
		// HOME must be outside both the workspace and the session temp root; otherwise this
		// integration test would pass without the new grant.
		const root = realpathSync.native(mkdtempSync(join(process.cwd(), ".sbx-int-tool-storage-")));
		const workspace = join(root, "workspace");
		const home = join(root, "home");
		const agent = join(root, "agent");
		const bin = join(root, "bin");
		for (const path of [workspace, home, agent, bin]) mkdirSync(path, { recursive: true });
		writeFileSync(join(bin, "uv"), "");
		chmodSync(join(bin, "uv"), 0o755);
		writeFileSync(join(bin, "pnpm"), "");
		chmodSync(join(bin, "pnpm"), 0o755);
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		// The fake uv entry is first, but the real runner and node must remain resolvable.
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
		// No inherited override may move detection/materialization into the host's real stores.
		for (const name of [
			"UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "PIP_CACHE_DIR", "npm_config_cache", "NPM_CONFIG_CACHE",
			"COREPACK_HOME", "PNPM_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
			"YARN_CACHE_FOLDER", "YARN_GLOBAL_FOLDER", "BUN_INSTALL_CACHE_DIR", "GOPATH", "GOMODCACHE", "GOCACHE",
			"MAVEN_USER_HOME", "GRADLE_USER_HOME",
			"VCPKG_DEFAULT_BINARY_CACHE", "X_VCPKG_REGISTRIES_CACHE", "VCPKG_DOWNLOADS", "VCPKG_ROOT",
			"PLAYWRIGHT_BROWSERS_PATH", "INIT_CWD",
		]) vi.stubEnv(name, "");
		resetToolStoragePlanCache();
		const tools = createSandboxTools({
			cwd: workspace,
			permission: createPermissionState(),
			host: detectHost(),
			selected,
			hooks,
			sessionTemp: createSessionTemp({ _baseDir: join(root, "session-temp") }),
			getConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode, toolStorage: true }),
		});
		const ctx = {
			cwd: workspace,
			hasUI: false,
			sessionManager: { getSessionId: () => "tool-storage-integration", getSessionFile: () => join(root, "session.jsonl") },
			ui: { select: vi.fn(async () => undefined), input: vi.fn(async () => undefined), notify: vi.fn() },
		};
		return { root, workspace, home, tools, ctx };
	}

	function cleanupToolStorageFixture(root: string): void {
		resetToolStoragePlanCache();
		resetToolStorageWarnings();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}

	it("tool storage: creates and writes detected uv cache/python roots while preserving the outside boundary", async () => {
		const inheritedRuntime = realpathSync.native(mkdtempSync(join(process.cwd(), ".sbx-int-inherited-runtime-")));
		chmodSync(inheritedRuntime, 0o700);
		vi.stubEnv("XDG_RUNTIME_DIR", inheritedRuntime);
		const fixture = toolStorageFixture();
		try {
			const cache = join(fixture.home, ".cache", "uv");
			const python = join(fixture.home, ".local", "share", "uv", "python");
			expect(existsSync(cache)).toBe(false);
			expect(existsSync(python)).toBe(false);
			const write = (path: string) => {
				const script = 'require("node:fs").writeFileSync(process.argv[1], "ok")';
				return fixture.tools.bash.execute("tool-storage-write", {
					command: `${shellQuote(process.execPath)} -e ${shellQuote(script)} ${shellQuote(path)}`,
				}, undefined, undefined, fixture.ctx as never);
			};
			await write(join(cache, "probe.txt"));
			await write(join(python, "probe.txt"));
			expect(readFileSync(join(cache, "probe.txt"), "utf-8")).toBe("ok");
			expect(readFileSync(join(python, "probe.txt"), "utf-8")).toBe("ok");

			const outside = join(fixture.root, "outside");
			mkdirSync(outside);
			const denied = await write(join(outside, "probe.txt"));
			expect(toolText(denied)).toContain("[sandbox: file access denied under workspace-write mode]");
			// No inherited cache/runtime override may move a generated root outside the fixture.
			for (const root of getToolStoragePlan(fixture.workspace).roots) {
				const rel = relative(fixture.root, root.path);
				expect(rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)), root.path).toBe(true);
			}
		} finally {
			cleanupToolStorageFixture(fixture.root);
			rmSync(inheritedRuntime, { recursive: true, force: true });
		}
	}, 60_000);

	it("tool storage: read-only execution does not create detected roots", async () => {
		const fixture = toolStorageFixture("read-only");
		try {
			await fixture.tools.bash.execute("tool-storage-ro", { command: "true" }, undefined, undefined, fixture.ctx as never);
			expect(existsSync(join(fixture.home, ".cache", "uv"))).toBe(false);
			expect(existsSync(join(fixture.home, ".local", "share", "uv", "python"))).toBe(false);
		} finally {
			cleanupToolStorageFixture(fixture.root);
		}
	}, 60_000);

	// spec 2026-12-02 §2/§5：会话 temp 根是唯一 temp 可写根；宿主 temp 只读；会话之间互不可写。
	describe("session temp", () => {
		async function collect(ops: ReturnType<typeof createSandboxBashOps>, command: string) {
			const chunks: Buffer[] = [];
			const result = await ops.exec(command, ws, { onData: (b) => chunks.push(b) });
			return { ...result, text: chunks.map((c) => c.toString()).join("") };
		}

		it("$TMPDIR points at the session temp dir, is writable and persists across calls", async () => {
			const first = await run("workspace-write", 'name="$(mktemp)" && echo "created=$name" && echo payload > "$name"');
			expect(first.exitCode).toBe(0);
			const created = /created=(\S+)/.exec(first.text)?.[1];
			expect(created, first.text).toBeDefined();
			expect(created?.startsWith(realpathSync.native(tempRoot))).toBe(true);
			const second = await run("workspace-write", `test -s ${shellQuote(created ?? "")} && echo persisted`);
			expect(second.exitCode).toBe(0);
			expect(second.text).toContain("persisted");
			// 显式按真实路径写入同样落在宿主上的同一目录。
			const direct = await run("workspace-write", `echo x > ${shellQuote(join(tempRoot, "sibling.txt"))} && echo ok`);
			expect(direct.exitCode).toBe(0);
			expect(readFileSync(join(tempRoot, "sibling.txt"), "utf-8")).toBe("x\n");
		}, 60_000);

		it("the host temp dir is read-only: a write into an existing host temp dir is denied, readable files stay readable", async () => {
			// 父目录必须存在：否则测的是 ENOENT，不是沙箱拒绝（拒绝分类只认后端方言）。
			const hostTempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "sbx-int-host-")));
			try {
				const target = join(hostTempDir, "denied.txt");
				const denied = await run("workspace-write", `echo x > ${shellQuote(target)}`);
				expect(denied.exitCode).not.toBe(0);
				expect(denied.text).toContain("[sandbox: file access denied under workspace-write mode]");
				expect(denied.text).toContain(`the session temp dir ${realpathSync.native(tempRoot)}`);
				expect(existsSync(target)).toBe(false);
				// 宿主 temp 不被遮蔽：既有文件在沙箱内可读（路径没有被映射或盖住）。
				writeFileSync(join(hostTempDir, "readable.txt"), "host");
				const read = await run("workspace-write", `cat ${shellQuote(join(hostTempDir, "readable.txt"))}`);
				expect(read.exitCode).toBe(0);
				expect(read.text).toContain("host");
			} finally {
				rmSync(hostTempDir, { recursive: true, force: true });
			}
		}, 60_000);

		it("one session cannot write into another session's temp dir", async () => {
			const a = sessionTemp.ensure("session-a");
			const b = sessionTemp.ensure("session-b");
			writeFileSync(join(a, "only-a.txt"), "from-a");
			const opsB = createSandboxBashOps({ mode: "workspace-write", workspaceRoot: ws, tempRoot: b, hooks });
			const denied = await collect(opsB, `echo b > ${shellQuote(join(a, "only-a.txt"))}`);
			expect(denied.exitCode).not.toBe(0);
			expect(denied.text).toContain("[sandbox: file access denied under workspace-write mode]");
			const deleted = await collect(opsB, `rm -f ${shellQuote(join(a, "only-a.txt"))}`);
			expect(deleted.exitCode).not.toBe(0);
			expect(readFileSync(join(a, "only-a.txt"), "utf-8")).toBe("from-a");
		}, 60_000);
	});

	it("read-only: 额外可写根也不可写", async () => {
		const extra = repoTreeExtraDir();
		try {
			const ops = createSandboxBashOps({ tempRoot, mode: "read-only", workspaceRoot: ws, extraRoots: [extra], hooks });
			const chunks: Buffer[] = [];
			const denied = await ops.exec(`touch ${extra}/ro.txt`, ws, { onData: (b) => chunks.push(b) });
			expect(denied.exitCode).not.toBe(0);
			expect(chunks.map((c) => c.toString()).join("")).toContain("[sandbox: file access denied under read-only mode]");
		} finally {
			rmSync(extra, { recursive: true, force: true });
		}
	}, 60_000);
}, 60_000);

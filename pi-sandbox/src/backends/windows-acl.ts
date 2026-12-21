import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { BackendHooks, PlatformBackend, RunnerPolicy } from "./types";
import { createSandboxReleaseCommand } from "./windows-acl/release-command";
import {
	resolveWindowsNode,
	WINDOWS_EXTRA_ROOTS,
	WINDOWS_TOOL_STORAGE_IGNORED_WARNING,
	WINDOWS_TOOL_STORAGE_STATUS_LINE,
} from "./windows-runtime";

export { type NodeExecutableDeps, nodeExecutableOnPath } from "./windows-runtime";

/**
 * windows-acl 后端的 TS 侧：可用性前置检查与 runner argv 契约。受限进程本身由 `src/win32/runner.js`
 * 在独立 node 进程里建立（WRITE_RESTRICTED 令牌、路径能力 SID 与 kill-on-close Job）。
 */

/**
 * 诊断技能目录的绝对路径。相对路径不可用：pi 把 `resources_discover` 返回的路径按**会话 cwd** 解析，
 * `baseDir` 只进来源标注。技能位于非约定目录 `resources/skills/`，否则会被 pi 的包自动发现加载到所有平台。
 */
const ACL_SKILL_DIR = fileURLToPath(new URL("../../resources/skills/diagnose-windows-sandbox-acl", import.meta.url));

/** 默认 runner 入口：包内 src/win32/runner.js（相对本模块，发布后位于 node_modules 内）。 */
function defaultWindowsRunnerPath(): string {
	return fileURLToPath(new URL("../win32/runner.js", import.meta.url));
}

function defaultKoffiResolvable(): boolean {
	try {
		createRequire(import.meta.url).resolve("koffi");
		return true;
	} catch {
		return false;
	}
}

/**
 * win32 rung 的可用性前置检查（spec Ruling 1）：runner 文件存在、koffi 可解析、有 node 可执行文件，
 * 三项全过才返回 { node, runner }；任何缺失返回 undefined（调用方转 SANDBOX_UNAVAILABLE）。
 * 纯可解析性检查，绝不 spawn 任何进程。
 *
 * 注入即权威：`windowsAclRung` 存在时其返回值即结论（含显式 undefined = 不可用）；
 * `nodeExecutable` 存在时同理不回退真实探测（显式 undefined = 模拟探测不到 node）。
 */
export function windowsAclAvailability(hooks: BackendHooks = {}): { node: string; runner: string } | undefined {
	if (hooks.windowsAclRung !== undefined) return hooks.windowsAclRung();
	const node = resolveWindowsNode(hooks);
	const runner = hooks.windowsRunnerPath ?? defaultWindowsRunnerPath();
	const koffiOk = (hooks.koffiResolvable ?? defaultKoffiResolvable)();
	if (node === undefined || !existsSync(runner) || !koffiOk) return undefined;
	return { node, runner };
}

/**
 * win32 runner 的前缀：node + 包内 runner.js + 授权根/模式；'--' 与命令 argv 由 confine 拼接。
 * `--temp` 是会话 temp 根（spec 2026-12-02 §8）——与 fs 围栏同一个根，由 confine canonical 化后传入。
 * `--writable` 只承载用户显式配置的额外目录；内置工具存储不在自动授予面内。
 */
export function windowsAclRunnerArgv(policy: RunnerPolicy, availability: { node: string; runner: string }): string[] {
	const args = [availability.node, availability.runner, "--workspace", policy.workspaceRoot, "--temp", policy.tempRoot];
	if (policy.mode === "workspace-write") {
		for (const dir of policy.extraRoots ?? []) args.push("--writable", dir);
	}
	args.push("--mode", policy.mode);
	return args;
}

export const windowsAclBackend: PlatformBackend = {
	kind: "windows-acl",
	// Windows 后端链的第二候选：不做功能探测（选型期绝不 spawn），只做可解析性前置检查——
	// runner 文件 / koffi / node 任何缺失都在选型期落到 unavailable，而不是运行期的 spawn ENOENT。
	platforms: ["win32"],
	// spec Ruling 6：win32 恒为 partial。当前无 Low 完整性模型仍有这些结构性缺口：
	// 1. NTFS 硬链接是文件对象别名：工作区内已授权文件的硬链接在工作区外同样可写；
	// 2. 读不受限：WRITE_RESTRICTED 只交叉检查写访问，受限进程能读调用者可读的一切；
	// 3. 删除边界弱于内容写入：父目录的 FILE_DELETE_CHILD 可删换根外对象，嵌套项目配置也无可靠保护。
	enforcement: "partial",
	// No nested deny ACE / delete-right carve-out for the project config directory yet.
	supportsProjectConfig: false,
	// 配置的额外目录同时进入进程 argv 与文件工具围栏；内置工具存储两边都不自动授予。
	processExtraRoots: WINDOWS_EXTRA_ROOTS,
	fenceExtraRoots: WINDOWS_EXTRA_ROOTS,
	// 移植契约（Ruling 6）：覆盖 cmd（Access is denied）、pwsh/.NET（Access to the path…）、
	// Node EACCES/EPERM 与 git-bash（permission denied / operation not permitted）四种方言。
	denialSignatures: ["access is denied", "access to the path", "permission denied", "operation not permitted"],
	// 移植契约（Ruling 7）：exit 127 门控 + runner 前缀签名，避免把受限命令自己打印的
	// 同名字样误判为 runner 失败（命令确实跑过时绝不判 runner 失败）。
	failureRules: [{ allowedExitCodes: [127], fatalSignatures: ["windows-acl-run: "] }],
	discoversGpuDevices: false,
	// 技能按平台追加（Ruling 9）：只返回本后端的技能目录，空数组等于什么也不加，不抹掉其他来源。
	skillPaths: [ACL_SKILL_DIR],
	// 手工释放常设授权面（spec §6）：只有本后端有能力 ACE / Low 标签可释放。
	contribute: (pi) => {
		pi.registerCommand("sandbox-release", createSandboxReleaseCommand());
	},
	// 不探测、不创建：windows-acl 下内置工具存储本就不在自动授予面里，探测结果没有意义。
	toolStorageStatusLine: WINDOWS_TOOL_STORAGE_STATUS_LINE,
	// 显式打开 toolStorage 也不会自动授予；需要写内置存储目录时可显式加入 extraWritableDirs。
	toolStorageIgnoredWarning: WINDOWS_TOOL_STORAGE_IGNORED_WARNING,
	prepare: (hooks) => {
		const resolved = windowsAclAvailability(hooks);
		if (resolved === undefined) {
			return { ok: false, detail: "win32 runner is not resolvable (missing runner file, koffi, or a node executable)" };
		}
		return { ok: true, argvPrefix: (policy) => windowsAclRunnerArgv(policy, resolved) };
	},
};

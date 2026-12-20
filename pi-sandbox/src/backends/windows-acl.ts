import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createSandboxReleaseCommand } from "./windows-acl/release-command";
import { enumeratePathCandidates } from "@yandy0725/pi-shared/path-exec";
import type { BackendHooks, ExtraRootCapability, PlatformBackend, RunnerPolicy } from "./types";

/**
 * windows-acl 后端的 TS 侧：可用性前置检查与 runner argv 契约。受限进程本身由 `src/win32/runner.js`
 * 在独立 node 进程里建立（WRITE_RESTRICTED 令牌 + Low 完整性 + kill-on-close Job）。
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

/**
 * bun / 打包运行时的 node 回退依赖项：环境与候选验收谓词。
 * 生产调用不传参（`process.env` + `existsSync`），注入仅供单测。
 */
export interface NodeExecutableDeps {
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
}

/**
 * 按 win32 语义枚举共享 PATH 候选（固定 `node.exe`，不再叠加 PATHEXT），逐项 `existsSync`
 * 验收，首个有效候选即返回。纯探测，不 spawn 任何进程。
 */
export function nodeExecutableOnPath(deps: NodeExecutableDeps = {}): string | undefined {
	const exists = deps.exists ?? existsSync;
	for (const candidate of enumeratePathCandidates("node.exe", { platform: "win32", env: deps.env })) {
		if (exists(candidate)) return candidate;
	}
	return undefined;
}

/** win32 的 node 可执行文件：Node 运行时用 execPath；bun 或打包运行时回退 PATH 上的 node.exe。 */
function defaultNodeExecutable(): string | undefined {
	if (process.versions.node !== undefined && process.versions.bun === undefined) return process.execPath;
	return nodeExecutableOnPath();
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
	const node = Object.hasOwn(hooks, "nodeExecutable") ? hooks.nodeExecutable : defaultNodeExecutable();
	const runner = hooks.windowsRunnerPath ?? defaultWindowsRunnerPath();
	const koffiOk = (hooks.koffiResolvable ?? defaultKoffiResolvable)();
	if (node === undefined || !existsSync(runner) || !koffiOk) return undefined;
	return { node, runner };
}

/** argv 里一条 --writable 就会让 runner 在工作区外打 Low 标签，所以进程侧一条额外根都不输出。 */
const PROCESS_EXTRA_ROOTS: ExtraRootCapability = { toolStorage: false, configuredDirs: false };

/**
 * win32 runner 的前缀：node + 包内 runner.js + 授权根/模式；'--' 与命令 argv 由 confine 拼接。
 * `--temp` 是会话 temp 根（spec 2026-12-02 §8）——与 fs 围栏同一个根，由 confine canonical 化后传入。
 * `--writable` 经进程侧能力表过滤：windows-acl 不授予任何额外根（spec §3），拒绝在 argv 层兑现。
 */
export function windowsAclRunnerArgv(policy: RunnerPolicy, availability: { node: string; runner: string }): string[] {
	const args = [availability.node, availability.runner, "--workspace", policy.workspaceRoot, "--temp", policy.tempRoot];
	if (policy.mode === "workspace-write" && PROCESS_EXTRA_ROOTS.configuredDirs) {
		for (const dir of policy.extraRoots ?? []) args.push("--writable", dir);
	}
	args.push("--mode", policy.mode);
	return args;
}

export const windowsAclBackend: PlatformBackend = {
	kind: "windows-acl",
	// win32 唯一候选（spec Ruling 1）：不做功能探测（选型期绝不 spawn），只做可解析性前置检查——
	// runner 文件 / koffi / node 任何缺失都在选型期落到 unavailable，而不是运行期的 spawn ENOENT。
	platforms: ["win32"],
	// spec Ruling 6：win32 恒为 partial。三处结构性缺口（继承自 dsh，保留文档、无法闭合）：
	// 1. NTFS 硬链接是文件对象别名：工作区内已授权文件的硬链接在工作区外同样可写；
	// 2. 读不受限：WRITE_RESTRICTED 只交叉检查写访问，受限进程能读调用者可读的一切；
	// 3. 被其他 AppContainer 工具以包 SID 打标过的文件对 Low 完整性令牌不可读。
	enforcement: "partial",
	// No nested deny ACE / delete-right carve-out for the project config directory yet.
	supportsProjectConfig: false,
	// argv 里一条 --writable 就会让 runner 在工作区外打 Low 标签，所以一条都不输出。
	processExtraRoots: PROCESS_EXTRA_ROOTS,
	fenceExtraRoots: { toolStorage: false, configuredDirs: true },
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
	// windows-acl 平台链上的授予面（spec §3/§9）：进程侧一个额外根都不授予，围栏侧只保留配置的
	// extraWritableDirs（内置工具存储也不授予）。状态行必须如实标注，否则 `extra writable` 会被读成
	// 受限命令也能写（实际只有进程内 write/edit 可以）。
	extraWritableStatusSuffix: " (file tools only on Windows — confined commands are denied)",
	// 不探测、不创建：windows-acl 下内置工具存储本就不在授予面里，探测结果没有意义。
	toolStorageStatusLine: "tool storage: not granted on Windows",
	// 显式打开也无效，必须说清而不是静默忽略：共享存储上的 Low 完整性标签会沿目录继承，
	// 把沙箱外的可执行文件一起打上标签（spec 2026-12-03 §3/§9）。
	toolStorageIgnoredWarning:
		"sandbox: toolStorage is ignored on Windows — granting shared tool storage would spread Low integrity labels to executables outside the sandbox. Commands that need to write tool storage fail confined and go through escalation.",
	prepare: (hooks) => {
		const resolved = windowsAclAvailability(hooks);
		if (resolved === undefined) {
			return { ok: false, detail: "win32 runner is not resolvable (missing runner file, koffi, or a node executable)" };
		}
		return { ok: true, argvPrefix: (policy) => windowsAclRunnerArgv(policy, resolved) };
	},
};

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { enumeratePathCandidates } from "@yandy0725/pi-shared/path-exec";
import {
	grantArgs,
	LAUNCHER_BIN,
	LAUNCHER_FAILURE_EXIT,
	launcherPath,
	probe as probeLandlockLauncher,
} from "@deepseek-ai/node-addon-system/landlock-run";
import { writableRoots, type ConfinedSandboxMode } from "./policy";

export { LAUNCHER_BIN, LAUNCHER_FAILURE_EXIT };

export type SandboxEnforcement = "full" | "partial";
export type RunnerKind = "bwrap" | "landlock" | "seatbelt" | "windows-acl";
export type SelectedRunner = { runner: RunnerKind; enforcement: SandboxEnforcement } | { runner: "unavailable" };

/**
 * 额外可写根的授予能力（spec §3）。判定输入有两个：授予面（进程 argv / 围栏）与本包在
 * 该面上的策略（按 runner 种类声明一次）。windows-acl 两侧都不授予内置工具存储：共享存储上的
 * Low 完整性标签会沿目录传播，把沙箱外的可执行文件一起打上标签。
 */
export interface ExtraRootCapability {
	toolStorage: boolean;
	configuredDirs: boolean;
}

const ALL_EXTRA_ROOTS: ExtraRootCapability = { toolStorage: true, configuredDirs: true };

/** 进程侧（受限命令的 runner argv）能拿到哪些额外根。自定义 runner 不在链上，按 bwrap 行。 */
export const PROCESS_EXTRA_ROOTS: Record<RunnerKind, ExtraRootCapability> = {
	bwrap: ALL_EXTRA_ROOTS,
	landlock: ALL_EXTRA_ROOTS,
	seatbelt: ALL_EXTRA_ROOTS,
	// argv 里一条 --writable 就会让 runner 在工作区外打 Low 标签，所以一条都不输出。
	"windows-acl": { toolStorage: false, configuredDirs: false },
};

/** 围栏侧（进程内 write/edit 的路径检查）能拿到哪些额外根：配置目录保留，内置存储不授予。 */
export const FENCE_EXTRA_ROOTS: Record<RunnerKind, ExtraRootCapability> = {
	...PROCESS_EXTRA_ROOTS,
	"windows-acl": { toolStorage: false, configuredDirs: true },
};

export interface RunnerPolicy {
	mode: ConfinedSandboxMode;
	workspaceRoot: string;
	/**
	 * 会话 temp 根（spec 2026-12-02 §2）：workspace-write 下唯一的 temp 可写根，按真实路径授予。
	 * 宿主 /tmp、$TMPDIR、%TEMP% 一律不授予；read-only profile 不读取它。
	 */
	tempRoot: string;
	/** workspace-write 下额外授予写权限的根（confine 从配置注入）；其余模式忽略。 */
	extraRoots?: readonly string[];
	/** GPU device paths discovered for this invocation; empty preserves the legacy profile. */
	gpuDevices?: readonly string[];
}

/** 测试钩子：注入平台/probe/launcher 路径，单测不依赖真实 bwrap/landlock（deepseek 同款）。 */
export interface RunnerHooks {
	/** Test-only device discovery override; production reads the host /dev. */
	discoverGpuDevices?: () => readonly string[];
	platform?: string;
	probeBwrap?: (timeoutMs: number) => boolean;
	probeLandlock?: (launcher: string, timeoutMs: number) => SandboxEnforcement | "unusable";
	launcherPath?: () => string;
	seatbeltExec?: string;
	/** 覆盖 win32 rung 的前置检查结论（测试注入）；返回 undefined 表示该 rung 不可用。 */
	windowsAclRung?: () => { node: string; runner: string } | undefined;
	/** 注入 win32 的 node 可执行文件；存在即权威（显式 undefined = 模拟探测不到 node），不再跑真实探测。 */
	nodeExecutable?: string;
	/** 覆盖 win32 runner 入口文件路径。 */
	windowsRunnerPath?: string;
	/** 覆盖 koffi 可解析性探测。 */
	koffiResolvable?: () => boolean;
}

/**
 * bwrap mount profile（deepseek profiles.ts 语义）：宿主 / 全盘 ro-bind（一切可读，宿主 temp 只读），
 * workspace-write 追加会话 temp 根与工作区的 rw bind——两者都按真实路径挂载，不做路径映射：
 * 沙箱内的路径与宿主侧工具（read、pi 本体）看到的是同一个文件（spec 2026-12-02 §2）。
 */
export function bwrapProfileArgs(policy: RunnerPolicy): string[] {
	const args = ["--ro-bind", "/", "/", "--dev", "/dev"];
	for (const path of policy.gpuDevices ?? []) args.push("--dev-bind-try", path, path);
	args.push("--unshare-pid", "--proc", "/proc", "--die-with-parent");
	if (policy.mode === "workspace-write") {
		args.push("--bind", policy.tempRoot, policy.tempRoot);
		args.push("--bind", policy.workspaceRoot, policy.workspaceRoot);
		for (const root of policy.extraRoots ?? []) args.push("--bind", root, root);
	}
	return args;
}

/** Landlock 允许清单：readOnly / + readWrite /dev/null（workspace-write 追加会话 temp 根、工作区与 extraRoots）。 */
export function landlockProfileArgs(policy: RunnerPolicy): string[] {
	const readWrite = ["/dev/null", ...(policy.gpuDevices ?? [])];
	if (policy.mode === "workspace-write") {
		readWrite.push(policy.tempRoot, policy.workspaceRoot, ...(policy.extraRoots ?? []));
	}
	return grantArgs({ readOnly: ["/"], readWrite });
}

/** 把一个路径引用为 SBPL 字符串字面量（转义 \ 与 "）。 */
function sbplString(path: string): string {
	return `"${path.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`)}"`;
}

/**
 * Seatbelt SBPL：默认允许、拒绝一切文件写，放行 /dev/null 与 writableRoots
 * （与 fs 围栏共用 writableRoots 推导——工作区 + 会话 temp 根 + extraRoots，防止语义漂移）。
 */
export function seatbeltProfileArgs(policy: RunnerPolicy): string[] {
	const forms = [
		"(version 1)",
		"(allow default)",
		"(deny file-write*)",
		`(allow file-write* (literal ${sbplString("/dev/null")}))`,
	];
	const roots = writableRoots(policy.mode, policy.workspaceRoot, policy.tempRoot, policy.extraRoots);
	if (roots.length > 0) {
		forms.push(`(allow file-write* ${roots.map((root) => `(subpath ${sbplString(root)})`).join(" ")})`);
	}
	return ["-p", forms.join(" ")];
}

const PLATFORM_CHAINS: Record<string, readonly RunnerKind[]> = {
	linux: ["bwrap", "landlock"],
	darwin: ["seatbelt"],
	// win32 唯一候选（spec Ruling 1）：不做功能探测（选型期绝不 spawn），只做可解析性前置检查——
	// runner 文件 / koffi / node 任何缺失都在选型期落到 unavailable，而不是运行期的 spawn ENOENT。
	win32: ["windows-acl"],
};

const STATIC_ENFORCEMENT: Record<RunnerKind, SandboxEnforcement> = {
	bwrap: "full",
	landlock: "full",
	seatbelt: "full",
	// spec Ruling 6：win32 恒为 partial。三处结构性缺口（继承自 dsh，保留文档、无法闭合）：
	// 1. NTFS 硬链接是文件对象别名：工作区内已授权文件的硬链接在工作区外同样可写；
	// 2. 读不受限：WRITE_RESTRICTED 只交叉检查写访问，受限进程能读调用者可读的一切；
	// 3. 被其他 AppContainer 工具以包 SID 打标过的文件对 Low 完整性令牌不可读。
	"windows-acl": "partial",
};

let cachedVerdict: SelectedRunner | undefined;

/** 清探测缓存（测试用；生产进程内探测只做一次）。 */
export function resetRunnerCache(): void {
	cachedVerdict = undefined;
}

/** 默认 runner 入口：包内 src/win32/runner.js（相对本模块，发布后位于 node_modules 内）。 */
function defaultWindowsRunnerPath(): string {
	return fileURLToPath(new URL("./win32/runner.js", import.meta.url));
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
export function windowsAclAvailability(hooks: RunnerHooks = {}): { node: string; runner: string } | undefined {
	if (hooks.windowsAclRung !== undefined) return hooks.windowsAclRung();
	const node = Object.hasOwn(hooks, "nodeExecutable") ? hooks.nodeExecutable : defaultNodeExecutable();
	const runner = hooks.windowsRunnerPath ?? defaultWindowsRunnerPath();
	const koffiOk = (hooks.koffiResolvable ?? defaultKoffiResolvable)();
	if (node === undefined || !existsSync(runner) || !koffiOk) return undefined;
	return { node, runner };
}

export function defaultProbeBwrap(timeoutMs: number): boolean {
	const probe = spawnSync(
		"bwrap",
		// read-only profile 不读取 tempRoot：探测只需要一个占位值。
		[
			...bwrapProfileArgs({ mode: "read-only", workspaceRoot: "/", tempRoot: "/", gpuDevices: ["/dev/null"] }),
			"--",
			"true",
		],
		{
			timeout: timeoutMs,
			stdio: "ignore",
		},
	);
	return probe.status === 0;
}

/**
 * 平台链选择（spec §3）：单候选直接选定（seatbelt 执行期拒绝即 fail-closed）；
 * 多候选按序功能探测；全不可用 → unavailable（调用方必须抛错，绝不裸跑）。
 */
export function selectRunner(probeTimeoutMs: number, hooks: RunnerHooks = {}): SelectedRunner {
	cachedVerdict ??= chainVerdict(probeTimeoutMs, hooks);
	return cachedVerdict;
}

function chainVerdict(probeTimeoutMs: number, hooks: RunnerHooks): SelectedRunner {
	const chain = PLATFORM_CHAINS[hooks.platform ?? process.platform] ?? [];
	const [first, ...rest] = chain;
	if (first === undefined) return { runner: "unavailable" };
	if (first === "windows-acl") {
		if (windowsAclAvailability(hooks) === undefined) return { runner: "unavailable" };
		return { runner: "windows-acl", enforcement: STATIC_ENFORCEMENT["windows-acl"] };
	}
	if (rest.length === 0) return { runner: first, enforcement: STATIC_ENFORCEMENT[first] };
	for (const kind of chain) {
		const enforcement = probeRunner(kind, probeTimeoutMs, hooks);
		if (enforcement !== "unusable") return { runner: kind, enforcement };
	}
	return { runner: "unavailable" };
}

function probeRunner(kind: RunnerKind, probeTimeoutMs: number, hooks: RunnerHooks): SandboxEnforcement | "unusable" {
	switch (kind) {
		case "bwrap":
			return (hooks.probeBwrap ?? defaultProbeBwrap)(probeTimeoutMs) ? "full" : "unusable";
		case "landlock": {
			const launcher = (hooks.launcherPath ?? launcherPath)();
			const probe = hooks.probeLandlock ?? ((l: string, t: number) => probeLandlockLauncher(l, { timeoutMs: t }));
			return probe(launcher, probeTimeoutMs);
		}
		case "seatbelt":
			return "full"; // 单候选链不会走到探测；保留分支的完备性
		case "windows-acl":
			return "unusable"; // win32 是唯候选链，chainVerdict 已前置解析可解析性，永不走到探测
	}
}

/** win32 runner 的前缀：node + 包内 runner.js + 授权根/模式；'--' 与命令 argv 由 confine 拼接。
 * `--temp` 是会话 temp 根（spec 2026-12-02 §8）——与 fs 围栏同一个根，由 confine canonical 化后传入。
 * `--writable` 经进程侧能力表过滤：windows-acl 不授予任何额外根（spec §3），拒绝在 argv 层兑现。 */
export function windowsAclRunnerArgv(policy: RunnerPolicy, availability: { node: string; runner: string }): string[] {
	const args = [availability.node, availability.runner, "--workspace", policy.workspaceRoot, "--temp", policy.tempRoot];
	if (policy.mode === "workspace-write" && PROCESS_EXTRA_ROOTS["windows-acl"].configuredDirs) {
		for (const dir of policy.extraRoots ?? []) args.push("--writable", dir);
	}
	args.push("--mode", policy.mode);
	return args;
}

/**
 * 选中 runner 对一份策略的完整调用前缀（'--' 与命令 argv 由 confine 拼接）。
 * win32 需要前置检查的结论：约定由 confine 解析一次并透传 `availability`（避免重复解析）；
 * 缺省时本函数自行解析（hook 注入优先），解析不到即抛——绝不构造跑不起来的 argv。
 */
export function runnerInvocation(
	selected: SelectedRunner & { runner: RunnerKind },
	policy: RunnerPolicy,
	hooks: RunnerHooks = {},
	availability?: { node: string; runner: string },
): string[] {
	switch (selected.runner) {
		case "bwrap":
			return ["bwrap", ...bwrapProfileArgs(policy)];
		case "landlock":
			return [(hooks.launcherPath ?? launcherPath)(), ...landlockProfileArgs(policy)];
		case "seatbelt":
			return [hooks.seatbeltExec ?? "sandbox-exec", ...seatbeltProfileArgs(policy)];
		case "windows-acl": {
			const resolved = availability ?? windowsAclAvailability(hooks);
			if (resolved === undefined) {
				throw new Error("windows-acl is unavailable: missing runner file, koffi, or a node executable");
			}
			return windowsAclRunnerArgv(policy, resolved);
		}
	}
}

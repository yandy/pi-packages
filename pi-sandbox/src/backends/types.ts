import type { ConfinedSandboxMode } from "../policy";

/**
 * 后端定义：沙箱机制的事实。每种后端一个对象，通用层（confine / tools / index）只迭代与读字段，
 * 不写 `runner === "…"` 分支。新增后端 = 在 `BACKENDS` 里增加一个对象。
 */

export type SandboxEnforcement = "full" | "partial";
export type RunnerKind = "bwrap" | "landlock" | "seatbelt" | "windows-mxc" | "windows-acl";
export type SelectedRunner = { runner: RunnerKind; enforcement: SandboxEnforcement } | { runner: "unavailable" };

/**
 * 额外可写根的授予能力。判定输入有两个：授予面（进程 argv / 围栏）与本包在该面上的策略
 * （按后端声明一次）。`toolStorage` 只控制内置工具存储的自动探测/授予；`configuredDirs`
 * 控制用户显式配置的 `extraWritableDirs`，两者不能互相推导。
 */
export interface ExtraRootCapability {
	toolStorage: boolean;
	configuredDirs: boolean;
}

/** 进程侧与围栏侧都授予全部额外根的能力（bwrap / landlock / seatbelt / 自定义 runner）。 */
export const ALL_EXTRA_ROOTS: ExtraRootCapability = { toolStorage: true, configuredDirs: true };

export interface RunnerPolicy {
	mode: ConfinedSandboxMode;
	workspaceRoot: string;
	/**
	 * 会话 temp 根（spec 2026-12-02 §2）：workspace-write 下唯一的 temp 可写根，按真实路径授予。
	 * 宿主 /tmp、$TMPDIR、%TEMP% 一律不授予；read-only profile 不读取它。
	 */
	tempRoot: string;
	/** 后端探测与 MXC 请求级 probe 子进程的超时；confine 缺省填入 5000ms。 */
	probeTimeoutMs: number;
	/** workspace-write 下额外授予写权限的根；其余模式忽略。 */
	extraRoots?: readonly string[];
	/**
	 * Lexical path of the workspace's pi project config directory. Backends that can express
	 * deny-within-allow protect it; others ignore it. Only set for workspace-write.
	 */
	protectedProjectRoot?: string;
	/** GPU device paths discovered for this invocation; empty preserves the legacy profile. */
	gpuDevices?: readonly string[];
}

export interface RunnerFailureRule {
	/** 非零 exit code 门控；缺省允许任何非零 exit。 */
	allowedExitCodes?: readonly number[];
	/** 标识 runner 致命诊断的非空子串（一行内）。 */
	fatalSignatures: readonly string[];
	/** 在 fatal 匹配前按整行相等剔除的良性 stderr 行。 */
	informationalLines?: readonly string[];
}

/** MXC 主机能力探测结论；usable 还要求 base-container tier 与 deny-path 能力同时成立。 */
export interface MxcProbeVerdict {
	usable: boolean;
	tier?: string;
	denyPaths?: boolean;
	detail?: string;
}

/** 测试缝：注入平台与各后端的探测 / 路径，单测不依赖真实的 bwrap / landlock / koffi。 */
export interface BackendHooks {
	/** Test-only device discovery override; production reads the host /dev. */
	discoverGpuDevices?: () => readonly string[];
	/** 后端链所在的平台；缺省取宿主平台。 */
	platform?: NodeJS.Platform;
	probeBwrap?: (timeoutMs: number) => boolean;
	probeLandlock?: (launcher: string, timeoutMs: number) => SandboxEnforcement | "unusable";
	launcherPath?: () => string;
	seatbeltExec?: string;
	/** 覆盖 win32 ACL rung 的前置检查结论（测试注入）；返回 undefined 表示该 rung 不可用。 */
	windowsAclRung?: () => { node: string; runner: string } | undefined;
	/** 覆盖 win32 MXC rung 的前置检查结论（测试注入）；返回 undefined 表示该 rung 不可用。 */
	windowsMxcRung?: () => { node: string; runner: string; probe: string } | undefined;
	/** 注入 MXC 主机能力探测结论；不可用时沿 Windows 链回退 ACL。 */
	windowsMxcProbe?: (timeoutMs: number) => MxcProbeVerdict;
	/** 注入 win32 的 node 可执行文件；存在即权威（显式 undefined = 模拟探测不到 node），不再跑真实探测。 */
	nodeExecutable?: string;
	/** 覆盖 win32 ACL runner 入口文件路径。 */
	windowsRunnerPath?: string;
	/** 覆盖 win32 MXC runner 入口文件路径。 */
	windowsMxcRunnerPath?: string;
	/** 覆盖 win32 MXC probe 入口文件路径。 */
	windowsMxcProbePath?: string;
	/** 覆盖 koffi 可解析性探测。 */
	koffiResolvable?: () => boolean;
}

/**
 * `prepare` 的结论：成功时给出该次调用的 argv 前缀构造器；失败时给出进入
 * `SandboxUnavailableError` 的原因。选型期与 confine 各调用一次，不 spawn 进程。
 */
export type BackendPreparation =
	| { readonly ok: true; readonly argvPrefix: (policy: RunnerPolicy) => string[] }
	| { readonly ok: false; readonly detail: string };

export interface SandboxBackend {
	readonly enforcement: SandboxEnforcement;
	/** Whether this process backend can reliably keep protectedProjectRoot read-only inside a writable workspace. */
	readonly supportsProjectConfig: boolean;
	/** 进程侧（受限命令的 runner argv）能拿到哪些额外根。 */
	readonly processExtraRoots: ExtraRootCapability;
	/** 围栏侧（进程内 write/edit 的路径检查）能拿到哪些额外根。 */
	readonly fenceExtraRoots: ExtraRootCapability;
	/** 该后端的拒绝方言：被沙箱拒绝的文件效果在该后端下产生的 stderr 子串。 */
	readonly denialSignatures: readonly string[];
	readonly failureRules: readonly RunnerFailureRule[];
	/** 是否为该后端发现 GPU 设备。 */
	readonly discoversGpuDevices: boolean;
	prepare(hooks: BackendHooks): BackendPreparation;
}

export interface PlatformBackend extends SandboxBackend {
	readonly kind: RunnerKind;
	readonly platforms: readonly NodeJS.Platform[];
	/** 功能探测的结论即该后端在本机的 enforcement；没有探测的后端在执行期拒绝即 fail-closed。 */
	probe?(hooks: BackendHooks, timeoutMs: number): SandboxEnforcement | "unusable";
	/** 交给 pi 的技能目录。 */
	readonly skillPaths?: readonly string[];
	/** 向宿主注册的平台专属命令。 */
	contribute?(pi: import("@earendil-works/pi-coding-agent").ExtensionAPI): void;
	/** /permission 的 tool storage 行，替代默认的探测行。 */
	readonly toolStorageStatusLine?: string;
	/** 配置显式打开 toolStorage 却不会被授予时的告警。 */
	readonly toolStorageIgnoredWarning?: string;
}

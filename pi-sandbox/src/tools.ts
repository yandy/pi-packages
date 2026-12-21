import {
	access as fsAccess,
	constants,
	mkdir as fsMkdir,
	readFile as fsReadFile,
	writeFile as fsWriteFile,
} from "node:fs/promises";
import { Type, type TSchema } from "typebox";
import {
	type AgentToolResult,
	createBashToolDefinition,
	createEditToolDefinition,
	createPowerShellToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ExtensionToolContext,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { createSandboxBashOps, type SpawnFn } from "./bash-ops";
import { type ApprovalDialogOptions, type ApprovalDialogPort, runApprovalDialog } from "./approval-dialog";
import { getSandboxConfig, type SandboxConfig } from "./config";
import { getDenialLedger } from "./denial-ledger";
import {
	approveEscalation,
	type DenialReasonPrompt,
	escalationAppliedMarker,
	type EscalationDecision,
	type EscalationUI,
	isStrictlyWider,
	normalizeEscalationValue,
	proactiveEscalationRateLimitedMarker,
	stripEscalationPlaceholders,
	validateEscalationArgs,
} from "./escalation";
import { getEscalationBroker } from "./escalation-broker";
import { assertWriteAllowed, FenceDenialError, type FencePolicy } from "./fence";
import { announceApproval, type EmitEvent } from "./notification";
import { type PermissionState, readSessionId } from "./permission";
import { canonicalPath, resolveEffectiveMode, type SandboxMode } from "./policy";
import { type Host, detectHost } from "./host";
import { createSandboxPowerShellOps } from "./powershell-ops";
import { getProactiveEscalationLimiter } from "./proactive-escalation-limiter";
import {
	type BackendHooks,
	type ExtraRootCapability,
	fenceBackendFor,
	resolveGovernance,
	type SelectedRunner,
	selectRunner,
} from "./backends";
import type { SessionTemp } from "./session-temp";
import { toolStorageRoots } from "./tool-storage/index";
import { readProjectTrusted, resolveWorkspaceConfig, type WorkspaceConfigResolution } from "./workspace-config";

/**
 * I2 fail-safe：宿主 builder 在**构造期**抛错时降级为“无 pwsh 覆盖”（undefined）。
 * `createSandboxTools` 绝不能因此抛出——pi 会把整个扩展置 null，bash/write/edit 随即无沙箱裸跑
 * （fail-open，见 index.ts 的 I2）。execute 期的 builder 抛错是另一回事：只影响那一次 pwsh 调用，
 * 不涉及扩展装配。
 */
function buildHostPowerShellBase(
	builder: typeof createPowerShellToolDefinition | undefined,
	cwd: string,
): ReturnType<typeof createPowerShellToolDefinition> | undefined {
	if (builder === undefined) return undefined;
	try {
		return builder(cwd);
	} catch {
		return undefined;
	}
}

export interface ToolConfigContext {
	cwd: string;
	projectTrusted: boolean;
	platform: NodeJS.Platform;
	selected?: SelectedRunner;
	hooks?: BackendHooks;
}

export interface SandboxToolDeps {
	cwd: string;
	/** Event bus of the instance displaying a direct approval UI. */
	emitEvent?: EmitEvent;
	/**
	 * Test injection; production resolves global + trusted project layers per cwd.
	 * Returning a full resolution lets tests preserve that call's `projectState`; a bare config
	 * keeps the legacy seam and treats project config as not accepted.
	 */
	getConfig?(context: ToolConfigContext): SandboxConfig | WorkspaceConfigResolution;
	permission: PermissionState;
	hooks?: BackendHooks;
	spawnFn?: SpawnFn;
	/** 测试注入的预解析 runner；生产缺省走 selectRunner 缓存。 */
	selected?: ReturnType<typeof selectRunner>;
	/** 宿主适配器（缺省 detectHost()）：决定 pwsh 工具是否注册、bash 是否对模型不可达，
	 *  并透传给 shell ops——被拒绝的 shell 由 bash-ops 的 guard（assertShellAllowed）实现，本文件只负责把宿主送到。 */
	host?: Host;
	/** 测试注入（testing.md「参数注入」）：替换缺省的 createSandboxBashOps；生产不传。 */
	_buildBashOps?: typeof createSandboxBashOps;
	/** 纯测试注入：缺省用宿主的 createPowerShellToolDefinition；测试可注入抛错的 builder 或 spy。 */
	_hostCreatePowerShellToolDefinition?:
		| typeof createPowerShellToolDefinition
		| ((...args: Parameters<typeof createPowerShellToolDefinition>) => never);
	/** 会话 temp 根服务（spec 2026-12-02 §4）：每次调用前 ensure；生产由 index.ts 注入，测试注入 _baseDir 隔离。 */
	sessionTemp: SessionTemp;
	/** 测试注入：替换配置的 extraWritableDirs（额外可写根）；生产缺省用配置值。 */
	_extraRoots?: readonly string[];
	/** Test-only replacement for detected/materialized built-in storage roots; [] disables production detection. */
	_toolStorageRoots?: readonly string[];
	/**
	 * 主动轨令牌扣除成功的同步通知（spec 2026-12-02 §5.1）：在 `await` 审批之前调用，
	 * 所以审批无论怎么结算，登记都已发生。缺省不通知；生产由 index.ts 传入以驱动扣款提醒。
	 */
	onProactiveTokenConsumed?: () => void;
}

const workspaceRootCache = new Map<string, string>();
/** 缓存上限：长进程会见到很多会话 cwd（子会话可带自己的 cwd），满了整体清空重建即可（realpath 一次）。 */
const WORKSPACE_ROOT_CACHE_LIMIT = 64;

/** C2（spec §9）：pi 从不 chdir，会话 cwd 只经 execute 的 ctx.cwd 可达——
 *  围栏根逐调用从它派生（模块级缓存，进程内共享），不再冻结在 activate 时的 process.cwd()。 */
function workspaceRootFor(rawCwd: string): string {
	let root = workspaceRootCache.get(rawCwd);
	if (root === undefined) {
		root = canonicalPath(rawCwd);
		if (workspaceRootCache.size >= WORKSPACE_ROOT_CACHE_LIMIT) workspaceRootCache.clear();
		workspaceRootCache.set(rawCwd, root);
	}
	return root;
}

/** Bare configs are the legacy injection shape; full resolutions also carry projectState. */
function isWorkspaceConfigResolution(
	value: SandboxConfig | WorkspaceConfigResolution,
): value is WorkspaceConfigResolution {
	return "config" in value && "projectState" in value;
}

function configForCall(deps: SandboxToolDeps, ctx?: ToolCtxLike): SandboxConfig {
	if (deps.getConfig !== undefined) {
		const injected = deps.getConfig({
			cwd: ctx?.cwd ?? deps.cwd,
			projectTrusted: readProjectTrusted(ctx ?? {}),
			platform: deps.host?.platform ?? detectHost().platform,
			selected: deps.selected,
			hooks: deps.hooks,
		});
		return isWorkspaceConfigResolution(injected) ? injected.config : injected;
	}
	return getSandboxConfig();
}

/**
 * 一次调用向某个授予面提供的额外根。两个判定输入（spec §3）：授予面（进程 argv / 围栏）与
 * 能力表行（`capability`，按 runner 种类声明一次）。非 workspace-write 仍返回手工目录——
 * 围栏与其他模式不读 extraRoots，行为不变。
 *
 * workspace-write 下：内置工具存储只在 `capability.toolStorage` 为真时解析（声明不自动授予的
 * 后端连 `_toolStorageRoots` 都不读）；配置目录只在 `capability.configuredDirs` 为真时出现。
 */
function extraRootsForCall(
	deps: SandboxToolDeps,
	workspaceRoot: string,
	config: SandboxConfig,
	mode: SandboxMode,
	capability: ExtraRootCapability,
): readonly string[] {
	const manual = deps._extraRoots ?? config.extraWritableDirs;
	if (mode !== "workspace-write") return manual;
	const builtin = !capability.toolStorage
		? []
		: deps._toolStorageRoots !== undefined
			? deps._toolStorageRoots
			: config.toolStorage
				? toolStorageRoots(workspaceRoot)
				: [];
	return [...(capability.configuredDirs ? manual : []), ...builtin];
}

/** 提权参数对（三个工具共用）。
 *  `Type.Null()` 是刻意的：1.5.x 默认启用 strict 转换，strict 提供商（pi 的
 *  `constrainedSampling: {type:"json_schema"}` + `compat.supportsStrictMode`）会把所有 property 塞进
 *  `required`，并对“不允许 null”的字段补 `anyOf[X,{type:"null"}]`——模型于是必须给值。
 *  显式声明 null 后，“不提权”有一个 schema 认可、文案也认可的取值，而不是靠模型去猜字符串 `"null"`，
 *  strict 转换也不再补包裹层。declared-schema 校验只在 optional 属性不允许 null 时丢弃 JSON null；
 *  本仓显式允许，所以 JSON null 原样送达 execute 的归一化。字符串占位符的强转与硬拒边界见 spec §5.4。 */
export const ESCALATION_PROPS = {
	sandbox_permissions: Type.Optional(
		Type.Union([Type.Literal("workspace-write"), Type.Literal("danger-full-access"), Type.Null()]),
	),
	justification: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};

interface EscalationParams {
	/** JSON null = “不提权”（schema 显式声明，strict 提供商会原样送达）。 */
	sandbox_permissions?: string | null;
	justification?: string | null;
}

interface ToolCtxLike {
	hasUI: boolean;
	/** 弹窗所在宿主的模式（`"tui" | "rpc" | "json" | "print"`）。缺失/undefined 按非 TUI 处理（有 deadline）。 */
	mode?: string;
	cwd?: string;
	ui: {
		select(title: string, options: string[], opts?: ApprovalDialogOptions): Promise<string | undefined>;
		/** 可选：Deny 后的理由输入（两步式第二步）。缺失时仅跳过一次理由追问。 */
		input?(title: string, placeholder?: string, opts?: ApprovalDialogOptions): Promise<string | undefined>;
	};
	/** Host project-trust accessor; missing or throwing fails closed. */
	isProjectTrusted?: () => boolean;
	/** 子会话身份来源。可选：既有测试的窄 ctx 与异常宿主都可能没有它，
	 *  缺失时按"无法路由"fail-closed，绝不得抛 TypeError（Review Focus #1）。 */
	sessionManager?: { getSessionId(): string };
}

/**
 * 审批通道解析（spec 2026-09-30 §4.3）：
 * - 本会话有 UI：直连自己的 `ctx.ui`。
 * - 本会话无 UI（子会话）：沿 link 严格解析第一个已注册且 `hasUI()` 的父通道（D3），
 *   解析不到就返回哑通道。
 * 哑通道让 approveEscalation 抛出既有 fail-closed 文案——不新增错误分支、不改变校验顺序。
 * 并发审批的可见顺序由宿主决定，本包不排队也不做承诺。
 *
 * 两条通道的 ask 都是两步式（select → Deny 时 input 收理由），结算（本地 deadline、abort 裁决、
 * 两步式次序、迟到应答）统一交给 `runApprovalDialog`——本文件与 broker 各写一份 guard 必然分叉。
 * 异常口径也统一：审批 UI 抛错一律按"取消"处理（choice undefined），绝不让宿主内部报错冒泡成
 * 用户/模型看到的工具错误文本（理由同 index.ts 的 readHasUI）。
 */
function approvalChannelFor(ctx: ToolCtxLike, signal: AbortSignal | undefined, deps: SandboxToolDeps): EscalationUI {
	const broker = getEscalationBroker();
	if (ctx.hasUI) {
		const port: ApprovalDialogPort = {
			// 直连弹窗显示在本会话的宿主上，所以用本会话的 mode 判定 TUI/RPC。
			mode: () => ctx.mode,
			announce: (title) => {
				if (deps.emitEvent) announceApproval(deps.emitEvent, title);
			},
			select: (title, options, opts) => ctx.ui.select(title, options, opts),
			// 取值延迟到调用点：异常 ctx 的 `input` 可能是抛错取值器，抛错由 dialog 层收成
			// 「Deny、无理由」（缺失/不可用的理由通道不该把整次审批降级成取消）。
			input: (title, placeholder, opts) => {
				const input = ctx.ui.input;
				return typeof input === "function" ? input(title, placeholder, opts) : Promise.resolve(undefined);
			},
		};
		const ask = async (
			title: string,
			options: string[],
			denialReason?: DenialReasonPrompt,
		): Promise<EscalationDecision> => {
			try {
				return await runApprovalDialog(port, { title, options, denialReason }, signal);
			} catch {
				// 病态 signal / 抛错取值器：按取消处理，绝不冒泡成用户/模型看到的工具错误文本（理由同 index.ts 的 readHasUI）。
				return { choice: undefined };
			}
		};
		return { hasUI: true, ask };
	}
	const sessionId = readSessionId(ctx);
	const channel = sessionId === null ? null : broker.resolveChannel(sessionId);
	if (channel === null) {
		return { hasUI: false, ask: async () => ({ choice: undefined }) };
	}
	return {
		hasUI: true,
		ask: (title, options, denialReason) => broker.request(channel, title, options, signal, denialReason),
	};
}

/**
 * 解析一次调用的生效模式（spec §4/§7）：
 * malformed 校验 → effective（/permission 覆盖 > config）→ 严格更宽请求的双轨准入 → 可选的已批准提权。
 * escalated 为真仅当本次真的经审批提了权（请求档位 == effective 时免审批，不是提权）。
 */
export interface ResolvedCall {
	mode: SandboxMode;
	escalated: boolean;
	/** 主动提权额度已耗尽：未显示审批、按 effective 档位执行，不是提权。 */
	rateLimitedEscalation: boolean;
}

export async function resolveCall(
	params: EscalationParams,
	ctx: ToolCtxLike,
	deps: SandboxToolDeps,
	subject: "command" | "operation",
	summary: () => string,
	signal?: AbortSignal,
	explicitConfig?: SandboxConfig,
): Promise<ResolvedCall> {
	// 占位符归一化先于校验：null / "null" / 空白是"没填"而不是畸形提权（normalizeEscalationValue）。
	// 直接报 MALFORMED 会让模型误判为沙箱拒绝，转而升级成真正的最大档提权。
	const requested = normalizeEscalationValue(params.sandbox_permissions);
	const justification = normalizeEscalationValue(params.justification);
	validateEscalationArgs(requested, justification);
	const config = explicitConfig ?? configForCall(deps, ctx);
	const effective = resolveEffectiveMode(deps.permission.override, config.mode);
	if (requested === undefined) return { mode: effective, escalated: false, rateLimitedEscalation: false };
	// 双轨准入（spec 2026-11-30 §4）。只对严格更宽请求：同档请求免审批（approveEscalation 首行）、
	// 非法目标由 approveEscalation 报既有"not strictly wider"错误（不能把非法请求静默降成普通执行），
	// 两者都不读也不扣主动额度。
	let channel: EscalationUI | undefined;
	if (isStrictlyWider(effective, requested)) {
		// 快速通道：本会话、同工具类的未消费拒绝记录 → 直接审批，不读主动桶（必要重试不被额度阻塞）。
		// 未命中才走主动轨：先解析一次审批通道，无通道交给 approveEscalation 抛既有 fail-closed 错误
		// （不扣额度）；有通道才扣款。
		const sessionId = readSessionId(ctx);
		const denied = sessionId !== null && getDenialLedger().consume(sessionId, subject);
		if (!denied) {
			channel = approvalChannelFor(ctx, signal, deps);
			if (channel.hasUI) {
				// 检查与扣款必须是一个同步步骤，且发生在 await 审批之前：否则并发请求会超额进入审批。
				if (!getProactiveEscalationLimiter().tryConsume()) {
					return { mode: effective, escalated: false, rateLimitedEscalation: true };
				}
				deps.onProactiveTokenConsumed?.();
			}
		}
	}
	const mode = await approveEscalation(
		{
			requestedMode: requested,
			justification: justification as string,
			effectiveMode: effective,
			subject,
			summary: summary().slice(0, 200),
		},
		// 主动轨复用已解析的通道（解析与审批之间不重建），其余路径按原有方式解析。
		channel ?? approvalChannelFor(ctx, signal, deps),
	);
	return { mode, escalated: mode !== effective, rateLimitedEscalation: false };
}

/** 对象 spread 保留 base schema 的自有 options，避免重建时丢键。 */
function extendParams(base: TSchema): TSchema {
	const b = base as unknown as { properties: Record<string, unknown> };
	return { ...base, properties: { ...b.properties, ...ESCALATION_PROPS } } as TSchema;
}

/**
 * `prepareArguments` 串联：base 钩子在前，占位符剥离在后。
 * base 侧不能丢——pi 内置 edit 的 `prepareEditArguments` 负责 legacy `oldText`/`newText` → `edits` 的规整，
 * 直接写自己的 `prepareArguments` 会把它静默覆盖（旧式输入兼容回归）；bash/write 在 pi 侧暂无钩子，
 * 写成串联后未来 base 新增钩子也自动生效。
 * 宿主契约（与 src/escalation.ts 的 stripEscalationPlaceholders 注释互为补充）：
 * `pi-agent-core/dist/agent-loop.js` 的 `prepareToolCall` 先调用 `prepareToolCallArguments`，再调用
 * `validateToolArguments`，剥离因此在校验前生效。
 */
function withPlaceholderStripping<T>(base: ((args: unknown) => T) | undefined): (args: unknown) => T {
	return (args: unknown): T => stripEscalationPlaceholders(base === undefined ? args : base(args)) as T;
}

/**
 * 提示预算（β′，每请求成本受控）：
 * - `tool.description` 与参数 schema 是**按工具**进请求的 → 同一句话写进 bash/write/edit 就付 3 份；
 * - `promptGuidelines` 进 system prompt 的 rules，pi 按字符串去重（`buildRules` 的 seen 集）→ 只付 1 份。
 * 当前布局：每个常驻通道只有一条共享文案——SANDBOX_NOTE 按工具付 3 份，TEMP_GUIDELINE、
 * ENV_REDIRECT_GUIDELINE 与 ESCALATION_GUIDELINE 各付 1 份。常驻文案只写按局面的结论（正常请求、denial 重试、被限流后按当前
 * 档继续且不改写绕行、Deny/无通道时解释）；额度数值（容量、补充周期、剩余次数）在模型可见面一概
 * 不出现，协议细节留按需面（denial hint / 校验错误 / 批准后标记 / 限流标记）。
 */
const SANDBOX_NOTE =
	"Sandbox: omit escalation (or JSON null) by default; workspace-write covers the workspace and the session temp dir ($TMPDIR). Escalate narrowly with justification; proactive requests are rate-limited.";

function escalationDescription(base: string): string {
	return [base, "", SANDBOX_NOTE].join("\n");
}

/** 批准后追加一行按需反馈（其余字段原样保留）。 */
function withEscalationNote<T>(result: AgentToolResult<T>, mode: SandboxMode): AgentToolResult<T> {
	return { ...result, content: [...result.content, { type: "text", text: escalationAppliedMarker(mode) }] };
}

/** 主动提权限流时追加的按需反馈（其余字段原样保留）。
 *  追加边界是「宿主返回结果」而不是「退出码为 0」：pi 1.5.0 起 bash 非零退出返回 `isError: true`
 *  的结果而不是 throw，所以非零退出（含受限执行被真实拒绝、输出里带 denial 标记的情况）同样带本标记。
 *  拿不到标记的只有 throw 路径：abort、timeout、SANDBOX_UNAVAILABLE、Windows 上的 bash 拒绝壳、
 *  write/edit 的围栏拒绝（FenceDenialError 自带拒绝标记与提权提示），以及工具自身抛出的其它错误
 *  （例如 edit 找不到 oldText）。 */
function withProactiveEscalationRateLimitedNote<T>(result: AgentToolResult<T>, mode: SandboxMode): AgentToolResult<T> {
	return { ...result, content: [...result.content, { type: "text", text: proactiveEscalationRateLimitedMarker(mode) }] };
}

const ESCALATION_GUIDELINE =
	"Use escalation only when the exact call is known to require a wider mode; never add it defensively. Proactive approval is rate-limited. After a sandbox denial marker, retry the exact same call once with sandbox_permissions (the narrowest wider mode that suffices) plus justification; denial retries do not consume the proactive budget. If proactive escalation is rate-limited, continue under the current mode and do not rewrite the call to bypass the sandbox. If denied or unavailable, stop and explain instead of working around it.";

/**
 * 会话 temp 根的常驻规则（spec 2026-12-02 §7）。宿主 temp（/tmp、%TEMP%）在受限模式下只读，
 * 模型按习惯写 `/tmp/x` 会被拒——这条规则在决策点之前把落点（$TMPDIR）与被拒后的修法
 * （改用 $TMPDIR 或 mktemp，不是提权）说清楚，省掉一轮 denial → 提权。
 */
export const TEMP_GUIDELINE =
	"Temp files go under the session temp dir ($TMPDIR; TMP and TEMP point there too) — it is private to this session and stable across calls. The OS temp dir (/tmp, %TEMP%) is read-only in confined modes: a command that hard-codes it is denied, and the fix is $TMPDIR or mktemp, not escalation.";

/**
 * 常态规则：禁止把"重定向全局缓存/数据目录"当作沙箱绕行（2026-10-14 A-only 决策，spec 见
 * docs/superpowers/specs/2026-10-14-env-redirect-guideline-design.md）。
 *
 * 为什么是纯提示词而非检测/拒绝：workspace-write 下 uv/pnpm 等写 ~/.cache 会被沙箱拒；模型却常先手
 * `XDG_CACHE_HOME=<ws>/.cache ...`，写入落到 workspace 后**不再产生拒绝**——既看不到真实拒绝，也绕过了
 * 审批通道（双轨准入的两条路径都无从触发），静默绕行、污染 workspace、破坏全局缓存复用。
 * 本规则在模型决策点把这条路线定性为违规，并把正确路径（原样运行 → 真被拒 → 提权）写出来。
 * 取舍：A-only 是软约束，模型仍可能不遵守；措辞里不再声称"会被拒绝"（那是 B 方案的行为，
 * 说了就是假话），只做规范性声明 + 解释为什么。若观察期仍频繁绕行，再补检测/拒绝（两处文案可复用）。
 *
 * 放置：预算上必须进 promptGuidelines（pi 按字符串去重，system rules 只多 1 条）；插在
 * ESCALATION_GUIDELINE **之前**，保持协议行（含 sandbox_permissions 参数名）是最后一条。
 */
const ENV_REDIRECT_GUIDELINE =
	"Never work around the sandbox by relocating global cache/data directories into the workspace — no environment-variable overrides (XDG_CACHE_HOME, XDG_DATA_HOME, HOME, UV_CACHE_DIR, PIP_CACHE_DIR, npm_config_cache, PNPM_HOME, YARN_CACHE_FOLDER, CARGO_HOME, GOPATH, ...), no cache-relocating tool flags (--cache-dir, --store-dir, --cache), and no config files that do the same — unless the user explicitly asked for exactly that relocation. Run tools unmodified — including on the escalated retry: when their real global write is denied, retry that same call with escalation rather than adding a relocation.";

function stripEscalation(params: Record<string, unknown>) {
	const { sandbox_permissions: _sp, justification: _just, ...rest } = params;
	return rest;
}

/** fence 移到 ops 层（Ruling 14）：pi execute 用 resolveToCwd 解析后把 absolutePath 传给 ops，
 *  围栏检查的就是将被写入的同一字符串——与落盘构造性一致，杜绝 ~/、@/、file:// 解析分歧绕过。
 *  readFile/access 是读操作，不设围栏（所有模式读全放行）。 */
/** 围栏守卫：写类操作落盘前判定，拒绝时先记账再原样上抛。读操作不设围栏（所有模式读全放行）。 */
function fenceGuard(policy: FencePolicy, onDenial?: () => void): (path: string) => void {
	return (path) => {
		try {
			assertWriteAllowed(path, policy);
		} catch (error) {
			if (error instanceof FenceDenialError) onDenial?.();
			throw error;
		}
	};
}

/** fence 移到 ops 层（Ruling 14）：pi execute 用 resolveToCwd 解析后把 absolutePath 传给 ops，
 *  围栏检查的就是将被写入的同一字符串——与落盘构造性一致，杜绝 ~/、@/、file:// 解析分歧绕过。 */
function createFencedWriteOps(policy: FencePolicy, onDenial?: () => void): WriteOperations {
	const guard = fenceGuard(policy, onDenial);
	return {
		writeFile: async (path, content) => {
			guard(path);
			await fsWriteFile(path, content, "utf-8");
		},
		mkdir: async (dir) => {
			guard(dir);
			await fsMkdir(dir, { recursive: true });
		},
	};
}

function createFencedEditOps(policy: FencePolicy, onDenial?: () => void): EditOperations {
	const guard = fenceGuard(policy, onDenial);
	return {
		readFile: (path) => fsReadFile(path),
		access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
		writeFile: async (path, content) => {
			guard(path);
			await fsWriteFile(path, content, "utf-8");
		},
	};
}

/** 一次工具调用解析出的全部上下文（见 prepareCall）。 */
interface PreparedCall extends ResolvedCall {
	sessionCwd: string;
	workspaceRoot: string;
	sessionId: string | null;
	config: SandboxConfig;
	tempRoot: string;
}

/**
 * 元数据装饰（四个工具逐字相同）：label 后缀、description 附加、三条共享 rules（pi 按字符串去重，
 * 所以只付一份）、提权参数 schema，以及 prepareArguments 串联（base 钩子在前、占位符剥离在后）。
 */
interface ToolMetadata {
	label: string;
	description: string;
	parameters: TSchema;
	promptGuidelines?: readonly string[];
	prepareArguments?: (args: unknown) => unknown;
}

function decorateTool<T extends ToolMetadata>(base: T): T {
	// 返回值按 T 收窄：extendParams 只保证 base schema 的键仍在，具体 schema 类型由宿主定义。
	return {
		...base,
		label: `${base.label} (sandboxed)`,
		description: escalationDescription(base.description),
		promptGuidelines: [...(base.promptGuidelines ?? []), TEMP_GUIDELINE, ENV_REDIRECT_GUIDELINE, ESCALATION_GUIDELINE],
		parameters: extendParams(base.parameters),
		prepareArguments: withPlaceholderStripping(base.prepareArguments),
	} as T;
}

export function createSandboxTools(deps: SandboxToolDeps) {
	// 宿主一次性解析：pwsh 注册门控、后端归属与 shell ops 的注入共用同一个适配器。
	const host = deps.host ?? detectHost();
	// 测试注入优先；生产缺省为真实的 createSandboxBashOps。
	const buildBashOps = deps._buildBashOps ?? createSandboxBashOps;
	// pwsh 覆盖（spec §4.8）：只在注册 pwsh 的宿主上装配；其余宿主为 undefined，且不触碰 builder。
	let createHostPowerShell: typeof createPowerShellToolDefinition | undefined;
	if (host.registerPowerShellTool) {
		const candidate = deps._hostCreatePowerShellToolDefinition ?? createPowerShellToolDefinition;
		createHostPowerShell = candidate;
	}
	// Ruling 15：以 definition 工厂为 base——自带 promptSnippet/promptGuidelines，
	// execute 第 5 参 ctx 类型正确（ExtensionToolContext），spread 后注册不丢系统提示元数据。
	const baseBash = createBashToolDefinition(deps.cwd);
	const baseWrite = createWriteToolDefinition(deps.cwd);
	const baseEdit = createEditToolDefinition(deps.cwd);
	// pwsh 的 base 只用于元数据（label/description/schema/prepareArguments），execute 会被下面的包装覆盖；
	// 与 bash 一样，builder 在 execute 时按当次 mode 重新装配受限 ops。
	// I2 fail-safe：构造抛错降级为“无 pwsh 覆盖”，绝不冒泡出 createSandboxTools（fail-open 防线）。
	const basePowerShell = buildHostPowerShellBase(createHostPowerShell, deps.cwd);

	/**
	 * 一次调用的公共前导：会话 cwd → 围栏根 → 生效模式（含双轨准入）→ 会话 temp 根。
	 * 顺序是契约：temp 根在 resolveCall **之后** ensure，被拒的提权请求不创建目录。
	 */
	async function prepareCall(
		params: Record<string, unknown>,
		ctx: ExtensionToolContext,
		subject: "command" | "operation",
		summary: () => string,
		signal: AbortSignal | undefined,
	): Promise<PreparedCall> {
		const sessionCwd = (ctx as { cwd?: string }).cwd ?? deps.cwd;
		const workspaceRoot = workspaceRootFor(sessionCwd);
		const sessionId = readSessionId(ctx);
		const projectTrusted = readProjectTrusted(ctx);
		const configContext: ToolConfigContext = {
			cwd: sessionCwd,
			projectTrusted,
			platform: host.platform,
			selected: deps.selected,
			hooks: deps.hooks,
		};
		const injected = deps.getConfig?.(configContext);
		let config: SandboxConfig;
		if (injected === undefined) {
			const resolution = resolveWorkspaceConfig({
				...configContext,
				globalConfig: getSandboxConfig({ platform: host.platform }),
			});
			config = resolution.config;
		} else {
			config = isWorkspaceConfigResolution(injected) ? injected.config : injected;
		}
		const resolved = await resolveCall(params as EscalationParams, ctx, deps, subject, summary, signal, config);
		const tempRoot = deps.sessionTemp.ensure(sessionId);
		return { sessionCwd, workspaceRoot, sessionId, config, tempRoot, ...resolved };
	}

	/** 真实沙箱拒绝时记账：denial 快速通道据此放行同一会话的下一笔同类提权。 */
	const denialRecorder = (prepared: PreparedCall, kind: "command" | "operation") => {
		const sessionId = prepared.sessionId;
		return sessionId === null ? undefined : () => getDenialLedger().record(sessionId, kind);
	};

	/**
	 * 受限命令的 runner 选型。配置了自定义 runnerCommand 时跳过链探测（自定义 runner 自担其责），
	 * danger-full-access 也不选 runner。只有命令类工具调用它：围栏侧不选型、不探测。
	 */
	function runnerSelection(prepared: PreparedCall): SelectedRunner | undefined {
		return prepared.mode === "danger-full-access" || (prepared.config.runnerCommand?.length ?? 0) > 0
			? undefined
			: (deps.selected ??
					selectRunner(prepared.config.probeTimeoutMs, { ...deps.hooks, platform: deps.hooks?.platform ?? host.platform }));
	}

	/** 命令类工具的可写根与 runner 选择；进程侧能力行按本次调用的进程侧后端读取。 */
	function shellOptions(prepared: PreparedCall, subject: "command" | "operation") {
		const selected = runnerSelection(prepared);
		const capability = resolveGovernance(
			host.platform,
			prepared.config.runnerCommand,
			selected ?? {
				runner: "unavailable",
			},
		).process.processExtraRoots;
		return {
			mode: prepared.mode,
			workspaceRoot: prepared.workspaceRoot,
			tempRoot: prepared.tempRoot,
			extraRoots: extraRootsForCall(deps, prepared.workspaceRoot, prepared.config, prepared.mode, capability),
			selected,
			host,
			runnerCommand: prepared.config.runnerCommand,
			runnerFailureSignatures: prepared.config.runnerFailureSignatures,
			probeTimeoutMs: prepared.config.probeTimeoutMs,
			hooks: deps.hooks,
			spawnFn: deps.spawnFn,
			onDenial: denialRecorder(prepared, subject),
		};
	}

	/** 文件类工具与围栏共用同一份可写根推导，防止围栏与授予语义漂移。
	 *  围栏侧按**平台链**而不是实际选中的 runner 判定（spec §3）：win32 无自定义 runner 时
	 *  读取链首 windows-mxc 的能力行；当前 MXC 与 ACL 都允许显式配置目录、不自动授予内置存储。
	 *  后端差异由各自的 fenceExtraRoots 表达，而不是在通用层按平台或 runner 名分支。 */
	const fencePolicyOf = (prepared: PreparedCall): FencePolicy => ({
		mode: prepared.mode,
		workspaceRoot: prepared.workspaceRoot,
		tempRoot: prepared.tempRoot,
		extraRoots: extraRootsForCall(
			deps,
			prepared.workspaceRoot,
			prepared.config,
			prepared.mode,
			// 围栏侧只读平台链首位，不选型、不探测：首次 write/edit 不得触发 runner 探测。
			fenceBackendFor(host.platform, prepared.config.runnerCommand).fenceExtraRoots,
		),
	});

	/** 结算：按需追加"已批准提权"或"额度耗尽"标记；其余字段原样保留。 */
	const settle = <T>(result: AgentToolResult<T>, prepared: PreparedCall): AgentToolResult<T> => {
		if (prepared.rateLimitedEscalation) return withProactiveEscalationRateLimitedNote(result, prepared.mode);
		return prepared.escalated ? withEscalationNote(result, prepared.mode) : result;
	};

	// Windows 工具装配（spec D3）：win32 上 bash 必须是“注册但模型不可达”。
	// `defaultActive: false` 不能达成这个约束：`agent-session.js` 的 `_buildRuntime` 把内建默认激活名设为
	// ["read","bash","edit","write"]（不含其他扩展工具），`_refreshToolRegistry` 又让扩展工具按名覆盖内建定义；
	// `defaultActive: false` 只禁止注册时自动激活，defaultTools / --tools / setActiveTools 按名激活仍然有效，
	// 所以默认名字 bash 会解析到本包注册的同名工具并进入激活集。
	// 正解是 `exposure: "hidden"`：`dist/core/extensions/types.d.ts` 的 `ToolExposure` 定义为
	// "registered but unreachable; activating it has no effect"；`_applyToolLoadout` 排除 hidden，
	// `_isDeclarable` 也只接受 direct / model-only，自动激活与命名激活都无法把它声明给模型。
	// 同时**绝不能**“win32 上不注册 bash”：不注册就会露出 pi 内置的未受限 bash，显式启用即 fail-open。
	// 注册 + hidden = 名字被遮蔽、模型不可达，无 fail-open 路径。非 win32 不设该键：bash 必须默认激活。
	const bash = {
		...decorateTool(baseBash),
		...(host.refusedShells.includes("bash") ? { exposure: "hidden" as const } : {}),
		async execute(
			toolCallId: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: ExtensionToolContext,
		) {
			const prepared = await prepareCall(params, ctx, "command", () => String(params.command ?? ""), signal);
			const tool = createBashToolDefinition(prepared.sessionCwd, {
				operations: buildBashOps(shellOptions(prepared, "command")),
			});
			const result = await tool.execute(toolCallId, stripEscalation(params) as never, signal, onUpdate as never, ctx);
			return settle(result, prepared);
		},
	};

	const write = {
		...decorateTool(baseWrite),
		async execute(
			toolCallId: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: ExtensionToolContext,
		) {
			const prepared = await prepareCall(params, ctx, "operation", () => String(params.path ?? ""), signal);
			// fence 拒绝不捕获：FenceDenialError 从 ops 抛出、经 pi execute 原样上抛
			//（withFileMutationQueue 不吞错）——pi 的 agent 循环会转成 error result。
			const tool = createWriteToolDefinition(prepared.sessionCwd, {
				operations: createFencedWriteOps(fencePolicyOf(prepared), denialRecorder(prepared, "operation")),
			});
			const result = await tool.execute(toolCallId, stripEscalation(params) as never, signal, onUpdate as never, ctx);
			return settle(result, prepared);
		},
	};

	const edit = {
		...decorateTool(baseEdit),
		async execute(
			toolCallId: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: ExtensionToolContext,
		) {
			const prepared = await prepareCall(params, ctx, "operation", () => String(params.path ?? ""), signal);
			const tool = createEditToolDefinition(prepared.sessionCwd, {
				operations: createFencedEditOps(fencePolicyOf(prepared), denialRecorder(prepared, "operation")),
			});
			const result = await tool.execute(toolCallId, stripEscalation(params) as never, signal, onUpdate as never, ctx);
			return settle(result, prepared);
		},
	};

	const powershellBuilder = createHostPowerShell;
	const powershell =
		basePowerShell === undefined || powershellBuilder === undefined
			? undefined
			: {
					...decorateTool(basePowerShell),
					// 与 bash 完全同路径：同一 sessionCwd 解析、同一 resolveCall（subject 为 command）、同一 ledger 记账、
					// 同一 prepareArguments/剥参与同档提权标记；只有受限 ops 的构造器不同。
					async execute(
						toolCallId: string,
						params: Record<string, unknown>,
						signal: AbortSignal | undefined,
						onUpdate: unknown,
						ctx: ExtensionToolContext,
					) {
						const prepared = await prepareCall(params, ctx, "command", () => String(params.command ?? ""), signal);
						const tool = powershellBuilder(prepared.sessionCwd, {
							operations: createSandboxPowerShellOps(shellOptions(prepared, "command")),
						});
						const result = await tool.execute(toolCallId, stripEscalation(params) as never, signal, onUpdate as never, ctx);
						return settle(result, prepared);
					},
				};

	return { bash, write, edit, powershell };
}

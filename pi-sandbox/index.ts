import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	parseChildDisposedEvent,
	parseChildSessionCreatedEvent,
	SUBAGENT_CHILD_DISPOSED,
	SUBAGENT_CHILD_SESSION_CREATED,
} from "@yandy0725/pi-shared/subagent-contract";
import { getSandboxConfig } from "./src/config";
import { markProcessHasUI, processHasUI, setConfigWarningSink, takeConfigWarnings } from "./src/config-warnings";
import { getDenialLedger } from "./src/denial-ledger";
import { getEscalationBroker } from "./src/escalation-broker";
import { proactiveTokenConsumedReminder } from "./src/escalation";
import { announceApproval } from "./src/notification";
import { createPermissionCommand, processPermissionState } from "./src/permission";
import { canonicalPath } from "./src/policy";
import { projectConfigDir } from "./src/protected";
import { readProjectTrusted, resolveWorkspaceConfig } from "./src/workspace-config";
import { chainFor, fenceBackendFor, resolveGovernance, selectRunner, skillPathsFor } from "./src/backends";
import { createSessionTemp } from "./src/session-temp";
import { detectedToolStorageProfiles } from "./src/tool-storage/index";
import { type Host, detectHost } from "./src/host";
import { createSandboxTools } from "./src/tools";

/**
 * ctx 的每个成员都是取值器且先 assertActive()：会话替换 / reload 之后读取会抛
 * "This extension ctx is stale…"。任何读取失败都按"无 UI"处理——严格 fail-closed，
 * 绝不让宿主的内部报错冒泡成子代理工具调用的错误文本（spec §6）。
 */
function readHasUI(ctx: { hasUI: boolean }): boolean {
	try {
		return ctx.hasUI;
	} catch {
		return false;
	}
}

/**
 * 活动工具探测：取值失败（陈旧 ctx / reload / 取值器抛错）时返回 undefined，表示“无法判断”。
 * 外层 try/catch 保证扩展 factory 永不 throw（I2）；非数组返回值同样归为无法判断。
 */
function readActiveTools(pi: ExtensionAPI): string[] | undefined {
	try {
		const active = pi.getActiveTools();
		return Array.isArray(active) ? active : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 配置告警的出站接线（见 src/config-warnings.ts）：配置在 factory 顶部读取，那时没有 ctx，
 * 告警只能先入缓冲。这里按宿主能力选择落点——有 UI 交给 `ctx.ui.notify(…, "warning")`
 * （进对话区，而不是被 TUI 覆盖的裸终端）；本进程从未出现过 UI（`pi -p` / JSON）才退回
 * stderr；其余无 UI 会话（父会话为 TUI 的子会话）不打印，留在缓冲等下一个有 UI 的会话。
 */
function relayConfigWarnings(ctx: {
	hasUI: boolean;
	mode?: string;
	ui?: { notify?: (message: string, type?: "info" | "warning" | "error") => void };
}): void {
	if (readHasUI(ctx)) {
		let notify: ((message: string, type: "warning") => void) | undefined;
		try {
			const uiNotify = ctx.ui?.notify;
			if (typeof uiNotify === "function") notify = (message, type) => uiNotify(message, type);
		} catch {
			notify = undefined; // 陈旧 ctx：本轮没有可信的 UI 出口，告警留在缓冲里
		}
		if (notify !== undefined) {
			markProcessHasUI();
			setConfigWarningSink((message) => notify?.(message, "warning"));
			return;
		}
	}
	setConfigWarningSink(null);
	if (processHasUI()) return; // 子会话（父会话是 TUI）：打印会覆盖父会话界面
	let mode: unknown;
	try {
		mode = ctx.mode;
	} catch {
		mode = undefined;
	}
	if (mode !== "print" && mode !== "json") return; // 判断不出宿主形态时不写终端
	for (const message of takeConfigWarnings()) console.warn(message);
}

/**
 * `/permission` 的 shell 状态行（Ruling 8）：宿主拒绝某个默认工具（Windows 上的 bash）时才输出，
 * 说明受限模式下可用的 shell，以及它们是否已在活动工具里——`/permission` 是用户排查“bash 为何被拒”的
 * 第一站。能判断出 pwsh 不在活动工具里就注明尚未激活；取值失败（陈旧 ctx / 取值器抛错）时注明
 * `activation unknown`：不断言激活状态，避免裸 `shell: powershell only` 被读成“已启用”（T15 修订）。
 */
function shellStatusLine(host: Host, pi: ExtensionAPI): string | null {
	if (!host.refusedShells.includes("bash")) return null;
	const shells = host.confinableShells.join(" ");
	const active = readActiveTools(pi);
	if (active === undefined) return `shell: ${shells} only (activation unknown)`;
	const activated = host.confinableShells.every((shell) => active.includes(shell));
	return activated ? `shell: ${shells} only` : `shell: ${shells} only (not activated)`;
}

export interface SandboxExtensionDeps {
	/** 宿主适配器（注入点）；缺省为运行中的宿主。 */
	host?: Host;
}

export function createSandboxExtension(pi: ExtensionAPI, deps: SandboxExtensionDeps = {}): void {
	const host = deps.host ?? detectHost();
	const cwd = process.cwd();
	// I2 fail-safe：坏配置在此 warn 并回落 DEFAULT（仍是受约束的 workspace-write），
	// 绝不 throw——throw 会让 pi 把整个扩展置 null，三个基础工具随即无沙箱裸跑（fail-open）。
	getSandboxConfig({ platform: host.platform });

	// C1：/permission 覆盖用进程级模块单例（spec §9）——pi 对每个会话（含 subagent 子会话）
	// 重新调用本 factory，activate 闭包不跨会话共享；模块单例才能覆盖父/子全部会话。
	const emitEvent = (channel: string, data: unknown): void => pi.events.emit(channel, data);
	// 主动轨扣款提醒（spec 2026-12-02 §5.2）：令牌一扣就置位，下一次 provider 请求把提醒作为最后一条
	// user 消息带上去（不写 session）；直到一条 assistant 消息正常完成才清除——清除不放在注入时，
	// 是为了 provider 报错或用户中断之后的请求仍然带着它。状态是本次 activate 的闭包变量：每个会话
	// 各一份，父子会话互不可见，随闭包回收，不需要清理钩子。两个 handler 都不读 ctx（会话替换或
	// reload 后取值器会抛 stale 错误）。
	let proactiveReminderPending = false;
	// 会话 temp 根（spec 2026-12-02）：每个会话（扩展实例）一个服务对象——工具调用时按需创建，
	// session_shutdown 时由本实例删除自己创建过的目录；不跨实例共享状态。
	const sessionTemp = createSessionTemp();
	const tools = createSandboxTools({
		cwd,
		permission: processPermissionState,
		emitEvent,
		sessionTemp,
		onProactiveTokenConsumed: () => {
			proactiveReminderPending = true;
		},
		host,
	});
	// 被宿主拒绝的 shell（Windows 上的 bash）是“注册但模型不可达”的覆盖（tools.ts 按宿主加 exposure: "hidden"）：既不进模型
	// 工具列表、也不可被命名激活，又保证 bash 这个名字命中的是本包的拒绝壳，而不是 pi 内置的未受限 bash。
	pi.registerTool(tools.bash as never);
	pi.registerTool(tools.write as never);
	pi.registerTool(tools.edit as never);
	// Ruling 9：技能按平台**追加**贡献（pi 侧是 mergePaths 合并语义）。只返回本包各后端贡献的技能路径，
	// 或空数组 = 什么也不加；绝不返回“完整集合”而抹掉其他来源。
	pi.on("resources_discover", () => ({ skillPaths: [...skillPathsFor(host.platform)] }));
	// 非 win32 平台不装配 pwsh 覆盖 → tools.powershell 为 undefined：跳过注册。
	if (tools.powershell !== undefined) pi.registerTool(tools.powershell as never);
	// 注入点必须是 context_with_system 而不是 context：context 的 handler 一旦改动消息列表，宿主会把
	// 所有 system 消息（含工具中途变更时插入的更新）回放折叠成一条头部消息，带提醒的那次请求就丢了
	// 已缓存的前缀；context_with_system 收到含 system 消息的完整会话且原样发出，只追加末尾一条。
	pi.on("context_with_system", (event) => {
		if (!proactiveReminderPending) return;
		return {
			messages: [
				...event.messages,
				{ role: "user", content: [{ type: "text", text: proactiveTokenConsumedReminder() }], timestamp: Date.now() },
			],
		};
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		// error / aborted：这次响应没有正常完成，模型还没带着提醒继续过，保留到下一次请求。
		if (event.message.stopReason === "error" || event.message.stopReason === "aborted") return;
		proactiveReminderPending = false;
	});

	pi.registerCommand(
		"permission",
		createPermissionCommand({
			state: processPermissionState,
			// C2：pi 从不 chdir，会话 cwd 只经命令 ctx.cwd 可达；空串回落 activate 时 cwd。
			// 会话 id 只用来显示路径：/permission 查询不创建会话 temp 目录（spec 2026-12-02 §6）。
			describeStatus: (statusCwd, sessionId, statusCtx) => {
				const effectiveCwd = statusCwd || cwd;
				const globalConfig = getSandboxConfig({ platform: host.platform });
				const resolution = resolveWorkspaceConfig({
					cwd: effectiveCwd,
					projectTrusted: readProjectTrusted(statusCtx ?? {}),
					platform: host.platform,
					globalConfig,
				});
				const cfg = resolution.config;
				const effective = processPermissionState.override ?? cfg.mode;
				const source = processPermissionState.override !== null ? "/permission override" : "config default";
				let runnerText: string;
				let selected: ReturnType<typeof selectRunner> | undefined;
				// Ruling 19：danger-full-access 首判——自定义 runner 已配置但模式为全放行时，
				// runner 行必须显示 bypassed（runner 不参与该模式的执行）。
				if (effective === "danger-full-access") {
					runnerText = "bypassed (danger-full-access)";
				} else if (cfg.runnerCommand !== null && cfg.runnerCommand.length > 0) {
					runnerText = `custom command (${cfg.runnerCommand.join(" ")})`;
				} else {
					selected = selectRunner(cfg.probeTimeoutMs, { platform: host.platform });
					runnerText =
						selected.runner === "unavailable"
							? "unavailable (fail-closed: confined commands will be refused)"
							: `${selected.runner} (${selected.enforcement} enforcement)`;
				}
				const canonicalWorkspace = canonicalPath(effectiveCwd);
				const configDir = projectConfigDir(canonicalWorkspace);
				const configDirText = configDir ?? "invalid CONFIG_DIR_NAME";
				const projectSettingsPath = configDir === null ? configDirText : join(configDir, "settings.json");
				const projectConfigText =
					resolution.projectState === "enabled"
						? `enabled (${projectSettingsPath})`
						: resolution.projectState === "untrusted"
							? "ignored (project is not trusted)"
							: resolution.projectState === "unsupported"
								? `ignored (${resolution.runnerKind} cannot protect ${configDirText})`
								: "not present";
				const shellSupported =
					(cfg.runnerCommand?.length ?? 0) > 0 ||
					(selected !== undefined &&
						selected.runner !== "unavailable" &&
						resolveGovernance(host.platform, cfg.runnerCommand, selected).process.supportsProjectConfig);
				const shellProtection =
					effective === "danger-full-access"
						? "inactive (danger-full-access)"
						: effective === "read-only"
							? "inactive (read-only denies all writes)"
							: shellSupported
								? `read-only in confined shell (${cfg.runnerCommand?.length ? "custom" : selected?.runner})`
								: `NOT enforced by confined shell (${selected?.runner ?? "unavailable"}); write/edit still denied`;
				// 授予面文案跟随围栏侧后端：windows-acl 平台链上进程侧一个额外根都不授予。
				const fenceBackend = fenceBackendFor(host.platform, cfg.runnerCommand);
				const lines = [
					`sandbox mode: ${effective} (${source})`,
					`runner: ${runnerText}`,
					`workspace: ${canonicalWorkspace}`,
					`project config: ${projectConfigText}`,
					`project dir: ${configDirText} (write/edit: ${
						effective === "danger-full-access" ? "allowed" : "denied"
					}; shell: ${shellProtection})`,
				];
				const tempPath = sessionTemp.path(sessionId);
				lines.push(`temp: ${tempPath}${existsSync(tempPath) ? "" : " (created on first use)"}`);
				const suffix = effective === "workspace-write" ? "" : ` (inactive: ${effective})`;
				if (cfg.extraWritableDirs.length > 0) {
					// 标注只在生效模式为 workspace-write 时成立；其余模式本就不授予写入，只有 inactive 后缀。
					const suffixNote = fenceBackend.extraWritableStatusSuffix;
					const annotation = suffixNote !== undefined && effective === "workspace-write" ? suffixNote : "";
					lines.push(`extra writable: ${cfg.extraWritableDirs.join(", ")}${annotation}${suffix}`);
				}
				if (!cfg.toolStorage) {
					lines.push("tool storage: off");
				} else if (fenceBackend.toolStorageStatusLine !== undefined) {
					lines.push(`${fenceBackend.toolStorageStatusLine}${suffix}`);
				} else {
					const profiles = detectedToolStorageProfiles(canonicalWorkspace);
					lines.push(`tool storage: auto (${profiles.length > 0 ? profiles.join(", ") : "none detected"})${suffix}`);
				}
				const shellLine = shellStatusLine(host, pi);
				if (shellLine !== null) lines.push(shellLine);
				return lines.join("\n");
			},
		}),
	);
	// 平台专属命令由各后端声明（windows-acl 的手工释放命令，spec §6）：没有后端声明的宿主不注册。
	for (const backend of chainFor(host.platform)) backend.contribute?.(pi);

	// 提权审批转发（spec 2026-09-30 §4.5）：子会话 hasUI=false，其提权请求经 broker 路由到父会话弹窗。
	// broker 挂 globalThis——父子是各自独立的 jiti 实例，模块单例不共享。
	const broker = getEscalationBroker();
	// 捕获本次 activate 注册的会话 id：session_shutdown 的 ctx 可能已 stale（pi 会对失效 ctx 抛错），
	// 用捕获值注销更稳；factory 每会话重调，所以这个变量天然是会话级的。
	let registeredSessionId: string | null = null;
	// 宿主每次 /reload 都复用同一 event bus 并重新调用本 factory：不退订就会无上限累积监听器
	// （超过 Node 默认 maxListeners 后打印 MaxListenersExceededWarning 污染用户终端）。
	// 子会话生命周期通道名与载荷守卫来自共享契约模块（spec §4.1、§8）：本包不 import pi-subagents，
	// 但通道名与字段形状不再是手抄约定。guard 拿不到可用的 sessionId 时不 link／不 unlink；
	// parentSessionId 缺失或类型错按「无父会话」处理，而 broker 在没有父 id 时本来就不建 link——
	// 两边都是 fail-closed。
	const unsubscribeCreated = pi.events.on(SUBAGENT_CHILD_SESSION_CREATED, (data) => {
		const event = parseChildSessionCreatedEvent(data);
		if (event === undefined) return; // 契约漂移 → 不 link → 子会话保持 fail-closed
		broker.linkChild(event.sessionId, event.parentSessionId);
	});
	const unsubscribeDisposed = pi.events.on(SUBAGENT_CHILD_DISPOSED, (data) => {
		const event = parseChildDisposedEvent(data);
		if (event === undefined) return;
		broker.unlinkChild(event.sessionId);
		getDenialLedger().forget(event.sessionId); // 子会话销毁：清掉未消费的拒绝记录（防 Map 泄漏）
	});
	pi.on("session_start", (_event, ctx) => {
		try {
			relayConfigWarnings(ctx);
		} catch {
			// 告警接线绝不能影响会话启动（I2）：拿不到 ctx 就留在缓冲里等下一轮
		}
		if (!readHasUI(ctx)) return; // headless / 子会话 / ctx 已失效：都不是审批终点
		let sessionId: string;
		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			return; // 拿不到会话身份就不注册（严格 fail-closed，不猜）
		}
		if (registeredSessionId !== null && registeredSessionId !== sessionId) {
			// 同一 activate 内二次 session_start 且换了会话：先摘掉旧通道，避免残留在注册表里
			broker.unregisterParent(registeredSessionId);
		}
		registeredSessionId = sessionId;
		broker.registerParent({
			sessionId,
			// hasUI / mode 现查而非快照：注册后父会话可能因 reload / 会话替换失去 UI 或换宿主，或使 ctx 失效
			hasUI: () => readHasUI(ctx),
			// 审批 deadline 的判据：弹窗显示在本会话，所以用本会话的 ctx.mode（mode 缺失时按非 TUI 处理）
			mode: () => ctx.mode,
			announce: (title) => announceApproval(emitEvent, title),
			select: (title, options, opts) => ctx.ui.select(title, options, opts),
			// 两步式的第二步：Deny 后的可选理由。异常 ctx 可能缺 input——缺失/抛错时 broker 跳过理由追问
			// （拒绝照常结算）。
			input: (title, placeholder, opts) => ctx.ui.input(title, placeholder, opts),
		});
	});
	pi.on("session_shutdown", (event) => {
		setConfigWarningSink(null); // 会话结束/ctx 即将失效：后续告警重新入缓冲
		// 会话 temp 根随会话删除（spec 2026-12-02 §6）；reload 不删——同一会话继续使用同一目录。
		if ((event as { reason?: string } | undefined)?.reason !== "reload") sessionTemp.dispose();
		unsubscribeCreated();
		unsubscribeDisposed();
		if (registeredSessionId === null) return;
		broker.unregisterParent(registeredSessionId);
		getDenialLedger().forget(registeredSessionId); // 会话销毁：清掉未消费的拒绝记录（防 Map 泄漏）
		registeredSessionId = null;
	});
}

export default function (pi: ExtensionAPI): void {
	createSandboxExtension(pi);
}

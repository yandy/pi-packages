/**
 * approval-dialog.ts — 一次提权审批对话（select → Deny 后可选 input）的结算层。
 *
 * 为什么需要这一层：宿主对话框只在拿到 `opts.timeout` 时才会自己超时，只在拿到 `opts.signal`
 * 时才响应中断；两者都缺时，弹窗 promise 只能等一个可能永远不来的应答（RPC 客户端把
 * `extension_ui_request` 静默丢弃即如此）。审批是工具执行前的硬门禁，挂起等于把整轮 turn 挂住，
 * 所以必须显式结算：每次都武装本地 deadline、派生自己的 signal，并让本地裁决与宿主 promise
 * 竞争——宿主完全忽略 opts 也能结算。
 *
 * 直连 `ctx.ui` 与跨会话父通道都委托到这里，两步式的次序与取消语义只有一份实现。
 */

import { createDialogSettlement, type DialogCallOptions } from "@yandy0725/pi-shared/dialog";
import { APPROVAL_DENY, type DenialReasonPrompt, type EscalationDecision } from "./escalation";

/** 非 TUI 宿主的默认审批 deadline（毫秒）。TUI 有人值守，不设默认上限。 */
export const NON_TUI_APPROVAL_DEADLINE_MS = 300_000;

/** 单次弹窗调用的选项：派生 signal 恒存在，timeout 与本地 deadline 同值。 */
export type ApprovalDialogOptions = DialogCallOptions;

/**
 * 弹窗宿主的原始能力。`mode()` 必须是**弹窗实际显示的那个会话**的模式：
 * 子会话转发审批时用父会话的 mode，子会话自己的 mode 与弹窗是否有人值守无关。
 */
export interface ApprovalDialogPort {
	mode(): string | undefined;
	/** Announces the initial blocking approval at the instance that displays it. */
	announce?(title: string): void;
	select(title: string, options: string[], opts: ApprovalDialogOptions): Promise<string | undefined>;
	input?(title: string, placeholder: string | undefined, opts: ApprovalDialogOptions): Promise<string | undefined>;
}

export interface ApprovalDialogRequest {
	title: string;
	options: readonly string[];
	/** Deny 后的可选理由追问（两步式的第二步）；缺失时只返回 Deny。 */
	denialReason?: DenialReasonPrompt;
}

/** 弹窗所在宿主是否需要本地 deadline。mode 缺失按非 TUI；mode() 抛错由调用方按 stale ctx 取消。 */
function deadlineFor(port: ApprovalDialogPort): number | undefined {
	return port.mode() === "tui" ? undefined : NON_TUI_APPROVAL_DEADLINE_MS;
}

/**
 * 跑完一次审批对话并给出结算（不抛错：宿主异常、deadline、abort 全部收敛成 `{ choice: undefined }`）。
 *
 * 结算规则：
 * - 调用前已中断：不打开弹窗，直接 cancelled（否则用户会看到一个没人接收结果的幽灵审批）。
 * - 本地 deadline / 外部 abort：先记录 reason，再 abort 派生 signal 关闭宿主弹窗，最后结算本地
 *   cancelled promise。宿主若在 abort 监听里同步 reject，其结果不能覆盖已经记录的本地原因。
 * - 单次弹窗一份 deadline：宿主拿到的 `timeout` 与本包武装的定时器同值，不会出现“宿主倒计时还在、
 *   本地已取消”的不一致。
 * - 两步式共用同一个中断通道：理由步被本地裁决（deadline / abort）打断时整次审批是 cancelled，
 *   而不是「Deny、无理由」（后者只表示宿主正常取消/异常）。
 */
export async function runApprovalDialog(
	port: ApprovalDialogPort,
	request: ApprovalDialogRequest,
	externalSignal?: AbortSignal,
): Promise<EscalationDecision> {
	if (externalSignal?.aborted === true) return { choice: undefined };
	let timeout: number | undefined;
	try {
		timeout = deadlineFor(port);
	} catch {
		// A stale host context has no usable approval channel; a deadline alone cannot make it valid.
		return { choice: undefined };
	}
	try {
		port.announce?.(request.title);
	} catch {
		// Desktop notification is best-effort and must never change approval control flow.
	}

	const settlement = createDialogSettlement({
		signal: externalSignal,
		timeout,
		// 审批挂起时不应阻止进程退出（TUI 关闭 / 宿主 shutdown）。
		unrefTimer: true,
	});

	// 首个弹窗的宿主异常按取消处理；共享核心只在无本地取消时 reject，因此不会覆盖 deadline / abort。
	const first = await settlement
		.run((opts) => port.select(request.title, [...request.options], opts))
		.catch(() => undefined);
	// 本地裁决优先于宿主结果：到期/中断后落地的应答（含迟到的 "Allow once"）一律作废。
	if (settlement.reason !== undefined || first?.status !== "answered") return { choice: undefined };
	const choice = first.value;
	if (choice !== APPROVAL_DENY || request.denialReason === undefined || typeof port.input !== "function") {
		return { choice };
	}

	const denialReason = request.denialReason;
	const input = port.input;
	const second = await settlement
		.run((opts) => input(denialReason.title, denialReason.placeholder, opts))
		.catch(() => undefined);
	if (settlement.reason !== undefined || second?.status === "cancelled") return { choice: undefined };
	// 宿主正常取消理由、空白理由或普通异常：保持「Deny、无理由」，不是 cancelled。
	if (second?.status !== "answered" || typeof second.value !== "string") return { choice: APPROVAL_DENY };
	return { choice: APPROVAL_DENY, reason: second.value };
}

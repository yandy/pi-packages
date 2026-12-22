import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSandboxConfig } from "./src/config";
import { markProcessHasUI, processHasUI, setConfigWarningSink, takeConfigWarnings } from "./src/config-warnings";
import { getDenialLedger } from "./src/denial-ledger";
import { getEscalationBroker, subscribeEscalationBroker } from "./src/escalation-broker";
import { appendProactiveTokenConsumedReminder } from "./src/escalation";
import { type Host, detectHost } from "./src/host";
import { announceApproval } from "./src/notification";
import { createPermissionCommand, createPermissionStatusDescriber, processPermissionState } from "./src/permission";
import { createSessionTemp, type SessionTemp } from "./src/session-temp";
import { createSandboxTools, type SandboxToolDeps } from "./src/tools";

function readHasUI(ctx: { hasUI: boolean }): boolean {
	try {
		return ctx.hasUI;
	} catch {
		return false;
	}
}

function readActiveTools(pi: ExtensionAPI): readonly string[] | undefined {
	try {
		const active = pi.getActiveTools();
		return Array.isArray(active) ? active : undefined;
	} catch {
		return undefined;
	}
}

/** Buffer warnings until a live UI exists; only print/json without any process UI may use stderr. */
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
			notify = undefined;
		}
		if (notify !== undefined) {
			markProcessHasUI();
			setConfigWarningSink((message) => notify?.(message, "warning"));
			return;
		}
	}
	setConfigWarningSink(null);
	if (processHasUI()) return;
	let mode: unknown;
	try {
		mode = ctx.mode;
	} catch {
		mode = undefined;
	}
	if (mode !== "print" && mode !== "json") return;
	for (const message of takeConfigWarnings()) console.warn(message);
}

type ToolDependencyOverrides = Partial<
	Pick<
		SandboxToolDeps,
		| "getConfig"
		| "hooks"
		| "spawnFn"
		| "selected"
		| "emitEvent"
		| "_extraRoots"
		| "_toolStorageRoots"
		| "_buildBashOps"
		| "_hostCreatePowerShellToolDefinition"
	>
>;

export interface SandboxMxcExtensionDeps {
	host?: Host;
	sessionTemp?: SessionTemp;
	/** Test-only seams forwarded to the real tool chain; production uses host discovery and MXC selection. */
	toolDeps?: ToolDependencyOverrides;
}

export function createSandboxMxcExtension(pi: ExtensionAPI, deps: SandboxMxcExtensionDeps = {}): void {
	const host = deps.host ?? detectHost();
	const cwd = process.cwd();
	// Loading is fail-safe by contract: malformed settings warn and fall back without disabling overrides.
	getSandboxConfig({ platform: host.platform });

	const sessionTemp = deps.sessionTemp ?? createSessionTemp();
	let proactiveReminderPending = false;
	const tools = createSandboxTools({
		...deps.toolDeps,
		cwd,
		host,
		permission: processPermissionState,
		sessionTemp,
		emitEvent: (channel, data) => pi.events.emit(channel, data),
		onProactiveTokenConsumed: () => {
			proactiveReminderPending = true;
		},
	});
	pi.registerTool(tools.bash as never);
	pi.registerTool(tools.write as never);
	pi.registerTool(tools.edit as never);
	if (tools.powershell !== undefined) pi.registerTool(tools.powershell as never);

	pi.registerCommand(
		"permission",
		createPermissionCommand({
			state: processPermissionState,
			describeStatus: createPermissionStatusDescriber({
				state: processPermissionState,
				fallbackCwd: cwd,
				host,
				sessionTemp,
				readActiveTools: () => readActiveTools(pi),
			}),
		}),
	);

	pi.on("context_with_system", (event) => {
		if (!proactiveReminderPending) return;
		return { messages: appendProactiveTokenConsumedReminder(event.messages) };
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		if (event.message.stopReason === "error" || event.message.stopReason === "aborted") return;
		proactiveReminderPending = false;
	});

	const broker = getEscalationBroker();
	const unsubscribeChildren = subscribeEscalationBroker(pi.events);
	let currentSessionId: string | null = null;
	let registeredSessionId: string | null = null;
	pi.on("session_start", (_event, ctx) => {
		try {
			relayConfigWarnings(ctx);
		} catch {
			// Warning delivery must never prevent session startup.
		}
		let sessionId: string | null;
		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			sessionId = null;
		}
		if (sessionId !== null) {
			try {
				sessionTemp.adopt?.(sessionId);
			} catch {
				// Adoption is best-effort; the next real tool call still performs full temp validation.
			}
		}
		if (currentSessionId !== null && currentSessionId !== sessionId) {
			getDenialLedger().forget(currentSessionId);
		}
		currentSessionId = sessionId;
		const hasUI = readHasUI(ctx);
		if (registeredSessionId !== null && (registeredSessionId !== sessionId || !hasUI)) {
			broker.unregisterParent(registeredSessionId);
			registeredSessionId = null;
		}
		if (!hasUI || sessionId === null) return;
		registeredSessionId = sessionId;
		broker.registerParent({
			sessionId,
			hasUI: () => readHasUI(ctx),
			mode: () => ctx.mode,
			announce: (title) => announceApproval((channel, data) => pi.events.emit(channel, data), title),
			select: (title, options, opts) => ctx.ui.select(title, options, opts),
			input: (title, placeholder, opts) => ctx.ui.input(title, placeholder, opts),
		});
	});

	pi.on("session_shutdown", (event) => {
		setConfigWarningSink(null);
		let reason: unknown;
		try {
			reason = (event as { reason?: unknown } | undefined)?.reason;
		} catch {
			reason = undefined;
		}
		if (reason === "reload") sessionTemp.retain?.();
		else sessionTemp.dispose();
		unsubscribeChildren();
		if (registeredSessionId !== null) {
			broker.unregisterParent(registeredSessionId);
			registeredSessionId = null;
		}
		if (currentSessionId !== null) {
			getDenialLedger().forget(currentSessionId);
			currentSessionId = null;
		}
	});
}

export default function (pi: ExtensionAPI): void {
	createSandboxMxcExtension(pi);
}

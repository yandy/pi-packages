import {
	access as fsAccess,
	constants,
	mkdir as fsMkdir,
	readFile as fsReadFile,
	writeFile as fsWriteFile,
} from "node:fs/promises";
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
import { Type, type TSchema } from "typebox";
import { type ApprovalDialogOptions, type ApprovalDialogPort, runApprovalDialog } from "./approval-dialog";
import {
	backendFor,
	chainFor,
	selectRunner,
	type BackendHooks,
	type ExtraRootCapability,
	type SelectedRunner,
} from "./backends";
import { createSandboxBashOps, type SpawnFn } from "./bash-ops";
import { getSandboxConfig, type SandboxConfig } from "./config";
import { getDenialLedger } from "./denial-ledger";
import {
	admitProactiveEscalation,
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
import { type Host, detectHost } from "./host";
import { announceApproval, type EmitEvent } from "./notification";
import { type PermissionState, readSessionId } from "./permission";
import { canonicalPath, resolveEffectiveMode, type SandboxMode } from "./policy";
import { createSandboxPowerShellOps } from "./powershell-ops";
import { getProactiveEscalationLimiter } from "./proactive-escalation-limiter";
import type { SessionTemp } from "./session-temp";
import { toolStorageRoots } from "./tool-storage/index";
import { readProjectTrusted, resolveWorkspaceConfig } from "./workspace-config";

export interface ToolConfigContext {
	cwd: string;
	projectTrusted: boolean;
	platform: NodeJS.Platform;
	selected?: SelectedRunner;
	hooks?: BackendHooks;
}

export interface SandboxToolDeps {
	cwd: string;
	/** Test injection; production resolves global and trusted project settings per call. */
	getConfig?(context: ToolConfigContext): SandboxConfig;
	permission: PermissionState;
	hooks?: BackendHooks;
	spawnFn?: SpawnFn;
	/** A preselected MXC backend shared by project governance and this call's shell policy. */
	selected?: SelectedRunner;
	host?: Host;
	emitEvent?: EmitEvent;
	sessionTemp: SessionTemp;
	_extraRoots?: readonly string[];
	_toolStorageRoots?: readonly string[];
	_buildBashOps?: typeof createSandboxBashOps;
	_hostCreatePowerShellToolDefinition?: typeof createPowerShellToolDefinition;
	onProactiveTokenConsumed?: () => void;
}

interface ToolCtxLike {
	hasUI: boolean;
	mode?: string;
	cwd?: string;
	ui: {
		select(title: string, options: string[], opts?: ApprovalDialogOptions): Promise<string | undefined>;
		input?(title: string, placeholder?: string, opts?: ApprovalDialogOptions): Promise<string | undefined>;
	};
	isProjectTrusted?: () => boolean;
	sessionManager?: { getSessionId(): string };
}

function readHasUI(ctx: ToolCtxLike): boolean {
	try {
		return ctx.hasUI;
	} catch {
		return false;
	}
}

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

/** Resolve global settings separately, then admit project settings through MXC backend governance. */
function configForCall(deps: SandboxToolDeps, ctx?: ToolCtxLike): SandboxConfig {
	const context: ToolConfigContext = {
		cwd: ctx?.cwd ?? deps.cwd,
		projectTrusted: readProjectTrusted(ctx ?? {}),
		platform: deps.host?.platform ?? detectHost().platform,
		selected: deps.selected,
		hooks: deps.hooks,
	};
	if (deps.getConfig !== undefined) return deps.getConfig(context);
	const globalConfig = getSandboxConfig({ platform: context.platform });
	return resolveWorkspaceConfig({ ...context, globalConfig }).config;
}

function approvalChannelFor(ctx: ToolCtxLike, signal: AbortSignal | undefined, deps: SandboxToolDeps): EscalationUI {
	const broker = getEscalationBroker();
	if (readHasUI(ctx)) {
		const port: ApprovalDialogPort = {
			mode: () => ctx.mode,
			announce: (title) => {
				if (deps.emitEvent !== undefined) announceApproval(deps.emitEvent, title);
			},
			select: (title, options, opts) => ctx.ui.select(title, options, opts),
			input: (title, placeholder, opts) => {
				const input = ctx.ui.input;
				return typeof input === "function" ? input(title, placeholder, opts) : Promise.resolve(undefined);
			},
		};
		return {
			hasUI: true,
			ask: async (title, options, denialReason?: DenialReasonPrompt): Promise<EscalationDecision> => {
				try {
					return await runApprovalDialog(port, { title, options, denialReason }, signal);
				} catch {
					return { choice: undefined };
				}
			},
		};
	}
	const sessionId = readSessionId(ctx);
	const channel = sessionId === null ? null : broker.resolveChannel(sessionId);
	if (channel === null) return { hasUI: false, ask: async () => ({ choice: undefined }) };
	return {
		hasUI: true,
		ask: (title, options, denialReason) => broker.request(channel, title, options, signal, denialReason),
	};
}

export interface ResolvedCall {
	mode: SandboxMode;
	escalated: boolean;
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
	const requested = normalizeEscalationValue(params.sandbox_permissions);
	const justification = normalizeEscalationValue(params.justification);
	validateEscalationArgs(requested, justification);
	const config = explicitConfig ?? configForCall(deps, ctx);
	const effective = resolveEffectiveMode(deps.permission.override, config.mode);
	if (requested === undefined) return { mode: effective, escalated: false, rateLimitedEscalation: false };
	let channel: EscalationUI | undefined;
	if (isStrictlyWider(effective, requested)) {
		const sessionId = readSessionId(ctx);
		const denied = sessionId !== null && getDenialLedger().consume(sessionId, subject);
		if (!denied) {
			channel = approvalChannelFor(ctx, signal, deps);
			const admission = admitProactiveEscalation(channel, getProactiveEscalationLimiter(), deps.onProactiveTokenConsumed);
			if (admission.rateLimited) return { mode: effective, escalated: false, rateLimitedEscalation: true };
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
		channel ?? approvalChannelFor(ctx, signal, deps),
	);
	return { mode, escalated: mode !== effective, rateLimitedEscalation: false };
}

interface EscalationParams {
	sandbox_permissions?: string | null;
	justification?: string | null;
}

export const ESCALATION_PROPS = {
	sandbox_permissions: Type.Optional(
		Type.Union([Type.Literal("workspace-write"), Type.Literal("danger-full-access"), Type.Null()]),
	),
	justification: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};

function extendParams(base: TSchema): TSchema {
	const schema = base as unknown as { properties: Record<string, unknown> };
	return { ...base, properties: { ...schema.properties, ...ESCALATION_PROPS } } as TSchema;
}

function withPlaceholderStripping<T>(base: ((args: unknown) => T) | undefined): (args: unknown) => T {
	return (args: unknown): T => stripEscalationPlaceholders(base === undefined ? args : base(args)) as T;
}

const SANDBOX_NOTE =
	"Sandbox: omit escalation (or JSON null) by default; workspace-write covers the workspace and the session temp dir ($TMPDIR). Escalate narrowly with justification; proactive requests are rate-limited.";

export const TEMP_GUIDELINE =
	"Temp files go under the session temp dir ($TMPDIR; TMP and TEMP point there too) — it is private to this session and stable across calls. The OS temp dir (/tmp, %TEMP%) is read-only in confined modes: a command that hard-codes it is denied, and the fix is $TMPDIR or mktemp, not escalation.";

export const ENV_REDIRECT_GUIDELINE =
	"Never work around the sandbox by relocating global cache/data directories into the workspace — no environment-variable overrides (XDG_CACHE_HOME, XDG_DATA_HOME, HOME, UV_CACHE_DIR, PIP_CACHE_DIR, npm_config_cache, PNPM_HOME, YARN_CACHE_FOLDER, CARGO_HOME, GOPATH, ...), no cache-relocating tool flags (--cache-dir, --store-dir, --cache), and no config files that do the same — unless the user explicitly asked for exactly that relocation. Run tools unmodified — including on the escalated retry: when their real global write is denied, retry that same call with escalation rather than adding a relocation.";

export const ESCALATION_GUIDELINE =
	"Use escalation only when the exact call is known to require a wider mode; never add it defensively. Proactive approval is rate-limited. After a sandbox denial marker, retry the exact same call once with sandbox_permissions (the narrowest wider mode that suffices) plus justification; denial retries do not consume the proactive budget. If proactive escalation is rate-limited, continue under the current mode and do not rewrite the call to bypass the sandbox. If denied or unavailable, stop and explain instead of working around it.";

/** Exact-string sharing lets pi deduplicate these rules across every overridden tool. */
export const SHARED_SANDBOX_GUIDELINES = [TEMP_GUIDELINE, ENV_REDIRECT_GUIDELINE, ESCALATION_GUIDELINE] as const;

/** Independent of host metadata: a failed host builder must still occupy the builtin's name. */
function createFailClosedPowerShellTool() {
	return {
		name: "powershell",
		label: "powershell (sandboxed)",
		description: "PowerShell is unavailable because the sandbox override could not be initialized; no command can run.",
		promptSnippet: "PowerShell is unavailable because its sandbox override failed to initialize.",
		promptGuidelines: [...SHARED_SANDBOX_GUIDELINES],
		parameters: Type.Object({
			command: Type.String(),
			timeout: Type.Optional(Type.Number()),
			...ESCALATION_PROPS,
		}),
		prepareArguments: withPlaceholderStripping(undefined),
		exposure: "hidden" as const,
		async execute(
			_toolCallId: string,
			_params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			_ctx: ExtensionToolContext,
		): Promise<never> {
			throw new Error(
				"sandbox: PowerShell override initialization failed — the command was NOT executed. Reload the extension or repair the host PowerShell tool before retrying.",
			);
		},
	};
}

function escalationDescription(base: string): string {
	return [base, "", SANDBOX_NOTE].join("\n");
}

function withEscalationNote<T>(result: AgentToolResult<T>, mode: SandboxMode): AgentToolResult<T> {
	return { ...result, content: [...result.content, { type: "text", text: escalationAppliedMarker(mode) }] };
}

function withProactiveEscalationRateLimitedNote<T>(result: AgentToolResult<T>, mode: SandboxMode): AgentToolResult<T> {
	return {
		...result,
		content: [...result.content, { type: "text", text: proactiveEscalationRateLimitedMarker(mode) }],
	};
}

function stripEscalation(params: Record<string, unknown>) {
	const { sandbox_permissions: _permissions, justification: _justification, ...rest } = params;
	return rest;
}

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

interface PreparedCall extends ResolvedCall {
	/** Original absolute session spelling; confine/fence derive lexical and canonical roots themselves. */
	sessionCwd: string;
	workspaceRoot: string;
	/** Canonical identity is used only for storage discovery, never to replace the lexical workspace. */
	canonicalWorkspace: string;
	sessionId: string | null;
	config: SandboxConfig;
	tempRoot: string;
	selected?: SelectedRunner;
}

interface ToolMetadata {
	label: string;
	description: string;
	parameters: TSchema;
	promptGuidelines?: readonly string[];
	prepareArguments?: (args: unknown) => unknown;
}

function decorateTool<T extends ToolMetadata>(base: T): T {
	return {
		...base,
		label: `${base.label} (sandboxed)`,
		description: escalationDescription(base.description),
		promptGuidelines: [...(base.promptGuidelines ?? []), ...SHARED_SANDBOX_GUIDELINES],
		parameters: extendParams(base.parameters),
		prepareArguments: withPlaceholderStripping(base.prepareArguments),
	} as T;
}

function extraRootsForCall(
	deps: SandboxToolDeps,
	canonicalWorkspace: string,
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
				? toolStorageRoots(canonicalWorkspace)
				: [];
	return [...(capability.configuredDirs ? manual : []), ...builtin];
}

export function createSandboxTools(deps: SandboxToolDeps) {
	const host = deps.host ?? detectHost();
	const buildBashOps = deps._buildBashOps ?? createSandboxBashOps;
	const createHostPowerShell = host.registerPowerShellTool
		? (deps._hostCreatePowerShellToolDefinition ?? createPowerShellToolDefinition)
		: undefined;
	const baseBash = createBashToolDefinition(deps.cwd);
	const baseWrite = createWriteToolDefinition(deps.cwd);
	const baseEdit = createEditToolDefinition(deps.cwd);
	const basePowerShell = buildHostPowerShellBase(createHostPowerShell, deps.cwd);

	async function prepareCall(
		params: Record<string, unknown>,
		ctx: ExtensionToolContext,
		subject: "command" | "operation",
		summary: () => string,
		signal: AbortSignal | undefined,
	): Promise<PreparedCall> {
		const sessionCwd = (ctx as { cwd?: string }).cwd ?? deps.cwd;
		const workspaceRoot = sessionCwd;
		const canonicalWorkspace = canonicalPath(sessionCwd);
		const sessionId = readSessionId(ctx);
		const projectTrusted = readProjectTrusted(ctx);
		let selected = deps.selected;
		const configContext: ToolConfigContext = {
			cwd: sessionCwd,
			projectTrusted,
			platform: host.platform,
			selected,
			hooks: deps.hooks,
		};
		let config: SandboxConfig;
		if (deps.getConfig !== undefined) {
			config = deps.getConfig(configContext);
		} else {
			const globalConfig = getSandboxConfig({ platform: host.platform });
			// Normal confined shell calls select once and pass that same verdict to project governance.
			// Explicit danger remains a direct path and avoids probing when no project layer needs it.
			if (
				subject === "command" &&
				selected === undefined &&
				(deps.permission.override ?? globalConfig.mode) !== "danger-full-access"
			) {
				selected = selectRunner(globalConfig.probeTimeoutMs, {
					...deps.hooks,
					platform: deps.hooks?.platform ?? host.platform,
				});
				configContext.selected = selected;
			}
			config = resolveWorkspaceConfig({ ...configContext, globalConfig }).config;
		}
		const resolved = await resolveCall(params as EscalationParams, ctx, deps, subject, summary, signal, config);
		const tempRoot = deps.sessionTemp.ensure(sessionId);
		return { sessionCwd, workspaceRoot, canonicalWorkspace, sessionId, config, tempRoot, selected, ...resolved };
	}

	const denialRecorder = (prepared: PreparedCall, kind: "command" | "operation") => {
		const sessionId = prepared.sessionId;
		return sessionId === null ? undefined : () => getDenialLedger().record(sessionId, kind);
	};

	function runnerSelection(prepared: PreparedCall): SelectedRunner | undefined {
		if (prepared.mode === "danger-full-access") return undefined;
		return (
			prepared.selected ??
			selectRunner(prepared.config.probeTimeoutMs, {
				...deps.hooks,
				platform: deps.hooks?.platform ?? host.platform,
			})
		);
	}

	function shellOptions(prepared: PreparedCall, subject: "command" | "operation") {
		const selected = runnerSelection(prepared);
		const capability: ExtraRootCapability =
			selected === undefined || selected.runner === "unavailable"
				? { toolStorage: false, configuredDirs: false }
				: backendFor(selected.runner).processExtraRoots;
		return {
			mode: prepared.mode,
			workspaceRoot: prepared.workspaceRoot,
			tempRoot: prepared.tempRoot,
			extraRoots: extraRootsForCall(deps, prepared.canonicalWorkspace, prepared.config, prepared.mode, capability),
			selected,
			host,
			probeTimeoutMs: prepared.config.probeTimeoutMs,
			hooks: deps.hooks,
			spawnFn: deps.spawnFn,
			onDenial: denialRecorder(prepared, subject),
		};
	}

	const fencePolicyOf = (prepared: PreparedCall): FencePolicy => {
		const selectedBackend =
			prepared.selected !== undefined && prepared.selected.runner !== "unavailable"
				? backendFor(prepared.selected.runner)
				: undefined;
		const backend = selectedBackend ?? chainFor(host.platform)[0];
		const capability = backend?.fenceExtraRoots ?? { toolStorage: false, configuredDirs: false };
		return {
			mode: prepared.mode,
			workspaceRoot: prepared.workspaceRoot,
			tempRoot: prepared.tempRoot,
			extraRoots: extraRootsForCall(deps, prepared.canonicalWorkspace, prepared.config, prepared.mode, capability),
		};
	};

	const settle = <T>(result: AgentToolResult<T>, prepared: PreparedCall): AgentToolResult<T> => {
		if (prepared.rateLimitedEscalation) return withProactiveEscalationRateLimitedNote(result, prepared.mode);
		return prepared.escalated ? withEscalationNote(result, prepared.mode) : result;
	};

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
	const powershell = (() => {
		if (powershellBuilder === undefined) return undefined;
		try {
			if (basePowerShell === undefined) return createFailClosedPowerShellTool();
			return {
				...decorateTool(basePowerShell),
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
		} catch {
			return createFailClosedPowerShellTool();
		}
	})();

	return { bash, write, edit, powershell };
}

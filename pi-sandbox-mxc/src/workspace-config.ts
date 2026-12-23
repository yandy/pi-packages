import { chainFor, selectRunner, type BackendHooks, type SelectedRunner } from "./backends";
import { getWorkspaceSandboxConfig, hasProjectSandboxConfig, type SandboxConfig } from "./config";

export type ProjectConfigState = "absent" | "untrusted" | "enabled" | "unsupported";

export interface WorkspaceConfigResolution {
	config: SandboxConfig;
	projectState: ProjectConfigState;
	runnerKind: string;
	/** Global-first admission verdict, or the final effective-timeout verdict for shell/status use. */
	selected?: SelectedRunner;
}

/** Missing, false, stale, or throwing host trust contexts all fail closed. */
export function readProjectTrusted(ctx: { isProjectTrusted?: () => boolean }): boolean {
	try {
		return ctx.isProjectTrusted?.() === true;
	} catch {
		return false;
	}
}

/**
 * Select with global values before accepting project settings. A project layer is enabled only after
 * the host's MXC backend has been selected successfully and declares protected-root support. Once accepted,
 * a different effective timeout causes one final host selection for shell/status use.
 */
export function resolveWorkspaceConfig(input: {
	cwd: string;
	projectTrusted: boolean;
	platform: NodeJS.Platform;
	globalConfig: SandboxConfig;
	selected?: SelectedRunner;
	hooks?: BackendHooks;
}): WorkspaceConfigResolution {
	const { globalConfig } = input;
	if (!input.projectTrusted) {
		return {
			config: globalConfig,
			projectState: "untrusted",
			runnerKind: input.selected?.runner ?? "none",
			selected: input.selected,
		};
	}
	if (!hasProjectSandboxConfig({ cwd: input.cwd, projectTrusted: true })) {
		return {
			config: globalConfig,
			projectState: "absent",
			runnerKind: input.selected?.runner ?? "none",
			selected: input.selected,
		};
	}

	const selected =
		input.selected ?? selectRunner(globalConfig.probeTimeoutMs, { ...input.hooks, platform: input.platform });
	const selectedBackend =
		selected.runner === "unavailable"
			? undefined
			: chainFor(input.platform).find((backend) => backend.kind === selected.runner);
	const supported = selectedBackend?.supportsProjectConfig === true;
	const config = getWorkspaceSandboxConfig({
		cwd: input.cwd,
		projectTrusted: true,
		projectLayerAllowed: supported,
		runnerKind: selected.runner,
	});
	const finalSelected =
		supported && config.probeTimeoutMs !== globalConfig.probeTimeoutMs
			? selectRunner(config.probeTimeoutMs, { ...input.hooks, platform: input.platform })
			: selected;
	return {
		config,
		projectState: supported ? "enabled" : "unsupported",
		runnerKind: selected.runner,
		selected: finalSelected,
	};
}

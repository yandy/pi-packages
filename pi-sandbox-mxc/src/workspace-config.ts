import { chainFor, selectRunner, type BackendHooks, type SelectedRunner } from "./backends";
import { getWorkspaceSandboxConfig, hasProjectSandboxConfig, type SandboxConfig } from "./config";

export type ProjectConfigState = "absent" | "untrusted" | "enabled" | "unsupported";

export interface WorkspaceConfigResolution {
	config: SandboxConfig;
	projectState: ProjectConfigState;
	runnerKind: string;
	/** The single global-first verdict reused by this call's shell policy. */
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
 * the host's MXC backend has been selected successfully and declares protected-root support.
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
		platform: input.platform,
	});
	return { config, projectState: supported ? "enabled" : "unsupported", runnerKind: selected.runner, selected };
}

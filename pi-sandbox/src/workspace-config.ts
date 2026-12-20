import { resolveGovernance, selectRunner, type BackendHooks, type SelectedRunner } from "./backends";
import { getWorkspaceSandboxConfig, hasProjectSandboxConfig, type SandboxConfig } from "./config";

export type ProjectConfigState = "absent" | "untrusted" | "enabled" | "unsupported";

export interface WorkspaceConfigResolution {
	config: SandboxConfig;
	projectState: ProjectConfigState;
	runnerKind: string;
}

/** Trust is a host capability: missing or stale ctx values fail closed. */
export function readProjectTrusted(ctx: { isProjectTrusted?: () => boolean }): boolean {
	try {
		return ctx.isProjectTrusted?.() === true;
	} catch {
		return false;
	}
}

/**
 * Resolve a session's config without letting the project layer choose the runner that judges it.
 * Runner selection therefore uses the already-loaded global config; project values apply only
 * after the selected process backend proves it can protect the project config directory.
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
		return { config: globalConfig, projectState: "untrusted", runnerKind: input.selected?.runner ?? "none" };
	}
	if (!hasProjectSandboxConfig({ cwd: input.cwd, projectTrusted: true })) {
		return { config: globalConfig, projectState: "absent", runnerKind: input.selected?.runner ?? "none" };
	}

	const customRunner = (globalConfig.runnerCommand?.length ?? 0) > 0;
	const selected =
		input.selected ??
		(customRunner ? undefined : selectRunner(globalConfig.probeTimeoutMs, { ...input.hooks, platform: input.platform }));
	const governance = resolveGovernance(
		input.platform,
		globalConfig.runnerCommand,
		selected ?? { runner: "unavailable" },
	);
	// resolveGovernance intentionally uses the platform's first backend for unavailable argv
	// assembly; project config still has no verified enforcement and must remain disabled.
	const supported = selected?.runner !== "unavailable" && governance.process.supportsProjectConfig;
	const runnerKind = customRunner ? "custom" : (selected?.runner ?? "unavailable");
	const config = getWorkspaceSandboxConfig({
		cwd: input.cwd,
		projectTrusted: true,
		projectLayerAllowed: supported,
		runnerKind,
		platform: input.platform,
	});
	return { config, projectState: supported ? "enabled" : "unsupported", runnerKind };
}

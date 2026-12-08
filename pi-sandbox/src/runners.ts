/**
 * 过渡转发层：后端定义已迁到 `src/backends/`。调用方与测试改为直接导入后迁移完成后的位置后，本文件删除。
 */
export * from "./backends";
import { BACKENDS, type ExtraRootCapability, type RunnerKind } from "./backends";

export type RunnerHooks = import("./backends").BackendHooks;

/** 进程侧 / 围栏侧的额外根能力表；来源是各后端定义。 */
export const PROCESS_EXTRA_ROOTS: Record<RunnerKind, ExtraRootCapability> = Object.fromEntries(
	BACKENDS.map((backend) => [backend.kind, backend.processExtraRoots]),
) as Record<RunnerKind, ExtraRootCapability>;

export const FENCE_EXTRA_ROOTS: Record<RunnerKind, ExtraRootCapability> = Object.fromEntries(
	BACKENDS.map((backend) => [backend.kind, backend.fenceExtraRoots]),
) as Record<RunnerKind, ExtraRootCapability>;
export { bwrapProfileArgs, defaultProbeBwrap } from "./backends/bwrap";
export { landlockProfileArgs } from "./backends/landlock";
export { seatbeltProfileArgs } from "./backends/seatbelt";
export { windowsAclAvailability, windowsAclRunnerArgv, nodeExecutableOnPath } from "./backends/windows-acl";

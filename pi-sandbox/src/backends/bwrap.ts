import { spawnSync } from "node:child_process";
import { ALL_EXTRA_ROOTS, type PlatformBackend, type RunnerPolicy } from "./types";

/**
 * bwrap mount profile（deepseek profiles.ts 语义）：宿主 / 全盘 ro-bind（一切可读，宿主 temp 只读），
 * workspace-write 追加会话 temp 根与工作区的 rw bind——两者都按真实路径挂载，不做路径映射：
 * 沙箱内的路径与宿主侧工具（read、pi 本体）看到的是同一个文件（spec 2026-12-02 §2）。
 */
export function bwrapProfileArgs(policy: RunnerPolicy): string[] {
	const args = ["--ro-bind", "/", "/", "--dev", "/dev"];
	for (const path of policy.gpuDevices ?? []) args.push("--dev-bind-try", path, path);
	args.push("--unshare-pid", "--proc", "/proc", "--die-with-parent");
	if (policy.mode === "workspace-write") {
		args.push("--bind", policy.tempRoot, policy.tempRoot);
		args.push("--bind", policy.workspaceRoot, policy.workspaceRoot);
		for (const root of policy.extraRoots ?? []) args.push("--bind", root, root);
	}
	return args;
}

export function defaultProbeBwrap(timeoutMs: number): boolean {
	const probe = spawnSync(
		"bwrap",
		// read-only profile 不读取 tempRoot：探测只需要一个占位值。
		[
			...bwrapProfileArgs({ mode: "read-only", workspaceRoot: "/", tempRoot: "/", gpuDevices: ["/dev/null"] }),
			"--",
			"true",
		],
		{
			timeout: timeoutMs,
			stdio: "ignore",
		},
	);
	return probe.status === 0;
}

export const bwrapBackend: PlatformBackend = {
	kind: "bwrap",
	platforms: ["linux"],
	enforcement: "full",
	processExtraRoots: ALL_EXTRA_ROOTS,
	fenceExtraRoots: ALL_EXTRA_ROOTS,
	denialSignatures: ["read-only file system"],
	failureRules: [{ fatalSignatures: ["bwrap: "] }],
	discoversGpuDevices: true,
	prepare: () => ({ ok: true, argvPrefix: (policy) => ["bwrap", ...bwrapProfileArgs(policy)] }),
	probe: (hooks, timeoutMs) => ((hooks.probeBwrap ?? defaultProbeBwrap)(timeoutMs) ? "full" : "unusable"),
};

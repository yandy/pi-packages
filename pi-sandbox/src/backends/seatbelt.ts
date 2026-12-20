import { canonicalPath, writableRoots } from "../policy";
import { ALL_EXTRA_ROOTS, type PlatformBackend, type RunnerPolicy } from "./types";

/** 把一个路径引用为 SBPL 字符串字面量（转义 \ 与 "）。 */
function sbplString(path: string): string {
	return `"${path.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`)}"`;
}

/**
 * Seatbelt SBPL：默认允许、拒绝一切文件写，放行 /dev/null 与 writableRoots
 * （与 fs 围栏共用 writableRoots 推导——工作区 + 会话 temp 根 + extraRoots，防止语义漂移）。
 */
export function seatbeltProfileArgs(policy: RunnerPolicy): string[] {
	const forms = [
		"(version 1)",
		"(allow default)",
		"(deny file-write*)",
		`(allow file-write* (literal ${sbplString("/dev/null")}))`,
	];
	const roots = writableRoots(policy.mode, policy.workspaceRoot, policy.tempRoot, policy.extraRoots);
	if (roots.length > 0) {
		forms.push(`(allow file-write* ${roots.map((root) => `(subpath ${sbplString(root)})`).join(" ")})`);
	}
	if (policy.mode === "workspace-write" && policy.protectedProjectRoot) {
		// Last matching rule wins: these denies must follow every write allow.
		const protectedRoots = [...new Set([policy.protectedProjectRoot, canonicalPath(policy.protectedProjectRoot)])];
		for (const root of protectedRoots) {
			forms.push(`(deny file-write* (subpath ${sbplString(root)}))`);
		}
	}
	return ["-p", forms.join(" ")];
}

export const seatbeltBackend: PlatformBackend = {
	kind: "seatbelt",
	platforms: ["darwin"],
	enforcement: "full",
	supportsProjectConfig: true,
	processExtraRoots: ALL_EXTRA_ROOTS,
	fenceExtraRoots: ALL_EXTRA_ROOTS,
	denialSignatures: ["operation not permitted"],
	failureRules: [{ fatalSignatures: ["sandbox-exec: "] }],
	discoversGpuDevices: false,
	// 单候选链：不做功能探测，执行期拒绝即 fail-closed。
	prepare: (hooks) => ({
		ok: true,
		argvPrefix: (policy) => [hooks.seatbeltExec ?? "sandbox-exec", ...seatbeltProfileArgs(policy)],
	}),
};

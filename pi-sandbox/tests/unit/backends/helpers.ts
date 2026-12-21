import type { BackendHooks, RunnerPolicy, SandboxBackend } from "../../../src/backends";

/** 后端 `prepare` 成功时的 argv 前缀；解析失败直接让用例失败并带上原因。 */
export function prefixOf(backend: SandboxBackend, policy: RunnerPolicy, hooks: BackendHooks = {}): string[] {
	const prepared = backend.prepare(hooks);
	if (!prepared.ok) throw new Error(`prepare failed: ${prepared.detail}`);
	return prepared.argvPrefix(policy);
}

/** 会话 temp 根（spec 2026-12-02 §2）：唯一 temp 可写根，各 runner 都按真实路径授予。 */
export const TEMP = "/tmp/pi-sandbox-1000/sess-1";
export const WS = "/home/u/project";

export const readOnly: RunnerPolicy = { mode: "read-only", workspaceRoot: WS, tempRoot: TEMP, probeTimeoutMs: 5000 };
export const workspaceWrite: RunnerPolicy = { mode: "workspace-write", workspaceRoot: WS, tempRoot: TEMP, probeTimeoutMs: 5000 };

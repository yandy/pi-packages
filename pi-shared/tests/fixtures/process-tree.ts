/**
 * `process-tree` 测试共用的临时资源：本次测试的临时目录与派生过的后代 pid。
 *
 * 每个测试文件自己注册 `afterEach(cleanupTracked)`，用例用 `trackPid` 登记后代 pid；
 * 这样失败路径也不会把 `sleep` / `node` 留在 CI 里。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 临时目录，测试结束后删除。 */
const tempRoots: string[] = [];

/** 本次测试派生过的后代 pid，兜底强杀，避免失败路径把 `sleep` 留在 CI 里。 */
const spawnedPids: number[] = [];

/** 新建一个本次测试专属的临时目录，`cleanupTracked` 结束时递归删除。 */
export function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-process-tree-"));
	tempRoots.push(dir);
	return dir;
}

/** 进程是否还存在；`EPERM` 说明进程存在但无权限，同样算存活。 */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 等条件成立（10ms 轮询，默认 2s 封顶）。 */
export async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) return false;
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
	}
	return true;
}

/** 登记一个派生出的后代 pid，供 `cleanupTracked` 兜底强杀。 */
export function trackPid(pid: number): void {
	spawnedPids.push(pid);
}

/** 强杀仍存活的已登记后代，然后删除本次测试的临时目录；放在 `afterEach` 里。 */
export function cleanupTracked(): void {
	for (const pid of spawnedPids.splice(0)) {
		if (!isAlive(pid)) continue;
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// 已经退出。
		}
	}
	for (const dir of tempRoots.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** 直接子进程退出后，后代 pid 才写得进文件。 */
export function readPidFile(path: string): number {
	const text = readFileSync(path, "utf8").trim();
	return Number(text);
}

/** 文件存在且非空时返回字节数，否则 0。 */
export function readFileSize(path: string): number {
	try {
		return readFileSync(path, "utf8").length;
	} catch {
		return 0;
	}
}

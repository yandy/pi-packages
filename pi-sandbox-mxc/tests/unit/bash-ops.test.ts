import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createSandboxBashOps } from "../../src/bash-ops";
import { hostFor } from "../../src/host";

const cwd = mkdtempSync(join(tmpdir(), "sandbox-mxc-bash-ops-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function closingChild() {
	const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	queueMicrotask(() => child.emit("close", 0));
	return child as unknown as ChildProcess;
}

describe("createSandboxBashOps", () => {
	it("translates the command to raw bash argv in danger-full-access", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const ops = createSandboxBashOps({
			mode: "danger-full-access",
			workspaceRoot: cwd,
			tempRoot: join(cwd, "temp"),
			host: hostFor("linux"),
			spawnFn,
		});
		await ops.exec("printf '%s' 'a b'", cwd, { onData: () => {} });
		expect(spawnFn).toHaveBeenCalledExactlyOnceWith(
			"bash",
			["-c", "printf '%s' 'a b'"],
			expect.objectContaining({ cwd }),
		);
	});

	it("refuses confined Windows bash before selection or spawn, but permits explicit danger", async () => {
		const spawnFn = vi.fn(() => closingChild());
		const probe = vi.fn(() => ({ usable: true }));
		const common = {
			workspaceRoot: cwd,
			tempRoot: join(cwd, "temp"),
			host: hostFor("win32"),
			spawnFn,
			hooks: { platform: "win32", probe },
		} as const;
		const confined = createSandboxBashOps({ ...common, mode: "workspace-write" });
		await expect(confined.exec("echo no", cwd, { onData: () => {} })).rejects.toThrow(
			/bash is not supported on Windows/u,
		);
		expect(spawnFn).not.toHaveBeenCalled();
		expect(probe).not.toHaveBeenCalled();

		const danger = createSandboxBashOps({ ...common, mode: "danger-full-access" });
		await danger.exec("echo yes", cwd, { onData: () => {} });
		expect(spawnFn).toHaveBeenCalledOnce();
		expect(probe).not.toHaveBeenCalled();
	});
});

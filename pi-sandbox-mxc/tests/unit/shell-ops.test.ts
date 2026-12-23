import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { BackendHooks } from "../../src/backends";
import { SandboxUnavailableError } from "../../src/confine";
import { escalationHintMarker, sandboxDenialMarker } from "../../src/escalation";
import { hostFor, type Host } from "../../src/host";
import { createSandboxShellOps, type ShellOpsOptions } from "../../src/shell-ops";

type FakeChild = EventEmitter & {
	stdout: PassThrough;
	stderr: PassThrough;
	kill: ReturnType<typeof vi.fn>;
};

function fakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.kill = vi.fn((signal?: string) => {
		queueMicrotask(() => child.emit("close", null, signal ?? "SIGTERM"));
		return true;
	});
	return child;
}

async function settle(child: FakeChild, code: number | null): Promise<void> {
	await vi.waitFor(() => {
		expect(child.listenerCount("close")).toBeGreaterThan(0);
	});
	child.emit("close", code, code === null ? "SIGKILL" : undefined);
}

const cwd = mkdtempSync(join(tmpdir(), "sandbox-mxc-shell-ops-"));
const workspaceRoot = join(cwd, "workspace");
const tempRoot = join(cwd, "session-temp");
const selected = { runner: "bubblewrap", enforcement: "partial" } as const;
const hooks: BackendHooks = {
	platform: "linux",
	nodeExecutable: "/usr/bin/node",
	runnerPath: "/pkg/mxc-runner.js",
	probePath: "/pkg/mxc-probe.js",
	existsSync: () => true,
};

afterAll(() => {
	rmSync(cwd, { recursive: true, force: true });
});
afterEach(() => {
	vi.unstubAllEnvs();
});

function options(overrides: Partial<ShellOpsOptions> = {}): ShellOpsOptions {
	return {
		mode: "workspace-write",
		workspaceRoot,
		tempRoot,
		host: hostFor("linux"),
		selected,
		hooks,
		shell: (command) => ["bash", "-c", command],
		...overrides,
	};
}

function confinedChild(mode: ShellOpsOptions["mode"] = "workspace-write") {
	const child = fakeChild();
	const spawnFn = vi.fn(() => child as unknown as ChildProcess);
	const onDenial = vi.fn();
	const ops = createSandboxShellOps(options({ mode, spawnFn, onDenial }));
	return { child, spawnFn, onDenial, ops };
}

describe("createSandboxShellOps", () => {
	it("danger-full-access bypasses selection and probing and spawns raw argv", async () => {
		const child = fakeChild();
		const spawnFn = vi.fn(() => child as unknown as ChildProcess);
		const probe = vi.fn(() => ({ usable: true }));
		const existsSync = vi.fn(() => true);
		const ops = createSandboxShellOps(
			options({
				mode: "danger-full-access",
				selected: undefined,
				spawnFn,
				hooks: { ...hooks, probe, existsSync },
			}),
		);
		const promise = ops.exec("echo raw", cwd, { onData: () => {} });
		await settle(child, 0);
		await expect(promise).resolves.toEqual({ exitCode: 0 });
		expect(spawnFn).toHaveBeenCalledExactlyOnceWith("bash", ["-c", "echo raw"], expect.objectContaining({ cwd }));
		expect(probe).not.toHaveBeenCalled();
		expect(existsSync).not.toHaveBeenCalled();
	});

	it("unavailable selection rejects before spawn", async () => {
		const spawnFn = vi.fn(() => fakeChild() as unknown as ChildProcess);
		const ops = createSandboxShellOps(options({ mode: "read-only", selected: { runner: "unavailable" }, spawnFn }));
		await expect(ops.exec("true", cwd, { onData: () => {} })).rejects.toThrowError(SandboxUnavailableError);
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("streams stdout/stderr and preserves a nonzero workload exit code", async () => {
		const { child, ops } = confinedChild();
		const chunks: Buffer[] = [];
		const promise = ops.exec("work", cwd, { onData: (chunk) => chunks.push(chunk) });
		child.stdout.write("out");
		child.stderr.write("err");
		await settle(child, 42);
		await expect(promise).resolves.toEqual({ exitCode: 42 });
		expect(chunks.map((chunk) => chunk.toString()).join("")).toBe("outerr");
	});

	it("sets the same session temp environment in every mode, after caller env", async () => {
		vi.stubEnv("TMPDIR", "/host/tmpdir");
		for (const mode of ["read-only", "workspace-write", "danger-full-access"] as const) {
			const { child, ops, spawnFn } = confinedChild(mode);
			const promise = ops.exec("true", cwd, {
				onData: () => {},
				env: { TMP: "/caller/tmp", TEMP: "/caller/temp", KEEP: "yes" },
			});
			await settle(child, 0);
			await promise;
			const spawnOptions = spawnFn.mock.calls[0]?.[2];
			expect(spawnOptions?.env, mode).toMatchObject({
				TMPDIR: tempRoot,
				TMP: tempRoot,
				TEMP: tempRoot,
				KEEP: "yes",
			});
		}
	});

	it("labels a denial without changing the workload exit code", async () => {
		const { child, ops, onDenial } = confinedChild();
		const chunks: Buffer[] = [];
		const promise = ops.exec("touch /etc/x", cwd, { onData: (chunk) => chunks.push(chunk) });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		child.stderr.emit("data", "touch: Permission denied");
		await settle(child, 1);
		await expect(promise).resolves.toEqual({ exitCode: 1 });
		expect(onDenial).toHaveBeenCalledOnce();
		const output = chunks.map((chunk) => chunk.toString()).join("");
		expect(output).toContain(sandboxDenialMarker("workspace-write"));
		expect(output).toContain(escalationHintMarker("command", tempRoot));
	});

	it("does not classify warning-only stderr as denial and still streams it verbatim", async () => {
		const { child, ops, onDenial } = confinedChild();
		const chunks: Buffer[] = [];
		const promise = ops.exec("warning only", cwd, { onData: (chunk) => chunks.push(chunk) });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		child.stderr.write("[sandbox-mxc-warning] permission denied");
		await settle(child, 1);
		await expect(promise).resolves.toEqual({ exitCode: 1 });
		expect(onDenial).not.toHaveBeenCalled();
		const output = chunks.map((chunk) => chunk.toString()).join("");
		expect(output).toContain("[sandbox-mxc-warning] permission denied");
		expect(output).not.toContain(sandboxDenialMarker("workspace-write"));
		expect(output).not.toContain(escalationHintMarker("command", tempRoot));
	});

	it("still classifies real stderr denial when MXC warning lines are present", async () => {
		const { child, ops, onDenial } = confinedChild();
		const chunks: Buffer[] = [];
		const promise = ops.exec("real denial", cwd, { onData: (chunk) => chunks.push(chunk) });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		child.stderr.write("[sandbox-mxc-warning] permission denied\n");
		child.stderr.write("touch: Permission denied\n");
		await settle(child, 1);
		await expect(promise).resolves.toEqual({ exitCode: 1 });
		expect(onDenial).toHaveBeenCalledOnce();
		const output = chunks.map((chunk) => chunk.toString()).join("");
		expect(output).toContain(sandboxDenialMarker("workspace-write"));
	});

	it("does not classify an MXC warning line as a runner startup failure", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("warning startup signature", cwd, { onData: () => {} });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		child.stderr.write("[sandbox-mxc-warning] sandbox-mxc-run: Permission denied during admission\n");
		await settle(child, 127);
		await expect(promise).resolves.toEqual({ exitCode: 127 });
		expect(onDenial).not.toHaveBeenCalled();
	});

	it("drops a truncated leading warning fragment before 127 runner-failure classification", async () => {
		const { child, ops, onDenial } = confinedChild();
		const chunks: Buffer[] = [];
		const promise = ops.exec("truncated warning signature", cwd, { onData: (chunk) => chunks.push(chunk) });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		const warningLine = "[sandbox-mxc-warning] sandbox-mxc-run: Permission denied during admission\n";
		const discardedBytes = 10;
		const padding = "z".repeat(8192 + discardedBytes - Buffer.byteLength(warningLine));
		const stderr = warningLine + padding;
		child.stderr.write(stderr);
		await settle(child, 127);
		await expect(promise).resolves.toEqual({ exitCode: 127 });
		expect(onDenial).not.toHaveBeenCalled();
		expect(chunks.map((chunk) => chunk.toString()).join("")).toBe(stderr);
	});

	it("still classifies a complete real denial after a truncated warning fragment", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("real denial after truncated warning", cwd, { onData: () => {} });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		const warningLine = "[sandbox-mxc-warning] sandbox-mxc-run: Permission denied during admission\n";
		const denialLine = "touch: Permission denied\n";
		const discardedBytes = 10;
		const padding = "z".repeat(
			8192 + discardedBytes - Buffer.byteLength(warningLine) - Buffer.byteLength(denialLine),
		);
		child.stderr.write(warningLine + denialLine + padding);
		await settle(child, 127);
		await expect(promise).resolves.toEqual({ exitCode: 127 });
		expect(onDenial).toHaveBeenCalledOnce();
	});

	it("preserves a complete real first line when discarded bytes end exactly at LF", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("lf-aligned truncation", cwd, { onData: () => {} });
		await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
		const discarded = `${"q".repeat(99)}\n`;
		const denialLine = "touch: Permission denied\n";
		const padding = "z".repeat(8192 - Buffer.byteLength(denialLine));
		child.stderr.write(discarded + denialLine + padding);
		await settle(child, 1);
		await expect(promise).resolves.toEqual({ exitCode: 1 });
		expect(onDenial).toHaveBeenCalledOnce();
	});

	it.each([
		{
			name: "runner failure",
			code: 127,
			signature: "sandbox-mxc-run: Access is denied during admission",
		},
		{
			name: "denial",
			code: 1,
			signature: "touch: Permission denied",
		},
	] as const)(
		"conservatively discards a genuine $name line when the retained 8KiB tail starts mid-line",
		async ({ name, code, signature }) => {
			const { child, ops, onDenial } = confinedChild();
			const chunks: Buffer[] = [];
			const promise = ops.exec(`mid-line ${name}`, cwd, { onData: (chunk) => chunks.push(chunk) });
			await vi.waitFor(() => expect(child.stderr.listenerCount("data")).toBeGreaterThan(0));
			// The first 4096 bytes are discarded. The tail begins 10 bytes before the
			// signature, still inside the same untruncated first line; the newline after
			// the signature makes the whole partial line eligible for conservative drop.
			const discardedBytes = 4096;
			const leadBytes = discardedBytes + 10;
			const paddingBytes = 8192 - 10 - Buffer.byteLength(signature) - 1;
			const stderr = `${"q".repeat(leadBytes)}${signature}\n${"z".repeat(paddingBytes)}`;
			expect(Buffer.byteLength(stderr)).toBe(discardedBytes + 8192);
			child.stderr.write(stderr);
			await settle(child, code);
			await expect(promise).resolves.toEqual({ exitCode: code });
			expect(onDenial).not.toHaveBeenCalled();
			expect(Buffer.concat(chunks).toString("utf8")).toBe(stderr);
		},
	);

	it("bounds classification to the final 8KiB of stderr", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("old failure", cwd, { onData: () => {} });
		child.stderr.write(`Permission denied\n${"x".repeat(8192)}`);
		await settle(child, 1);
		await expect(promise).resolves.toEqual({ exitCode: 1 });
		expect(onDenial).not.toHaveBeenCalled();
	});

	it("keeps the classification window byte-bounded for non-ASCII stderr", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("non-ascii failure", cwd, { onData: () => {} });
		const stderr = `Permission denied\n${"界".repeat(3000)}`;
		expect(Buffer.byteLength(stderr)).toBeGreaterThan(8192);
		expect(stderr.length).toBeLessThan(8192);
		child.stderr.write(stderr);
		await settle(child, 1);
		await expect(promise).resolves.toEqual({ exitCode: 1 });
		expect(onDenial).not.toHaveBeenCalled();
	});

	it("decodes multibyte runner diagnostics split across raw chunks", async () => {
		const { child, ops } = confinedChild();
		const promise = ops.exec("split diagnostic", cwd, { onData: () => {} });
		const bytes = Buffer.from("sandbox-mxc-run: 拒绝", "utf8");
		const split = bytes.indexOf(Buffer.from("拒")) + 1;
		child.stderr.write(bytes.subarray(0, split));
		child.stderr.write(bytes.subarray(split));
		await settle(child, 127);
		await expect(promise).rejects.toThrow("sandbox-mxc-run: 拒绝");
		await expect(promise).rejects.not.toThrow("\ufffd");
	});

	it("classifies 127 before denial and reports only unconfirmed startup", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("not admitted", cwd, { onData: () => {} });
		child.stderr.write("sandbox-mxc-run: Access is denied during admission");
		await settle(child, 127);
		await expect(promise).rejects.toThrowError(SandboxUnavailableError);
		await expect(promise).rejects.toThrow(/not reliably started/iu);
		expect(onDenial).not.toHaveBeenCalled();
	});

	it("classifies 125 before denial without claiming that nothing ran", async () => {
		const { child, ops, onDenial } = confinedChild();
		const promise = ops.exec("result lost", cwd, { onData: () => {} });
		child.stderr.write("sandbox-mxc-result-unknown: Permission denied while waiting");
		await settle(child, 125);
		let thrown: unknown;
		try {
			await promise;
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SandboxUnavailableError);
		const message = (thrown as Error).message;
		expect(message).toMatch(/terminal result.*unknown/iu);
		expect(message).toMatch(/may have run/iu);
		expect(message).not.toMatch(/NOT executed|nothing ran|not reliably started/iu);
		expect(onDenial).not.toHaveBeenCalled();
	});

	it("uses one outer timeout to kill through the host adapter and rejects timeout:N", async () => {
		const child = fakeChild();
		const base = hostFor("linux");
		const killTree = vi.fn(((target, signal) => base.killTree(target, signal)) satisfies Host["killTree"]);
		const host = { ...base, killTree };
		const spawnFn = vi.fn(() => child as unknown as ChildProcess);
		const ops = createSandboxShellOps(options({ mode: "danger-full-access", host, spawnFn }));
		await expect(ops.exec("sleep", cwd, { onData: () => {}, timeout: 0.01 })).rejects.toThrow("timeout:0.01");
		expect(killTree).toHaveBeenCalledExactlyOnceWith(child, "SIGKILL");
	});

	it("aborts through host killTree and an already-aborted call never spawns", async () => {
		const child = fakeChild();
		const base = hostFor("linux");
		const killTree = vi.fn(((target, signal) => base.killTree(target, signal)) satisfies Host["killTree"]);
		const spawnFn = vi.fn(() => child as unknown as ChildProcess);
		const ops = createSandboxShellOps(
			options({ mode: "danger-full-access", host: { ...base, killTree }, spawnFn }),
		);
		const controller = new AbortController();
		const promise = ops.exec("sleep", cwd, { onData: () => {}, signal: controller.signal });
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
		controller.abort();
		await expect(promise).rejects.toThrow("aborted");
		expect(killTree).toHaveBeenCalledExactlyOnceWith(child, "SIGTERM");

		const alreadyAborted = new AbortController();
		alreadyAborted.abort();
		await expect(
			ops.exec("true", cwd, { onData: () => {}, signal: alreadyAborted.signal }),
		).rejects.toThrow("aborted");
		expect(spawnFn).toHaveBeenCalledOnce();
	});

	it("rejects an aborted execution that closes with numeric code 0", async () => {
		const { child, ops, onDenial, spawnFn } = confinedChild();
		child.kill.mockImplementation(() => true);
		const controller = new AbortController();
		const promise = ops.exec("sleep", cwd, { onData: () => {}, signal: controller.signal });
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
		controller.abort();
		await settle(child, 0);
		await expect(promise).rejects.toThrowError("aborted");
		expect(onDenial).not.toHaveBeenCalled();
	});

	it.each([125, 127])("rejects an aborted helper that closes with numeric code %i", async (code) => {
		const { child, ops, onDenial, spawnFn } = confinedChild();
		child.kill.mockImplementation(() => true);
		const controller = new AbortController();
		const promise = ops.exec("sleep", cwd, { onData: () => {}, signal: controller.signal });
		await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
		controller.abort();
		child.stderr.write(
			code === 125
				? "sandbox-mxc-result-unknown: Permission denied while waiting"
				: "sandbox-mxc-run: Permission denied during admission",
		);
		await settle(child, code);
		await expect(promise).rejects.toThrowError("aborted");
		expect(onDenial).not.toHaveBeenCalled();
	});

	it("rejects a timed-out execution that closes with a numeric denial code", async () => {
		const { child, ops, onDenial } = confinedChild();
		child.kill.mockImplementation(() => true);
		const promise = ops.exec("sleep", cwd, { onData: () => {}, timeout: 0.01 });
		await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL"));
		child.stderr.write("Permission denied");
		await settle(child, 1);
		await expect(promise).rejects.toThrowError("timeout:0.01");
		expect(onDenial).not.toHaveBeenCalled();
	});

	it.each(["danger-full-access", "workspace-write"] as const)(
		"selects Windows termination by execution mode: %s",
		async (mode) => {
			const child = fakeChild();
			const base = hostFor("win32");
			const killTree = vi.fn(((_child: ChildProcess, _signal: NodeJS.Signals) => {}) satisfies Host["killTree"]);
			const killConfinedHelper = vi.fn(
				((_child: ChildProcess, _signal: NodeJS.Signals) => {}) satisfies Host["killConfinedHelper"],
			);
			const spawnFn = vi.fn(() => child as unknown as ChildProcess);
			const ops = createSandboxShellOps(
				options({ mode, host: { ...base, killTree, killConfinedHelper }, spawnFn }),
			);
			const controller = new AbortController();
			const promise = ops.exec("sleep", cwd, { onData: () => {}, signal: controller.signal });
			await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
			controller.abort();
			await settle(child, null);
			await expect(promise).rejects.toThrowError("aborted");
			expect(killTree).toHaveBeenCalledTimes(mode === "danger-full-access" ? 1 : 0);
			expect(killConfinedHelper).toHaveBeenCalledTimes(mode === "workspace-write" ? 1 : 0);
			expect(mode === "danger-full-access" ? killTree : killConfinedHelper).toHaveBeenCalledExactlyOnceWith(
				child,
				"SIGTERM",
			);
		},
	);

	it("preserves an external signal exit as null", async () => {
		const { child, ops } = confinedChild();
		const promise = ops.exec("sleep", cwd, { onData: () => {} });
		await settle(child, null);
		await expect(promise).resolves.toEqual({ exitCode: null });
	});
});

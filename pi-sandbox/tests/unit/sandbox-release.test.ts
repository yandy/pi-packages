import { describe, expect, it, vi } from "vitest";
import {
	createSandboxReleaseCommand,
	parseReleaseArgs,
	parseReleaseReports,
	RELEASE_ENTRY,
	type ReleaseReport,
	type ReleaseRun,
	summarizeRelease,
} from "../../src/backends/windows-acl/release-command";

const ok = (over: Partial<ReleaseReport> = {}): ReleaseReport => ({
	path: "C:\\ws",
	capabilityAcesRemoved: 2,
	denyAceRemoved: true,
	residualLow: 0,
	residualAces: 0,
	unopenable: 0,
	...over,
});

it("parses quoted paths and plain whitespace-separated ones", () => {
	expect(parseReleaseArgs('"C:\\My Dir\\ws"   D:\\x')).toEqual(["C:\\My Dir\\ws", "D:\\x"]);
	expect(parseReleaseArgs("  ")).toEqual([]);
});

it("parses one report per stdout line and drops junk", () => {
	expect(
		parseReleaseReports(
			`${JSON.stringify(ok())}\nnot json\n${JSON.stringify({ path: "C:\\b", error: "boom" })}\n`,
		),
	).toEqual([ok(), { path: "C:\\b", error: "boom" }]);
});

it("summarizes released, residual, refused and failed directories with the worst level", () => {
	const { text, level } = summarizeRelease(
		[
			ok(),
			ok({ path: "C:\\low", residualLow: 3 }),
			{ path: "C:\\plain", error: "not a sandbox authorization root" },
			{ path: "C:\\boom", error: "Win32 SetNamedSecurityInfoW failed (5): Access is denied." },
		],
		{ workspaceRoot: "c:\\ws", mode: "workspace-write" },
	);
	expect(level).toBe("error");
	expect(text.split("\n")).toEqual([
		"C:\\ws: released — 2 capability ACE(s) removed, delete-deny ACE removed.",
		"C:\\ws is the current workspace: the next confined command grants it again.",
		"C:\\low: released — 2 capability ACE(s) removed, delete-deny ACE removed. Residual: 3 Low-labeled, 0 with capability ACEs, 0 unopenable.",
		"C:\\plain: not released — not a sandbox authorization root.",
		"C:\\boom: failed — Win32 SetNamedSecurityInfoW failed (5): Access is denied.",
	]);
});

it.each([
	["clean", [ok()], "info"],
	["residual", [ok({ unopenable: 1 })], "warning"],
	["refused", [{ path: "C:\\p", error: "releasing would leave an empty DACL" }], "warning"],
	["failed", [{ path: "C:\\p", error: "x" }], "error"],
] as const)("levels a %s run as %s", (_label, reports, level) => {
	expect(summarizeRelease(reports, { workspaceRoot: "C:\\elsewhere", mode: "workspace-write" }).level).toBe(level);
});

it("adds the re-grant note only for the current workspace in workspace-write", () => {
	expect(summarizeRelease([ok()], { workspaceRoot: "C:\\ws", mode: "read-only" }).text).not.toContain("grants it again");
	expect(summarizeRelease([ok()], { workspaceRoot: "C:\\other", mode: "workspace-write" }).text).not.toContain(
		"grants it again",
	);
});

describe("handler", () => {
	function makeCtx() {
		return { ui: { notify: vi.fn() }, cwd: "C:\\ws" };
	}
	const withSpawn = (status: number | null, stdout: string, stderr = "", failure?: string) => {
		const spawn = vi.fn(async (): Promise<ReleaseRun> => ({ status, stdout, stderr, failure }));
		return { spawn, command: createSandboxReleaseCommand({ spawn, effectiveMode: () => "workspace-write" }) };
	};

	it("refuses relative paths before the entry is spawned", async () => {
		const { spawn, command } = withSpawn(0, "");
		const ctx = makeCtx();
		await command.handler("relative\\x", ctx as never);
		expect(spawn).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith("sandbox-release: paths must be absolute: relative\\x", "error");
	});

	it("shows the usage without arguments", async () => {
		const { spawn, command } = withSpawn(0, "");
		const ctx = makeCtx();
		await command.handler("   ", ctx as never);
		expect(spawn).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/^Usage: \/sandbox-release /u), "error");
	});

	it("runs the entry with process.execPath and notifies the summary once", async () => {
		const { spawn, command } = withSpawn(0, `${JSON.stringify(ok())}\n`);
		const ctx = makeCtx();
		await command.handler('"C:\\ws"', ctx as never);
		expect(spawn).toHaveBeenCalledWith(process.execPath, [RELEASE_ENTRY, "C:\\ws"]);
		expect(RELEASE_ENTRY).toMatch(/[/\\]src[/\\]win32[/\\]release\.js$/u);
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			summarizeRelease([ok()], { workspaceRoot: "C:\\ws", mode: "workspace-write" }).text,
			"info",
		);
	});

	it("a crashed or unspawnable entry run is reported as an error", async () => {
		const crashed = withSpawn(null, "", "", "spawn node ENOENT");
		const first = makeCtx();
		await crashed.command.handler("C:\\ws", first as never);
		expect(first.ui.notify).toHaveBeenCalledWith("sandbox-release: release failed: spawn node ENOENT", "error");

		const empty = withSpawn(1, "", "windows-acl-release: boom\n");
		const second = makeCtx();
		await empty.command.handler("C:\\ws", second as never);
		expect(second.ui.notify).toHaveBeenCalledWith("sandbox-release: release failed: windows-acl-release: boom", "error");
	});

	it("adds an overall error when a successful report is followed by a non-zero exit", async () => {
		const { command } = withSpawn(1, `${JSON.stringify(ok())}\n`, "windows-acl-release: boom\n");
		const ctx = makeCtx();
		await command.handler('"C:\\ws" "C:\\other"', ctx as never);
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
		const [text, level] = ctx.ui.notify.mock.calls[0];
		expect(text).toContain("C:\\ws: released — 2 capability ACE(s) removed, delete-deny ACE removed.");
		expect(text.split("\n").at(-1)).toBe("sandbox-release: the release entry did not finish: windows-acl-release: boom (1 of 2 directories reported, exit 1)");
		expect(level).toBe("error");
	});

	it("adds an overall error when a zero-exit run omits a requested directory", async () => {
		const { command } = withSpawn(0, `${JSON.stringify(ok())}\n`);
		const ctx = makeCtx();
		await command.handler('"C:\\ws" "C:\\other"', ctx as never);
		const [text, level] = ctx.ui.notify.mock.calls[0];
		expect(text.split("\n").at(-1)).toBe("sandbox-release: the release entry did not finish: no error output (1 of 2 directories reported, exit 0)");
		expect(level).toBe("error");
	});

	it("keeps an all-refusal non-zero run at warning without an overall error", async () => {
		const reports = [
			{ path: "C:\\ws", error: "not a sandbox authorization root" },
			{ path: "C:\\other", error: "releasing would leave an empty DACL" },
		];
		const { command } = withSpawn(1, `${reports.map((report) => JSON.stringify(report)).join("\n")}\n`);
		const ctx = makeCtx();
		await command.handler('"C:\\ws" "C:\\other"', ctx as never);
		const [text, level] = ctx.ui.notify.mock.calls[0];
		expect(text).not.toContain("the release entry did not finish");
		expect(level).toBe("warning");
	});

	it("resolves when the entry-unusable error notification throws", async () => {
		const { command } = withSpawn(1, "", "windows-acl-release: boom\n");
		const notify = vi.fn(() => { throw new Error("stale UI"); });
		await expect(command.handler("C:\\ws", { ui: { notify }, cwd: "C:\\ws" } as never)).resolves.toBeUndefined();
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("stays immune to a ctx that goes stale while the entry runs", async () => {
		// 复核遍历可达数十秒，期间 /reload 会让 ctx 取值器开始抛错（index.ts 记录过这个行为）。
		// 释放已经落盘、不可逆，所以 cwd 必须在 await 之前读完，摘要不能因为陈旧 ctx 而丢掉。
		let stale = false;
		const spawn = vi.fn(async (): Promise<ReleaseRun> => {
			stale = true;
			return { status: 0, stdout: `${JSON.stringify(ok())}\n`, stderr: "" };
		});
		const command = createSandboxReleaseCommand({ spawn, effectiveMode: () => "workspace-write" });
		const notify = vi.fn();
		const ctx = {
			ui: { notify },
			get cwd(): string {
				if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
				return "C:\\ws";
			},
		};
		await expect(command.handler("C:\\ws", ctx as never)).resolves.toBeUndefined();
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(
			summarizeRelease([ok()], { workspaceRoot: "C:\\ws", mode: "workspace-write" }).text,
			"info",
		);
	});

	it("resolves when the host's notify throws after the release ran", async () => {
		const { spawn, command } = withSpawn(0, `${JSON.stringify(ok())}\n`);
		const notify = vi.fn(() => {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		});
		await expect(command.handler("C:\\ws", { ui: { notify }, cwd: "C:\\ws" } as never)).resolves.toBeUndefined();
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledTimes(1);
	});
});

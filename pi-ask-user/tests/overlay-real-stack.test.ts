import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME, getAgentDir, initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TuiMainScreen, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import type { Terminal } from "@earendil-works/pi-tui";

/**
 * Real-stack integration test: no vi.mock — the actual pi-tui differential
 * renderer, the actual compositeOverlays slicing (which truncates overlays at
 * maxHeight = 85% of terminal rows), the real Text/Markdown/Spacer components
 * and the real keybinding parser all run. A fake Terminal captures written
 * frames so the rendered output can be asserted after ANSI stripping.
 *
 * 按键不走 `TUI.handleInput`（pi-tui 1.5.x 没有这个公开方法）：输入由 TUI 经
 * `terminal.start(onInput, onResize)` 注册的回调注入，测试用 `sendInput` 把原始字节
 * 送进同一个回调。resize 回调同样被接住，但当前无用例驱动它（见 `sendResize`）。
 */

class FakeTerminal implements Terminal {
	private readonly rowCount: number;
	private readonly columnCount: number;
	public buffer = "";
	private inputHandler: ((data: string) => void) | undefined;
	/** TUI 注册的 resize 回调。当前用例不模拟 resize，存下来只为让 harness 的模拟边界显式。 */
	private resizeHandler: (() => void) | undefined;
	constructor(rows: number, columns: number) {
		this.rowCount = rows;
		this.columnCount = columns;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
	}
	/** Feed raw bytes through the callback the TUI registered, as a real terminal does. */
	sendInput(data: string): void {
		if (!this.inputHandler) throw new Error("terminal was not started");
		this.inputHandler(data);
	}
	/** 同 `sendInput` 的口径：把 resize 事件交给 TUI 注册的回调。 */
	sendResize(): void {
		if (!this.resizeHandler) throw new Error("terminal was not started");
		this.resizeHandler();
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.buffer += data;
	}
	get columns(): number {
		return this.columnCount;
	}
	get rows(): number {
		return this.rowCount;
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
}

const ANSI_PATTERN = /\[[0-9;:?]*[a-zA-Z]|\][^\x07]*\x07/g;

// ---------------------------------------------------------------------------
// Configuration isolation
//
// The extension reads ask-user.json from the ambient host agent dir
// (`getAgentDir()` → `PI_CODING_AGENT_DIR`) and from `<cwd>/<CONFIG_DIR_NAME>/`
// on every execute call, so this suite must not inherit the host machine's user
// preferences. Every configuration source is pointed at a throwaway directory:
// the agent dir, the project cwd, and the `PI_ASK_USER_*` overrides that outrank
// the config files. Temp dirs are tracked here so a failure before `cleanup()`
// still removes them.
// ---------------------------------------------------------------------------

/** Env vars that override ask-user appearance above ask-user.json. */
const ASK_USER_ENV_VARS = [
	"PI_ASK_USER_DISPLAY_MODE",
	"PI_ASK_USER_OVERLAY_TOGGLE_KEY",
	"PI_ASK_USER_COMMENT_TOGGLE_KEY",
];

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Write an ask-user.json with the given contents and return its directory. */
function agentDirWithConfig(config: Record<string, unknown>): string {
	const dir = tempDir("ask-user-external-agent-");
	writeFileSync(join(dir, "ask-user.json"), JSON.stringify(config), "utf-8");
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

async function setupOverlay(
	params: Record<string, unknown>,
	rows = 24,
): Promise<{
	terminal: FakeTerminal;
	frame: () => Promise<string>;
	cleanup: () => Promise<void>;
	agentDir: string;
	projectCwd: string;
}> {
	// Applied per invocation rather than in beforeEach, so a test that sets a
	// hostile ambient configuration immediately before calling the harness still
	// renders through the isolated paths. Done before `initTheme` and before the
	// extension module is imported, so nothing resolves a host path first.
	const agentDir = tempDir("ask-user-agent-");
	const projectCwd = tempDir("ask-user-project-");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	for (const name of ASK_USER_ENV_VARS) vi.stubEnv(name, undefined);

	initTheme(undefined, false);

	const terminal = new FakeTerminal(rows, 100);
	const tui = new TuiMainScreen(terminal);
	// pi-tui 1.5.x has no public TUI.handleInput: input is delivered by the
	// terminal's start() callback, so the fake terminal must be started for
	// key sequences to reach the focused overlay component.
	tui.start();
	const keybindings = new KeybindingsManager(TUI_KEYBINDINGS as any);

	const { default: registerExtension } = await import("../index");
	let registeredTool: any;
	registerExtension({
		registerTool: (tool: any) => {
			registeredTool = tool;
		},
		events: { emit: () => {} },
	} as any);

	let resolveCustom: (value: any) => void = () => {};
	const customPromise = new Promise<any>((resolve) => {
		resolveCustom = resolve;
	});

	let component: any;
	// Fire execute without awaiting: the dialog stays "open" (custom() never
	// resolves) while the test drives the overlay directly.
	const executePromise = registeredTool.execute("real-stack-test", params, undefined, undefined, {
		hasUI: true,
		cwd: projectCwd,
		ui: {
			onTerminalInput: () => () => {},
			custom: async (factory: any) => {
				// The extension factory only reads theme.fg/bold from this
				// argument; identity keeps assertions ANSI-free while the
				// context still renders through the REAL Markdown component.
				const identityTheme = {
					fg: (_color: string, text: string) => text,
					bold: (text: string) => text,
				};
				component = factory(tui, identityTheme, keybindings, () => {});
				return customPromise;
			},
		},
	});

	for (let i = 0; i < 200 && !component; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	if (!component) throw new Error("component was not created");

	const handle = tui.showOverlay(component, {
		anchor: "center",
		width: "92%",
		minWidth: 40,
		maxHeight: "85%",
		margin: 1,
	} as any);

	const frame = async (): Promise<string> => {
		terminal.buffer = "";
		tui.requestRender(true);
		await new Promise((resolve) => setTimeout(resolve, 50));
		return stripAnsi(terminal.buffer);
	};

	return {
		terminal,
		frame,
		agentDir,
		projectCwd,
		cleanup: async () => {
			handle.hide();
			tui.stop();
			resolveCustom(null); // let execute() finish as cancelled
			await executePromise.catch(() => {});
		},
	};
}

const LONG_CONTEXT = Array.from({ length: 40 }, (_, i) => `ctx line ${String(i + 1).padStart(2, "0")}`).join("\n");

describe("ask_user overlay (real pi-tui pipeline)", () => {
	it("keeps options, help and borders visible when the context is long", async () => {
		const harness = await setupOverlay({ question: "Pick one", context: LONG_CONTEXT, options: ["Alpha", "Beta"] });
		try {
			const first = await harness.frame();

			expect(first).toContain("→ 1. Alpha");
			expect(first).toContain("2. Beta");
			expect(first).toContain("cancel");
			expect(first).toContain("Pick one");
			expect(first).toContain("Context:");
			expect(/↓ \d+ lines? below/.test(first)).toBe(true);
			// Before the fix the overlay was sliced at maxHeight: the bottom
			// border row never reached the terminal.
			expect(first).toContain("╰");
		} finally {
			await harness.cleanup();
		}
	}, 20000);

	it("scrolls the context viewport with real pageUp/pageDown sequences", async () => {
		const harness = await setupOverlay({ question: "Pick one", context: LONG_CONTEXT, options: ["Alpha", "Beta"] });
		try {
			await harness.frame();

			harness.terminal.sendInput("[6~"); // pageDown
			const scrolled = await harness.frame();
			expect(/↑ \d+ lines? above/.test(scrolled)).toBe(true);
			expect(scrolled).not.toContain("Pick one");
			expect(scrolled).toContain("→ 1. Alpha");

			harness.terminal.sendInput("[5~"); // pageUp
			const back = await harness.frame();
			expect(back).toContain("Pick one");
		} finally {
			await harness.cleanup();
		}
	}, 20000);

	it("clamps a multi-select list within the overlay budget", async () => {
		const options = Array.from({ length: 30 }, (_, i) => ({
			title: `Option ${String(i + 1).padStart(2, "0")}`,
			description: `Description for option ${String(i + 1).padStart(2, "0")} with enough words to wrap onto extra lines at moderate widths`,
		}));
		const harness = await setupOverlay({ question: "Pick several", options, allowMultiple: true });
		try {
			const first = await harness.frame();

			expect(first).toContain("Option 01");
			expect(first).toContain("cancel");
			expect(first).toContain("╰");
		} finally {
			await harness.cleanup();
		}
	}, 20000);

	it("ignores ask-user config and env overrides from outside its isolated dirs", async () => {
		// Regression guard for the isolation finding: without the harness stubs the
		// extension reads this exact file from `getAgentDir()` (plus the
		// `PI_ASK_USER_DISPLAY_MODE` override, which outranks it) and renders a
		// different overlay, so the suite would silently depend on the host
		// machine's user preferences.
		const hostileAgentDir = agentDirWithConfig({ displayMode: "inline", overlayToggleKey: "alt+z" });
		vi.stubEnv("PI_CODING_AGENT_DIR", hostileAgentDir);
		vi.stubEnv("PI_ASK_USER_DISPLAY_MODE", "inline");

		const harness = await setupOverlay({ question: "Pick one", options: ["Alpha", "Beta"] });
		try {
			const frame = await harness.frame();
			// Default overlay toggle: neither the config file's alt+z nor the inline
			// display mode (which drops the overlay hint entirely).
			expect(frame).toContain("alt+o");
			expect(frame).not.toContain("alt+z");
			expect(frame).toContain("Pick one");
			// The host resolver must see the harness dir, not the hostile one.
			expect(getAgentDir()).toBe(harness.agentDir);
		} finally {
			await harness.cleanup();
		}
	}, 20000);

	it("gives every run a fresh project config dir with no ask-user config", async () => {
		const first = await setupOverlay({ question: "Pick one", options: ["Alpha"] });
		const firstCwd = first.projectCwd;
		await first.cleanup();
		const second = await setupOverlay({ question: "Pick one", options: ["Alpha"] });
		try {
			// A shared hardcoded cwd would let one run's leftover ask-user.json (or a
			// real project's) reach the next run, and would collide in parallel runs.
			expect(firstCwd).not.toBe(second.projectCwd);
			expect(second.projectCwd.startsWith(tmpdir())).toBe(true);
			// Neither layer of the isolated project holds a config file to load.
			expect(existsSync(join(second.projectCwd, "ask-user.json"))).toBe(false);
			expect(existsSync(join(second.projectCwd, CONFIG_DIR_NAME, "ask-user.json"))).toBe(false);
		} finally {
			await second.cleanup();
		}
	}, 20000);
});

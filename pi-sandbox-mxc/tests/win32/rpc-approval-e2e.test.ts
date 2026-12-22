import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const RPC_ENTRY = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
const ESCALATION_MODULE = pathToFileURL(fileURLToPath(new URL("../../src/escalation.ts", import.meta.url))).href;
const DIALOG_MODULE = pathToFileURL(fileURLToPath(new URL("../../src/approval-dialog.ts", import.meta.url))).href;
const SYSTEM_ROOT = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
const SYSTEM_32 = join(SYSTEM_ROOT, "System32");
const TEST_TIMEOUT = 60_000;
const NON_TUI_DEADLINE = 300_000;
const INVALID_RESPONSE_ERROR =
	'sandbox escalation to "danger-full-access" was not approved: the approval channel returned a response that is not one of the offered options ("Deny" | "Allow once") — nothing was executed. Ask the user to run /permission danger-full-access and retry, or do the work inside the writable roots.';
const CANCELLED_ERROR = 'approval for escalating to "danger-full-access" was cancelled — nothing was executed';

interface RpcRecord {
	type?: string;
	id?: string;
	command?: string;
	success?: boolean;
	data?: { disposition?: string };
	method?: string;
	title?: string;
	options?: string[];
	timeout?: number;
}

interface ProbeResult {
	type: "result";
	scenario: string;
	approved: boolean;
	mode?: string;
	error?: string;
	hostMode: string;
	hasUI: boolean;
	sawDerivedSignal: boolean;
	derivedSignalAborted: boolean;
}

interface ProbeState {
	type: "state";
	approvedModes: string[];
	accelerated300000: number;
}

type ProbeEntry = ProbeResult | ProbeState;

function createProbeSource(): string {
	return `
import { appendFileSync } from "node:fs";
import { approveEscalation } from ${JSON.stringify(ESCALATION_MODULE)};
import { runApprovalDialog } from ${JSON.stringify(DIALOG_MODULE)};

const outputPath = process.env.MXC_RPC_PROBE_OUTPUT;
const nativeSetTimeout = globalThis.setTimeout;
let accelerated300000 = 0;
globalThis.setTimeout = ((handler, timeout, ...args) => {
  if (timeout === 300000) {
    accelerated300000 += 1;
    return Reflect.apply(nativeSetTimeout, globalThis, [handler, 100, ...args]);
  }
  return Reflect.apply(nativeSetTimeout, globalThis, [handler, timeout, ...args]);
});
const approvedModes = [];
const record = (entry) => appendFileSync(outputPath, JSON.stringify(entry) + "\\n");

export default function (pi) {
  pi.registerCommand("mxc-approval-probe", {
    description: "Temporary RPC approval acceptance probe",
    async handler(args, ctx) {
      const scenario = args.trim();
      if (scenario === "state") {
        record({ type: "state", approvedModes: [...approvedModes], accelerated300000 });
        return;
      }
      let sawDerivedSignal = false;
      let derivedSignalAborted = false;
      try {
        const mode = await approveEscalation({
          requestedMode: "danger-full-access",
          justification: "credential-free RPC acceptance",
          effectiveMode: "workspace-write",
          subject: "command",
          summary: "probe:" + scenario,
        }, {
          hasUI: ctx.hasUI,
          ask: (title, options, denialReason) => runApprovalDialog({
            mode: () => ctx.mode,
            select: (selectTitle, selectOptions, opts) => {
              sawDerivedSignal = opts.signal instanceof AbortSignal;
              opts.signal.addEventListener("abort", () => { derivedSignalAborted = true; }, { once: true });
              return ctx.ui.select(selectTitle, selectOptions, opts);
            },
            input: (inputTitle, placeholder, opts) => ctx.ui.input(inputTitle, placeholder, opts),
          }, { title, options, denialReason }),
        });
        approvedModes.push(mode);
        record({ type: "result", scenario, approved: true, mode, hostMode: ctx.mode, hasUI: ctx.hasUI, sawDerivedSignal, derivedSignalAborted });
      } catch (error) {
        record({
          type: "result",
          scenario,
          approved: false,
          error: error instanceof Error ? error.message : String(error),
          hostMode: ctx.mode,
          hasUI: ctx.hasUI,
          sawDerivedSignal,
          derivedSignalAborted,
        });
      }
    },
  });
}
`;
}

function readProbeEntries(outputPath: string): ProbeEntry[] {
	if (!existsSync(outputPath)) return [];
	const text = readFileSync(outputPath, "utf8").trim();
	if (text.length === 0) return [];
	return text.split("\n").map((line) => JSON.parse(line) as ProbeEntry);
}

async function delay(milliseconds: number): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

describe("real RPC approval acceptance without credentials or a model request", () => {
	it("settles silence, discards late approval, and rejects a non-whitelist response", async () => {
		const root = mkdtempSync(join(tmpdir(), "sandbox-mxc-rpc-approval-"));
		const agentDir = join(root, "agent");
		const outputPath = join(root, "probe-results.jsonl");
		const probePath = join(root, "approval-probe.ts");
		for (const directory of [agentDir, join(root, "home"), join(root, "app-data"), join(root, "local-app-data")]) {
			mkdirSync(directory, { recursive: true });
		}
		writeFileSync(probePath, createProbeSource());
		let child: ChildProcessWithoutNullStreams | undefined;
		const records: RpcRecord[] = [];
		let stderr = "";
		let stdoutBuffer = "";
		const decoder = new StringDecoder("utf8");

		const send = async (command: Record<string, unknown>): Promise<void> => {
			if (child === undefined) throw new Error("RPC child is not running");
			const rpcChild = child;
			await new Promise<void>((resolve, reject) => {
				rpcChild.stdin.write(`${JSON.stringify(command)}\n`, (error) => {
					if (error) reject(error);
					else resolve();
				});
			});
		};

		const waitFor = async <T>(find: () => T | undefined, description: string, timeoutMs = 15_000): Promise<T> => {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const value = find();
				if (value !== undefined) return value;
				if (child !== undefined && child.exitCode !== null) {
					throw new Error(`RPC child exited ${String(child.exitCode)} while waiting for ${description}: ${stderr}`);
				}
				if (Date.now() >= deadline) {
					throw new Error(`timed out waiting for ${description}; stderr=${stderr}; records=${JSON.stringify(records)}`);
				}
				await delay(25);
			}
		};

		const waitForEntry = <T extends ProbeEntry>(find: (entry: ProbeEntry) => entry is T, description: string) =>
			waitFor(() => readProbeEntries(outputPath).find(find), description);

		const runApproval = async (scenario: string, response?: string): Promise<{ result: ProbeResult; request: RpcRecord }> => {
			await send({ id: `prompt-${scenario}`, type: "prompt", message: `/mxc-approval-probe ${scenario}` });
			const request = await waitFor(
				() => records.find((record) => record.type === "extension_ui_request"
					&& record.method === "select" && record.title?.includes(`probe:${scenario}`)),
				`${scenario} extension_ui_request`,
			);
			expect(request.id).toEqual(expect.any(String));
			expect(request.options).toEqual(["Deny", "Allow once"]);
			expect(request.timeout).toBe(NON_TUI_DEADLINE);
			if (response !== undefined) {
				await send({ type: "extension_ui_response", id: request.id, value: response });
			}
			const result = await waitForEntry(
				(entry): entry is ProbeResult => entry.type === "result" && entry.scenario === scenario,
				`${scenario} probe result`,
			);
			const promptResponse = await waitFor(
				() => records.find((record) => record.type === "response" && record.id === `prompt-${scenario}`),
				`${scenario} prompt response`,
			);
			expect(promptResponse).toMatchObject({ success: true, data: { disposition: "handled" } });
			expect(result).toMatchObject({ hostMode: "rpc", hasUI: true, sawDerivedSignal: true });
			return { result, request };
		};

		let stateCount = 0;
		const readState = async (label: string): Promise<ProbeState> => {
			const stateIndex = stateCount;
			await send({ id: `state-${label}`, type: "prompt", message: "/mxc-approval-probe state" });
			const state = await waitFor(
				() => readProbeEntries(outputPath).filter((entry): entry is ProbeState => entry.type === "state")[stateIndex],
				`state ${label}`,
			);
			stateCount += 1;
			await waitFor(
				() => records.find((record) => record.type === "response" && record.id === `state-${label}`),
				`state ${label} prompt response`,
			);
			return state;
		};

		try {
			child = spawn(process.execPath, [
				RPC_ENTRY,
				"--no-session",
				"--no-extensions",
				"--extension", probePath,
				"--no-skills",
				"--no-prompt-templates",
				"--no-tools",
			], {
				cwd: root,
				env: {
					APPDATA: join(root, "app-data"),
					COMSPEC: join(SYSTEM_32, "cmd.exe"),
					HOME: join(root, "home"),
					LOCALAPPDATA: join(root, "local-app-data"),
					MXC_RPC_PROBE_OUTPUT: outputPath,
					NO_COLOR: "1",
					PATH: [dirname(process.execPath), SYSTEM_32].join(";"),
					PATHEXT: ".COM;.EXE;.BAT;.CMD",
					PI_CODING_AGENT_DIR: agentDir,
					SYSTEMROOT: SYSTEM_ROOT,
					TEMP: root,
					TMP: root,
					TMPDIR: root,
					USERPROFILE: join(root, "home"),
				},
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => { stderr += chunk; });
			child.stdout.on("data", (chunk: Buffer) => {
				stdoutBuffer += decoder.write(chunk);
				for (;;) {
					const newline = stdoutBuffer.indexOf("\n");
					if (newline < 0) break;
					const line = stdoutBuffer.slice(0, newline).replace(/\r$/u, "");
					stdoutBuffer = stdoutBuffer.slice(newline + 1);
					if (line.length > 0) records.push(JSON.parse(line) as RpcRecord);
				}
			});

			const allowed = await runApproval("allow", "Allow once");
			expect(allowed.result).toMatchObject({ approved: true, mode: "danger-full-access", derivedSignalAborted: false });

			const silent = await runApproval("silent");
			expect(silent.result).toMatchObject({ approved: false, error: CANCELLED_ERROR, derivedSignalAborted: true });

			const late = await runApproval("late");
			expect(late.result).toMatchObject({ approved: false, error: CANCELLED_ERROR, derivedSignalAborted: true });
			await send({ type: "extension_ui_response", id: late.request.id, value: "Allow once" });
			const stateAfterLate = await readState("after-late");
			expect(stateAfterLate.approvedModes).toEqual(["danger-full-access"]);
			expect(stateAfterLate.accelerated300000).toBeGreaterThanOrEqual(4);
			expect(readProbeEntries(outputPath).filter((entry) => entry.type === "result" && entry.approved)).toHaveLength(1);

			const invalid = await runApproval("invalid", "Allow");
			expect(invalid.result).toMatchObject({ approved: false, error: INVALID_RESPONSE_ERROR, derivedSignalAborted: false });
			const finalState = await readState("final");
			expect(finalState.approvedModes).toEqual(["danger-full-access"]);
			expect(records.filter((record) => record.type === "response" && record.command === "prompt")).toHaveLength(6);
			expect(records.every((record) => record.type !== "response" || record.command !== "prompt"
				|| record.data?.disposition === "handled")).toBe(true);
			expect(records.some((record) => ["agent_start", "turn_start", "message_update", "agent_end"].includes(record.type ?? ""))).toBe(false);

			const summary = {
				allow: allowed.result,
				silent: silent.result,
				late: { result: late.result, approvedModesAfterLate: stateAfterLate.approvedModes },
				invalid: invalid.result,
				accelerated300000: finalState.accelerated300000,
				modelEvents: 0,
			};
			writeFileSync(join(root, "verified-results.json"), `${JSON.stringify(summary, null, 2)}\n`);
			console.log(`RPC approval smoke ${JSON.stringify(summary)}`);
		} finally {
			if (child !== undefined && child.exitCode === null && child.signalCode === null) {
				child.stdin.end();
				await new Promise<void>((resolve) => {
					const timer = setTimeout(() => {
						child?.kill("SIGKILL");
						resolve();
					}, 5000);
					child?.once("exit", () => {
						clearTimeout(timer);
						resolve();
					});
				});
			}
			rmSync(root, { recursive: true, force: true });
		}
	}, TEST_TIMEOUT);
});

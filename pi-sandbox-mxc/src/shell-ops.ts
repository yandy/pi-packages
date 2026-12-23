import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { access as fsAccess, constants } from "node:fs/promises";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { type Host, detectHost } from "./host";
import {
	classifyDenial,
	classifyRunnerFailure,
	confine,
	SandboxUnavailableError,
	type ConfinedArgv,
	type ConfineOptions,
} from "./confine";
import { escalationHintMarker, sandboxDenialMarker } from "./escalation";
import type { ConfinedSandboxMode, SandboxMode } from "./policy";
import { WORKLOAD_WARNING_PREFIX } from "./runtime/workload-warning.js";
import { sessionTempEnv } from "./session-temp";

export type SpawnFn = (program: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface ShellOpsOptions extends ConfineOptions {
	mode: SandboxMode;
	workspaceRoot: string;
	/** Translate a command string to the host shell's original argv. */
	shell: (command: string) => readonly string[];
	/** Host process-group/tree, confined-helper and spawn behavior. */
	host?: Host;
	/** Test seam; production uses node:child_process.spawn exactly once. */
	spawnFn?: SpawnFn;
	/** Classification-only ledger callback. */
	onDenial?: () => void;
	/** Confined-mode admission guard, skipped by danger-full-access. */
	guard?: (mode: SandboxMode) => void;
	cwdErrorMessage?: string;
}

/** Only the final 8 KiB are retained for failure/denial classification; all output still streams. */
const STDERR_TAIL_BYTES = 8192;

/** Remove only complete runner warning lines from the classification copy, preserving line breaks. */
function withoutMxcWarningLines(stderr: string): string {
	return stderr
		.split("\n")
		.map((line) => (line.startsWith(WORKLOAD_WARNING_PREFIX) ? "" : line))
		.join("\n");
}

/** Drop the line fragment at the start of a byte-truncated tail through its next LF. */
function withoutLeadingPartialLine(stderr: string): string {
	const newline = stderr.indexOf("\n");
	return newline === -1 ? "" : stderr.slice(newline + 1);
}

/** Shared shell execution chain: one spawn, one outer timeout, streaming output and host-owned process cleanup. */
export function createSandboxShellOps(opts: ShellOpsOptions): BashOperations {
	return {
		exec: async (command, cwd, execOpts) => {
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(
					`Working directory does not exist: ${cwd}\n${opts.cwdErrorMessage ?? "Cannot execute bash commands."}`,
				);
			}
			return new Promise<{ exitCode: number | null }>((resolve, reject) => {
				if (execOpts.signal?.aborted) {
					reject(new Error("aborted"));
					return;
				}
				const host = opts.host ?? detectHost();
				const rawArgv = opts.shell(command);
				// Pin denial messages without allowing LC_ALL to override LC_MESSAGES.
				const env: NodeJS.ProcessEnv = { ...process.env, ...execOpts.env, LC_MESSAGES: "C" };
				delete env.LC_ALL;
				Object.assign(env, sessionTempEnv(opts.tempRoot));

				let argv: readonly string[];
				let confined: ConfinedArgv | undefined;
				try {
					if (opts.mode === "danger-full-access") {
						argv = rawArgv;
					} else {
						opts.guard?.(opts.mode);
						confined = confine(rawArgv, opts.mode as ConfinedSandboxMode, opts.workspaceRoot, opts);
						argv = confined.argv;
					}
				} catch (error) {
					reject(error);
					return;
				}

				const spawnFn = opts.spawnFn ?? (spawn as unknown as SpawnFn);
				const child = spawnFn(argv[0], argv.slice(1), {
					cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					detached: host.spawnDetached,
					windowsHide: true,
				});

				const stderrTailChunks: Buffer[] = [];
				let stderrTailBytes = 0;
				let lastDiscardedStderrByte: number | undefined;
				child.stdout?.on("data", (chunk: Buffer) => execOpts.onData(chunk));
				child.stderr?.on("data", (chunk: Buffer | string) => {
					const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
					execOpts.onData(bytes);
					if (bytes.length === 0) return;
					stderrTailChunks.push(bytes);
					stderrTailBytes += bytes.length;
					let overflow = stderrTailBytes - STDERR_TAIL_BYTES;
					while (overflow > 0) {
						const first = stderrTailChunks[0];
						if (first === undefined) break;
						if (first.length <= overflow) {
							lastDiscardedStderrByte = first[first.length - 1];
							stderrTailChunks.shift();
							stderrTailBytes -= first.length;
							overflow -= first.length;
						} else {
							lastDiscardedStderrByte = first[overflow - 1];
							// Copy a partial remainder so a large original Buffer is not retained.
							stderrTailChunks[0] = Buffer.from(first.subarray(overflow));
							stderrTailBytes -= overflow;
							overflow = 0;
						}
					}
				});

				const terminate = (signal: NodeJS.Signals) => {
					if (opts.mode === "danger-full-access") host.killTree(child, signal);
					else host.killConfinedHelper(child, signal);
				};
				let timer: NodeJS.Timeout | undefined;
				let timedOut = false;
				if (execOpts.timeout !== undefined && execOpts.timeout > 0) {
					timer = setTimeout(() => {
						timedOut = true;
						terminate("SIGKILL");
					}, execOpts.timeout * 1000);
				}
				const onAbort = () => terminate("SIGTERM");
				execOpts.signal?.addEventListener("abort", onAbort, { once: true });

				const cleanup = () => {
					if (timer) clearTimeout(timer);
					execOpts.signal?.removeEventListener("abort", onAbort);
				};

				child.on("error", (error) => {
					cleanup();
					reject(error);
				});
				child.on("close", (code) => {
					cleanup();
					if (timedOut) {
						reject(new Error(`timeout:${execOpts.timeout}`));
						return;
					}
					if (execOpts.signal?.aborted) {
						reject(new Error("aborted"));
						return;
					}
					if (confined && typeof code === "number" && code !== 0) {
						const stderrTail = Buffer.concat(stderrTailChunks, stderrTailBytes).toString("utf8");
						const tailStartsMidLine = lastDiscardedStderrByte !== undefined && lastDiscardedStderrByte !== 0x0a;
						const completeTail = tailStartsMidLine ? withoutLeadingPartialLine(stderrTail) : stderrTail;
						const classificationStderr = withoutMxcWarningLines(completeTail);
						const fatal = classifyRunnerFailure(code, classificationStderr, confined.runnerFailureRules);
						if (fatal !== undefined) {
							reject(
								new SandboxUnavailableError(
									opts.mode as ConfinedSandboxMode,
									fatal,
									code === 125 ? "result-unknown" : "startup",
								),
							);
							return;
						}
						if (classifyDenial(code, classificationStderr, confined.denialSignatures)) {
							opts.onDenial?.();
							execOpts.onData(
								Buffer.from(`\n${sandboxDenialMarker(opts.mode)}\n${escalationHintMarker("command", opts.tempRoot)}\n`),
							);
						}
					}
					resolve({ exitCode: code });
				});
			});
		},
	};
}

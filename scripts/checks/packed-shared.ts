/**
 * 发布物验收：把消费方的真实 tarball 装进隔离的 agent 目录，再用真实 `pi` 进程确认扩展命令
 * 确实被加载。检查项与理由见 docs/guides/pi-package-spec.md 的「Internal Library」与
 * docs/superpowers/specs/2026-12-01-private-workspace-shared-package-design.md §4。
 *
 * 为什么不能只跑单测：workspace 链接让 `import "@yandy0725/pi-shared/model"` 在开发树里永远解析
 * 得到，缺 `bundleDependencies`、漏打包源码、宿主副本混进 tarball 这些问题只有装出来的包才会
 * 暴露；而 `pnpm pack` 成功本身也不证明扩展能加载——所以最后一步必须让 pi 自己报告命令/工具。
 *
 * 两类正向探针：有 slash command 的扩展用 RPC 的 `get_commands`；纯工具包用临时 probe 扩展在同一
 * 真实 pi 进程里读 `pi.getAllTools()`（Pi 1.5.0 RPC 没有 `get_tools`）。两者都要求来源路径
 * 位于隔离的安装目录内。声明 os 限制的消费方在不兼容平台上改为断言 install 以 EBADPLATFORM
 * 和预期的 os 标记被拒绝；此时没有安装树，也不执行正向探针。
 *
 * 用法：
 *   node scripts/check.ts packed-shared               # 依次检查全部消费方
 *   node scripts/check.ts packed-shared pi-subagents  # 只检查一个目录，非消费方 no-op
 *
 * 全程不写包目录、不碰真实 agent 配置：tarball 与 `PI_CODING_AGENT_DIR` 都在 mkdtemp 目录里，
 * 结束（含失败）后删除；不调用模型，也从不读取凭据或会话文件。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PackResult } from "../lib/packed-shared.ts";
import { buildPackedInstallSpec, validatePackedShared, validateToolProbe } from "../lib/packed-shared.ts";
import type { RunTrackedOptions, TrackedChildProcess, TrackedResult } from "../lib/process-tree.ts";
import {
	DEFAULT_KILL_GRACE_MS,
	reapTree,
	runTracked,
	spawnTracked,
	TrackedProcessError,
	writeTrackedStdin,
} from "../lib/process-tree.ts";
import { SHARED_PACKAGE } from "../lib/shared-deps.ts";
import type { PackageManifest } from "../lib/workspaces.ts";
import { readWorkspaceDirs } from "../lib/workspaces.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface Consumer {
	dir: string;
	/** 扩展自己 `pi.registerCommand()` 注册的命令；纯工具包没有。 */
	command?: string;
	/** 扩展自己 `pi.registerTool()` 注册的工具名；命令包也可以额外带工具。 */
	tools?: readonly string[];
	/** 这些平台上预期 install 因 os/cpu 不兼容被拒绝；用于验证安装限制确实生效。 */
	expectInstallRejectionOn?: readonly NodeJS.Platform[];
}

/**
 * 消费方目录 → 验收它的探针（至少一项）。
 *
 * 命令必须由扩展自己注册：只有它出现在 `get_commands` 里，才能证明 tarball 里的入口被 jiti 真正
 * 执行过（模块解析失败时进程不会注册任何命令）。工具同理，由临时 probe 扩展在同一真实进程里
 * 读 `pi.getAllTools()` 比对；纯工具包没有命令可查，工具探针是它唯一的真实加载证据。
 */
const CONSUMERS: Consumer[] = [
	{ dir: "pi-subagents", command: "subagents:settings" },
	// vision 同时登记 describe_image：第一批基础设施改动就要真实跑通工具探针。
	{ dir: "pi-vision-tools", command: "vision", tools: ["describe_image"] },
	{ dir: "pi-ask-user", tools: ["ask_user"] },
	{
		dir: "pi-coding-tools",
		tools: ["ast_grep_search", "ast_grep_replace", "lsp_symbols", "lsp_hover", "lsp_navigate"],
	},
	{ dir: "pi-web-tools", tools: ["websearch", "webfetch"] },
	// 记录契约的读方：只读 `subagents:record`，靠 `insight` 命令证明 tarball 入口真的执行过。
	{ dir: "pi-context-insight", command: "insight" },
	// 显式通知协议的两个端点：pi-notify 消费、两个 sandbox 包生产；命令探针证明 tarball 入口真的执行过。
	{ dir: "pi-notify", command: "notify" },
	{
		dir: "pi-sandbox",
		command: "permission",
		// package.json 的 os: ["!win32"] 必须让 Windows 安装以 EBADPLATFORM 失败。
		expectInstallRejectionOn: ["win32"],
	},
	{ dir: "pi-sandbox-mxc", command: "permission", tools: ["bash", "write", "edit"] },
];

const PACK_TIMEOUT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
/** 单次 RPC 等待上限；命令探针与工具探针共用。导出供单测固定超时分支。 */
export const RPC_DEADLINE_MS = 2 * 60_000;
const EXIT_GRACE_MS = 15_000;
const KILL_GRACE_MS = DEFAULT_KILL_GRACE_MS;
/** 等 probe 输出文件时的轮询间隔：条件轮询，不猜「应该够了」的固定 sleep。 */
export const PROBE_POLL_INTERVAL_MS = 10;

/** 子步骤失败的统一错误类型：带命令与输出，错误信息直接进报告。 */
class StepError extends Error {}

/**
 * 跑一条会失败的 pnpm 命令；超时（已回收整棵树）、spawn 失败、非零退出都转成 StepError。
 */
async function runPnpm(args: string[], options: RunTrackedOptions): Promise<TrackedResult> {
	let result: TrackedResult;
	try {
		result = await runTracked("pnpm", args, options);
	} catch (error) {
		if (error instanceof TrackedProcessError) throw new StepError(error.message);
		throw error;
	}
	if (result.status !== 0) {
		const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
		throw new StepError(`pnpm ${args.join(" ")} 退出码 ${result.status}：\n${output}`);
	}
	return result;
}

/** 消费方 `index.ts` 与 `src/` 下所有文件（tarball 内用正斜杠路径）。 */
function collectConsumerFiles(packageDir: string): string[] {
	const files: string[] = [];
	if (existsSync(join(packageDir, "index.ts"))) files.push("index.ts");
	const srcDir = join(packageDir, "src");
	if (!existsSync(srcDir)) return files;
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else files.push(relative(packageDir, full).split(sep).join("/"));
		}
	};
	walk(srcDir);
	return files;
}

function readJson(path: string): PackageManifest {
	return JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
}

/** pack JSON 里 tarball 的路径（`pnpm pack --json` 给绝对路径）。 */
function packFiles(packResult: PackResult): string[] {
	return ((packResult.files ?? []) as Array<{ path?: unknown } | null | undefined>).flatMap((entry) =>
		typeof entry?.path === "string" ? [entry.path] : [],
	);
}

/** Windows 大小写不敏感，且 `..` 前缀比较要避开 `root2` 命中 `root` 的情况。 */
function isInside(parent: string, child: string): boolean {
	const normalizedParent = resolve(parent);
	const normalizedChild = resolve(child);
	if (normalizedChild === normalizedParent) return true;
	const prefix = normalizedParent.endsWith(sep) ? normalizedParent : `${normalizedParent}${sep}`;
	const [left, right] =
		process.platform === "win32" ? [normalizedChild.toLowerCase(), prefix.toLowerCase()] : [normalizedChild, prefix];
	return left.startsWith(right);
}

/** 启动 `pnpm --filter <dir> exec pi …`：与安装步骤同一套解析，避免直接拼平台相关的 bin shim。 */
function spawnPi(packageDir: string, extraArgs: string[], env: NodeJS.ProcessEnv): ReturnType<typeof spawnTracked> {
	return spawnTracked("pnpm", ["--filter", packageDir, "exec", "pi", ...extraArgs], { cwd: repoRoot, env });
}

interface AssertExtensionLoadedOptions {
	filterDir: string;
	packageName: string;
	agentDir: string;
	command: string;
	log: (message: string) => void;
}

interface RpcResponse {
	success?: unknown;
	data?: unknown;
	[key: string]: unknown;
}

/**
 * 用真实 pi 进程取一次 `get_commands`，断言目标命令来自安装树里的扩展。
 *
 * 成功判据是正向的：`success === true`、命令存在、`source === "extension"`、`sourceInfo.path`
 * 落在隔离 agent 的安装目录内。任何一项缺失都算失败——「进程没报错」不能证明扩展加载了。
 */
async function assertExtensionLoaded({
	filterDir,
	packageName,
	agentDir,
	command,
	log,
}: AssertExtensionLoadedOptions): Promise<void> {
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	const { child, output } = spawnPi(filterDir, ["--mode", "rpc", "--no-session"], env);
	const requestId = "packed-shared-get-commands";

	try {
		const response = await new Promise<RpcResponse>((resolveResponse, rejectResponse) => {
			let buffered = "";
			const cleanup = (): void => {
				clearTimeout(deadline);
				child.off("error", onError);
				child.off("close", onClose);
			};
			const fail = (error: Error): void => {
				cleanup();
				rejectResponse(error);
			};
			/** 处理一行 stdout；命中目标响应时解析并返回 true。 */
			const consumeLine = (raw: string): boolean => {
				const line = raw.trim();
				if (line === "") return false;
				let message: RpcResponse;
				try {
					message = JSON.parse(line) as RpcResponse;
				} catch {
					// npm / pnpm 的前置输出会混进 stdout，忽略即可，但不算拿到响应。
					return false;
				}
				if (message?.id !== requestId || message?.type !== "response") return false;
				cleanup();
				resolveResponse(message);
				return true;
			};
			const onError = (error: Error): void => fail(new StepError(`pi RPC 进程启动失败：${error.message}`));
			const onClose = (code: number | null): void => {
				// 最后一行可能没有换行符，先冲刷再判定"没等到响应就退出"。
				if (buffered !== "" && consumeLine(buffered)) return;
				fail(
					new StepError(
						`pi RPC 在返回 get_commands 响应前退出（code ${code}）：\n${output().stderr.trim() || "(stderr 为空)"}`,
					),
				);
			};
			const deadline = setTimeout(() => {
				fail(
					new StepError(`pi RPC 在 ${RPC_DEADLINE_MS / 1000}s 内没有返回 get_commands 响应：\n${output().stderr.trim()}`),
				);
			}, RPC_DEADLINE_MS);

			child.on("error", onError);
			child.on("close", onClose);
			child.stdout.on("data", (chunk) => {
				buffered += chunk.toString();
				let newline = buffered.indexOf("\n");
				while (newline !== -1) {
					const line = buffered.slice(0, newline);
					buffered = buffered.slice(newline + 1);
					newline = buffered.indexOf("\n");
					if (consumeLine(line)) return;
				}
			});

			writeTrackedStdin(child, `${JSON.stringify({ id: requestId, type: "get_commands" })}\n`, (error) => {
				fail(new StepError(`pi RPC stdin 写入失败：${error.message}`));
			});
		});

		if (response.success !== true) {
			throw new StepError(`get_commands 返回 success !== true：${JSON.stringify(response)}`);
		}
		const commands = (response.data as { commands?: unknown } | null | undefined)?.commands;
		if (!Array.isArray(commands)) {
			throw new StepError(`get_commands 响应缺少 data.commands：${JSON.stringify(response.data)}`);
		}
		const commandEntries: unknown[] = commands;
		const found = commandEntries.find((entry) => (entry as { name?: unknown } | null | undefined)?.name === command);
		if (found === undefined) {
			const names = commandEntries
				.map((entry) => (entry as { name?: unknown } | null | undefined)?.name)
				.filter(Boolean)
				.join(", ");
			throw new StepError(
				`安装后的 ${packageName} 没有注册命令 "${command}"：tarball 里的扩展没有被加载` + `（当前命令：${names || "无"}）`,
			);
		}
		const foundCommand = found as { source?: unknown; sourceInfo?: unknown };
		if (foundCommand.source !== "extension") {
			throw new StepError(`命令 "${command}" 的 source 是 "${foundCommand.source}"，应为 "extension"`);
		}
		const sourcePath = (foundCommand.sourceInfo as { path?: unknown } | null | undefined)?.path;
		if (typeof sourcePath !== "string") {
			throw new StepError(`命令 "${command}" 缺少 sourceInfo.path：${JSON.stringify(foundCommand.sourceInfo)}`);
		}
		const installRoot = join(agentDir, "npm");
		if (!isInside(installRoot, sourcePath)) {
			throw new StepError(`命令 "${command}" 来自安装树之外：${sourcePath}（期望位于 ${installRoot}）`);
		}
		log(`RPC 加载通过：命令 "${command}" 由 ${sourcePath} 注册`);
	} finally {
		if (child.stdin?.writable) child.stdin.end();
		// 强杀后必须等进程组真的消失，否则残留的 pi 会在调用方删掉临时目录后继续写。
		const reaped = await reapTree(child, { exitGraceMs: EXIT_GRACE_MS, killGraceMs: KILL_GRACE_MS });
		if (!reaped) {
			console.error(`警告：pi RPC 进程树（pid ${child.pid}）在 ${KILL_GRACE_MS / 1000}s 内未确认退出`);
		}
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * 生成临时 probe 扩展的源码。
 *
 * 只写工具名与 `sourceInfo.path`：不读产品包、不调模型、不碰真实 agent 配置。Pi 1.5.0 RPC
 * 没有 `get_tools`，工具包的真实加载证据只能由扩展在 `session_start` 里自己写出来。
 */
function probeExtensionSource(outputPath: string): string {
	return `import { writeFileSync } from "node:fs";

const OUTPUT = ${JSON.stringify(outputPath)};

export default function (pi) {
	pi.on("session_start", () => {
		const tools = pi.getAllTools().map((tool) => ({ name: tool.name, path: tool.sourceInfo?.path }));
		writeFileSync(OUTPUT, JSON.stringify({ tools }), "utf8");
	});
}
`;
}

/** 读一次 probe 输出；文件尚未生成或只写了一半时返回 `undefined`，由轮询重试。 */
function readProbeOutput(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * 等 probe 写出工具清单：每 `PROBE_POLL_INTERVAL_MS` 重读一次，不猜固定 sleep。
 *
 * 进程启动失败（`pnpm`/`pi` 的 ENOENT、EACCES 只会发 `error` 不发 `exit`）、提前退出（扩展加载
 * 失败）与超时都算失败；`spawnTracked` 不挂 `error` 监听，不在这里接管就会变成未捕获异常并跳过
 * 调用方的清理。判定退出前会再读一次文件，避开「写盘后立即退出」被当成没写出。
 */
export async function waitForProbeOutput(
	child: TrackedChildProcess,
	probeOutput: string,
	output: () => { stdout: string; stderr: string },
): Promise<unknown> {
	let exited = false;
	let spawnError: Error | undefined;
	const onExit = (): void => {
		exited = true;
	};
	const onError = (error: Error): void => {
		spawnError = error;
		exited = true;
	};
	child.once("exit", onExit);
	child.once("error", onError);
	const deadline = Date.now() + RPC_DEADLINE_MS;
	try {
		for (;;) {
			const ready = readProbeOutput(probeOutput);
			if (ready !== undefined) return ready;
			const stderr = output().stderr.trim() || "(stderr 为空)";
			if (exited || child.exitCode !== null) {
				const late = readProbeOutput(probeOutput);
				if (late !== undefined) return late;
				if (spawnError !== undefined) {
					throw new StepError(`pi 探针进程启动失败：${spawnError.message}`);
				}
				throw new StepError(`pi 探针进程在写出工具清单前退出（code ${child.exitCode}）：\n${stderr}`);
			}
			if (Date.now() >= deadline) {
				throw new StepError(`pi 探针在 ${RPC_DEADLINE_MS / 1000}s 内没有写出工具清单：\n${stderr}`);
			}
			await delay(PROBE_POLL_INTERVAL_MS);
		}
	} finally {
		child.off("exit", onExit);
		child.off("error", onError);
	}
}

interface ToolProbeOptions {
	filterDir: string;
	packageName: string;
	agentDir: string;
	tools: readonly string[];
	/** probe 脚本与输出文件的落点：临时目录，验收结束随临时安装树一起删除。 */
	probeDir: string;
	log: (message: string) => void;
}

/**
 * 用临时 probe 扩展验收工具：与目标扩展在同一真实 Pi RPC 进程中加载，读 `pi.getAllTools()`。
 *
 * 成功判据同样是正向的：输出文件可解析、每个目标工具存在、`sourceInfo.path` 位于隔离安装的包
 * 目录内；「进程没报错」不能证明工具真的注册了。
 */
async function assertToolsLoaded({
	filterDir,
	packageName,
	agentDir,
	tools,
	probeDir,
	log,
}: ToolProbeOptions): Promise<void> {
	const probeScript = join(probeDir, "tool-probe-extension.ts");
	const probeOutput = join(probeDir, "tool-probe.json");
	writeFileSync(probeScript, probeExtensionSource(probeOutput), "utf8");

	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	const { child, output } = spawnPi(filterDir, ["--extension", probeScript, "--mode", "rpc", "--no-session"], env);
	// 探针不写 stdin：spawn 失败时 stdin 的 EPIPE/EPERM 也只会变成未处理流错误，一并交给下面的等待逻辑。
	child.stdin?.on("error", () => {});
	try {
		const payload = await waitForProbeOutput(child, probeOutput, output);
		const installDir = join(agentDir, "npm", "node_modules", packageName);
		const problems = validateToolProbe(payload, tools, installDir);
		if (problems.length > 0) throw new StepError(problems.join("；"));
		log(`RPC 加载通过：工具 ${tools.map((tool) => `"${tool}"`).join("、")} 由安装目录 ${installDir} 中的扩展注册`);
	} finally {
		if (child.stdin?.writable) child.stdin.end();
		const reaped = await reapTree(child, { exitGraceMs: EXIT_GRACE_MS, killGraceMs: KILL_GRACE_MS });
		if (!reaped) {
			console.error(`警告：pi 探针进程树（pid ${child.pid}）在 ${KILL_GRACE_MS / 1000}s 内未确认退出`);
		}
	}
}

/** 消费方的探针描述，用于日志与最终摘要（不假设每个消费方都有 command）。 */
function probeLabel(consumer: Consumer): string {
	const parts: string[] = [];
	if (consumer.command !== undefined) parts.push(`命令 "${consumer.command}"`);
	for (const tool of consumer.tools ?? []) parts.push(`工具 "${tool}"`);
	if (consumer.expectInstallRejectionOn?.includes(process.platform) === true) {
		parts.push("install 预期拒绝（EBADPLATFORM !win32）");
	}
	return parts.join(" + ");
}

/** 单个消费方的完整验收；返回问题列表（空数组表示通过）。 */
async function checkConsumer(
	consumer: Consumer,
	sharedManifest: PackageManifest,
	log: (message: string) => void,
): Promise<string[]> {
	const { dir, command, tools } = consumer;
	if (command === undefined && (tools ?? []).length === 0) {
		return [`${dir}: 消费方登记既没有 command 也没有非空 tools，无法验收发布物`];
	}
	const packageDir = join(repoRoot, dir);
	const problems: string[] = [];
	let sourceManifest: PackageManifest;
	try {
		sourceManifest = readJson(join(packageDir, "package.json"));
	} catch (error) {
		return [`${dir}: 无法读取或解析源 package.json：${(error as Error).message}`];
	}
	const packageName = sourceManifest.name;
	if (typeof packageName !== "string" || packageName === "") {
		return [`${dir}: 源 package.json 缺少 name`];
	}

	// GitHub Windows runner 的 TMP 可能是 8.3 短路径；先取真实长路径，避免后续 spec 带入 `~`。
	const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), `pi-packed-shared-${dir}-`)));
	const agentDir = join(tempRoot, "agent");
	try {
		const pack = await runPnpm(["--filter", dir, "pack", "--json", "--pack-destination", tempRoot], {
			cwd: repoRoot,
			timeoutMs: PACK_TIMEOUT_MS,
		});
		let packResult: PackResult;
		try {
			packResult = JSON.parse(pack.stdout.trim()) as PackResult;
		} catch (error) {
			throw new StepError(`pnpm pack --json 输出无法解析：${(error as Error).message}\n${pack.stdout.trim()}`);
		}
		const packedTarballPath = packResult.filename;
		if (typeof packedTarballPath !== "string" || !existsSync(packedTarballPath)) {
			throw new StepError(`pnpm pack --json 没有给出存在的 tarball：${String(packedTarballPath)}`);
		}
		const tarballPath = realpathSync.native(packedTarballPath);

		const manifestProblems = validatePackedShared(packResult, sourceManifest, sharedManifest);
		problems.push(...manifestProblems.map((problem) => `${dir}: ${problem}`));
		if (manifestProblems.length > 0) return problems;

		const packed = new Set(packFiles(packResult));
		const missingSources = collectConsumerFiles(packageDir).filter((path) => !packed.has(path));
		for (const path of missingSources) {
			problems.push(`${dir}: tarball 缺少消费方源码 "${path}"（接入共享包后漏打包）`);
		}
		if (problems.length > 0) return problems;
		log(`tarball 通过：${basename(tarballPath)} 含共享包与全部消费方源码`);

		// `npm:<name>@file:<native-path>`：pi 从 settings 重新解析包名来定位安装目录，
		// 只写 `npm:file:<native-path>` 时它会把整个 file spec 当成包名，每次启动都重装且永不加载。
		// 原生路径不做 URL percent-encoding：npm 不会解码路径中的 `%7E` 等转义，会因此找不到文件。
		const installSpec = buildPackedInstallSpec(packageName, tarballPath);
		const installArgs = ["--filter", dir, "exec", "pi", "install", installSpec];
		const installOptions = {
			cwd: repoRoot,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
			timeoutMs: INSTALL_TIMEOUT_MS,
		} as const;
		if (consumer.expectInstallRejectionOn?.includes(process.platform) === true) {
			let rejection: unknown;
			try {
				await runPnpm(installArgs, installOptions);
			} catch (error) {
				rejection = error;
			}
			if (rejection === undefined) {
				throw new StepError(`pi install 在 ${process.platform} 上意外成功；os 安装限制可能已失效`);
			}
			const message = rejection instanceof Error ? rejection.message : String(rejection);
			if (!message.includes("EBADPLATFORM") || !message.includes("!win32")) {
				throw new StepError(`预期 pi install 因 EBADPLATFORM !win32 被拒绝，实际错误：\n${message}`);
			}
			log(`安装按预期被拒绝：${packageName} 在 ${process.platform} 上不兼容（EBADPLATFORM !win32）`);
			return [];
		}
		const install = await runPnpm(installArgs, installOptions);
		const installedManifest = join(agentDir, "npm", "node_modules", packageName, "package.json");
		if (!existsSync(installedManifest)) {
			const output = [install.stdout, install.stderr].filter(Boolean).join("\n").trim();
			throw new StepError(`pi install 退出码 0 但没有装到 ${installedManifest}：\n${output}`);
		}
		log(`安装通过：${packageName} 装入隔离 agent 目录 ${join(agentDir, "npm", "node_modules", packageName)}`);

		if (command !== undefined) {
			await assertExtensionLoaded({ filterDir: dir, packageName, agentDir, command, log });
		}
		if (tools !== undefined && tools.length > 0) {
			await assertToolsLoaded({ filterDir: dir, packageName, agentDir, tools, probeDir: tempRoot, log });
		}
		return [];
	} catch (error) {
		problems.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
		return problems;
	} finally {
		// pack / install / RPC 的子进程树都已在各自的超时路径上等强杀完成后才抛错，这里删目录安全。
		rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** 声明了 bundled 共享包却不在 `CONSUMERS` 里，等于没人验收它的发布物。 */
function unregisteredConsumers(target: string): string[] {
	const problems: string[] = [];
	for (const dir of readWorkspaceDirs(repoRoot, { target })) {
		if (CONSUMERS.some((consumer) => consumer.dir === dir)) continue;
		const manifestPath = join(repoRoot, dir, "package.json");
		if (!existsSync(manifestPath)) continue;
		let manifest: PackageManifest;
		try {
			manifest = readJson(manifestPath);
		} catch {
			// 解析失败由其它 manifest 检查报告，这里不重复报错。
			continue;
		}
		const bundled = manifest.bundleDependencies ?? manifest.bundledDependencies;
		if (Array.isArray(bundled) && bundled.includes(SHARED_PACKAGE)) {
			problems.push(
				`${dir}: 声明了 bundleDependencies "${SHARED_PACKAGE}"，但 scripts/checks/packed-shared.ts ` +
					"没有登记它的命令/工具探针，发布物不会被验收",
			);
		}
	}
	return problems;
}

/** 命令行参数只接受一个消费方目录；非消费方打印 skip 并成功。 */
function selectConsumers(argv: string[]): Consumer[] {
	if (argv.length === 0) return CONSUMERS;
	const target = resolve(repoRoot, argv[0]);
	const consumer = CONSUMERS.find((entry) => resolve(repoRoot, entry.dir) === target);
	if (consumer !== undefined) return [consumer];
	console.log(
		`跳过：${argv[0]} 不是带 bundled 共享包的消费方（已登记：${CONSUMERS.map((entry) => entry.dir).join(", ")}）`,
	);
	return [];
}

export async function runPackedShared(args: string[], target: string): Promise<number> {
	if (target !== "." && args.length > 0) {
		console.error("packed-shared 的位置参数不能与非全仓 --target 同时使用");
		return 1;
	}
	const selectedArgs = args.length === 0 && target !== "." ? [target] : args;
	const problems = unregisteredConsumers(target);
	const consumers = selectConsumers(selectedArgs);
	const log = (message: string): void => console.log(message);

	// 必需文件由共享包自己的 exports 派生，checker 不再维护导出清单。
	// 只检查真的选到消费方时才读：非消费方的 skip 调用保持 no-op。
	let sharedManifest: PackageManifest | undefined;
	if (consumers.length > 0) {
		try {
			sharedManifest = readJson(join(repoRoot, "pi-shared", "package.json"));
		} catch (error) {
			problems.push(`pi-shared: 无法读取或解析 package.json：${(error as Error).message}`);
		}
	}

	if (sharedManifest !== undefined) {
		for (const consumer of consumers) {
			problems.push(...(await checkConsumer(consumer, sharedManifest, log)));
		}
	}

	if (problems.length > 0) {
		console.error("打包发布物检查失败（规范：docs/guides/pi-package-spec.md 的「Internal Library」）：");
		for (const problem of problems) console.error(`  - ${problem}`);
		return 1;
	}
	if (consumers.length > 0) {
		console.log(
			`打包发布物检查通过：${consumers.map((entry) => `${entry.dir} → ${probeLabel(entry)}`).join("、")} ` +
				"的 tarball 都带上了共享包与全部导出目标，pack 与平台预期的 install 验收通过；成功安装平台上的命令/工具探针由真实 pi 进程从安装目录加载。",
		);
	}
	return 0;
}

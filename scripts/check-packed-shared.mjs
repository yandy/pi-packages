#!/usr/bin/env node
/**
 * 发布物验收：把消费方的真实 tarball 装进隔离的 agent 目录，再用真实 `pi` 进程确认扩展命令
 * 确实被加载。检查项与理由见 docs/guides/pi-package-spec.md 的「Internal Library」与
 * docs/superpowers/specs/2026-12-01-private-workspace-shared-package-design.md §4。
 *
 * 为什么不能只跑单测：workspace 链接让 `import "@yandy0725/pi-shared/model"` 在开发树里永远解析
 * 得到，缺 `bundleDependencies`、漏打包源码、宿主副本混进 tarball 这些问题只有装出来的包才会
 * 暴露；而 `pnpm pack` 成功本身也不证明扩展能加载——所以最后一步必须让 pi 自己报告命令。
 *
 * 用法：
 *   node scripts/check-packed-shared.mjs               # 依次检查全部消费方
 *   node scripts/check-packed-shared.mjs pi-subagents  # 只检查一个目录，非消费方 no-op
 *
 * 全程不写包目录、不碰真实 agent 配置：tarball 与 `PI_CODING_AGENT_DIR` 都在 mkdtemp 目录里，
 * 结束（含失败）后删除；不调用模型，也从不读取凭据或会话文件。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { validatePackedShared } from "./lib/packed-shared.mjs";
import { SHARED_PACKAGE } from "./lib/shared-deps.mjs";
import { readWorkspaceDirs } from "./lib/workspaces.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 消费方目录 → 该扩展注册的命令名。
 *
 * 命令必须由扩展自己 `pi.registerCommand()` 注册：只有它出现在 `get_commands` 里，才能证明
 * tarball 里的入口被 jiti 真正执行过（模块解析失败时进程不会注册任何命令）。
 */
const CONSUMERS = [
	{ dir: "pi-subagents", command: "subagents:settings" },
	{ dir: "pi-vision-tools", command: "vision" },
];

const PACK_TIMEOUT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const RPC_DEADLINE_MS = 2 * 60_000;
const EXIT_GRACE_MS = 15_000;

/** 子步骤失败的统一错误类型：带命令与输出，错误信息直接进报告。 */
class StepError extends Error {}

/** Windows 上 `pnpm` 是 `.cmd`/`.exe` 包装，Node 20+ 不允许无 shell 直接 spawn `.cmd`。 */
function spawnPnpmSync(args, options) {
	return spawnSync("pnpm", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		...options,
		shell: process.platform === "win32",
	});
}

/** 跑一条会失败的 pnpm 命令；非零退出或 spawn 失败都转成 StepError。 */
function runPnpm(args, options) {
	const result = spawnPnpmSync(args, options);
	if (result.error !== undefined) {
		throw new StepError(`无法执行 pnpm ${args.join(" ")}：${result.error.message}`);
	}
	if (result.status !== 0) {
		const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
		throw new StepError(`pnpm ${args.join(" ")} 退出码 ${result.status}：\n${output}`);
	}
	return result;
}

/** 消费方 `index.ts` 与 `src/` 下所有文件（tarball 内用正斜杠路径）。 */
function collectConsumerFiles(packageDir) {
	const files = [];
	if (existsSync(join(packageDir, "index.ts"))) files.push("index.ts");
	const srcDir = join(packageDir, "src");
	if (!existsSync(srcDir)) return files;
	const walk = (dir) => {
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

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

/** pack JSON 里 tarball 的路径（`pnpm pack --json` 给绝对路径）。 */
function packFiles(packResult) {
	return (packResult.files ?? []).flatMap((entry) => (typeof entry?.path === "string" ? [entry.path] : []));
}

/** Windows 大小写不敏感，且 `..` 前缀比较要避开 `root2` 命中 `root` 的情况。 */
function isInside(parent, child) {
	const normalizedParent = resolve(parent);
	const normalizedChild = resolve(child);
	if (normalizedChild === normalizedParent) return true;
	const prefix = normalizedParent.endsWith(sep) ? normalizedParent : `${normalizedParent}${sep}`;
	const [left, right] =
		process.platform === "win32"
			? [normalizedChild.toLowerCase(), prefix.toLowerCase()]
			: [normalizedChild, prefix];
	return left.startsWith(right);
}

/** 等待子进程退出；超时返回 false，由调用方决定是否强杀。 */
function waitForExit(child, timeoutMs) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
	return new Promise((resolveExit) => {
		const timer = setTimeout(() => {
			child.off("exit", onExit);
			resolveExit(false);
		}, timeoutMs);
		const onExit = () => {
			clearTimeout(timer);
			resolveExit(true);
		};
		child.once("exit", onExit);
	});
}

/** 连子进程组一起杀掉，避免 `pnpm exec` 留下的 pi 进程占着临时目录。 */
function killTree(child) {
	if (child.pid === undefined) return;
	if (process.platform === "win32") {
		spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
		return;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

/** 启动 `pnpm --filter <dir> exec pi …`：与安装步骤同一套解析，避免直接拼平台相关的 bin shim。 */
function spawnPi(packageDir, extraArgs, env) {
	const child = spawn("pnpm", ["--filter", packageDir, "exec", "pi", ...extraArgs], {
		cwd: repoRoot,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		// POSIX 下建独立进程组，超时能整组回收；Windows 走 taskkill /T。
		detached: process.platform !== "win32",
		shell: process.platform === "win32",
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	return { child, output: () => ({ stdout, stderr }) };
}

/**
 * 用真实 pi 进程取一次 `get_commands`，断言目标命令来自安装树里的扩展。
 *
 * 成功判据是正向的：`success === true`、命令存在、`source === "extension"`、`sourceInfo.path`
 * 落在隔离 agent 的安装目录内。任何一项缺失都算失败——「进程没报错」不能证明扩展加载了。
 */
async function assertExtensionLoaded({ filterDir, packageName, agentDir, command, log }) {
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	const { child, output } = spawnPi(filterDir, ["--mode", "rpc", "--no-session"], env);
	const requestId = "packed-shared-get-commands";

	try {
		const response = await new Promise((resolveResponse, rejectResponse) => {
			let buffered = "";
			const cleanup = () => {
				clearTimeout(deadline);
				child.off("error", onError);
				child.off("close", onClose);
			};
			const fail = (error) => {
				cleanup();
				rejectResponse(error);
			};
			/** 处理一行 stdout；命中目标响应时解析并返回 true。 */
			const consumeLine = (raw) => {
				const line = raw.trim();
				if (line === "") return false;
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					// npm / pnpm 的前置输出会混进 stdout，忽略即可，但不算拿到响应。
					return false;
				}
				if (message?.id !== requestId || message?.type !== "response") return false;
				cleanup();
				resolveResponse(message);
				return true;
			};
			const onError = (error) => fail(new StepError(`pi RPC 进程启动失败：${error.message}`));
			const onClose = (code) => {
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
					new StepError(
						`pi RPC 在 ${RPC_DEADLINE_MS / 1000}s 内没有返回 get_commands 响应：\n${output().stderr.trim()}`,
					),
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

			child.stdin.write(`${JSON.stringify({ id: requestId, type: "get_commands" })}\n`);
		});

		if (response.success !== true) {
			throw new StepError(`get_commands 返回 success !== true：${JSON.stringify(response)}`);
		}
		const commands = response.data?.commands;
		if (!Array.isArray(commands)) {
			throw new StepError(`get_commands 响应缺少 data.commands：${JSON.stringify(response.data)}`);
		}
		const found = commands.find((entry) => entry?.name === command);
		if (found === undefined) {
			const names = commands.map((entry) => entry?.name).filter(Boolean).join(", ");
			throw new StepError(
				`安装后的 ${packageName} 没有注册命令 "${command}"：tarball 里的扩展没有被加载` +
					`（当前命令：${names || "无"}）`,
			);
		}
		if (found.source !== "extension") {
			throw new StepError(`命令 "${command}" 的 source 是 "${found.source}"，应为 "extension"`);
		}
		const sourcePath = found.sourceInfo?.path;
		if (typeof sourcePath !== "string") {
			throw new StepError(`命令 "${command}" 缺少 sourceInfo.path：${JSON.stringify(found.sourceInfo)}`);
		}
		const installRoot = join(agentDir, "npm");
		if (!isInside(installRoot, sourcePath)) {
			throw new StepError(
				`命令 "${command}" 来自安装树之外：${sourcePath}（期望位于 ${installRoot}）`,
			);
		}
		log(`RPC 加载通过：命令 "${command}" 由 ${sourcePath} 注册`);
	} finally {
		if (child.stdin.writable) child.stdin.end();
		const exited = await waitForExit(child, EXIT_GRACE_MS);
		if (!exited) killTree(child);
	}
}

/** 单个消费方的完整验收；返回问题列表（空数组表示通过）。 */
async function checkConsumer({ dir, command }, log) {
	const packageDir = join(repoRoot, dir);
	const problems = [];
	let sourceManifest;
	try {
		sourceManifest = readJson(join(packageDir, "package.json"));
	} catch (error) {
		return [`${dir}: 无法读取或解析源 package.json：${error.message}`];
	}
	const packageName = sourceManifest.name;
	if (typeof packageName !== "string" || packageName === "") {
		return [`${dir}: 源 package.json 缺少 name`];
	}

	const tempRoot = mkdtempSync(join(tmpdir(), `pi-packed-shared-${dir}-`));
	const agentDir = join(tempRoot, "agent");
	try {
		const pack = runPnpm(["--filter", dir, "pack", "--json", "--pack-destination", tempRoot], {
			cwd: repoRoot,
			timeout: PACK_TIMEOUT_MS,
		});
		let packResult;
		try {
			packResult = JSON.parse(pack.stdout.trim());
		} catch (error) {
			throw new StepError(`pnpm pack --json 输出无法解析：${error.message}\n${pack.stdout.trim()}`);
		}
		const tarballPath = packResult.filename;
		if (typeof tarballPath !== "string" || !existsSync(tarballPath)) {
			throw new StepError(`pnpm pack --json 没有给出存在的 tarball：${String(tarballPath)}`);
		}

		const manifestProblems = validatePackedShared(packResult, sourceManifest);
		problems.push(...manifestProblems.map((problem) => `${dir}: ${problem}`));
		if (manifestProblems.length > 0) return problems;

		const packed = new Set(packFiles(packResult));
		const missingSources = collectConsumerFiles(packageDir).filter((path) => !packed.has(path));
		for (const path of missingSources) {
			problems.push(`${dir}: tarball 缺少消费方源码 "${path}"（接入共享包后漏打包）`);
		}
		if (problems.length > 0) return problems;
		log(`tarball 通过：${basename(tarballPath)} 含共享包与全部消费方源码`);

		// `npm:<name>@<file-url>`：pi 从 settings 重新解析包名来定位安装目录，
		// 只写 `npm:<file-url>` 时它会把整个 file URL 当成包名，每次启动都重装且永不加载。
		// 带上包名后安装路径与直接装 tarball 完全一致（同一份 file URL、同一个 npm 前缀）。
		const installSpec = `npm:${packageName}@${pathToFileURL(tarballPath).href}`;
		const install = runPnpm(["--filter", dir, "exec", "pi", "install", installSpec], {
			cwd: repoRoot,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
			timeout: INSTALL_TIMEOUT_MS,
		});
		const installedManifest = join(agentDir, "npm", "node_modules", packageName, "package.json");
		if (!existsSync(installedManifest)) {
			const output = [install.stdout, install.stderr].filter(Boolean).join("\n").trim();
			throw new StepError(`pi install 退出码 0 但没有装到 ${installedManifest}：\n${output}`);
		}
		log(`安装通过：${packageName} 装入隔离 agent 目录 ${join(agentDir, "npm", "node_modules", packageName)}`);

		await assertExtensionLoaded({ filterDir: dir, packageName, agentDir, command, log });
		return [];
	} catch (error) {
		problems.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
		return problems;
	} finally {
		rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** 声明了 bundled 共享包却不在 `CONSUMERS` 里，等于没人验收它的发布物。 */
function unregisteredConsumers() {
	const problems = [];
	for (const dir of readWorkspaceDirs(repoRoot)) {
		if (CONSUMERS.some((consumer) => consumer.dir === dir)) continue;
		const manifestPath = join(repoRoot, dir, "package.json");
		if (!existsSync(manifestPath)) continue;
		let manifest;
		try {
			manifest = readJson(manifestPath);
		} catch {
			// 解析失败由其它 manifest 检查报告，这里不重复报错。
			continue;
		}
		const bundled = manifest.bundleDependencies ?? manifest.bundledDependencies;
		if (Array.isArray(bundled) && bundled.includes(SHARED_PACKAGE)) {
			problems.push(
				`${dir}: 声明了 bundleDependencies "${SHARED_PACKAGE}"，但 scripts/check-packed-shared.mjs ` +
					"没有登记它的命令映射，发布物不会被验收",
			);
		}
	}
	return problems;
}

/** 命令行参数只接受一个消费方目录；非消费方打印 skip 并成功。 */
function selectConsumers(argv) {
	if (argv.length === 0) return CONSUMERS;
	const target = resolve(repoRoot, argv[0]);
	const consumer = CONSUMERS.find((entry) => resolve(repoRoot, entry.dir) === target);
	if (consumer !== undefined) return [consumer];
	console.log(
		`跳过：${argv[0]} 不是带 bundled 共享包的消费方（已登记：${CONSUMERS.map((entry) => entry.dir).join(", ")}）`,
	);
	return [];
}

async function main() {
	const problems = unregisteredConsumers();
	const consumers = selectConsumers(process.argv.slice(2));
	const log = (message) => console.log(message);

	for (const consumer of consumers) {
		problems.push(...(await checkConsumer(consumer, log)));
	}

	if (problems.length > 0) {
		console.error(
			"打包发布物检查失败（规范：docs/guides/pi-package-spec.md 的「Internal Library」）：",
		);
		for (const problem of problems) console.error(`  - ${problem}`);
		process.exitCode = 1;
		return;
	}
	if (consumers.length > 0) {
		console.log(
			`打包发布物检查通过：${consumers.map((entry) => `${entry.dir} → ${entry.command}`).join("、")} ` +
				"的 tarball 都带上了共享包，并由真实 pi 进程从安装目录加载到目标命令。",
		);
	}
}

await main();

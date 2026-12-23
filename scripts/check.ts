#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runDevDeps } from "./checks/dev-deps.ts";
import { runHostDeps } from "./checks/host-deps.ts";
import { runLicense } from "./checks/license.ts";
import { runPackedShared } from "./checks/packed-shared.ts";
import { runSharedDeps } from "./checks/shared-deps.ts";
import { resolveCheckTarget } from "./lib/check-target.ts";

type CheckRunner = (args: string[], target: string) => Promise<number>;

const checkRunners: readonly (readonly [string, CheckRunner])[] = [
	["dev-deps", runDevDeps],
	["host-deps", runHostDeps],
	["license", runLicense],
	["shared-deps", runSharedDeps],
	["packed-shared", runPackedShared],
];

const runners = new Map<string, CheckRunner>([["all", runAllChecks], ...checkRunners]);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `用法：node scripts/check.ts <subcommand> [--target <workspace-dir>] [args...]

subcommands:
  all                         依次运行下列五项检查，失败即停止
  dev-deps                    检查共享 devDependencies 与 catalog 声明
  host-deps                   检查宿主提供包的依赖声明与 import
  license                     检查 LICENSE 约定
  shared-deps                 检查私有共享包依赖对
  packed-shared [package-dir] 真实打包、隔离安装并通过 RPC 验收共享包

--target 省略时检查全仓；传入 "." 时相对当前工作目录解析。
packed-shared 的 package-dir 位置参数保留给发布流程，不能与非全仓 --target 同时使用。`;

async function runAllChecks(_args: string[], target: string): Promise<number> {
	for (const [name, runner] of checkRunners) {
		console.log(`\n== check:${name} ==`);
		const status = await runner([], target);
		if (status !== 0) return status;
	}
	return 0;
}

interface TargetArgs {
	args: string[];
	rawTarget?: string;
}

function extractTargetArg(args: string[]): TargetArgs {
	const index = args.indexOf("--target");
	if (index === -1) return { args };
	if (args.lastIndexOf("--target") !== index) throw new Error("--target 只能出现一次");
	const rawTarget = args[index + 1];
	if (rawTarget === undefined || rawTarget.startsWith("--")) {
		throw new Error("--target 缺少 workspace 目录");
	}
	return {
		args: [...args.slice(0, index), ...args.slice(index + 2)],
		rawTarget,
	};
}

async function main(args: string[]): Promise<number> {
	const [subcommand, ...rest] = args;
	if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
		console.log(USAGE);
		return 0;
	}

	const runner = runners.get(subcommand);
	if (runner === undefined) {
		console.error(`未知检查子命令：${subcommand}\n\n${USAGE}`);
		return 1;
	}

	let target: string;
	let runnerArgs: string[];
	try {
		const extracted = extractTargetArg(rest);
		runnerArgs = extracted.args;
		target = resolveCheckTarget(repoRoot, process.cwd(), extracted.rawTarget);
	} catch (error) {
		console.error(`${(error as Error).message}\n\n${USAGE}`);
		return 1;
	}

	return runner(runnerArgs, target);
}

process.exitCode = await main(process.argv.slice(2));

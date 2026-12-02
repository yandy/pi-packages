#!/usr/bin/env node
import { runDevDeps } from "./checks/dev-deps.ts";
import { runHostDeps } from "./checks/host-deps.ts";
import { runLicense } from "./checks/license.ts";
import { runPackedShared } from "./checks/packed-shared.ts";
import { runSharedDeps } from "./checks/shared-deps.ts";

type CheckRunner = (args: string[]) => Promise<number>;

const runners = new Map<string, CheckRunner>([
	["dev-deps", runDevDeps],
	["host-deps", runHostDeps],
	["license", runLicense],
	["shared-deps", runSharedDeps],
	["packed-shared", runPackedShared],
]);

const USAGE = `用法：node scripts/check.ts <subcommand> [args...]

subcommands:
  dev-deps                    检查共享 devDependencies 与 catalog 声明
  host-deps                   检查宿主提供包的依赖声明与 import
  license                     检查全仓 LICENSE 约定
  shared-deps                 检查私有共享包依赖对
  packed-shared [package-dir...]
                              真实打包、隔离安装并通过 RPC 验收共享包`;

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
	return runner(rest);
}

process.exitCode = await main(process.argv.slice(2));

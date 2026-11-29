# pnpm 迁移验收记录

**日期:** 2026-11-29
**范围:** 分支 `pnpm-migration`（worktree `.worktrees/pnpm-migration`）
**设计:** [docs/superpowers/specs/2026-11-29-pnpm-migration-design.md](../specs/2026-11-29-pnpm-migration-design.md)
**环境:** Windows（笔记本），Node v26.13.1，pnpm 12.23.0

## 1. 检查命令

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | ✅ 9 个包全 Done |
| `pnpm run lint` | ✅ 全绿（biome 报 `biome.json` 的 `$schema` 2.5.0 与已装 2.6.9 不一致的提示，属既有状态） |
| `pnpm run check:host-deps` | ✅ 9 个 workspace 通过 |
| `pnpm run check:license` | ✅ 9 个 workspace 通过 |
| `pnpm test`（默认 forks 池，沙箱外） | ✅ 9 个包全绿（串行） |
| `test:windows` | 已删除：实测 `pi-context-insight` 在 Windows 上全绿，该脚本只是 workspace 清单的第二份拷贝 + 一个历史遗留的排除项；Windows CI 步骤现在直接跑 `pnpm test` |
| `koffi` 原生插件加载 | ✅ `pnpm --filter pi-sandbox exec node -e "require('koffi')"` → 可加载 |
| lockfile 同步闸门 | ✅ 手改 `pi-notify` 一个依赖后 `pnpm install --frozen-lockfile` → `ERR_PNPM_OUTDATED_LOCKFILE`（指出 `@types/node (lockfile: catalog:, manifest: ^26.0.0)`）；还原后 `pnpm install --lockfile-only --frozen-lockfile` 通过 |

### 沙箱限制（本次执行环境）

本次迁移是在 pi-sandbox 的 `workspace-write` 模式下执行的，两条与 pnpm 无关的沙箱缺陷挡住了它做不了的事，已分别开 issue：

- **#307**：沙箱内 `pnpm install`（isolated 布局）会让 pnpm 崩溃（`thread 'early-link-N' has overflowed its stack`）。同一 toy 项目在沙箱外正常。因此 `pnpm install` 由人在沙箱外执行。
- **#308**：沙箱内 Node 的**异步** `child_process.spawn` 带管道时 `EPERM`，导致 vitest 的 forks 池起不来。因此 `pnpm test` 必须在沙箱外跑；沙箱内只能用 `--pool=threads` 跑单文件（无子进程的用例）。

**因此 `pnpm test` 的全量结果以沙箱外或 CI 首个 PR run 为准。本次已在沙箱外跑过：绿。**

### 并发度：npm 串行，pnpm 默认并发

`npm run test --workspaces` 是**串行**，`pnpm -r run test` 默认并发（`workspace-concurrency` = min(4, 核数)）。第一次沙箱外跑 `pnpm test` 时红了两个用例，都是贴着 vitest 默认 5s `testTimeout` 的：

- `pi-coding-tools/tests/extension-factory.test.ts` > does not call action methods during factory load → 5774ms > 5000ms
- `pi-notify/tests/windows-toast.test.ts`（已知的 5s/10s 边界：`spawnSync` 给了 10s，vitest 默认只给 5s）

两个用例单独跑都在 5s 内。修法是恢复 npm 的串行语义：`pnpm -r --workspace-concurrency=1 --stream run test`（`--stream` 另兼顾颜色，见下）。复验：9 个包全绿。

### 颜色

pnpm 会接管子进程输出（前缀 + `│` 缩进），vitest 拿到的是管道而不是 TTY，于是不再上色。`--stream` 让 pnpm 自己打印输出，按文档此时它会给子进程设 `FORCE_COLOR=1`，颜色恢复。

## 2. 发布产物与已发布版本比对

方法：本地 `pnpm --filter <pkg> pack`，与 registry 上同版本 tarball 比对文件清单与 manifest 的 `version` / `dependencies` / `peerDependencies` / `files`。

| 包 | 文件数（发布 / 本地） | 文件清单 | 四个字段 | manifest 残留 `catalog:` |
|---|---|---|---|---|
| `pi-notify@0.2.0` | 11 / 11 | 一致 | 全部一致 | 无 |
| `pi-web-tools@1.0.0` | 17 / 17 | 一致 | 全部一致 | 无 |
| `pi-coding-tools@1.0.0` | 21 / 21 | 一致 | 全部一致 | 无 |

结论：**ALL EQUAL**（`catalog:` 在打包时已被替换成具体版本，发布清单无残留）。

## 3. LICENSE 由 pnpm 负责（删除复制机制的依据）

- 删掉 9 个包的 `prepack` / `postpack` 钩子与 `scripts/license.mjs` 之后，逐个 `pnpm --filter <pkg> pack`：**9 个 tarball 全部含 `package/LICENSE`，哈希与根 `LICENSE` 逐字相同**。
- `pnpm run check:license` 保留的断言（根 `license` 与 `LICENSE` 正文一致、各包 `license` 与根一致、包内无许可副本）全绿。
- 上游文档依据：`pnpm publish` 打包工作区内的包时会自动带上工作区根 `LICENSE`（包内有自己的许可文件时除外）。

复核方式：发布前抽一个包 `pnpm pack` 看 `package/LICENSE`。若上游改掉这个行为，这项会静默失效——因此验收不只看 CI 绿。

## 4. 依赖漂移表（`package-lock.json` → `pnpm-lock.yaml`）

| 项 | 数量 |
|---|---|
| npm 侧包名数 / pnpm 侧包名数 | 365 / 379 |
| 只在 npm 侧 | 4（`@emnapi/core`、`@emnapi/wasi-threads`、`@napi-rs/wasm-runtime`、`@tybys/wasm-util`；pnpm 侧换成了同一能力集的其它解析） |
| 只在 pnpm 侧 | 18（含 `pnpm@12.23.0` 与 `@pnpm/exe.*`：pnpm 把自身版本纳入 lockfile；其余为传递依赖换代） |
| 版本不同 | 84，绝大多数是同一主版本内的补丁/次版本前进（AWS SDK、biome 2.6.8→2.6.9 等） |

主版本变化 3 项，全部是传递依赖：

| 包 | npm → pnpm | 上游来源 |
|---|---|---|
| `@emnapi/runtime` | `1.11.3` + `2.0.0-beta.2` → `1.11.3` | pnpm 侧收敛到单一版本（beta 不再被解析） |
| `@hono/node-server` | `1.19.14` → `2.1.11` | `@modelcontextprotocol/sdk@1.32.2`（pi-web-tools 的直接依赖） |
| `content-disposition` | `1.1.0` → `2.0.1` | express 栈（传递） |

宿主提供包必须保持的硬约束：**`@earendil-works/pi-ai` / `pi-coding-agent` / `pi-tui` 均为 `1.5.0`** ✅（manifest 里是精确版本，不受解析漂移影响）。

## 5. 删掉的三项检测，替代保证与实测证据

| 删掉的检测 | 现在的保证 | 实测证据 |
|---|---|---|
| CI `lockfile-sync` job | 两个 test job 的 `pnpm install --frozen-lockfile` | 本记录第 1 节的「lockfile 同步闸门」：手改依赖即 `ERR_PNPM_OUTDATED_LOCKFILE` |
| `check:dev-deps` 脚本 + CI 步骤 | catalog 统一版本 + isolated 解析强制声明 | `pnpm-workspace.yaml` 的 `catalog` 是唯一版本来源；依赖未声明时包内脚本会 `command not found`（isolated 布局下不会从根 hoist） |
| LICENSE 复制机制（钩子 + 脚本 + gitignore 规则） | `pnpm pack` 自动带工作区根 LICENSE | 本记录第 3 节：9/9 tarball 含同哈希 LICENSE |
| 根 scripts 的 5 处 `--if-present` | `pnpm -r run` 对没该脚本的包自动跳过 | 探针实测（`pnpm -r run test` 在缺脚本的项目上 exit 0）；本次 `pnpm run typecheck` / `pnpm run lint` 在 9 包上全绿 |
| `test:windows` 脚本（含 9 个 `-w` 的包清单） | Windows CI 直接跑 `pnpm test`（9 个包） | 沙箱外 `pnpm test` 在 Windows 上 9 包全绿，包括原被排除的 `pi-context-insight` |
| CI 两处 ast-grep `require.resolve` 断言 | `pi-coding-tools/tests/ast-grep/binary.test.ts`（解析逻辑单测） | 单测 RED→GREEN；真实 node 进程下 `findAstGrepPathSync()` 从 `null` 变为 55MB 真二进制路径 |

## 6. 本次未覆盖 / 后续

- **`pnpm publish` + OIDC trusted publishing** 只有真实发版才能验证。首次发版需盯 publish job；失败时按设计文档只回退 publish 步骤到 `npm publish`。
- **#307 / #308**：沙箱内 `pnpm install` 与 vitest forks 池不可用，与本次迁移无关但会影响同样使用 pi-sandbox 的贡献者。

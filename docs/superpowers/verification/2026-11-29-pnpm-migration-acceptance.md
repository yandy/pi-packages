# pnpm 迁移验收记录

**日期:** 2026-11-29
**范围:** 分支 `pnpm-migration`（worktree `.worktrees/pnpm-migration`）
**设计:** [docs/superpowers/specs/2026-11-29-pnpm-migration-design.md](../specs/2026-11-29-pnpm-migration-design.md)
**环境:** Windows（笔记本），Node v26.13.1，pnpm 12.23.0

## 0. 状态总览

| 验收项 | 状态 | 证据 / 原因 |
|---|---|---|
| `pnpm install`（沙箱外） | ✅ | 260 个 virtual store 目录、`node_modules/.bin` 就位 |
| `pnpm run typecheck` | ✅ | 9 个包全 Done |
| `pnpm run lint` | ✅ | 全绿（biome 提示 `biome.json` 的 `$schema` 2.5.0 与已装 2.6.9 不一致，属既有状态） |
| `pnpm run check:dev-deps` / `check:host-deps` / `check:license` | ✅ | 三条均通过；两条证伪用例见 §5 |
| `pnpm test`（沙箱外，串行跑 9 包） | ✅ | 人执行，9 包全绿 |
| ast-grep 两个 integration 套件**实际执行**（非 skip） | ⏳ | 沙箱内 forks 池不可用（#308）；「二进制缺失时静默 skip」已由 `pi-coding-tools/tests/ast-grep/binary.test.ts` 的端到端断言兜住，reporter 计数以 CI 首个 run 为准 |
| `pnpm install --frozen-lockfile` 成功 | ⏳ | 人在沙箱外跑的是 `pnpm install`；锁文件一致性另由 `pnpm install --lockfile-only --frozen-lockfile` 通过证明，完整安装的绿以 CI 首个 run 为准 |
| lockfile 与 manifest 不同步时安装必须失败 | ✅ | 手改一个依赖 → `ERR_PNPM_OUTDATED_LOCKFILE` |
| 发布产物与 registry 同版本一致 | ✅ | 3 个包 ALL EQUAL（§3） |
| 9 个 tarball 都带根 LICENSE | ✅ | 9/9 哈希一致（§4） |
| 依赖漂移逐条判断 | ✅ | 见附录 A（84 项全列，主机包仍 1.5.0；3 项主版本变化逐一判断） |
| 沙箱内 `pnpm install` 冒烟（`workspace-write`） | ⛔ | 沙箱缺陷 #307：pnpm 栈溢出，**未通过**，不是本次迁移引入 |
| `pnpm publish` + OIDC trusted publishing | ⏳ | 只有真实发版能验证（设计里明确延期） |

## 1. 执行环境的两条沙箱限制（与本次迁移无关，已开 issue）

- **#307**：沙箱内 `pnpm install`（isolated 布局）会让 pnpm 崩溃（`thread 'early-link-N' has overflowed its stack`，exit `0xC00000FD`）。同一 toy 项目在沙箱外正常。因此 `pnpm install` 由人在沙箱外执行。
- **#308**：沙箱内 Node 的**异步** `child_process.spawn` 带 `stdio: 'pipe'` 时 `EPERM`，导致 vitest 的 forks 池起不来。因此 `pnpm test` 只能在沙箱外跑；沙箱内只能用 `--pool=threads` 跑单文件（无子进程的用例）。

两者都导致上表里两个 ⏳ 长尾项，它们是环境限制而非实现缺陷。

## 2. 并发度与颜色（迁移带来的两处行为差异，已修）

- **并发**：`npm run test --workspaces` 是串行，`pnpm -r run test` 默认并发（`workspace-concurrency` = min(4, 核数)）。首次沙箱外跑时红了两个贴着 vitest 默认 5s `testTimeout` 的用例：`pi-coding-tools/tests/extension-factory.test.ts`（5774ms）、`pi-notify/tests/windows-toast.test.ts`（已知的 5s/10s 边界）。修法：恢复 npm 的串行语义 → `pnpm -r --workspace-concurrency=1 --stream run test`。复验：9 包全绿。
- **颜色**：pnpm 接管子进程输出（前缀 + `│` 缩进），vitest 拿到的是管道，于是不上色。`--stream` 让 pnpm 自己打印输出，此时它给子进程设 `FORCE_COLOR=1`，颜色恢复（已由人确认）。

## 3. 发布产物与已发布版本比对

方法：本地 `pnpm --filter <pkg> pack`，与 registry 上同版本 tarball 比对文件清单与 manifest 的 `version` / `dependencies` / `peerDependencies` / `files`。

| 包 | 文件数（发布 / 本地） | 文件清单 | 四个字段 | manifest 残留 `catalog:` |
|---|---|---|---|---|
| `pi-notify@0.2.0` | 11 / 11 | 一致 | 全部一致 | 无 |
| `pi-web-tools@1.0.0` | 17 / 17 | 一致 | 全部一致 | 无 |
| `pi-coding-tools@1.0.0` | 21 / 21 | 一致 | 全部一致 | 无 |

结论：**ALL EQUAL**（`catalog:` 在打包时已被替换成具体版本）。

## 4. LICENSE 由 pnpm 负责（删除复制机制的依据）

- 删掉 9 个包的 `prepack` / `postpack` 钩子与 `scripts/license.mjs` 之后，逐个 `pnpm --filter <pkg> pack`：**9 个 tarball 全部含 `package/LICENSE`，哈希与根 `LICENSE` 逐字相同**。
- `pnpm run check:license` 保留的断言（根 `license` 与 `LICENSE` 正文一致、各包 `license` 与根一致、包内无许可副本）全绿。
- 上游依据：`pnpm publish` 打包工作区内的包时会自动带上工作区根 `LICENSE`（包内有自己的许可文件时除外）。

复核方式：发布前抽一个包 `pnpm pack` 看 `package/LICENSE`。上游行为若变化，这项会静默失效——所以验收不只看 CI 绿。

## 5. 删掉与收窄的检测，替代保证与实测证据

| 检测 | 处理 | 现在的保证 | 实测证据 |
|---|---|---|---|
| CI `lockfile-sync` job | 删除 | 两个 test job 的 `pnpm install --frozen-lockfile` | 手改依赖 → `ERR_PNPM_OUTDATED_LOCKFILE`（指出 `@types/node (lockfile: catalog:, manifest: ^26.0.0)`） |
| `check:dev-deps` | **保留、口径收窄**（原「版本串与根一致」由 catalog 取代） | ① 四个共享 devDeps 必须声明且值为 `catalog:`；② catalog 内出现过的依赖必须写 `catalog:`；③ Pure Skills 不得声明这四个 | 把 `pi-notify` 的 `vitest` 改成 `^5.1.1` → 报错退出；删掉 `pi-todo` 的 `vitest` → 报错退出；还原后通过 |
| LICENSE 复制机制（18 行钩子 + `scripts/license.mjs` + `.gitignore` 规则） | 删除 | `pnpm pack` 自动带工作区根 LICENSE | §4：9/9 tarball 同哈希 |
| 根 scripts 的 5 处 `--if-present` | 删除 | `pnpm -r run` 对没该脚本的包自动跳过 | 探针实测；`pnpm run typecheck` / `lint` 在 9 包全绿 |
| `test:windows` 脚本 | 删除 | Windows CI 直接跑 `pnpm test`（9 包） | 沙箱外 `pnpm test` 在 Windows 上 9 包全绿，含原被排除的 `pi-context-insight` |
| CI 两处 ast-grep `require.resolve` 断言 | 删除，改为单测 | `pi-coding-tools/tests/ast-grep/binary.test.ts`：合成布局钉解析起点 + 真实 checkout 钉二进制存在 | RED→GREEN（把解析起点改回修复前 → 断言失败；恢复 → 通过）；真实 node 进程下 `findAstGrepPathSync()` 从 `null` 变为 55MB 真二进制路径 |

## 6. 发布管线只用 `pnpm/setup@v3`（含判定依据与未验证项）

| 依据 | 内容 |
|---|---|
| pnpm 官方 CI 文档 | GitHub Actions 一节：`pnpm/setup` 装 pnpm 后再用它装运行时，「**no separate `actions/setup-node` step is needed**」 |
| npm 官方 trusted publishing 文档 | 「The critical requirement is the `id-token: write` permission」；示例里的 `registry-url` 仅把默认 registry 写进 runner 临时 `.npmrc`，未列为认证前提 |
| npm 官方同一文档的发布���建要求 | 「never use caching in release builds」→ 发布 job 的 `pnpm/setup` 用 `cache: false` |

因此 `publish.yml` 只有 `pnpm/setup@v3`（`runtime: node@24`、`cache: false`、`install: false`）+ 显式 `pnpm install --frozen-lockfile` + `pnpm --filter <dir> publish --provenance --no-git-checks --publish-wait-timeout 600000`。

**未验证项（首次发版才算数）**：这条链路在本仓库从未真实跑过。「`id-token: write` 就够、不需要 setup-node」是文档结论，**不是实测结论**。若首次发版报 `ENEEDAUTH` / `E404`，按 §7 的回退路线把 `actions/setup-node@v7`（`node-version: 24` + `registry-url`）加回、再 re-run 同一个 release 事件的 job；`yandy/simple-memory` 那套（带 setup-node）已连续 6 次发版成功，可作为对照。

## 7. 发布回退路线（重要）

若 `pnpm publish` 的 OIDC 路径在首次发版时失败，**先确认失败类型**：

- `ENEEDAUTH` / `E404 Not Found` 且日志里有 token-exchange 失败 → 把 `actions/setup-node@v7`（`node-version: 24` + `registry-url: https://registry.npmjs.org`）加回到 `pnpm/setup` 之后（该形态在 `yandy/simple-memory` 已连续 6 次发版成功），再 re-run 同一个 release 事件的 job。
- 其他失败（例如 trusted publisher 未配或 workflow 文件名不匹配）按 npm 文档排查后再发。

**不能**为了绕过失败直接 `npm publish` 包目录：LICENSE 已经不由钩子写、`catalog:` 也靠 pnpm 替换，两者都只体现在 `pnpm pack` 的产物里。正确回退是：

```bash
pnpm --filter <pkg> pack
npm publish <生成的 tarball> --provenance --no-git-checks
```

## 8. 遗留

- #307 / #308：沙箱内 `pnpm install` 与 vitest forks 池不可用，影响同样使用 pi-sandbox 的贡献者；根因修复不在本分支。
- 首次 `pnpm publish`（OIDC）与 CI 首个 run 的 reporter 计数。

---

## 附录 A：完整依赖漂移表（`main` 的 `package-lock.json` → `pnpm-lock.yaml`）

```
npm package count: 365   pnpm package count: 379
ONLY IN NPM: 4
ONLY IN PNPM: 18
VERSION DIFFS: 84
```

**只在 npm 侧（4）** —— 都被 pnpm 侧同一能力集的其它解析取代，非直接依赖：

```
@emnapi/core: ['2.0.0-beta.2']
@emnapi/wasi-threads: ['2.2.0']
@napi-rs/wasm-runtime: ['1.2.6']
@tybys/wasm-util: ['0.10.5']
```

**只在 pnpm 侧（18）** —— `pnpm` 与 `@pnpm/exe.*` 是 pnpm 12 把自身版本纳入 lockfile 的结果（`packageManager` 字段驱动），`napi-windows-process-start-time` 是 koffi 侧的传递依赖换代：

```
@pnpm/exe.android-arm64, @pnpm/exe.android-x64, @pnpm/exe.darwin-arm64, @pnpm/exe.darwin-x64,
@pnpm/exe.freebsd-x64, @pnpm/exe.linux-arm64, @pnpm/exe.linux-arm64-musl, @pnpm/exe.linux-loong64,
@pnpm/exe.linux-ppc64, @pnpm/exe.linux-riscv64, @pnpm/exe.linux-s390x, @pnpm/exe.linux-x64,
@pnpm/exe.linux-x64-musl, @pnpm/exe.netbsd-x64, @pnpm/exe.win32-arm64, @pnpm/exe.win32-x64  (均 12.23.0)
napi-windows-process-start-time: ['0.1.0']
pnpm: ['12.23.0']
```

**主版本变化（3）** —— 全部为传递依赖，判断如下：

| 包 | npm → pnpm | 判断 |
|---|---|---|
| `@emnapi/runtime` | `1.11.3` + `2.0.0-beta.2` → `1.11.3` | 收敛：pnpm 不再解析到 beta，属于更干净的结果 |
| `@hono/node-server` | `1.19.14` → `2.1.11` | 上游 `@modelcontextprotocol/sdk@1.32.2`（pi-web-tools 直接依赖）的依赖范围允许 2.x；pi-web-tools 的 MCP 相关测试在本次 `pnpm test` 全绿，接受 |
| `content-disposition` | `1.1.0` → `2.0.1` | express 栈的传递依赖；express 5.2.1→5.3.0 同时前进，测试全绿，接受 |

**其余 84 项版本变化**（同一主版本内的次/补丁前进，逐条列出）：

```
@aws-sdk/core: 3.981.0 -> 3.981.2
@aws-sdk/credential-provider-env: 3.972.84 -> 3.972.86
@aws-sdk/credential-provider-http: 3.972.86 -> 3.972.88
@aws-sdk/credential-provider-ini: 3.973.30 -> 3.973.32
@aws-sdk/credential-provider-login: 3.972.92 -> 3.972.94
@aws-sdk/credential-provider-node: 3.972.97 -> 3.972.99
@aws-sdk/credential-provider-process: 3.972.84 -> 3.972.86
@aws-sdk/credential-provider-sso: 3.973.28 -> 3.973.30
@aws-sdk/credential-provider-web-identity: 3.972.90 -> 3.972.92
@aws-sdk/eventstream-handler-node: 3.972.42 -> 3.972.43
@aws-sdk/middleware-eventstream: 3.972.38 -> 3.972.39
@aws-sdk/middleware-websocket: 3.972.66 -> 3.972.68
@aws-sdk/nested-clients: 3.998.3 -> 3.998.5
@aws-sdk/token-providers: 3.1127.0 + 3.1166.0 -> 3.1127.0 + 3.1177.0
@babel/runtime: 7.29.14 -> 7.29.16
@biomejs/biome + 9 个 @biomejs/cli-*: 2.6.8 -> 2.6.9
@emnapi/runtime: 1.11.3 + 2.0.0-beta.2 -> 1.11.3
@hono/node-server: 1.19.14 -> 2.1.11
@oxc-project/types: 0.156.0 -> 0.160.0
@rolldown/binding-*（16 个平台包）: 1.2.19 -> 1.3.4
@smithy/core: 3.40.0 -> 3.41.1
@types/estree: 1.0.10 -> 1.0.11
@types/node: 26.6.6 -> 26.6.11
@vitest/mocker: 5.1.1 -> 5.1.2
@vitest/spy: 5.1.1 -> 5.1.2
body-parser: 2.3.0 -> 2.4.0
bowser: 2.15.0 -> 2.15.1
content-disposition: 1.1.0 -> 2.0.1
encodeurl: 2.0.0 -> 2.0.3
eventsource-parser: 3.1.0 -> 3.1.1
express: 5.2.1 -> 5.3.0
express-rate-limit: 8.5.2 -> 8.7.5
fast-uri: 3.1.2 -> 3.1.9
hono: 4.12.26 -> 4.13.23
iconv-lite: 0.7.2 -> 0.7.3
ip-address: 10.2.0 -> 10.7.7
jose: 6.2.3 -> 6.2.18
media-typer: 1.1.0 -> 1.1.1
negotiator: 1.0.0 -> 1.1.0
object-inspect: 1.13.4 -> 1.14.0
on-finished: 2.4.1 -> 2.4.2
pkce-challenge: 5.0.1 -> 5.0.2
postcss: 8.5.33 -> 8.5.34
proxy-addr: 2.0.7 -> 2.0.8
qs: 6.15.2 -> 6.17.1
range-parser: 1.2.1 -> 1.3.0
rolldown: 1.2.19 -> 1.3.4
router: 2.2.0 -> 2.3.0
semver: 7.8.5 -> 7.8.5 + 7.8.6
source-map-js: 1.2.3 -> 1.2.4
standardwebhooks: 1.1.1 -> 1.3.0
tinybench: 6.2.4 -> 6.2.5
tinyexec: 1.3.1 -> 1.4.0
tslib: 2.8.1 -> 2.9.1
vite: 8.3.8 -> 8.4.0
vitest: 5.1.1 -> 5.1.2
vscode-jsonrpc: 10.0.0 -> 10.0.2
ws: 8.23.0 -> 8.23.1
zod: 4.4.3 -> 4.6.7
```

**宿主提供包（硬约束：必须仍为 `1.5.0`）**

```
@earendil-works/pi-ai: ['1.5.0']
@earendil-works/pi-coding-agent: ['1.5.0']
@earendil-works/pi-tui: ['1.5.0']
```

（manifest 里是精确版本，不受解析漂移影响；上表由一次性脚本对比 `git show main:package-lock.json` 与 `pnpm-lock.yaml` 生成。）

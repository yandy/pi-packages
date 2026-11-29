# 包管理器切换到 pnpm 设计

**日期:** 2026-11-29
**状态:** 待批准

## 背景

仓库当前是 npm workspaces：根 `package.json` 的 `workspaces` 数组注册 9 个包，单一 `package-lock.json`，CI 三个 job（`lockfile-sync`、`test-full`、`test-packages`），发布走 `npm ci` + `npm publish --provenance --workspace=<pkg>`。

现有的几条自研校验（`check:dev-deps`、`check:license` 的一部分、CI 的 `lockfile-sync` job、各包的 LICENSE prepack 钩子）存在的理由是「npm 缺这个能力」。pnpm 把这些能力内建之后，它们从「护栏」退化成「重复实现」。

## 目标

- 仓库的开发、构建、CI、发布全部改走 pnpm 12，`package-lock.json` 退役。
- 发布产物（tarball 文件清单与许可文件、`dependencies` / `peerDependencies` / `files` 语义）零变化。
- 发布触发方式不变：打 GitHub Release → `publish.yml` 用 OIDC trusted publishing 发版。
- **删掉 pnpm 已经内建的校验**，而不是把它们翻译成 pnpm 命令再留着。

## 非目标

- 不改各包的对外 API、README 主体（`## Development` / 开发命令片段除外）、skills 内容。
- 不引入 pnpm 的版本编排（`pnpm change` / `pnpm version -r` / changesets）。发布仍是「升版本号 + 提交 + `gh release create`」。

## 约束与事实

| 事实 | 影响 |
|---|---|
| 本机 pnpm 12.23.0；pnpm 12.7+ 支持根 `workspaces` 字段自动转 `pnpm-workspace.yaml` | 不依赖自动转换：手写 `pnpm-workspace.yaml` 并删掉 `workspaces` 字段，避免两处清单漂移 |
| `pnpm publish` 支持 `--provenance`，OIDC trusted publishing 下自动附带 provenance；`prepack` / `postpack` / `prepublishOnly` 照常执行 | 发布命令与 OIDC 流程不需要改写；但 tarball 里的 manifest 会被剥掉这些脚本（见下） |
| pnpm 12.7+ 有 `--publish-wait-timeout` | 发布 job 可以顺带等 registry 可见，补上「publish 绿但版本 404」的验收空窗 |
| pnpm 11+ 用 `allowBuilds`（包名 → `true`/`false` 的 **map**）取代 `onlyBuiltDependencies`（旧键静默失效）；`strictDepBuilds` 在 pnpm 12 默认已是 `true` | 白名单必须写成 map 且逐个给布尔值；未审批的构建会让安装直接失败，并在 `pnpm-workspace.yaml` 里自动写入待定占位 |
| pnpm 12 默认对发布清单做 obfuscation：剥掉 `packageManager` 与发布类生命周期脚本，JSON 重排为 2 空格 | 对消费者无影响（被剥的都是打包/发布时脚本，没有 install 期脚本）；验证口径改成语义比对 |
| pnpm 默认 isolated node_modules：每个包只看到自己声明的依赖 | 仓库里唯一依赖 npm 扁平化的是 ast-grep 平台包解析，见 §4 |
| `@ast-grep/cli@0.51.3` 包内的 `sg`（301B）/ `ast-grep`（1481B）是 JS 壳；真二进制靠它的 `postinstall.js` 从平台包（各 55MB）hardlink/rename 进包目录 | pnpm 默认拦 build script → 这个 postinstall 不跑 → ast-grep 解析链路断两处，见 §4 |
| `pnpm publish` 打包工作区内的包时，会自动把工作区根的 `LICENSE` 放进 tarball（包内自带许可文件时除外） | LICENSE prepack 复制机制整体多余，见 §7 |
| `pnpm -r run <script>`：没这个脚本的包自动跳过；所有包都没有才失败 | `--if-present` 全部多余，见 §7 |
| `pnpm install --frozen-lockfile` 在 manifest 与 lockfile 不一致时直接失败（`ERR_PNPM_OUTDATED_LOCKFILE`） | 专门的 `lockfile-sync` job 多余，见 §7 |
| catalogs（`catalog:` 协议）可让多个包共用一份版本定义，打包时自动替换成具体版本 | `check:dev-deps` 的「版本串一致」校验变成重复；但「包必须自己声明」与「必须用 catalog:」仍需脚本（见 §7） |
| `pi install` 用 npm 把包装进 `~/.pi/agent/npm/node_modules`，宿主再注入 `@earendil-works/*` / `typebox` | 用户侧解析环境是 npm 扁平树；pnpm isolated 的解析面是它的子集，因此**本地绿 ⇒ 用户侧绿**，反过来不成立 |
| `pi-sandbox/src/tool-storage/catalog.ts` 已有 `pnpm` profile（store / cache / state / 全局锁文件） | 沙箱内执行 `pnpm install` 不需要新增可写目录 |
| `.github/dependabot.yml` 用 `package-ecosystem: npm` | 支持 pnpm workspace 的 lockfile，`groups` / `ignore` 继续有效，不需要改 |

## 方案选择

**node_modules 布局：isolated（选定）**

- isolated（pnpm 默认）：本地解析环境比用户侧更严，幽灵依赖在开发期就红。
- hoisted（`node-linker=hoisted`）：`node_modules` 与 npm 一致、代码零改动，但本地继续比用户侧宽松——只换来 lockfile、store 和安装速度，把 pnpm 唯一的严格性收益丢掉。
- 结论：isolated。这些包最终要被用户用 npm 装出来加载，依赖声明自足是硬要求；pnpm 的隔离把「脚本巡逻」升级成「解析器强制」。

**发布编排：沿用 tag 驱动（选定）**

pnpm 自带 `change` + `version -r` 编排，但迁移过去意味着改 release 触发条件、tag 语义和全套发布文档，与本次目标无关。

**依赖版本定义：使用 catalog（选定）**

四个共享 devDependencies + 三个 `@earendil-works/*` + `typebox` 目前在各包内重复写死版本串（36 处），靠 `check:dev-deps` 巡逻一致性。改用 `pnpm-workspace.yaml` 的 `catalog:` 后版本只有一处定义，`pnpm publish` / `pnpm pack` 时自动替换成具体版本。只 catalog「出现在 2 个及以上包里的依赖」，包内独有的依赖继续写具体版本。

## 本文档已关闭的取舍（不再征询）

1. **发布清单被 pnpm 剥掉三个发布期脚本：接受默认行为**，不加 `--skip-manifest-obfuscation`。被剥的都是打包时脚本，装机不执行。
2. **允许首次生成 `pnpm-lock.yaml` 时发生一次依赖漂移**，但必须产出「pnpm-lock 解析版本 vs `package-lock.json`」差异表逐条过；`@earendil-works/*` 因 manifest 里是精确 `1.5.0`，必须仍是 `1.5.0`。不写几十条 `overrides` 去硬钉历史版本。
3. **包级 README 里的 `npm ci` / `npm test` 一并改**（6 个文件），不留两套说法。
4. **ast-grep 的 CI 护栏改成单测**，删掉两处 `node -p "require.resolve(...)"`（理由见 §4）。
5. **LICENSE 复制机制直接删除**；**`check:dev-deps` 保留但收窄口径**（catalog 让「版本串一致」变成重复劳动，但「包必须声明四个共享 devDeps」与「catalog 内依赖必须写 `catalog:`」靠不住 pnpm 强制，见 §7）。

## 设计

### 1. Workspace 定义

新增 `pnpm-workspace.yaml`：`packages` 用显式目录列表（与现有 9 个包一一对应，不用 glob），外加 `catalog`、`allowBuilds`、`strictDepBuilds`：

```yaml
packages:
  - pi-ask-user
  - pi-coding-tools
  - pi-context-insight
  - pi-notify
  - pi-sandbox
  - pi-subagents
  - pi-todo
  - pi-vision-tools
  - pi-web-tools

# strictDepBuilds 在 pnpm 12 默认 true，不重复声明。
# 未审批的构建会让安装直接失败，占位条目由 pnpm 自动写入，需逐个改布尔值。
allowBuilds:
  "@ast-grep/cli": false   # 解析走平台包，不依赖它的 postinstall
  # 其余（koffi / @deepseek-ai/node-addon-system / sharp …）以首次 install 输出为准逐个判定

catalog:
  "@biomejs/biome": "^2.6.8"
  "@types/node": "^26.6.6"
  typescript: "~7.0.2"
  vitest: "^5.1.1"
  "@earendil-works/pi-ai": "1.5.0"
  "@earendil-works/pi-coding-agent": "1.5.0"
  "@earendil-works/pi-tui": "1.5.0"
  typebox: "^1.4.7"
```

根 `package.json`：

- 删除 `workspaces` 字段（`pnpm-workspace.yaml` 是唯一来源；两者并存时 pnpm 只读后者，清单不一致会告警）。
- devDependencies 的值改为 `catalog:`。
- 新增 `"packageManager": "pnpm@12.23.0"`（`pnpm/setup` 不传 `version` 时读它）与 `"engines": { "node": ">=24" }`。
- `private: true` 保留。

`scripts/check-dev-deps.mjs` 删除后，还需要包列表的两个脚本（`check-host-deps.mjs`、`check-license.mjs`）改为共用 `scripts/lib/workspaces.mjs`：解析 `pnpm-workspace.yaml` 的 `packages:` 列表、校验每个目录都有 `package.json`，解析失败或结果为空时以非零码退出（不静默跳过检查）。

### 2. 根 scripts

| 现在 | 改为 |
|---|---|
| `npm run test --workspaces --if-present` | `pnpm -r --workspace-concurrency=1 --stream run test`（npm 的 `--workspaces` 串行，`pnpm -r` 默认并发；并发时贴着 vitest 默认 `testTimeout` 的用例会因 CPU 争用翻红。`--stream` 让 pnpm 自己打印输出，它会给子进程设 `FORCE_COLOR=1`，否则管道吞噬颜色） |
| `npm run typecheck --workspaces --if-present` | `pnpm -r run typecheck` |
| `npm run lint --workspaces --if-present` | `pnpm -r run lint` |
| `npm run format --workspaces --if-present` | `pnpm -r run format` |
| `npm test -w pi-a -w pi-b ... -w pi-web-tools`（`test:windows`） | **删除**：实测 `pi-context-insight` 在 Windows 上全绿（`pnpm test` 已覆盖 9 个包），那 9 个 `-w` 是 workspace 清单的第 3 份拷贝、排除项是历史遗留；Windows CI 步骤直接用 `pnpm test` |
| `npm run check:dev-deps` | `pnpm run check:dev-deps`（保留，口径收窄：共享 4 项必须声明且为 `catalog:`；catalog 内出现过的依赖必须写 `catalog:`） |

`check:host-deps` / `check:license` 两条不改语义（仍是 node 脚本），只是文档里的调用方式变成 `pnpm run check:*`。

### 3. Lockfile 与 CI

- 删除 `package-lock.json`，由 `pnpm install` 生成并提交 `pnpm-lock.yaml`。
- `test.yml`：
  - 用 `pnpm/setup@v3`（`runtime: node@24`、`cache: true`、`require-lockfile: true`）一步装好 pnpm 与 Node 并自动 `pnpm install --frozen-lockfile`；测试 job **不需要 `actions/setup-node`**（它在这条链路上没有提供 pnpm/setup 缺的东西）。`require-lockfile` 顺带补上了「lockfile 缺失时 `pnpm install` 会静默解析生成一个」这个缺口。
  - `npm ci` → `pnpm install --frozen-lockfile`。
  - `paths-filter` 的 `root`：`package-lock.json` → `pnpm-lock.yaml`，并加 `pnpm-workspace.yaml`。
  - **删除 `lockfile-sync` job**（理由见 §7）。
  - `test-full` / `test-packages` 的 `npm run ... -w <pkg>` → `pnpm --filter <pkg> run ...`，`--if-present` 去掉。
  - 删除两条 `node -p "require.resolve('@ast-grep/cli-win32-x64-msvc/ast-grep.exe')"` 步骤（§4）。
- `publish.yml`：只有 `pnpm/setup@v3`（`runtime: node@24`、`cache: false`、`install: false`，发布不缓存）+ `pnpm install --frozen-lockfile` + `pnpm --filter <dir> publish --provenance --no-git-checks --publish-wait-timeout 600000`。**不再用 `actions/setup-node`**：pnpm 官方 CI 文档明写它不需要，npm 官方 trusted publishing 文档把关键要求定为 `id-token: write`（`registry-url` 只是把默认 registry 写进临时 `.npmrc`）。tag → 目录的 `case` 匹配逻辑不改。

### 4. ast-grep 二进制解析（唯一源码改动，含一条被 pnpm 掐断的依赖前提）

现状：`findAstGrepPathSync()` 三级解析，前两级都依赖 npm 时代的两件事。

| 级 | 条件 | 今天为什么能命中 | pnpm isolated + 默认拦 build script 下 |
|---|---|---|---|
| 1. PATH 上的 `ast-grep` | 用户自己 cargo/brew 装过 | 命中 | 不变（**不查 PATH 上的 `sg`**：`sg` 撞 Unix `switch-group(1)`，代码注释明确排除） |
| 2. `@ast-grep/cli` 包内 `sg` | 该包 `postinstall.js` 已把平台包里 55MB 真二进制 hardlink 进来 | 命中 | **断**：postinstall 被拦，包内只剩 301B JS 壳，`isValidBinary`（>10KB）不通过；Windows 上连 `sg.exe` 都不存在 |
| 3. 平台包 `@ast-grep/cli-{platform}-…` | 平台包能被 `require.resolve` 到 | 命中，因为 npm 把平台包摊平到仓库根 `node_modules` | **断**：平台包只在 `.pnpm/@ast-grep+cli@…/node_modules/` 里，与 `@ast-grep/cli` 做邻居，包目录的解析链走不进去 |

两级同时失效 → `findAstGrepPathSync()` 返回 `null` → 两个 integration 套件（入口 `describe.skipIf(findAstGrepPathSync() === null)`）全部 skip → **CI 假绿**。

顺带修正 spec 与代码的既有漂移（本次一并改文档，不改功能）：`2026-06-24-pi-coding-tools-ast-lsp-design.md` 写的解析顺序是「PATH 先 `ast-grep` 再 `sg`」，代码已收紧为不查 PATH 上的 `sg`；spec 的第 4 级「GitHub release 自动下载」代码里没有实现，也不该有（无校验和的自动下载），描述删除；spec 依赖表里的 `extract-zip` 从未装过，一并删除。

改动三处：

**(a) 第 3 级改成经 `@ast-grep/cli` 目录解析**（上游 `postinstall.js` 自己就是这么写的）：

```ts
const cliDir = dirname(require.resolve("@ast-grep/cli/package.json"));
const packageJsonPath = require.resolve(`${platformPackage}/package.json`, { paths: [cliDir] });
```

解析优先级不变，语义与 npm 扁平树、pnpm isolated 都成立。

**(b) 拒绝 `@ast-grep/cli` 的 build script**（`allowBuilds` 里 `"@ast-grep/cli": false`）：第 3 级修好后，它的 postinstall 只是把同一份二进制再复制一份进自己包目录，本项目用不到；不跑它的构建脚本既少一份可信任面，也不影响解析。`strictDepBuilds` 在 pnpm 12 默认 `true`，所以其余依赖的构建脚本必须逐个判定布尔值，不能放任。

**(c) CI 护栏从 one-liner 改成单测**：新增 `pi-coding-tools/tests/ast-grep/binary.test.ts`，断言 `findAstGrepPathSync()` 非 `null`、返回路径存在且 >10KB；若平台包可解析，再断言第 3 级解析结果同样达标。理由：护栏与 integration 的 skip 判据同源（同一函数），跑真实解析逻辑而不是复制一套，两个 OS、两种 job 形态都覆盖。副作用是「机器上没有 ast-grep」时 `pnpm test` 直接红——这是这个包的真实前提，比静默 skip 好。

### 5. 发布流程

`docs/guides/release.md` 的命令换算：

| 现在 | 改为 |
|---|---|
| `npm run typecheck && npm run lint && npm test` | `pnpm run typecheck && pnpm run lint && pnpm test` |
| `npm version <ver> --workspace=<pkg> --no-git-tag-version` | 见下 |
| `git add <pkg>/package.json package-lock.json` | `git add <pkg>/package.json pnpm-lock.yaml`（若该包依赖走 catalog，`pnpm-workspace.yaml` 也要一起 add） |

版本号升级：首选 `pnpm --filter <pkg> version <ver> --no-git-tag-version`；若 pnpm 12 在单包 filter 下行为不符（要求干净工作树、或连带改其它 manifest），退回直接改 `<pkg>/package.json` 的 `version` 字段。最终用哪种写进 release.md。

LICENSE：各包的 `prepack` / `postpack` 钩子删除（§7），发布时由 pnpm 自动带上工作区根 `LICENSE`，release.md 里那句「prepack 钩子会复制 LICENSE」改成对应描述。

### 6. 文档与脚本文案

- `README.md` / `README.zh.md`：Development 段 `npm ci` → `pnpm install`，`npm run <script>` → `pnpm run <script>`。
- 包级 README 的开发命令片段一并改：`pi-web-tools`、`pi-sandbox`、`pi-subagents`（各含中英两份，共 6 个文件）。
- `docs/guides/pi-package-spec.md`：
  - 「新包注册」：`workspaces` 数组 → `pnpm-workspace.yaml` 的 `packages` 列表；共享依赖版本写进 `catalog`，包内写 `catalog:`。
  - 「四个标准脚本」：根调用方式 → `pnpm -r run <script>`；脚本表里删掉 `prepack` / `postpack` 两行。
  - 「License」整节重写：单一来源仍是根 `LICENSE`，但注入方式换成「pnpm 打包工作区内的包时自动带上根 LICENSE」，不再需要钩子、副本与 `.gitignore` 规则。
  - 「devDependencies」整节重写：版本唯一来源从根 `package.json` 换成 `pnpm-workspace.yaml` 的 `catalog`；`check:dev-deps` 保留但口径改为「四个共享项必须声明且值为 `catalog:`，catalog 内依赖必须写 `catalog:`」（isolated 布局与 catalog 都不会强制这两件事）。
  - lockfile 一节：`package-lock.json` → `pnpm-lock.yaml`，并写明 `--frozen-lockfile` 已覆盖原来 `lockfile-sync` job 的职责。
  - 「npm 固有成本」一节重写：`devDependencies` 的重复声明理由改为「isolated 下每个包只能看到自己声明的依赖」；`publishConfig.access` 与发布元数据的重复保留理由不变。
  - 末尾速查表与检查清单同步。
- `docs/guides/testing.md`：示例与 flake 案例里的 `npm test` → `pnpm test`。
- `scripts/check-host-deps.mjs`、`scripts/check-license.mjs`：用法行与失败提示里的 `npm run` / `package-lock.json` 改为 pnpm 对应物。
- `pi-sandbox/tests/e2e.sh`：`npm run typecheck` → `pnpm run typecheck`，`npx vitest run` → `pnpm exec vitest run`。
- `.gitignore`：删 `/*/LICENSE`（不再有副本），补 `pnpm-debug.log*`。

### 7. 随迁移一并删除的检测与冗余

| 删什么 | 为什么 pnpm 让它多余 | 删掉后由什么保证 | 怎么证明删对了 |
|---|---|---|---|
| CI `lockfile-sync` job | `pnpm install --frozen-lockfile` 在 manifest 与 lockfile 不一致时直接 `ERR_PNPM_OUTDATED_LOCKFILE`；两个 test job 都装依赖，且 root 与各包的 manifest 都在 path filter 覆盖范围内 | 两个 test job 的 `--frozen-lockfile` 步骤 | 临时改一个包的依赖范围、不动 lockfile，跑 `pnpm install --frozen-lockfile` 必须失败；恢复后必须成功 |
| `check:dev-deps` 的「版本串一致」口径 | catalog 只有一处定义，写不出不一致 | 保留脚本，但只管两件事：四个共享 devDeps 必须声明且为 `catalog:`；catalog 内出现过的依赖必须写 `catalog:` | 把某包的 `vitest` 改成字面版本、删掉某包的 `vitest`，脚本必须各自报错（已实测两条都红） |
| 各包 `prepack` / `postpack`（9 包 × 2 行）+ `scripts/license.mjs` + `.gitignore` 的 `/*/LICENSE` + `check-license.mjs` 里的钩子/副本/gitignore 断言（连带 `runGit` / `gitLsFiles` 一整套 git 调用） | pnpm 打包工作区内的包时自动把工作区根 `LICENSE` 放进 tarball | pnpm 的打包行为 | 对全部 9 个包跑 `pnpm --filter <pkg> pack`，各自解包检查 `package.json` 列表里有 `LICENSE` 且内容与根逐字相同 |
| 根 scripts 里的 `--if-present`（5 处） | `pnpm -r run` 对没该脚本的包自动跳过；九个包都声明了四个标准脚本 | pnpm 的 recursive run 语义 | 删 `--if-present` 后 `pnpm test` / `pnpm run typecheck` 等仍全绿 |
| `test:windows` 脚本（9 个 `-w` 的 workspace 清单拷贝） | 它的唯一作用是在工作区清单之外再写一遍包列表；实测 `pi-context-insight` 在 Windows 上全绿，排除项是 2026-11-22 建包时漏加的遗留 | 不再需要单独脚本：Windows CI 步骤直接用 `pnpm test` | 本机 `pnpm test` 在 Windows 上 9 个包全绿 |

`check:host-deps` 与 `check:license` 保留：前者校验的是宿主侧契约（宿主提供包不得进 `dependencies`、只能 import 宿主映射过的子路径、`typebox` 用 `*`），pnpm 不管这些；后者保留的 SPDX 一致性断言（根 `license` 与 `LICENSE` 正文、各包 `license` 与根一致）是发布元数据约束，也没有替代品。

## 验证

1. `pnpm install` 在 worktree 干净完成；首个 install 会被未审批的构建脚本拦下（`ERR_PNPM_IGNORED_BUILDS`），逐个判定 `allowBuilds` 的布尔值（`@ast-grep/cli` 为 `false`，原生依赖为 `true`）；`koffi`、`sharp` 的安装脚本确实执行过。
2. `pnpm run typecheck && pnpm run lint && pnpm run check:host-deps && pnpm run check:license && pnpm test` 本机（Windows）全绿（`pnpm test` 串行跑完 9 个包）。
3. ast-grep：`pnpm --filter pi-coding-tools test` 的 reporter 显示两个 integration 套件**执行了**（看 skipped 计数，不看「绿」）；`tests/ast-grep/binary.test.ts` 通过。
4. §7 的四项「怎么证明删对了」全部实测通过（frozen-lockfile 失败、删依赖即失败、9 个包的 tarball 都带 LICENSE、`--if-present` 去掉后仍绿）。
5. 产物比对：对同一个包在 `main`（`npm pack`）与迁移分支（`pnpm pack`）各打一次，比对 ① tarball 文件清单逐行相同 ② `package.json` 解析后 `dependencies` / `peerDependencies` / `files` / `version` 逐字相同（不比序列化格式、不比被剥掉的发布期脚本）。另外确认 tarball 的 manifest 里 `catalog:` 已被替换成具体版本。
6. 依赖漂移记录：产出「`pnpm-lock.yaml` 解析版本 vs `package-lock.json` 版本」差异表逐条判断；`@earendil-works/*` 必须仍是 `1.5.0`。
7. 沙箱冒烟：`pi-sandbox` 的 `workspace-write` 模式下跑一次 `pnpm install --frozen-lockfile`，不出现 catalog 未覆盖的可写路径拒绝。

## 风险与缓解

| 风险 | 缓解 |
|---|---|
| 「pnpm 自动带工作区根 LICENSE」只写在文档里，未在本仓库实测；若不成立，发布产物会静默丢 LICENSE | 验证 4 的 `pnpm pack` 全包检查是发布前硬门槛；若不成立，退回保留 prepack/postpack 钩子（只回滚 §7 那一行，其余不受影响） |
| `catalog:` 若未在 tarball 的 devDependencies 里被替换成具体版本 | 验证 5 检查；若未替换，改 publish 流程（先 `pnpm pack` 再 `npm publish <tarball>`，见下条） |
| `pnpm publish` + OIDC trusted publishing 只有真实发版才能验证 | 首次发版由我盯 publish job；若失败，回退路线是「先 `pnpm pack` 生成 tarball，再 `npm publish <tarball> --provenance`」——不能直接 `npm publish` 包目录：LICENSE 钩子已删、`catalog:` 也靠 pnpm 替换，两者都只在 `pnpm pack` 产物里成立。并在 release.md 记录原因 |
| `allowBuilds` 漏项导致构建被拒或原生依赖不可用 | `strictDepBuilds` 默认 `true`，漏项 = 安装期硬失败；`koffi` / `sharp` 相关测试在两 OS 上暴露 |
| 依赖重解析引入版本漂移（漂移本身不报错，只是类型/行为面变了） | 验证 6 的差异表 + `pnpm test` + 产物比对；逐条判断，不整体接受 |
| 删掉 `lockfile-sync` 后，某类改动不再触发任何安装步骤 | 验证 4 第一条；path filter 的 root 规则包含 `package.json` / `pnpm-workspace.yaml` / `pnpm-lock.yaml` |
| `pnpm version --filter` 行为与 `npm version -w` 不一致 | 退回手改 `version` 字段，release.md 记录最终命令 |

## 留给实现者的

- `allowBuilds` 最终清单（以首个 `pnpm install` 的拦截输出为准，逐个布尔值，禁通配）。
- 版本号升级命令的最终形态（`pnpm --filter version` 或手改）。
- catalog 覆盖范围：只收「≥2 个包共用」的依赖；`pnpm catalog migrate` 能自动做初版。
- `pnpm-lock.yaml` 是否在 `.gitattributes` 里标为生成文件（可选，不做不算缺陷）。

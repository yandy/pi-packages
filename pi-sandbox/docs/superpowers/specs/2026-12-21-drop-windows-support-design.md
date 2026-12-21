# 删除 pi-sandbox 的 Windows 支持设计

日期：2026-12-21

## 1. 意图与目标

pi-sandbox 只保留 Linux 与 macOS 的进程沙箱。Windows 不再是受支持平台：删除 ACL、Low 完整性标签、受限令牌、Win32 FFI、PowerShell 工具覆盖、清理命令、平台路径数据及其测试和文档。

本版本在 Windows 上保留**最小的空实现与警告**：扩展正常加载，在会话开始时明确警告，然后返回；不注册 `bash` / `powershell` / `write` / `edit` 覆盖，也不注册 `/permission`、`/sandbox-release` 或平台技能。内建工具因此保持未受限，效果等同于未安装本扩展。下一个版本再通过 npm `os` 字段阻止 Windows 安装。

目标：

- 删除 Windows 沙箱机制和除“检测未支持平台并警告”之外的全部 Windows 专属分支。
- 保证 Windows 上模块图仍能完整求值，不把主动空实现变成扩展加载失败后的静默回落。
- Linux / macOS 的现有行为、配置和测试不变。
- README 明确 Windows 空实现、fail-open 后果与旧版本常驻安全描述符的清理方式。

## 2. 非目标

- 不修改 `@yandy0725/pi-shared/host` 的 Windows 适配器；pi-notify、pi-coding-tools、pi-subagents 等仍在使用。
- 不删除历史 `docs/superpowers/specs/` 与 `docs/superpowers/verification/` 记录，不改写过去的设计。
- 不删除或修改 `feat/windows-mxc` 分支；该分支与本次删除后的 main 不再合并。
- 不改变其它包的 Windows 支持与 CI。
- 不自动回滚旧版本留在工作区、会话 temp 或工具存储上的能力 ACE、拒绝 ACE 和 Low/Medium 标签。
- 不在本次改动中添加 npm `os` 字段或 bump `version`；二者由后续发版处理。

## 3. 约束

1. **唯一允许的 Windows 专用运行时分支是“未支持 → 警告并返回”。** 平台比较只放在 `src/host.ts`，通过 `Host.supported` 暴露；`index.ts` 只读取该字段。不得保留 Windows shell 策略、路径特判、tool-storage 数据或后端机制。
2. **不能靠 throw 实现禁用。** 扩展在 ESM 求值或 factory 中抛错时，pi 会把扩展置空并回落至未受限内建工具。主动 `return` 是明确的空实现路径。
3. **警告不能影响会话。** `ctx` 取值器在会话切换或 reload 后可能抛 stale 错误；通知路径必须自行捕获，不使用需要 deadline 的对话框。`notify` 在 RPC 上是 fire-and-forget，允许被客户端丢弃，不能作为唯一告知渠道。
4. **发布物验收有 Windows 命令探针。** `scripts/checks/packed-shared.ts` 在真实 pi 中执行 `/permission`；空实现不注册该命令。pi-sandbox 在 Windows 上跳过命令探针，pack、install、共享包与源码完整性校验仍执行，日志必须明确这是 unsupported-platform probe skip，而不是把“命令不存在”当作加载成功证据。
5. **仓库测试规范不允许把整个包从 Windows CI 排除。** 本次删除 Windows 真机套件与 Windows 专属用例；`tests/unit/` 仍在两个平台运行。验证通用扩展注册行为的 `index-smoke` 必须显式注入 Linux host，另用注入的 win32 host 覆盖空实现，不能依赖 `process.platform`。
6. **旧版本有常驻安全描述符。** 升级后 `/sandbox-release` 与诊断技能都会消失，迁移说明必须给出升级前清理顺序。

## 4. 方案比较

### 方案 A：Windows 上全部 fail-closed

保留最小平台识别，受限模式下拒绝所有 shell 与文件写入，仅 `danger-full-access` 放行。需要保留路径语义、文件围栏和配置分支，仍然是半个 Windows 实现。不采用。

### 方案 B：删除全部平台检测，Windows 行为交给通用空后端

代码最少，但 Windows 误装用户没有任何提示，且 `/permission`、write/edit 围栏等仍会注册，容易被误认为受到保护。不采用。

### 方案 C：最小空实现 + 警告（采用）

factory 在任何配置读取、temp 创建、runner 探测和工具注册之前检查 `host.supported`；Windows 上只注册 `session_start` 警告处理器并返回。其余 Windows 后端、原生代码、shell 策略、路径数据与测试全部删除。代价是明确的 fail-open；由会话警告、README 和后续 `os` 限制共同处理。

### CI 取舍

不把 pi-sandbox 整体移出 Windows matrix。删除 `tests/win32/` 后，Windows runner 只跑跨平台 `tests/unit/`。`packed-shared` 在 Windows 跳过 `/permission` 探针，因为空实现没有命令；Linux/macOS 继续正向验证命令来自安装树。

## 5. 设计

### 5.1 运行时空实现与警告

`src/host.ts`：

- `Host` 增加只读 `supported`：win32 为 `false`，其它平台为 `true`。这是唯一的平台特判。
- 删除 `Shell`、`UnsupportedShellError`、`UnsupportedWindowsShellError`、`confinableShells`、`refusedShells`、`registerPowerShellTool`、`unsupportedShellError` 与 Windows `killTree` 覆盖。
- `hostFor(platform)` 统一展开 `sharedHostFor(platform)`，添加 `supported: platform !== "win32"` 与 `tempBaseDir()`。
- 保留 `detectHost()` 作为 `process.platform` 的唯一读取点；删除 `win32Paths` 再导出。

`index.ts`：

- factory 解析 `host` 后立即检查 `host.supported`。不支持时只注册 `session_start` 警告处理器并返回；不调用 `getSandboxConfig`、`createSessionTemp`、`createSandboxTools`，不注册任何工具、命令、`resources_discover`、子会话事件订阅或后端贡献。
- 警告文案至少包含：pi-sandbox 不再支持 Windows；扩展未激活；内建 bash/powershell/write/edit 未被沙箱限制；卸载扩展或改用 Linux/macOS。
- 警告路由：可读取到可用 `ctx.ui.notify` 时发送 `warning`，成功后标记本进程出现过 UI；无 UI、`ctx.mode` 为 `print` / `json` 且本进程从未出现 UI 时写 `console.warn`；其它无 UI 会话（典型为父会话是 TUI 的子会话）静默，避免覆盖父界面；任何 ctx/notify 异常都不得影响会话。
- 每个扩展实例最多在自己的 `session_start` 中警告一次；不使用跨会话 warning sink，避免子会话经父会话 sink 重复通知。
- 删除 `readActiveTools`、`shellStatusLine` 与 powershell 注册；保留后端 `contribute` 循环、`resources_discover` / `skillPathsFor`、`/permission` 的通用状态扩展点，以及 `readHasUI`、配置告警和所有 POSIX 逻辑。

`bash-ops.ts` / `shell-ops.ts` / `confine.ts`：

- 删除 `assertShellAllowed` 及 `guard` 选项；删除仅 pwsh 使用的 `cwdErrorMessage` 与 `windowsHide`。
- 保留 POSIX detached 进程组、killTree、session temp 环境、denial/runner-failure 分类、超时与中断逻辑。

`tools.ts`：

- 删除 PowerShell base/builder、注入 seam、pwsh execute 与返回值；工具集收窄为 `{ bash, write, edit }`。
- 删除 bash 的 `exposure: "hidden"` 条件及 Windows 专属注释。
- 保留 `/permission` 在受支持平台上的现有行为；删除只服务 windows-acl 的状态后缀分支。

### 5.2 整文件删除

运行时与资源：

- `src/win32/`（全部 12 个 JS 模块）
- `src/backends/windows-acl.ts`
- `src/backends/windows-acl/`（含 `release-command.ts`）
- `src/powershell-ops.ts`
- `resources/skills/diagnose-windows-sandbox-acl/`；`resources/` 变空后删除

测试：

- `tests/win32/`、`tests/unit/win32/`
- `tests/unit/backends/windows-acl.test.ts`
- `tests/unit/powershell-ops.test.ts`
- `tests/unit/sandbox-release.test.ts`
- `tests/unit/skills-manifest.test.ts`
- `tests/unit/fence-win32-semantics.test.ts`
- `tests/unit/e2e-guards.test.ts`
- `tests/posix/entry.test.ts`、`tests/posix/ffi.test.ts`、`tests/posix/walk.test.ts`
- `tests/fixtures/fake-acl.ts`、`tests/fixtures/powershell.ts`、`tests/fixtures/links.ts`；无其它消费者后删除整个 fixtures 目录

### 5.3 通用代码与测试清理

- `src/backends/index.ts` / `types.ts`：只移除 `windows-acl` kind 与 Windows/koffi 专属 hooks。`skillPaths`、`contribute`、`extraWritableStatusSuffix`、`toolStorageStatusLine`、`toolStorageIgnoredWarning` 与 `skillPathsFor` 是通用扩展点，全部保留，即使当前没有后端提供这些值。`supportsProjectConfig`、额外根能力与 selection/governance 不变。
- `src/config.ts`：保留 toolStorage ignored-warning 查询与 `LoadSandboxConfigDeps.platform` 通用注入，`getSandboxConfig({ platform })` 调用签名不变。只删除 Windows 专属测试与 `~\` home 展开（后者在路径清理任务中处理）。`resolveWorkspaceConfig` 的 platform 同样保留。
- `src/fence.ts`：删除驱动器相对路径与大小写不敏感 containment 特判；保留 inode/device 身份未知、精度丢失等通用 fail-closed 防护。
- `src/session-temp.ts`：只清理 Windows 布局注释；rename/删除重试等通用容错保留。
- `src/tool-storage/`：`ToolStoragePlatform` 保持通用 `NodeJS.Platform`，不做平台字面量收窄；删除 AppData、PATHEXT/大小写环境探测、`.cmd` / `.ps1` / `gradlew.bat` / `mvnw.cmd` / `Scripts` 等 Windows 入口与 pnpm Windows lock root。Linux/macOS 检测、override、materialize 与 containment 不变；没有缓存目录约定的平台返回空根而不是抛错。保留 `detect.ts` 现有的 platform 类型断言，不新增映射分支。
- `package.json`：description 去掉 `windows-acl`；`files` 去掉 `resources/`；删除 `koffi`；保留 `@deepseek-ai/node-addon-system`。
- `tsconfig.json`：删除 `allowJs` / `checkJs` 与 `src/win32/**/*.js` include。
- `vitest.config.ts`：删除 `tests/win32/**` 排除项；保留 Windows 本机排除 `tests/posix/**`。
- `index-smoke.test.ts`：通用注册/会话用例统一注入 `hostFor("linux")`；新增 win32 空实现用例，断言零 `registerTool` / `registerCommand` / 事件订阅、不读取配置或创建 temp、有 UI 时 notify、print/json 无 UI 时 stderr、通知抛错不影响启动。
- 其它单元测试删除 Windows 专属 it/describe 与 pwsh mock；仅借用 win32 路径形状的 tool-storage 通用 override 用例改写为 Linux/macOS。
- `tests/unit/architecture.test.ts`：adapter paths 去掉 `src/win32`，mechanism names 与 BACKENDS 正则去掉 `windows-acl`。

### 5.4 仓库配置与文档

- `pnpm-workspace.yaml`：删除 `koffi: true` 构建许可。
- `pnpm-lock.yaml`：通过 pnpm 重新生成，删除 koffi 及平台包；不手改。
- `scripts/checks/packed-shared.ts`：Consumer 增加按平台跳过命令探针的声明；pi-sandbox 在 win32 跳过 `assertExtensionLoaded`，pack/manifest/tarball/install 照常。探针数量校验与摘要允许“本平台仅做安装验收”的消费方。
- `docs/guides/testing.md`：更新引用已删除 release.js、假 ACL/PowerShell fixtures、`hostFor("win32")` 的 pi-sandbox 示例；通用 Windows 规则继续适用于其它包。
- `pi-sandbox/README.md` / `README.zh.md`：平台表只保留 Linux/macOS；新增 Windows 不支持说明：本版本为空实现并警告、内建工具未受限，后续版本将用 `os` 字段阻止安装。删除全部 Windows 机制、例外、命令、技能、koffi、temp/标签说明。开发与 UI surface 同步更新，UI 表增加 Windows 未激活警告的 notify/stderr 行为。
- 迁移说明：升级前在旧版对每个受影响工作区与旧工具存储根执行 `/sandbox-release`；升级后命令不存在。已升级用户可临时安装 2.x 清理；不要把系统自带 Low 目录当作残留。
- 根 README 只在存在明确 Windows 支持声明时同步。

## 6. 验证

1. `pnpm install --frozen-lockfile` 后确认 lockfile 同步且无 koffi。
2. `pnpm --filter pi-sandbox run typecheck`、`run lint`、`test`。
3. `index-smoke` 的 POSIX 注入用例与 win32 空实现用例全部通过。
4. 根级 `check:host-deps`、`check:shared-deps`、`check:packed-shared pi-sandbox`：Linux 上 `/permission` 正向探针通过；Windows 上 pack/install 通过、命令探针按声明跳过。
5. `tests/unit/architecture.test.ts` 通过，平台知识只留在 host.ts。
6. 搜索确认现行代码、README、scripts 中不再有 windows-acl、win32 runner、koffi、sandbox-release、diagnose-windows 等引用；历史 specs/verification 除外。
7. 基线：本机 Windows 改动前已有 6 个 symlink EPERM 与 1 个 win32 语义超时；超时用例删除后消失，其余环境性失败不得误判为回归。POSIX 真机套件由 Linux CI 验证。

## 7. 遗留风险

- Windows 空实现没有沙箱；RPC/headless 可能丢弃警告，README 是持久告知渠道，直到后续 `os` 限制落地。
- 旧版本写入的 ACE、拒绝项与标签不会自动消失，只能按迁移说明用旧版清理或手工处理。
- `feat/windows-mxc` 保留为未合并分支；是否删除由分支所有者另行决定。
- 这是 breaking change，下一次发布需要主版本号与迁移说明；`os` 限制可在同次或后续发布加入。

# pi-sandbox：Windows MXC 后端与 ACL 边界收缩设计

日期：2026-12-21
状态：已实现；MXC / ACL 定向真机 e2e 和 helper 进程树清理实验通过。完整测试当前为 964 passed / 6 failed，剩余失败均为已知 symlink EPERM；当前限制和未验证项见 §9。
取代：`2026-10-03-windows-acl-sandbox-design.md` 与 `2026-12-03-windows-label-scope-design.md` 中关于 Low 完整性标签、镜像豁免和 Everyone `FILE_DELETE_CHILD` 拒绝的现行结论；其余 ACL 机制继续有效。

## 1. 背景

`windows-acl` 当前由三层组成：

1. `WRITE_RESTRICTED` 令牌与路径派生能力 SID；
2. 令牌 Low 完整性 + 授权树可继承 Low SACL；
3. 授权根上针对 Everyone 的 `FILE_DELETE_CHILD` deny ACE。

第 2 层改变真实目录树的完整性语义，沿硬链接扩散，并导致受限进程内部的命名管道写失败。第 3 层对所有正常用户和进程生效，会影响工作区内的删除、替换和依赖工具。两者的清理与兼容成本已经超过收益。

微软 MXC ProcessContainer 提供声明式文件路径策略和独立进程身份。Codex 的适配证明普通 Node/Rust 应用可以在不提权、不创建本地用户的前提下使用它。本设计把 MXC 设为 Windows 首选后端，同时保留 ACL 作为旧系统回退。

## 2. 目标与非目标

### 目标

1. Windows 后端链变为 `windows-mxc` → `windows-acl`；MXC 主机能力不可用时选择 ACL。
2. MXC 支持项目级 `extensionSettings.pi-sandbox`，并在 `workspace-write` 下把当前工作区根的项目配置目录（默认 `.pi`，实际使用宿主 `CONFIG_DIR_NAME`）纳入 `deniedPaths`，保护整棵子树。
3. ACL 回退继续声明 `supportsProjectConfig: false`，与 landlock 同类：不能可靠保护嵌套配置目录时，不接受项目层配置。
4. ACL 新授权不再设置令牌 Low、不再写 Low/Medium 标签、不再添加 Everyone `FILE_DELETE_CHILD` deny。
5. 旧 ACL 授权根在下一次授权时自动迁移：移除本包写入的精确旧 deny 与 Low 标签；`/sandbox-release` 继续处理历史残留。
6. 去掉 Low 后，ACL 与 MXC 都允许全局 `extraWritableDirs` 进入受限命令；`toolStorage` 仍不自动授予。
7. 保持现有 shell 输出捕获、超时、中止、退出码和拒绝分类契约。

### 非目标

- 不实现 Codex elevated 的独立本地用户、DPAPI、Windows 防火墙/WFP 或提权 setup。
- 不实现网络隔离；MXC 的网络姿态保持放行。
- 不保护 `.git`、任意层级的其他 `.pi`、`AGENTS.md` 或硬链接文件对象别名。
- 不让 ACL 回退支持项目层配置，也不声称其 `.pi` 删除边界完整。
- 不改变 POSIX 后端和全局/项目配置合并规则。
- 不自动提交、推送或发版。

## 3. 后端选择与依赖

### D1：顺序与能力

`RunnerKind` 增加 `"windows-mxc"`。`BACKENDS` 的 Windows 顺序为 MXC、ACL。

MXC 只有在以下条件全部满足时才可用：

- Node 版本满足 Windows 原生 stdio 要求：24.x ≥ 24.21，或 ≥ 26.8；Bun 不使用此后端；
- 包内 `mxc-probe.js`、`mxc-runner.js` 存在；
- 能解析 `@microsoft/mxc-sdk/v1`；
- 同步 `probe()` 未抛错，返回 `tier === "base-container"`、无 `error`，且 `probes.baseContainerSupportsDenyPaths === true`。

最后一项是接受项目层配置和保护 `.pi` 所必需的。主机有 MXC 但不支持 deny paths 时，整体回退 ACL，而不是选中 MXC 后再让项目配置处于半保护状态。

探测结果在进程内按平台缓存，沿用 `selectRunner` 的缓存。测试通过 `windowsMxcProbe`、`windowsMxcRunnerPath`、`nodeExecutable` 等 hooks 注入结论，不依赖真机。

### D2：依赖形态

`pi-sandbox` 增加：

```json
"optionalDependencies": {
  "@microsoft/mxc-sdk": "1.2.0"
}
```

锁定 1.2.0：其 V1 probe/request 类型与本设计一致，且已过本仓库 supply-chain 策略的新版本观察期。SDK 约 120 MiB；作为 optional dependency，只要包管理器没有 omit optional，就会在**所有平台**默认下载安装，并非仅在 Windows 下载。非 Windows 不加载它；Windows 上可选依赖缺失或原生资产不可用时回退 ACL。当前发布结构接受这项跨平台安装成本，不拆分平台包装包；平台化分发是后续待办，尚未做全平台 clean-room 安装验证。`node-pty` 只被 MXC PTY 路径延迟加载，pi 不使用 PTY，在 pnpm `allowBuilds` 中设为 `false`。

`src/win32/*.js` 继续保持纯 ESM JavaScript，因为发布后的扩展不会对 `node_modules` 内的 TypeScript 做类型剥离。

## 4. MXC 执行模型

### D3：独立 helper + 继承 stdio

TS 侧只构造：

```text
node mxc-runner.js --workspace <dir> --temp <dir> --mode <mode> \
  --probe-timeout <ms> [--writable <dir>]... [--protected <dir>] [--no-acl-fallback] \
  -- <command argv...>
```

`mxc-runner.js` 动态 import SDK，构造 `ContainerRequest`，保留进程内同步 host probe。请求级 `probe(request)` 由独立 Node 子进程执行：`spawnSync(process.execPath, [mxc-probe.js, "--request"], ...)` 通过 stdin 传入完整 JSON request，不把 request/environment 放进命令行或临时文件，并使用 `probeTimeoutMs`（缺省 5000）作为子进程 timeout。probe 子进程只输出单行、有界且不含原生 error 对象的安全结论；超时、非零退出和畸形输出都按启动前 probe 失败处理，绝不 spawn workload。probe 成功后使用 `spawnWithExtendedOptions(request, { stdio: "inherit" })`。workload 子进程继承 helper 的 stdout/stderr/stdin，因此 pi 现有的管道捕获和流式输出不变，helper 不需要转发两份输出。

helper 等待 `child.wait()`，把根进程退出码作为自己的 `process.exitCode`，最后 `dispose()`。pi 超时或中止时杀死 helper；helper 退出关闭 MXC job handle，由系统终止沙箱进程树。MXC request 自身不设置有限 `timeoutMs`，避免与 pi 的计时器重复。

启动前错误统一输出 `windows-mxc-run: <detail>` 并以 127 退出；命令已经启动后的非零退出码原样透传。MXC 后端的 failure rules 同时识别 `windows-mxc-run: ` 与回退后的 `windows-acl-run: `。

### D4：运行期回退边界

选型期主机不可用直接选择 ACL；该后端 `supportsProjectConfig: false`，所以项目层配置为 unsupported，不依赖运行期状态。

所有由 TS 构造的 `workspace-write` MXC 请求都有保护根，并同时显式输出 `--protected <dir>` 与 `--no-acl-fallback`。即使项目命名空间是 absent/untrusted，`.pi` 仍可能含扩展、技能或其它 settings，因此运行期 **workspace-write 一律不降级 ACL**。helper 自身也执行两条独立门禁：只要存在 `protectedRoot`，即使没有 `--no-acl-fallback` 也拒绝回退；只有 flag 而没有保护根时同样拒绝，不能只依赖 TS 传 flag。

`read-only` 没有保护根；在未显式传 `--no-acl-fallback` 时，import、host/request probe 或 spawn 之前的准备失败可以在同一进程内直接调用 ACL runner 的 `main()`，继承同一组 stdio 和 job 生命周期。请求 probe 的超时、非零退出、畸形输出和策略不兼容都走这条启动前失败规则：ungated read-only 可回退，带保护根或 flag 的调用 fail-closed，且两种情况下都不会先 spawn MXC workload。

`spawnWithExtendedOptions` 一旦尝试后失败不自动重试，也不回退 ACL，避免不确定是否已执行的命令产生第二次副作用。该限制只作用于 workload；请求 probe 子进程使用上述 `probeTimeoutMs`，不再给实际 workload 增加第二层 MXC timeout。

## 5. MXC 文件策略

### D5：读、写与拒绝路径

- `readwritePaths`：仅 `workspace-write` 下包含 workspace、session temp 和 `extraRoots`；`read-only` 为空。
- `readonlyPaths`：保留“尽可能读全盘”的现有语义，包含所有本地固定/可移动卷根，以及 workspace、temp、extra root 和实际 cwd 所在卷；网络/可移动显式路径所在的 UNC/驱动器根始终加入。卷根只读不依赖枚举整棵树。
- `deniedPaths`：`workspace-write` 下包含保护根的词法路径；若其 realpath 不同，也加入 realpath。`read-only` 不需要额外 deny。
- 任何等于保护根或位于保护根内部的 `readwritePaths` 条目都被移除，防止更具体的写授权覆盖拒绝。保护根的祖先写授权保留，由更具体的 deny 覆盖。
- 所有路径必须是绝对、规范化的 Windows 路径；不把顶层 junction 无条件 realpath 后替换词法路径。

保护根不存在时，helper 在启动前创建空目录，使 deny 作用于真实存在的对象；这与 bwrap 留下只读挂载点的副作用同类。若创建或 lstat/realpath 失败，命令 fail-closed。保护根已经是 reparse point 时，同时拒绝词法路径和解析目标，不跟随删除或重建它。

### D6：环境、网络与 UI

- 继承 pi 传给 helper 的完整环境，使用显式 environment；确保 `SYSTEMROOT`、`LOCALAPPDATA` 存在且大小写不重复，保留 `TEMP`、`TMP`、`TMPDIR`、`PATH` 和 PowerShell 变量。
- `workingDirectory` 使用 helper 的实际 `process.cwd()`，并保证其卷进入只读集合。
- 网络保持现状：`egress.default = "allow"`、`ingress.default = "allow"`、`hostLoopback = "allow"`。
- PowerShell 需要 Win32k/桌面：`ui.disable = false`、`clipboard = "none"`、`allowInputInjection = false`；ProcessContainer 使用 `isolation = "desktop"`、`desktopSystemControl = false`、`systemSettings = "none"`、`ime = false`，并保留 Codex 已验证的 `registryRead` capability。
- `clearPolicyOnExit = true`。不根据 `needsDaclAugmentation` 自行修改宿主 ACL。

## 6. ACL 边界收缩与迁移

### D7：新授权模型

`grantWrite` 只合并路径能力 SID 的 allow ACE，保留现有 `FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD` mask、`WRITE_DAC`/`WRITE_OWNER` 排除、路径锁和精确 ACE 快路径。

`runner.js` 不再：

- 创建或应用 Low/Medium 标签；
- 调用 `restrictTokenIntegrity`；
- 执行多硬链接可执行文件的 Medium 豁免、修复遍历或 `.exempt` 标记。

令牌保持 Medium。默认 DACL 补丁继续保留，用于让受限进程创建的新管道/内核对象通过 `WRITE_RESTRICTED` 检查。read-only 同样不再降 Low。

`label.js` 只保留 release/迁移仍需要的 security descriptor 读取和标签读写函数；镜像豁免与 marker 代码及其测试删除。

### D8：旧状态自动迁移

下一次对旧根调用 `grantWrite` 时，在锁内：

1. 从显式 DACL 中移除与旧实现完全一致的 Everyone `FILE_DELETE_CHILD` deny（精确 mask、`CONTAINER_INHERIT_ACE`、非继承 ACE）；
2. 仅当同一路径存在本包能力 ACE、能够证明是旧授权根时，才把根 SACL 设为不可继承 Medium，借继承传播清除子树继承的 Low；不修改无法证明归属的外来 Low 目录；
3. 应用新的能力 allow ACE；
4. 完成后，后续命令走无 DACL/SACL 写入的快路径。

子对象上的显式 Medium/Low 标签若保留，不再影响 Medium 受限令牌；`/sandbox-release` 的历史残留统计和手动清理职责不变。

### D9：额外根与项目配置能力

ACL 与 MXC 的 `processExtraRoots` 都改为 `{ toolStorage: false, configuredDirs: true }`，`fenceExtraRoots` 相同。删除“file tools only”状态后缀；`toolStorage` 仍不自动探测/授予，文案改为 Windows 不自动授予、可显式列入 `extraWritableDirs`。

`supportsProjectConfig`：

| 后端 | 值 | 原因 |
|---|---|---|
| windows-mxc | `true` | 请求级 probe 必须证明 deny paths 可用，策略同时覆盖词法与 realpath |
| windows-acl | `false` | 没有可靠的父目录 `FILE_DELETE_CHILD` 删除边界，不能保证 `.pi` 不被删改 |
| unavailable | `false` | 无强制面 |

因此 ACL 回退时项目命名空间继续整体忽略，`/permission` 显示 `ignored (windows-acl cannot protect ...)`。

## 7. 已知限制

- ACL 不再阻止通过宿主父目录 `FILE_DELETE_CHILD` 删除写根外对象，也不能完整保护 `.pi`；这是本次明确接受的降级。
- ACL 的 Everyone 可写位置、硬链接别名和读不受限问题仍存在。
- MXC 的 hard link 不同路径名按各自策略判定；junction deny 绕过和不存在路径行为在不同 Windows build 上仍有开放问题，必须保留词法+realpath 并做真机负向测试。
- MXC 卷根写授权不递归；本设计的写根都是具体目录，不受影响。只读卷根的目录枚举是否需要额外 `enumeratePaths` 由真机验证决定；若需要，只能在 capability 支持时补充，不能放宽写授权。
- 网络共享、可移动盘和慢路径的请求级 probe 可能超过 `probeTimeoutMs`；带保护根或 flag 的请求 fail-closed，ungated read-only 按 D4 决定是否进程内回退 ACL，绝不重复执行已尝试的 workload。
- MXC 的实际 PowerShell、Node pipe、pnpm hard link、Git 和进程树清理兼容性必须在受支持 Windows 真机验证；CI 的 Windows runner 不保证具备 PSEC。

## 8. 验证设计

1. 单元测试覆盖版本门控、probe 判定、后端顺序与回退、argv、路径过滤、环境/网络/UI 常量、退出码分类。
2. 配置测试覆盖：MXC 选中时项目层 enabled；ACL 选中时 unsupported；`workspace-write` 的保护根始终同时带 `--no-acl-fallback`，projectState absent 但 `.pi/extensions` 存在时准备失败也不执行命令；read-only 无保护根且无 flag 时允许启动前 ACL 回退。
3. ACL 单元测试覆盖：新 grant 不含 Everyone deny/label；旧 deny 与 Low 的精确迁移；runner 不再调用完整性/豁免；额外根 argv 恢复。
4. Windows 真机 ACL e2e：普通文件写成功、根外内容写拒绝、Node 孙进程 pipe 成功或仅出现上游 libuv#5464 的精确 `EPERM`、授权后根 SACL 无新增 Low、宿主进程可正常删除工作区文件；旧删除逃逸断言按新边界重写，不再把 Low 保护当作预期。
5. Windows 真机 MXC e2e（仅 probe 可用时运行并明确报告 skip 原因）：workspace/temp/extra 写、根外写拒绝、`.pi` 内容写入/创建/删除拒绝、普通子进程 pipe、项目 settings 生效、网络放行、junction 与 hard link 现状。
6. 运行 `pnpm --filter pi-sandbox typecheck`、`lint`、整套 vitest，并在推送前跑仓库架构守卫和 host-deps 检查。

## 9. 实现与验证状态（2026-12-21）

### 已验证

- 实现已落地：Windows 后端链为 MXC → ACL；MXC helper 使用独立 Node 进程，请求级 probe 再经独立 Node 子进程与 timeout 执行，保留词法与 realpath deny、继承 stdio；只有 ungated read-only 可在启动前进程内回退 ACL。ACL 新授权不再降 Low、不写 Everyone delete-child deny，额外 `--writable` 已恢复；旧根在下一次授权时执行精确迁移。
- 验收主机为 Windows 11 家庭版 build 26300、Node 26.14.0。真实 SDK `probe()` 返回 `tier: "base-container"`、`baseContainerSupportsDenyPaths: true`、`baseContainerSupportsEnumeratePaths: true`、`nativeCaptureAvailable: true`、`needsDaclAugmentation: false`。
- `tests/win32/mxc-e2e.test.ts`：5/5 通过。覆盖工作区/temp/extra 写入、退出码与 stdout、Node 孙进程 pipe、根外读取与写入拒绝、既有和缺失 `.pi` 的修改/创建/删除拒绝、保护树内嵌套 RW 授权过滤，以及 junction 的词法路径和 realpath 双向拒绝。
- `tests/win32/e2e.test.ts`：22/22 通过。覆盖 ACL 普通读写、额外根、无新增 Low/Everyone deny、宿主删除/替换、旧根迁移与 release、删除边界降级、toolStorage 不自动授予、退出码和 pipe 用例。pipe 用例仍按上游 libuv#5464 只接受成功或精确 `EPERM`；本机补充探针观察到 `spawnSync` 与 `execFileSync` 均为 `EPERM`。
- PowerShell 补充 smoke：MXC 下当前 pwsh 与 Windows PowerShell 5.1 的直接输出、`cmd.exe` 原生输出捕获、Node 原生输出捕获全部成功。ACL 下两者直接输出成功，Windows PowerShell 5.1 的两类原生输出捕获成功；当前 pwsh 的两类原生输出捕获均以 `\\.\pipe\LOCAL\dotnet_*` Access denied 失败。这是本机实测限制，不计作通过，也不与 libuv pipe 结果混为一谈。
- Node pipe 补充 smoke：MXC 的 `spawnSync` 与 `execFileSync` 都成功并读到预期 stdout；ACL 两者都精确复现 `EPERM`。
- Git smoke：两个后端的本地 `git init`、`git add` 和带命令行临时身份的 `git commit` 均成功；未修改全局 Git 配置。
- 启动前回退边界：快速注入测试覆盖保护根在有无 flag 时均 fail-closed、flag 单独存在时 fail-closed、ungated read-only 可回退，以及请求 probe 超时/非零/畸形输出时不调用 `spawnWithExtendedOptions`。配置解析 → confine → helper 的链路用例确认：项目命名空间 absent 但 `.pi/extensions` 存在时，准备失败不会调用 ACL 或 workload。
- 进程树补充实验：两个后端分别启动一个受限 Node 子进程及其 Node 孙进程，记录 PID 后只终止 helper。两个实验的受限子/孙进程均在轮询窗口内消失，无残留；这验证了 timeout/abort 所依赖的 helper 终止与 Job 清理机制。
- `/permission` 定向测试确认：MXC 下可信项目层显示 enabled，ACL 下显示 unsupported / shell NOT enforced；两段共 3 个用例通过。没有新增 `ctx.ui` 方法或 UI 守卫。
- 静态验证：`typecheck`、`lint`、`tests/unit/architecture.test.ts`（3/3）和 `check:host-deps` 均 exit 0。lint 只有仓库现有 Biome schema 2.5.0 对 CLI 2.6.11 的版本提示。
- 完整 `pnpm --filter pi-sandbox test` 已实际运行：61 个测试文件中 **57 passed / 4 failed**，970 个测试中 **964 passed / 6 failed**。**当前剩余 6 个失败全部是已知目录 symlink EPERM**，完整名称与复跑结果见 Task 6 报告；这些失败不记作通过。早期 UNC 超时、PowerShell 选型隔离以及本轮 backend-contract 的 probe timeout 夹具遗漏均已修复，不属于当前未解决项。

### 未验证或明确受限

- 当前主机的 MXC 可用，未在不修改 SDK / 全局环境的前提下自然复现“SDK 缺失、DLL 加载失败、Node 过旧导致选型期落到 ACL”。这些选型分支由注入单测覆盖；运行期回退边界由上述快速测试与配置到 helper 的链路用例覆盖。
- 主机只有系统盘 C:，没有专用非系统盘、可移动介质或安全 UNC/网络共享目标，因此 **UNC、非系统盘、网络共享和可移动介质均未做真机验收**。曾出现的 UNC 单测超时只是历史环境结果；相关负向用例已改为不访问真实网络，单测不再超时不构成 UNC 或网络共享验收。真实网络 egress 也未单独验收。
- junction 负向用例只在 build 26300 通过；其它 Windows build 的 junction / 缺失路径行为、只读卷根枚举和 hard-link 文件对象别名未做完整真机矩阵，不扩大结论。
- 两个后端在未配置共享 store、未搬迁 cache/store、未改全局配置的条件下运行 `pnpm install` 均 exit 1；因此未验证“显式授予共享 store 后 pnpm install 与 hard link 全成功”，只记录该受限场景结果。
- helper 强杀实验验证了进程树清理机制，但未另起完整 pi 会话驱动真实计时器和 abort 事件链。
- 当前 pwsh 在 ACL 下的原生输出捕获失败尚未修复；Node/libuv pipe 的精确 `EPERM` 也仍是上游限制。文档不得把这两项写成全平台成功。

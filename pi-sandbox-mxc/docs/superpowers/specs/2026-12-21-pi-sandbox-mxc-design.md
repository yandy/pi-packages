# `@yandy0725/pi-sandbox-mxc` 独立扩展设计

日期：2026-12-21
状态：已批准

## 1. 意图

新建公开 Extension Package `@yandy0725/pi-sandbox-mxc`，目录 `pi-sandbox-mxc`。它是可独立安装和发布的完整 pi 扩展，以 `@microsoft/mxc-sdk` 作为唯一的受限命令执行机制，提供与 `@yandy0725/pi-sandbox` 相同的核心用户工作流。两个扩展共用 `extensionSettings.pi-sandbox`，使用户切换扩展时无需迁移配置。

首版在代码上覆盖 Windows、Linux、macOS，分别使用 ProcessContainer、Bubblewrap、Seatbelt。Windows 与 Linux 按第 7 节和 README 平台矩阵声明真机验收；macOS 交付实现、策略单测和环境门控的集成测试，但不标记为已经真机验收。

本设计不包含 Windows ACL。不得移植、导入、修改或回退到 ACL，也不包含 DACL/ACE/完整性标签、授权迁移、`/sandbox-release` 或相关测试。

## 2. 目标、非目标与反目标

### 2.1 目标

1. 提供 `read-only`、`workspace-write`、`danger-full-access` 三档权限。
2. 接管模型发起的 shell、`write`、`edit` 工具；Windows 受限模式只开放 `powershell`，并以隐藏的拒绝壳占住 `bash` 名称。
3. 提供 `/permission`、单次提权审批、denial 快速通道、主动提权限流、子会话审批转发和配置告警。
4. 提供每会话 temp、显式 `extraWritableDirs`、POSIX 内置工具存储、可信项目配置和项目配置目录保护。
5. 三端都只通过 MXC V1 API 执行受限 workload；SDK、原生能力、策略或 helper 不可用时 fail-closed。
6. 保留现有 shell 输出捕获、退出码、timeout、abort 和进程树清理契约。
7. 文档如实列出后端差异和验收范围，不把代码覆盖或测试 skip 写成真机通过。

### 2.2 非目标

- 不修改 `pi-sandbox` 的产品代码，不在本次承担其 ACL 删除或后续 Windows 接入。
- 不抽取新的共享 core，不让两个公开扩展互相 import 内部模块。
- 不支持 LXC、WSLC、MicroVM、Hyperlight、IsolationSession、Windows Sandbox 或 PTY/lifecycle API。
- 不提供非 MXC runner、bwrap-compatible `runnerCommand`、自定义 runner failure signatures 或 ACL 回退。
- 不做读取隔离；`read` 工具不接管，宿主可读文件原则上仍可被受限命令读取，显式 `deniedPaths` 除外。
- 不接管用户输入的 `!` / `!!`、RPC `user_bash` 或 pi 外部进程。
- 不提供 GPU 自动发现与设备透传；各平台限制与后续接入条件见 [GPU 支持现状与上游依赖](../../gpu-support.md)。
- 不支持与 `pi-sandbox` 同时启用，不承诺同名工具叠加时的行为。
- macOS 不纳入本次真机验收；Linux 的验收范围以第 7 节和 README 平台矩阵为准。

### 2.3 反目标

- 任一受限路径因异常、缺依赖或能力不明而裸跑原命令。
- workload spawn 尝试后自动重试，造成重复副作用。
- 为追求表面一致而静默缩小网络、文件或进程清理语义。
- 复用 `pi-sandbox` 的全局状态键或 temp 目录，造成两个扩展的运行时状态互相污染。
- 执行共享配置中的 `runnerCommand`，或让 `runnerFailureSignatures` 替代本包的 MXC 失败契约。
- 把模型可见提示词当成强制边界，或通过改写缓存目录规避审批。

## 3. 已确定约束与外部事实

### 3.1 SDK 与运行时

- npm 当前最新版本为 `@microsoft/mxc-sdk@1.2.0`，首版固定为普通 `dependencies` 的 `1.2.0`，不使用 optional dependency。
- 公开入口只有 `@microsoft/mxc-sdk/v1`；包根没有公开 API。
- 使用 `getPlatformSupport()`、Windows `probe()` / `probe(request)`、`spawnWithExtendedOptions()`、进程 `wait()` / `dispose()`。
- SDK 要求所有后端使用 Node >=24；Bun 不进入任何后端的执行路径。Windows inherited stdio 另要求 Node 24.x >=24.21、Node 26.x >=26.8 或更新受支持主线，Node 25 不进入 Windows 执行路径。
- SDK 体积和全平台原生资产属于首版接受的安装成本。`node-pty` 构建脚本关闭，因为不使用 PTY。

### 3.2 后端能力

| 宿主 | 后端 | 关键要求 |
|---|---|---|
| Windows | ProcessContainer (`base-container`) | 原生 PSEC、request probe 成功、支持 `deniedPaths`、受支持 Node stdio |
| Linux | Bubblewrap | x86-64/AArch64、bwrap >=0.5；缺失 deny mountpoint 等能力由 SDK 验证；开放 egress 还需要其网络工具链 |
| macOS | Seatbelt | macOS 15+、SDK 原生 Seatbelt 可执行资产 |

MXC Bubblewrap 默认是最小文件系统，并拒绝 `ingress.default: "allow"` 与 `hostLoopback: "allow"`；因此 Linux 无法兑现 pi-sandbox 的完整“网络放行”语义。Seatbelt 的进程树清理是 best effort。以上属于必须公开的后端差异，不得隐藏。

Linux 的宿主只读视图由 `/` 的顶层条目枚举生成，排除 `/dev` 与 `/proc`。MXC 的私有 `/dev`、`/proc` 挂载先于策略挂载建立，递归 `/` 会覆盖二者，使字符设备打开失败并让宿主 proc 视图绕过 PID namespace；`/tmp` 保留为宿主只读顶层挂载，会话 temp 由更具体的 rw bind 覆盖。

`/`、`/dev`、`/proc` 不得作为 Bubblewrap 写根（含解析到这些路径的 symlink 别名）。只读候选若与写根真实路径相同或位于写根内部，必须从只读集合剔除，避免 `/bin -> /usr/bin` 这类更具体的 ro 别名反过来限制 `/usr` 的 rw 授权。

### 3.3 仓库约束

- 遵守 `docs/guides/pi-package-spec.md` 与 `docs/guides/testing.md`。
- 操作系统事实来自 `@yandy0725/pi-shared/host`；平台名只在宿主适配器读取。
- MXC 机制事实写成本包后端定义对象；通用层不比较平台名或后端名。
- helper 由独立 Node 直接启动，发布在 `node_modules` 后不能依赖 TypeScript 类型剥离，因此入口使用带 `// @ts-check` 的 ESM JavaScript。
- 共享私有包按 `devDependencies: workspace:*` + `bundleDependencies` 成对声明，并通过真实 tarball 探针验收。

## 4. 方案比较与选择

### 方案 A：`pi-sandbox` 的可插拔 MXC 后端

通用工具、审批和围栏仍由 `pi-sandbox` 提供，MXC 只实现 runner。优点是安全通用层只有一份；缺点是两个包版本耦合，`pi-sandbox` 继续保留 Windows 入口，还需要引入可公开消费的 backend library 包形态。

### 方案 B：独立完整 Extension

`pi-sandbox-mxc` 自己装配完整用户工作流和三端 MXC 后端，与 `pi-sandbox` 互斥。优点是发布、后端语义和故障边界独立，不改变 `pi-sandbox` 的 POSIX 默认行为，同时通过共享配置命名空间降低切换成本；代价是通用安全逻辑需要移植并承担同步维护成本。

**选择方案 B。** 通用模块与相关测试一起移植，复用 `pi-shared` 已有机制；不做边界模糊的半共享 core，也不从本包 import `pi-sandbox` 内部路径。

## 5. 用户可见行为

### 5.1 工具与权限模式

| 模式 | shell | write/edit |
|---|---|---|
| `read-only` | workspace、temp、extra roots、tool storage 均无写授权 | 除明确设备性例外外，普通文件写全部拒绝 |
| `workspace-write` | workspace + session temp 可写；按后端能力追加 extra roots 与 POSIX tool storage | 使用同一组 canonical roots；项目配置目录始终拒绝 |
| `danger-full-access` | 不调用 MXC，执行原 shell argv | 直接放行；仍注入同一个 session temp 环境 |

优先级：单次已批准提权 > 进程级 `/permission` override > 当前 workspace 的有效配置。

Windows 受限模式仅支持 `powershell`。`bash` 以 `exposure: "hidden"` 注册，模型不可见且每次受限调用都拒绝；只有显式 `danger-full-access` 可执行原 bash。POSIX 开放 `bash`，`powershell` 是否存在仍由宿主工具可用性决定。

### 5.2 配置

命名空间与 `pi-sandbox` 共用 `extensionSettings.pi-sandbox`。共享范围仅限配置文件和下列同义字段；运行时配置缓存、permission、denial、broker、limiter 与 temp 仍由两个扩展各自持有。用户停用其中一个扩展、启用另一个后，无需迁移或改写这部分配置。

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "mode": "workspace-write",
      "probeTimeoutMs": 5000,
      "toolStorage": true,
      "extraWritableDirs": []
    }
  }
}
```

| 字段 | 默认值 | 语义 |
|---|---:|---|
| `mode` | `workspace-write` | 三档默认模式；非法值告警并回落默认 |
| `probeTimeoutMs` | `5000` | host/request probe 的正数有限毫秒上限；缺省或 JSON `null` 静默采用 `5000`，其它非数字、非有限数或非正数值告警并仅将该字段回落为 `5000` |
| `toolStorage` | `true` | POSIX 自动检测并开放内置存储；Windows 不自动授予 |
| `extraWritableDirs` | `[]` | 已存在绝对目录；支持 `~` / `~/`（Windows 含 `~\`），非法条目逐项告警并忽略 |

`probeTimeoutMs` 的字段级处理对全局与已接受的可信项目合并配置一致：保留有效 `mode` / `toolStorage`，有效 extra roots 的既有解析与保留行为不变，尤其不得把显式 `read-only` 放宽成 `workspace-write`。任何剩余的非预期核心配置加载/校验异常必须 fail-closed 到 `read-only`，不得使用会丢弃可信严格模式的整核默认回落；此时有效 extra roots 只作为配置值保留，不授予写权限。非法 `mode` 本身没有可保留的有效模式，仍按该字段的默认值处理。

`runnerCommand` 与 `runnerFailureSignatures` 是 `pi-sandbox` 的非 MXC 后端协议。本包发现任一字面非 null 字段时发出一次配置告警并忽略二者：不校验或执行其中的 runner，不用它们替换 MXC failure rules，也不让其它共享字段连带失效。切换扩展后仍由 MXC 唯一决定受限执行与失败分类；这一行为必须写入切换文档和配置测试。

全局与可信项目层沿用 `pi-sandbox` 的分离读取和缓存模型：先依据全局配置判断实际后端能力，只有项目可信且后端能保护项目配置目录时才接受整个项目命名空间；否则整个项目命名空间忽略，防止项目配置借 `danger-full-access` 自举。全局使用宿主 `SettingsManager.getGlobalSettings()` 且 `projectTrusted: false`。`pi-package-spec.md` 中目前只允许 `pi-sandbox` 使用该例外的条文需要同步泛化到本包，普通扩展规则不变。

### 5.3 `/permission` 与提权

`/permission` 显示或切换进程级模式，状态至少包含：

- 生效模式及来源；
- 选中的 MXC 后端与 enforcement；
- workspace、session temp；
- 项目配置状态及项目目录的 shell/file-tools 保护状态；
- extra roots、tool storage；
- Windows shell 激活状态。

提权参数沿用 `sandbox_permissions` + `justification`，并保持：

- 仅严格更宽的请求进入审批；同档不弹窗，非法目标报错。
- 同类真实 denial 提供一次性快速通道，不消耗主动额度。
- 主动轨使用进程级令牌桶：容量 3，每 5 分钟补 1，父子会话共享。
- 只有逐字 `Allow once` 批准；Deny、取消、异常和非预期 RPC 值均 fail-closed。
- 非 TUI 审批有 300 秒本地 deadline；迟到结果无效。
- 子会话通过显式 child→parent link 转发；无通道时不执行、不扣款。
- 审批公告发送 `notify:request`，失败不改变审批控制流。
- 主动扣款提醒经 `context_with_system` 注入，正常 assistant 完成后停止。

所有全局键使用 `Symbol.for("@yandy0725/pi-sandbox-mxc:…")`，不得与 `pi-sandbox` 共享 permission、denial、broker 或 limiter 状态。

### 5.4 Session temp 与工具存储

- temp 基名使用 `pi-sandbox-mxc`，每个扩展会话独立目录。
- 第一次实际工具调用时创建；`/permission` 查询不创建。
- `TMPDIR`、`TMP`、`TEMP` 在三种模式和提权重试中都指向该目录。
- reload 保留，session shutdown 尽力删除；保留安全校验、pid 标记和崩溃残留清扫。
- temp 准备失败时不执行命令或文件写入。
- POSIX tool storage 复用现有检测、危险路径检查、创建和 realpath 管线；Windows 只接受用户显式列入 `extraWritableDirs` 的存储目录。
- 不自动迁移缓存，不通过环境变量或 CLI flag 把全局缓存搬入 workspace。

### 5.5 互斥与文档

`pi-sandbox-mxc` 与 `pi-sandbox` 不得同时启用。README 明确同名工具覆盖不是可组合机制，并给出二选一安装/停用方式。首版不承诺自动检测另一个扩展；文档不把互斥声明误写成运行时隔离保证。

## 6. 实现结构

### 6.1 模块边界

```text
pi-sandbox-mxc/
├── index.ts                     # 扩展装配、事件与命令注册
├── src/
│   ├── host.ts                  # 仅 shell 策略与 detectHost；OS 事实委托 pi-shared/host
│   ├── tools.ts                 # 工具定义与提示词
│   ├── shell-ops.ts             # spawn、输出、timeout/abort、进程树
│   ├── policy.ts / fence.ts     # 三档策略、canonical roots、write/edit 围栏
│   ├── config.ts / workspace-config.ts
│   ├── permission.ts / escalation*.ts / approval-dialog.ts
│   ├── session-temp.ts / tool-storage/
│   ├── backends/
│   │   ├── types.ts             # RunnerPolicy、Backend、probe/failure 契约
│   │   ├── index.ts             # 后端注册与选型，不含平台分支
│   │   ├── processcontainer.ts  # Windows 机制定义
│   │   ├── bubblewrap.ts        # Linux 机制定义
│   │   └── seatbelt.ts          # macOS 机制定义
│   └── runtime/
│       ├── mxc-runner.js        # 独立 workload helper
│       ├── mxc-probe.js         # 有界 host/request probe
│       ├── mxc-policy.js        # 纯 request 构造
│       └── …                    # 窄参数、路径、命令行适配器
└── tests/
```

通用代码不 import `node:path` 的 `win32` / `posix` 实现，不读取 `process.platform`，不比较后端名。测试用 `hostFor(platform)` 与后端 hooks 覆盖另一平台；真实系统行为放入 `tests/win32` 或 `tests/posix`。

### 6.2 Helper 与生命周期

每次受限 shell 调用经独立 Node helper 执行：

1. TS 后端只构造 helper argv 和 `RunnerPolicy`，不直接执行 workload。
2. host probe 在独立进程中运行并受 `probeTimeoutMs` 限制；诊断输出为单行、有界、安全 JSON，不序列化原生 `MxcError.details`。
3. Windows 再把完整 request 经 stdin 交给独立 request probe；request 与环境不进入 argv 或临时文件。
4. probe 成功后调用 `spawnWithExtendedOptions(request, { stdio: "inherit" })`。helper 继承 pi 已建立的 stdio 管道，避免二次转发。
5. 等待 `child.wait()`，镜像正常 workload exit code，并在所有路径 `dispose()`。
6. 不设置 SDK workload `timeoutMs`；pi 外层统一计时和中止。timeout/abort 终止 helper，由 MXC 后端清理受限进程树。

Linux/macOS 使用 `getPlatformSupport()` 做 host capability 判定，实际 launch 继续执行 SDK 自身 request validation；不得套用 Windows 专属的 tier/deny probe 结论。

错误分两类：

- workload handle 尚未返回：输出本包专属 startup signature，exit 127，表示 SDK 未确认 workload 已启动。
- handle 已返回但 terminal result 无法取得：输出不同 execution signature，exit 125，表示结果未知，绝不声称“未执行”。

一旦进入实际 `spawnWithExtendedOptions()` 调用，任何失败都不重试、不换后端、不裸跑。helper 或 probe 的异常、超时、空输出、畸形 JSON、矛盾能力字段都按不可用处理。

### 6.3 文件系统策略

所有 policy 路径先 canonical 化、去重并保持绝对路径。`workspace-write` 的公共输入为 workspace、session temp、允许的 extra roots/tool storage 和项目配置保护根；`read-only` 的 `readwritePaths` 为空。

| 后端 | `readonlyPaths` | `readwritePaths` | `deniedPaths` / 保护 |
|---|---|---|---|
| ProcessContainer | 固定/可移动卷根、SystemDrive，以及实际路径所在卷或 UNC 根 | workspace、temp、显式 extra roots；Windows 无自动 tool storage | 项目配置根的词法路径与 realpath；过滤保护树内的嵌套写授权 |
| Bubblewrap | 发现的可读顶层条目，排除 `/dev`、`/proc` 以及真实路径位于写根内的候选 | workspace、temp、extra roots、检测到的 tool storage | 项目配置根的解析路径；由 SDK 处理别名与 mount precedence |
| Seatbelt | `/` | 同 Bubblewrap | 项目配置根；由 SDK 解析 symlink 与路径优先级 |

约束：

- Linux 发现的顶层只读授权或 Seatbelt 的 `/` 若被 SDK 或宿主拒绝，该后端不可用并 fail-closed；不得悄悄改成最小文件系统后仍宣称语义对齐。
- 项目配置保护根在 workspace-write 下始终生效，与项目 settings 是否存在无关。缺失时创建空目录；创建、lstat 或 realpath 失败则不启动 workload。
- reparse point/symlink 同时保留词法与解析目标；不得用 realpath 替换掉唯一的词法保护。
- `deniedPaths` 可能同时阻止读取，这是与 pi-sandbox 只读挂载保护的差异，README 必须说明。
- 根目录写授权不递归的 Windows 规则不得被误用；只授予具体目录。
- 硬链接、宿主机 bind alias、UNC/可移动盘等限制按后端能力公开，不能声称文件对象级完整隔离。

### 6.4 网络、环境与 UI

| 后端 | 网络 | 环境 | UI / 后端配置 |
|---|---|---|---|
| ProcessContainer | egress、ingress、hostLoopback 全部 allow | 显式完整环境；保证唯一大写 `SYSTEMROOT`、`LOCALAPPDATA`；保留 temp/PATH/PowerShell 变量 | `ui.disable=false`、clipboard none、禁止 input injection；desktop isolation、`registryRead`，关闭系统控制与 IME |
| Bubblewrap | egress allow；ingress 与 hostLoopback deny | 显式完整环境，避免默认 HOME=cwd 改变工具行为 | 不声明不支持的 UI 能力；接受其 seccomp、无嵌套 user namespace 等固定边界 |
| Seatbelt | egress、ingress、hostLoopback 全部 allow | 显式完整环境 | UI 可用但 clipboard none、禁止 input injection；`nestedPty=true`、Keychain 默认关闭 |

这些配置意味着：

- Linux 只开放外部 egress，不开放 host loopback 或 inbound；满足不了该请求时 fail-closed，不退成其它网络模式。
- UI/Keychain 的额外限制属于 MXC 后端差异，不写成 pi-sandbox 原有能力。
- `workingDirectory` 始终显式使用调用的实际 cwd。
- 不把敏感原生错误详情、完整环境或 request 写入日志。

### 6.5 工具、围栏与提示词

- 覆盖内置工具必须使用宿主 `create*ToolDefinition`，并显式保留 `promptSnippet` / `promptGuidelines`。
- `description` 只写事实；共享行为纪律来自同一字符串常量；缓存搬迁禁令与提权纪律保留。
- write/edit 使用独立进程内围栏，处理不存在目标、祖先 symlink、dangling symlink、Windows 大小写与盘符相对路径。
- 项目配置目录在 file tools 与 shell 两侧都拒绝；`extraWritableDirs` 不得覆盖该保护。
- denial 分类只负责标记、账本与审批提示，不是强制边界；本地化 stderr 漏分类不代表强制失效。
- 配置异常不得让扩展 factory 抛错并导致内建工具 fail-open。

## 7. 后端差异与验收声明

README 中英双版必须包含平台矩阵，至少公开：

- Windows 仅 PowerShell；ProcessContainer 需要受支持 OS/Node/PSEC。
- Linux 网络为 outbound allow + inbound/host-loopback deny，不是完整放行；开放 egress 依赖 Bubblewrap 网络工具链。
- Bubblewrap 禁止嵌套 user namespaces，部分容器/浏览器 sandbox 工具需要自身调整。
- Seatbelt 要求 macOS 15+，进程清理 best effort，UI/Keychain 存在额外限制。
- `deniedPaths` 对项目配置目录可能同时限制读取。
- 硬链接、UNC/网络共享、可移动介质和不同 OS build 不纳入未实测保证。

Windows 与 Linux 的真机验收结论按 README 平台矩阵声明；macOS 仍需真机验收。单元测试、CI 环境 skip 与真机通过必须分别呈现，skip 不计作通过。

## 8. 包与仓库集成

### 8.1 Manifest

- `name: @yandy0725/pi-sandbox-mxc`，初始 `version: 0.1.0`。
- `repository.directory: pi-sandbox-mxc`，`license: MIT`，`publishConfig.access: public`。
- `files` 至少包含 `index.ts`、`src/`；helper `.js` 位于 `src/runtime` 并进入 tarball。
- peer：`@earendil-works/pi-coding-agent >=1.5.0`、`typebox: "*"`。
- runtime dependency：`@microsoft/mxc-sdk: "1.2.0"`。
- `devDependencies` 使用 catalog；`@yandy0725/pi-shared` 为 `workspace:*` 并列入 `bundleDependencies`。
- 四个标准 scripts、统一 tsconfig、带 `tests/win32` / `tests/posix` 目录门控的 vitest 配置。

### 8.2 注册与发布物

- `pnpm-workspace.yaml`：packages 按字母序加入 `pi-sandbox-mxc`；`allowBuilds` 关闭 `node-pty`。
- 根 `vitest.config.ts` projects、`.github/workflows/test.yml` paths-filter、`.github/workflows/publish.yml` tag case。
- 根 README 中英双版增加包入口与互斥说明。
- `scripts/checks/packed-shared.ts` 注册真实工具探针，验证安装树中的 bash/write/edit 来源及打包共享源码。
- `pi-package-spec.md` 只泛化全局/项目分离配置读取的适用包，不改变其它扩展规则。
- 通过 `check:dev-deps`、`check:host-deps`、`check:shared-deps`、`check:packed-shared`、`check:license`。
- 真实 pack/install 验证 SDK 与 helper 可用，不把 workspace 链接下的测试当成发布物证据。

## 9. 测试与验收

### 9.1 测试驱动顺序

先写失败测试，再实现对应模块。优先顺序：

1. policy 与后端 contract；
2. probe 解析、能力门控、helper 生命周期；
3. 配置、项目信任与项目目录保护；
4. shell/write/edit、temp、提权与 UI；
5. 包装配、提示词、架构和发布物；
6. Windows 真机 e2e。

### 9.2 跨平台单测

- 三端 request 快照：模式、roots、项目保护、网络、环境、UI、workingDirectory。
- read-only 不含任何普通写根；workspace-write 包含全部且仅包含声明的根。
- POSIX `/` 只读授权不可被静默删除；保护树内 nested RW 被过滤。
- host probe 异常、超时、空输出、畸形与矛盾字段均不可用。
- spawn 前失败、spawn 后失败、exit 127/125、正常退出码、wait/dispose。
- spawn 尝试后零重试；timeout/abort 终止 helper。
- 与 `pi-sandbox` 使用同一配置快照时共享字段解释一致；`runnerCommand` / `runnerFailureSignatures` 告警且从不执行。
- 全局/项目配置合并、项目不可信或后端不支持时整层忽略；非法 probe timeout 按字段告警并采用 `5000` 且不放宽 `read-only`，非预期核心配置异常 fail-closed 到 `read-only`。
- temp 生命周期、双轨提权、限流、父子转发、RPC deadline 和迟到应答。
- `tests/architecture.test.ts`、`tests/prompt-meta.test.ts` 与 manifest/发布物检查。

### 9.3 Windows 真机验收

在能力满足时实际执行，不满足时明确报告未验收：

- workspace/temp/extra 写入成功，根外写拒绝、根外读取成功。
- 项目配置目录的修改、创建、删除拒绝，缺失目录与 reparse point 场景。
- PowerShell 与 Node 孙进程 stdout/stderr pipe。
- 正常退出码、非零退出码、timeout、abort 和孙进程清理。
- `/permission`、项目配置、双轨提权与审批 UI。
- 本地安装后的扩展加载和工具来源。

### 9.4 Linux/macOS 后续真机入口

提供环境门控的集成测试：先检测 SDK 后端和所需能力，再运行文件、网络、进程清理用例。进程清理用例覆盖 timeout/abort 信号、workload 孙进程，并以 nonce 标记与启动时间等 PID 复用安全身份观察原进程。Bubblewrap 必须断言整棵已识别 workload 树被回收；Seatbelt 只承诺 best effort，必须断言 helper 终止并观察后代，若原后代仍存活则给出带可见原因的显式 skipped/inconclusive 结果，不得计为强清理通过或隐藏存活状态。未具备能力时输出明确 skip 原因。当前会话不将这些用例写成已通过，也不以 Windows 上构造的 POSIX request 代替真机结果。

## 10. 留给实施者的决定

实施者可在不改变上述外部语义的前提下决定：

- 通用模块内部函数拆分与命名；
- helper 的窄 CLI/parser/drive/path 适配器文件数量；
- 测试文件的具体组织与 fixtures；
- 不进入模型上下文或安全协议的内部错误包装。

不得自行改变：包名、共享 `extensionSettings.pi-sandbox` 命名空间、三端后端范围、无 ACL、无裸跑/无重试、独立运行时状态与 temp、项目配置防自举、公开后端差异、Windows-only 本次真机验收口径。

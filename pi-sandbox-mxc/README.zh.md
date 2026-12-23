# pi-sandbox-mxc

pi coding-agent 扩展：通过 MXC V1 在 Windows、Linux、macOS 上提供进程级沙箱。默认 `workspace-write` 只允许写工作区、会话 temp 和显式授权的目录；shell 由 MXC 限制，`write` / `edit` 由进程内围栏保护。唯一受支持的 MXC 后端不可用时，受限命令会被拒绝——不会回退到裸跑、ACL 或其它 runner。

它是 [`@yandy0725/pi-sandbox`](https://github.com/yandy/pi-packages/tree/main/pi-sandbox) 的独立同类实现。两者共用 `extensionSettings.pi-sandbox` 配置命名空间，但运行时状态完全隔离。**不要同时启用两个扩展。** 见[与 pi-sandbox 互斥](#与-pi-sandbox-互斥)。

## 安装

```bash
# 从 npm 安装
pi install npm:@yandy0725/pi-sandbox-mxc

# 或从本地 checkout 安装
cd pi-sandbox-mxc
pi install .
```

要求：

- pi >= 1.5.0。pi 安装扩展时不会检查这个 peer 下限；更老的宿主可能加载失败，pi 随后会回落到**未受限**的内建 `bash`、`write`、`edit`（Windows 还有 `powershell`）。安装后运行 `/permission`，确认它报告了 MXC 后端。
- 所有后端的独立 MXC helper 与 `@microsoft/mxc-sdk@1.2.0` 都需要 Node.js 24+，不接受 Bun。Windows 的 inherited stdio 另要求 Node 24.21+、26.8+ 或更新且受支持的主线；Windows 执行路径不接受 Node 25。helper 使用 pi 进程的 Node 可执行文件启动，不依赖 TypeScript 类型剥离。
- 下文列出的各平台 MXC 能力。SDK 与窄用途 Windows 卷枚举依赖（`koffi`）都是普通 dependencies，无需另行安装 SDK。
- Linux 开放 egress 还需要 `slirp4netns`、iproute2（`ip`）、util-linux（支持 `--map-current-user` / `--keep-caps` 的 `unshare`，以及 `nsenter`）、使用 nft 后端的 `iptables` / `ip6tables` 及其 restore 命令、POSIX `sh`、`sleep` 和 `nf_conntrack` 内核模块。这些是 npm 包之外的宿主工具；缺少必需网络工具链时，后端探针会报告不可用。

## 工具、模式与命令

| 界面 | 行为 |
|---|---|
| `bash` | Linux/macOS 上是受限 shell。Windows 上以 `exposure: "hidden"` 注册：模型看不到它，每次受限调用都在 spawn 前拒绝；只有显式 `danger-full-access` 才执行原始 Windows `bash` argv。 |
| `powershell` | 仅 Windows 注册并覆盖；受限命令经 MXC 执行。若宿主 PowerShell 定义无法初始化，会注册一个 hidden 的 fail-closed 占位工具占住名字，绝不执行命令。POSIX 上本包不注册 PowerShell 覆盖。 |
| `write` / `edit` | 包装宿主工具定义，使用同一套 canonical 写围栏。`workspace-write` 下只允许工作区、会话 temp 和允许的 extra roots；write/edit 拒绝写入项目配置目录。`danger-full-access` 直接放行。 |
| `read` | 不覆盖，也不受限。本包不提供一般读取隔离：只要你的用户能读，受限命令通常也能读；后端 `deniedPaths` 会阻止受限 shell 访问部分路径。`read` 工具本身仍可检查受保护项目配置目录下的单个文件。 |
| `/permission` | 无参数时显示生效模式及来源、所选 MXC 后端与 enforcement、可用时有界的 `MXC detail:` / `MXC warnings:` 诊断、工作区、项目配置/保护状态、会话 temp、extra roots、项目目录 shell 保护和 Windows shell 激活状态。传入 `read-only`、`workspace-write` 或 `danger-full-access` 可切换进程级覆盖，父会话和所有子代理会话下一次工具调用立即采用。 |

本包没有 `/sandbox-release`，也没有 ACL/DACL/完整性标签机制，不会执行 `pi-sandbox` ACL 后端那些常驻 Windows 安全描述符变更。

### 三档权限

| 模式 | shell | write / edit |
|---|---|---|
| `read-only` | 没有普通可写根。POSIX 仍请求宿主只读根：macOS 为 `/`，Linux 为排除 `/dev`、`/proc` 后发现的顶层条目；Windows 请求各卷根只读。 | 所有普通文件写入拒绝。 |
| `workspace-write`（默认） | 工作区 + 会话 temp + 配置的 extra roots。项目配置目录受保护。 | 同一组 canonical 根；即使 extra root 指向项目配置目录或其祖先，该目录仍被拒绝。 |
| `danger-full-access` | 绕过 MXC，执行原始 shell argv。`TMPDIR` / `TMP` / `TEMP` 仍指向会话 temp。 | 直接写入，只受宿主工具自身约束。 |

单次调用的优先级：一次性已批准提权 > 进程级 `/permission` 覆盖 > 生效的全局/项目配置。

**范围仅限模型发起的动作。** 你自己输入的 `!command` / `!!command`、RPC `user_bash` 以及 pi 之外启动的进程都不由本扩展处理。不提供 GPU 自动发现或设备透传。

## 平台与后端差异

每个宿主只有一个候选后端，没有回退链。helper、SDK、宿主能力或 request probe 不可用时，`/permission` 显示 `unavailable (fail-closed)`；受限 shell 调用在执行前失败。当前后端定义都报告 `partial` enforcement。

| 宿主 | MXC 后端 | 要求与验收范围 | 文件系统 / 网络 / UI 差异 |
|---|---|---|---|
| Windows | ProcessContainer（`base-container`） | 需要受 MXC 支持且具备原生 PSEC 的 Windows 版本；同步 request probe 必须返回 `base-container`、确认 `baseContainerSupportsDenyPaths`，并满足 Node stdio 版本下限。0.1.0 的包测试、打包安装探针与真实 ProcessContainer workload 验收已在 Windows 11 build 26300、Node 26.14.0 上通过。真实套件覆盖授权根写入、根外读取与写拒绝、existing/missing/junction `.pi` 保护、nested RW 过滤、Node/PowerShell pipe 与退出码，以及 helper 终止后的 workload 进程树清理。 | 受限模式仅 `powershell`。固定/可移动卷根、`SystemDrive` 以及策略路径所在盘符/UNC 根为只读；只给具体目录写授权。网络 egress、ingress、host loopback 全部允许。UI 启用但禁用剪贴板与输入注入；desktop isolation、`registryRead`、关闭桌面系统控制、系统设置为 none、关闭 IME。不自动授予缓存或 store。`extraWritableDirs` 同时适用于受限 shell 与 write/edit。 |
| Linux | Bubblewrap | SDK 目标支持 x86-64/AArch64、bwrap >= 0.5 及 SDK 要求的 deny mount 能力；开放 outbound egress 还需要上文列出的网络工具链与受支持的 proxy enforcement。0.1.0 的包测试与真实 Bubblewrap 验收已在 CachyOS（内核 7.3.9、bwrap 0.13.1、slirp4netns 1.3.8、Node 26.13.1、`@microsoft/mxc-sdk` 1.2.0）通过。真实套件覆盖授权根写入、外部读取/写入拒绝、现存/缺失 `.pi` 保护、Node 管道与退出码、egress 与 host loopback/入站拒绝，以及 helper 终止和工作负载树清理。 | 除 `/dev`、`/proc` 外，默认可读基线由可访问的根目录顶层条目组成；真实路径已被写授权覆盖的条目也会剔除，同时保留 MXC 私有设备/进程挂载。默认 temp 布局下，宿主 `/tmp` 除会话 temp 子树等显式授权外保持只读。`/`、`/dev`、`/proc` 拒绝作为写根。**网络不是完整放行：允许 egress，拒绝 inbound ingress 与 host loopback。** 这是明确的后端限制；所需网络姿态无法满足时 fail-closed。Bubblewrap 禁止嵌套 user namespace，部分容器/浏览器 sandbox 工具需要自行调整。不声明额外 UI 能力。 |
| macOS | Seatbelt | 需要 macOS 15+ 与 SDK 原生 Seatbelt 可执行资产，以 `getPlatformSupport()` 为准。**0.1.0 未在真实 macOS 主机验收。** | `readonlyPaths: ["/"]`，可写根模型与 Linux 相同。egress、ingress、host loopback 全部允许。进程树清理是 **best effort**。UI 可用但禁用剪贴板与输入注入；启用 `nestedPty`，关闭 Keychain 访问。 |

以下限制同样不得理解为更强保证：

- `deniedPaths` 不是“只禁写”过滤器。`workspace-write` 下，受保护的项目配置目录会被受限 shell 阻止访问或隐藏，具体形态取决于后端；不保证它仍是一个可读的只读目录。`read-only` 下没有单独的 `.pi` 拒绝规则，但所有普通写入仍被拒绝。两种受限模式下，受限 shell 与 `write` / `edit` 对该目录的写入都会被拒绝，extra roots 不能覆盖 `write` / `edit` 围栏；`danger-full-access` 绕过这些写入限制。未受限的 `read` 工具仍可检查 `.pi` 下的单个文件，因此 shell 隐藏并不是针对该工具的机密性边界。
- 路径授权不是文件对象级隔离。NTFS/POSIX 硬链接别名、宿主 bind alias、部分 UNC/网络共享布局、可移动介质和不同 OS build 都不在本次已验证保证内；经由别名进行的写入可能无法被词法路径策略阻止。
- Windows 要求策略路径是绝对盘符或 UNC 路径；卷枚举或共享根无法确定时可能 fail-closed。不要假定所有映射盘、subst 盘或网络盘都与本地固定卷行为一致。
- 本地化拒绝消息可能无法匹配用于标注和 denial 快速通道的英文签名。强制拒绝与消息分类无关；缺少 `[sandbox: …]` 标记只是分类缺口，不代表围栏失效。
- 启动时 host probe 通过不保证后续每个 request 都被接受；实际启动仍以 SDK 的 request validation 为准。

## 配置

与 `pi-sandbox` 共用命名空间：

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "mode": "workspace-write",
      "probeTimeoutMs": 5000,
      "mxc": {
        "probeTimeoutMs": 10000
      },
      "extraWritableDirs": []
    }
  }
}
```

| 字段 | 默认值 | 语义 |
|---|---:|---|
| `mode` | `workspace-write` | `read-only`、`workspace-write` 或 `danger-full-access`。非法值告警并回落默认值。 |
| `probeTimeoutMs` | `5000` | host/request probe 的共享回退超时，`pi-sandbox` 也会读取。当生效的 `mxc` 对象没有自己的 `probeTimeoutMs` 时，MXC 使用该值。读取该根值时，字段缺省或 JSON `null` 静默采用 `5000`；其它非数字、非有限数或非正数值发出告警并回退到 `5000`。有效的 `mode` 与 extra roots 会保留。 |
| `mxc` | 未设置 | MXC 专属设置对象。`null` 或缺省表示不覆盖；非普通对象的 JSON 值（包括数组、字符串、数字和布尔值）会告警并被整体忽略，根 timeout 继续生效。未知键为未来的 MXC 专属项保留，当前忽略且不告警。 |
| `mxc.probeTimeoutMs` | 未设置；继承 `probeTimeoutMs` | MXC 专属的正数有限毫秒上限。当生效的 `mxc` 对象拥有该 own key 时，它替代 MXC 的根值。显式 JSON `null` 静默采用 `5000`，而不是继承根值；其它非数字、非有限数或非正数值告警并采用 `5000`。只有 timeout 字段受影响。 |
| `extraWritableDirs` | `[]` | 已存在的绝对目录。`~`、`~/` 与 Windows `~\` 会展开到用户主目录；条目经 canonical 化和去重。缺失、相对或非目录条目逐项告警并忽略；非数组或含非字符串的数组整体忽略。 |

示例中的嵌套 `mxc.probeTimeoutMs: 10000` 仅对 MXC 覆盖共享根值；删除它即可继承根值。因此 timeout 解析顺序为：有效的嵌套值；嵌套键缺失时的生效根值；显式嵌套 `null` 或非法嵌套值对应的固定 `5000` 默认值。非对象 `mxc` 不会丢弃 `mode`、`extraWritableDirs` 或根 timeout。运行时配置仍是扁平结构，`mxc` 不会作为策略对象暴露。

`workspace-write` 下，手动 extra roots 对受限 shell 与 `write` / `edit` **都**生效，Windows 也是如此。它们永远不能覆盖项目配置目录保护。若某个根包含 pi 的 agent 目录，或位于 agent 目录之内，会发出告警，因为受限模型可能借此改写全局设置或扩展；该根仍保留，不会被静默删除。

Linux 上，`/`、`/dev`、`/proc` 会被拒绝作为 Bubblewrap 写根，解析到这些路径的 symlink 别名同样拒绝：`/` 会移除只读基线边界，`/dev` 与 `/proc` 会替换 MXC 私有的设备/进程挂载；包含这些路径的请求会在工作负载启动前失败。需要时改用 `/dev/shm` 等更窄的目录。

### `runnerCommand` 与 `runnerFailureSignatures`

这两个字段属于 `pi-sandbox` 的非 MXC runner 协议。只要任一字段存在且字面值非 `null`，pi-sandbox-mxc 就发出配置告警并忽略**二者**：不校验其形状、不执行 `runnerCommand`，也不用 `runnerFailureSignatures` 替换 MXC 的启动/结果未知失败规则。`mode`、`probeTimeoutMs`、`extraWritableDirs` 等其它共享字段照常生效。切换到本包时可以保留这些自定义 runner 字段，它们没有任何作用。

### 全局与项目设置

全局设置通过宿主 `SettingsManager.getGlobalSettings()` 读取，并固定 `projectTrusted: false`。可信项目的 `extensionSettings.pi-sandbox` 层只有在所选后端能保护 `<workspace>/<CONFIG_DIR_NAME>`（默认 `.pi`；`CONFIG_DIR_NAME` 来自宿主）时才接受。三个 MXC 后端定义都声明支持该保护；若后端不可用，整个项目命名空间忽略并告警。项目不受信任时同样忽略。这样项目无法通过配置把自己提升为 `danger-full-access`。

全局配置按扩展实例缓存；项目配置按 canonical cwd、信任状态和后端保护能力缓存。重启 pi 是确保设置变更生效的可靠方式，`/reload` 不保证重建这些缓存。本包不读取旧 `sandbox.json` / `sandbox-writable.json`，也从不写 `settings.json`。

对于已接受的可信项目层，`mxc` 遵循宿主 SettingsManager 与全局设置的常规对象合并规则。若生效的 `mxc` 对象没有自己的 `probeTimeoutMs`（例如项目 `mxc` 只添加未知键），则继承全局嵌套值。若生效的 `mxc` 对象缺省或为 `null`，则使用根回退。项目设置 `mxc: null` 会有意移除全局嵌套对象，而 `mxc: { "probeTimeoutMs": null }` 选择静默的 `5000` 默认值。不受信任或被忽略的项目层不会读取 `mxc`，也不能改变 timeout 或产生嵌套告警。

项目准入固定采用全局优先：全局 `probeTimeoutMs` 约束用于决定能否接受可信项目层的 host probe。已接受的项目层加载后，若生效的 `probeTimeoutMs` 与全局值不同，扩展会以该有效值和相同的 hooks/platform 再执行一次 host selection，shell 执行与 `/permission` 使用这个最终 verdict；值相同时复用全局优先的 verdict。不支持、不受信任或缺省的项目层不会重新选型。这只是 probe，不是 workload 重试。有效值也会进入 runner policy，因此后续 Windows request probe 仍使用该值；POSIX 没有对应的 request probe。

根 `probeTimeoutMs` 与 `mxc.probeTimeoutMs` 的字段级校验/回落同时适用于全局配置和已接受的项目层，非法 timeout 不会把 `read-only` 放宽为 `workspace-write`。任何剩余的核心配置加载/校验异常都 fail-closed 到 `read-only`，而不是普通的 `workspace-write` 默认值。有效 extra roots 仍作为配置值保留，但在 `read-only` 下不授予写权限。

### 项目配置目录

`workspace-write` 下，对 `<workspace>/<CONFIG_DIR_NAME>` 的 `write` / `edit` 写入会被拒绝，且该目录进入 MXC 保护策略；即使目录尚不存在，或 `extraWritableDirs` 指向它或其祖先，也不例外。受限 shell 启动前，helper 会创建缺失的受保护目录并刷新其解析路径；创建、`lstat` 或 `realpath` 失败都会在 workload 启动前中止。词法路径与解析目标同时保留，避免 symlink/别名让唯一的保护拼写丢失。`workspace-write` 下，受限 shell 可能被拒绝访问，或看到该目录为空/被隐藏，具体取决于后端；它不会作为可读的只读目录挂载。`read-only` 下没有单独的 `.pi` 拒绝规则，但所有普通写入都被拒绝。两种受限模式下，受限 shell 与 `write` / `edit` 对该目录的写入都会被拒绝，extra roots 不能覆盖 `write` / `edit` 围栏；`danger-full-access` 绕过这些写入限制。未受限的内建 `read` 工具仍可检查 `.pi` 下的单个文件。

配置告警会先缓冲，直到出现可用 UI。见 [UI 能力](#ui-能力)。

## 会话 temp 与自定义目录

每个会话使用独立 temp 根，并采用不同的 `pi-sandbox-mxc` 基名，不复用 `pi-sandbox` 的运行时状态：

```text
<os.tmpdir()>/pi-sandbox-mxc-<uid>/<session-key>/   Linux、macOS
<os.tmpdir()>/pi-sandbox-mxc/<session-key>/         Windows
```

- 目录在第一次实际工具调用时创建。`/permission` 只显示路径，不创建。temp 准备失败会阻止命令或文件写入。
- 三档模式下的每个模型 shell 命令（包括提权重试）启动时，`TMPDIR`、`TMP`、`TEMP` 都初始指向该目录。Windows 上 ProcessContainer 后端可能在每次调用时把 `TEMP` 与 `TMP` 改写为后端私有存储，也可能改写 `LOCALAPPDATA`。`$env:TMPDIR` 是 PowerShell 中跨调用稳定指向该会话 temp 根的值；POSIX 上稳定值是 `$TMPDIR`。
- `read-only` 下该会话目录存在但没有写授权，也不存在普通的宿主持久写授权。这不表示任何位置都绝对无法写入：后端可能提供私有的临时暂存区（例如每次调用独立的 Windows AC temp 区域），它不是宿主持久写授权，也不保证跨调用稳定。`workspace-write` 下会话 temp 根是写授权，可保存后续调用仍需使用的文件。
- 覆盖这些环境变量并不会把写权限授予原始宿主 temp（`/tmp`、宿主原来的 `$TMPDIR`，或 `%TEMP%` 对应的原始 Windows temp 目录）。`workspace-write` 下，硬编码的宿主 temp 路径若位于会话根和其它写授权之外，就会被拒绝，除非 `extraWritableDirs` 条目或其它策略授权覆盖该路径；`read-only` 下无论 extra roots 如何，普通写入都被拒绝。`danger-full-access` 绕过 MXC 沙箱限制。
- 应使用被覆盖后的值：POSIX shell 可用 `$TMPDIR` 或 `mktemp`；Windows PowerShell 对后续调用仍需使用的文件应使用 `$env:TMPDIR`。Windows 上 `$env:TEMP` 与 `$env:TMP` 可能只在当前调用有效，不要依赖它们跨调用保存内容。`$TMPDIR` 只是普通 PowerShell 变量而不是该环境变量，`%TEMP%` 也不是 PowerShell 的环境变量展开语法。`write` / `edit` 工具不会展开 shell 变量；请使用 `/permission` 输出的 `temp:` 路径，或从 shell 命令取得路径。
- **打包版 PowerShell 的 `LOCALAPPDATA` 兼容处理：** WindowsApps/MSIX `pwsh.exe` 在 MXC 子进程中可能出现重复的 `LOCALAPPDATA`（[microsoft/mxc#1844](https://github.com/microsoft/mxc/issues/1844)）。仅在受限模式下，当解析到的 shell 是 WindowsApps/MSIX `pwsh.exe` 路径（包括直接的 `WindowsApps\pwsh.exe` 别名与 `WindowsApps\Microsoft.PowerShell*\...\pwsh.exe` 包路径），且 pi 宿主的原始 `LOCALAPPDATA` 非空时，本包会在用户命令前注入经过单引号转义的赋值，把 `$env:LOCALAPPDATA` 恢复为宿主值。上述 WindowsApps 路径之外的普通未打包 `pwsh.exe`、Windows PowerShell `powershell.exe` 与 `danger-full-access` 保持不变。这是环境兼容 workaround，不是额外的文件系统授权或安全边界。
- `/reload` 保留目录；普通 session shutdown 尽力删除。崩溃残留由位于可写会话目录之外的 pid 标记辅助清扫：pid 已不存在或标记超过 7 天后可被清理。
- 不自动迁移或搬迁全局缓存。工具提示词要求模型不得通过环境变量或 flag 把缓存/数据目录搬进工作区，除非用户明确要求。

扩展不再自动检测、创建或授予任何包管理器 cache/store、浏览器下载目录或 managed runtime。需要时，请把对应的已存在目录加入 `extraWritableDirs`；手工条目不会被自动创建。全局安装、PATH 上的 bin/shim、用户配置与凭据仍不在可写根内，除非另行显式授权。

## 提权审批

`bash`、`powershell`、`write`、`edit` 接受 `sandbox_permissions`（`workspace-write` 或 `danger-full-access`；JSON `null` 与省略都表示不申请）和 `justification`。只有严格更宽的请求进入审批；同档与非法目标不会。

- **拒绝快速通道：** 本会话中同类操作（shell command 或 file operation）已有真实拒绝记录时，可直接进入一次审批重试，不消耗主动额度。记录只消费一次。
- **主动申请：** 没有匹配拒绝时，请求消耗进程级令牌桶中的 1 个令牌；父会话和所有子代理共享：容量 3，每 5 分钟补 1。Deny、取消和异常都不退还。额度为空时不弹窗，调用按当前模式继续，并附加限流说明。
- 没有审批通道时，在发出 `notify:request` 之前就 fail-closed，不执行任何动作，也不消耗主动令牌。子会话审批可转发到有关联的父会话 UI；没有通道时拒绝。
- 只有逐字 **`Allow once`** 才批准。`Deny`、取消、异常、非预期 RPC 值和超时全部 fail-closed。Deny 后可选择输入一句理由，回传给模型。
- 非 TUI 宿主的每个弹窗有 300 秒本地 deadline 和 abort 路径。客户端始终不回答时按取消结算，不会挂起整轮；到期后才到达的回答（包括迟到的 `Allow once`）会被丢弃。TUI 弹窗没有默认本地 deadline。
- 审批对话开始时会尽力发出 `notify:request` 事件，供通知扩展展示；投递失败不改变审批控制流。

## MXC 失败语义

扩展只尝试一次 workload spawn。进入 `spawnWithExtendedOptions()` 后绝不重试、不切换后端、不回退裸跑。

- 宿主选型或后端准备失败时，启动错误会在可用时包含经过清理的 probe detail。`/permission` 另行显示 `MXC detail:` 以及最多 5 条去重后的 `MXC warnings:`。每条 detail/warning 都是去除控制字符后的单行文本，最多 500 字符；只有有界字符串会穿过该诊断边界。
- workload handle 尚未确认时，helper/SDK/probe 失败产生启动错误，退出码 `127`，带 `sandbox-mxc-run:` 签名；命令被报告为未可靠启动。
- handle 已返回但无法取得终态时，产生不同的 result-unknown 错误，退出码 `125`，带 `sandbox-mxc-result-unknown:` 签名。命令**可能已经执行**；本包不会声称它没有运行。
- timeout/abort 会终止 helper，workload 进程树由对应后端清理。不设置 SDK workload timeout，pi 外层 timeout/abort 仍是最终控制。日志与错误不会序列化完整环境、request 或原生 `MxcError.details`。
- workload wait 结束后，MXC process warnings 列表中的字符串条目会以 `[sandbox-mxc-warning] ` 开头的单行诊断转发到 stderr。每条均清理为单行，前缀后的内容最多 500 字符；空、纯空白或仅含控制字符的条目以及非字符串会被跳过，清理后的重复文本会去重，只按顺序转发前 5 条不同内容，不输出汇总行。这些行保留在流式传给模型的输出中，但只会从用于 denial/runner-failure 分类的独立 stderr 副本中移除。它们不计为 denial，不改变 workload 退出码，也不会把本来成功的命令变成沙箱失败。无法读取 warnings 或诊断写入失败会被忽略，不改变结果处理。

## 与 pi-sandbox 互斥

`pi-sandbox-mxc` 与 `@yandy0725/pi-sandbox` 都注册同名工具和 `/permission` 命令。不支持同时运行：同名扩展工具覆盖不是可组合机制，最终哪个定义生效也不是沙箱策略。本包**不会**自动检测或停用另一个扩展。

切换方式：

1. 在 agent/package 配置中停用或卸载两个扩展之一。
2. 启用/安装另一个并重启 pi。
3. 依赖它之前运行 `/permission`，核对后端、工作区与 shell 状态。

共享的 `extensionSettings.pi-sandbox` 可以原样保留。两个运行时不共享 permission override、denial ledger、approval broker、限流器、缓存或 temp 目录。

## 验收边界

仓库单元与集成套件覆盖三端 MXC request 策略、路径保护、配置、提权和 helper 生命周期。平台相关测试与按能力门禁的真实后端 e2e 入口位于 `tests/win32/` 与 `tests/posix/`。POSIX timeout/abort 用例以唯一 nonce 标记和启动时间识别 helper、workload 父进程与孙进程。Bubblewrap 断言这棵已识别进程树被回收。Seatbelt 断言 helper 终止并观察后代；任何原进程仍存活都会产生带可见原因的显式 skipped/inconclusive 结果，绝不计为强清理通过。跨平台 request 快照、对另一平台测试做类型检查以及能力门禁 skip 都不是真机证据，被 skip 的测试也不算通过。

有界 probe 诊断、workload warning 转发/分类以及打包版 PowerShell 环境 workaround 由包的单元/集成测试覆盖；本次修订不为这些行为声称额外的真机验收。

**0.1.0** 的真机执行验收范围是 **Windows 11 build 26300、Node 26.14.0** 与 **CachyOS 内核 7.3.9、Node 26.13.1、bwrap 0.13.1、slirp4netns 1.3.8**。Windows 上 ProcessContainer 能力探针、真实 workload 验收、包测试与真实 tarball 安装/加载探针均通过。Linux 上真实 Bubblewrap 套件通过，覆盖授权根与 read-only 模式、根外写入拒绝、`.pi` 保护、`/dev/null` 与 ignored-stdio spawn、egress/loopback/ingress 策略，以及 helper 终止和进程树清理。**macOS 尚未真机验收**；Seatbelt e2e 入口仍受能力门禁，未在受支持硬件上执行。审批行为只有单元/集成验证，不声称完成真实模型驱动的交互审批会话。

## 开发

```bash
pnpm install
pnpm --filter @yandy0725/pi-sandbox-mxc run typecheck
pnpm --filter @yandy0725/pi-sandbox-mxc run lint
pnpm --filter @yandy0725/pi-sandbox-mxc test

# 从 worktree 根运行单个测试文件
pnpm --filter @yandy0725/pi-sandbox-mxc exec vitest run tests/unit/config.test.ts

# 真实 tarball + 隔离 agent 安装 + RPC 命令/工具来源探针
node scripts/check.ts packed-shared pi-sandbox-mxc
```

操作系统事实来自 `@yandy0725/pi-shared/host`；只有 `src/host.ts` 的 `detectHost()` 读取 `process.platform`。机制事实与 request 构造位于 `src/backends/` 和独立的 `src/runtime/*.js` helper。helper 是带 `// @ts-check` 的 ESM JavaScript，因为它们要从打包后的 `node_modules` 直接启动。`tests/architecture.test.ts` 守卫平台分支边界。

## UI 能力

| 方法 | 守卫 | 非 TUI（RPC / headless） |
|---|---|---|
| `select` + `input`（审批选择，以及 Deny 后的可选理由） | 必须有可用的 `hasUI` 通道。本地 deadline 依据 `mode === "tui"`；子会话审批转发到父会话时，使用**实际显示弹窗的父会话**的 `mode`。 | RPC 下以 `timeout` 和派生 abort signal 转发为 `extension_ui_request`；每个弹窗另有 300 秒本地 deadline。客户端不回答时按取消结算，不执行任何动作，迟到回答丢弃。print/JSON 没有 UI 通道，需要审批的请求直接 fail-closed，不执行。只有逐字 `Allow once` 才批准。 |
| `notify`（缓冲的配置告警） | `session_start` 检查 `hasUI`；存在可用 `ctx.ui.notify` 时安装告警出口。`processHasUI()` 记录本进程是否曾出现 UI。 | RPC 下 `hasUI === true`，告警作为通知转发，客户端可能丢弃。print/JSON 下，若本进程从未出现 UI，缓冲告警写入 stderr；若进程已有过 TUI，无 UI 的子会话继续缓冲，而不是打印到父 TUI 上。 |
| `notify`（`/permission` 状态与模式切换反馈） | 命令处理器无守卫，直接调用 `ctx.ui.notify`。 | fire-and-forget。RPC 可能丢弃通知；print/JSON 可能没有可见状态文本。有效的模式切换仍会进程级生效，即使确认消息不可见。 |
| `notify:request` 事件（审批公告） | 由可用审批通道门控；只有审批对话实际开始且未预先 abort 时才发送。 | RPC 直接审批及转发到父 UI 的子会话审批会发送。纯 headless 且没有审批通道的请求在发送前 fail-closed，不执行任何动作。pi-notify 等通知扩展可以展示已投递的事件；投递失败不改变审批控制流。 |

## License

MIT

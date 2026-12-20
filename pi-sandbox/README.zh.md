# pi-sandbox

pi coding-agent 扩展：**进程级沙箱**（bwrap / landlock / seatbelt / windows-acl）——默认**工作目录与检测到的工具存储可写、其余宿主文件可读**，fail-closed。

## 安装

```bash
# 从 npm 安装
pi install npm:@yandy0725/pi-sandbox

# 或从本地仓库安装
pi install .
```

需要 pi >= 1.5.0。

低于 1.5.0 的宿主不受支持，且 pi 安装扩展时**不会校验或告警这个 peer 下限**。在这类宿主上，本扩展可能在 ESM 链接期加载失败，`bash` / `write` / `edit`（Windows 上还有 `powershell`）会回落到**未受限**的内建实现。请先升级 pi，再通过 `/permission` 与扩展加载状态确认 pi-sandbox 确实生效。

## 工作原理

bash 命令被包装进平台沙箱 runner 后在本地 spawn（**路径透明**：宿主路径原样有效）；write/edit 工具在执行前做进程内写围栏；read 不受限。临时文件落在每会话私有的 temp 目录：每条模型发起的命令都带着指向它的 `TMPDIR`、`TMP`、`TEMP` 运行（见[会话 temp 目录](#会话-temp-目录)）。

**适用范围仅限模型发起的动作。** 你自己输入的 `!命令` / `!!命令`（以及 RPC 的 `bash` 命令）由 pi 经 `user_bash` 事件执行，本扩展不处理该事件 —— 它由你自己的 shell 裸跑，不受上面三档模式约束。你在 pi 之外启动的进程同理。

| 平台 | Runner | 机制 |
|---|---|---|
| Linux | `bwrap`（首选） | `--ro-bind / /` 全盘只读 + 工作区与会话 temp 目录的 rw bind |
| Linux | `landlock-run`（回退，随包分发预编译二进制） | Landlock LSM 允许清单：`/` 只读，工作区 + 会话 temp 目录可写 |
| macOS | `sandbox-exec`（系统内置） | Seatbelt SBPL：`deny file-write*` + 工作区与会话 temp 目录例外 |
| Windows | `windows-acl`（内置，`partial` 强制） | 受限令牌沙箱：`WRITE_RESTRICTED` 令牌 + 对工作区与会话 temp 目录的能力 SID ACL 授权 + Low 强制完整性标签；**仅 powershell 工具**（受限模式下 `bash` 被拒绝） |
| 其他 | 无 | **fail-closed**：受约束命令一律拒绝执行，绝不静默裸跑 |

### Windows

`windows-acl` runner 以 `WRITE_RESTRICTED` 受限令牌启动每条受限命令，并把令牌完整性级别降到 Low。`workspace-write` 下令牌还携带能力 SID，获得工作区与会话 temp 目录的写授权，两个根各自带可继承的 `NO_WRITE_UP` 标签。这两个目录是仅有的会获得授权与标签的目录：Windows 上内置工具存储不授予，`extraWritableDirs` 中的目录只对 write/edit 工具可写。`read-only` 不授予任何写能力。强制是 **`partial`** 的——与参考实现相同，存在三处结构性缺口：

- **NTFS 硬链接是文件对象别名**：工作区内被授权文件的硬链接在外部同样可写。可执行文件是例外：授权前，拥有多个硬链接且扩展名为 .exe、.com、.scr 或 .pif 的文件会获得 Medium 完整性标签，传播后立即再做一次修复遍历，因此在沙箱外以 Medium 运行，对受限命令只读（写入或替换需要提权）。受限命令删除这类文件在 Windows 10（19045）上被拒，在较新的构建（26xxx）上可以成功：删除经父目录（Low）的 `DELETE_CHILD` 权利放行。传播期间新建的硬链接只会在该次修复遍历前短暂为 Low；若暂时性豁免失败使它保持 Low，下一条受限命令会重试修复。具有多个硬链接的非可执行文件仍可通过外部别名写入
- **读不受限**：与其他 runner 一致，受约束进程能读调用者可读的一切
- **被其他 AppContainer 工具以包 SID 打标过的文件对 Low 完整性子进程不可读**（移除外来 ACE 或重装目录树可恢复）

受限 shell 只有 **`powershell` 工具**。在 Windows 上，pi-sandbox 把受限 `bash` 以 `exposure: "hidden"` 注册——pi 的语义是 *registered but unreachable*：模型看不到它，显式点名（`defaultTools`、`--tools`、`setActiveTools()`）也无法激活它。保留这份注册是有意的：扩展工具按名覆盖内建定义，`bash` 这个名字被本包的拒绝壳占据，Windows 上不存在任何通往未受限内建 `bash` 的路径；若未来宿主改变 `hidden` 的兑现方式，该定义仍会拒绝受限模式下的每次调用（绝不 spawn，fail-closed）。除非显式切到 `danger-full-access`（唯一逃生门，与其他平台一样 `bash` 照常裸跑），沙箱绝不在 Windows 上非受限地运行 bash。

已知限制：**`defaultTools` 去不掉扩展注册的工具**（`-name` 条目只能移除内置工具；扩展工具除非在定义里声明退出，否则会被自动激活）。pi-sandbox 不要求用户为此配置：Windows 上 `bash` 这个名字在**定义层**就已从模型侧撤下（`exposure: "hidden"`），没有可配置掉的余地。若 `powershell` 未激活（选择列表把它排除在外），`/permission` 状态行显示 `shell: powershell only (not activated)`；`{ "defaultTools": ["+powershell"] }` 可把它加回来。完全无法判断激活状态时——会话替换 / reload 后扩展 ctx 已陈旧，或读取激活工具列表抛错——状态行写 `shell: powershell only (activation unknown)` 而不是猜：裸露的 `shell: powershell only` 会被读成「已启用」。

**支持范围。**与所移植的上游设计（deepseek-harness）一致：**不设新 OS 下限**——机制是 `WRITE_RESTRICTED` 受限令牌 + Low 强制标签，两者都是老 API（当初选它而不是 `mxc`，正是因为 mxc 要 Windows 11 24H2+）。本仓端到端验证在 **Windows 10 Enterprise LTSC 2019（build 17763.316）**上完成：自动化 e2e 与人工验收清单均绿。本次改动的自动化 e2e 套件也在 **Windows 10 22H2（build 19045）**上全绿。其它更新版本预期一致（后端不依赖新版本特性），但本仓尚未验证。注意：上游的**测试**跑在 Windows Server 2025 上，它的测试夹具不可移植到老 build；本包的 Windows 夹具刻意只用与版本无关的原语。

PowerShell 语言模式取决于启动约束，不是 ACL 边界的一部分：`read-only` 下会话 temp 目录不可写，pwsh 可能退化为 ConstrainedLanguage（`Add-Type`/COM/反射失败）；`workspace-write` 保持 FullLanguage。

**`NUL` 在两种模式下都可写**——这是**设备自身的环境属性**（设备 DACL 授予 Everyone 读/写/执行），不是沙箱的能力授予，因此与令牌拿到哪些授权根无关。它只能通过设备拼法到达：`cmd` 的 `> NUL`，以及 Node 的 `\\.\NUL`。**相对路径** `NUL` 不是设备：libuv 构造 NT 路径时不做 Win32 设备名映射，因此 `writeFileSync('NUL', …)` 是子进程 cwd 下一个名为 `NUL` 的**普通文件**——在工作区内允许、在工作区外被拒，与其他文件名完全同等。

**常驻的安全描述符改动。** 授权幂等，但不会自动撤销。Windows 上只有工作区与会话 temp 目录会获得授权与标签：全局 `extraWritableDirs` 数组里列出的目录与检测到的内置工具存储根都不会留下常驻 ACE 或标签。pi 退出后，工作区上的能力 ACE、world `FILE_DELETE_CHILD` 拒绝项与 Low 强制标签仍然保留。若工作区不可授予（你无法改 ACL——没有 WRITE_DAC/WRITE_OWNER），受限命令 **fail-closed**，绝不降级裸跑。大型现有工作区的首次授权会递归传播描述符，可能明显延长当次命令；传播在独立 runner 进程中执行，后续命中精确匹配快路径。Low 标签会向**任何**以同一用户身份运行在 Low 完整性的进程放宽这些目录树；标签跟随文件对象，经硬链接扩散，并保留在打标期间被移出标签树的文件上。将根标签设回显式、不可继承的 Medium，会清除子对象继承的标签；[`/sandbox-release`](#释放工作区的沙箱改动) 会执行此操作，并在同一次操作中移除能力 ACE 与删除拒绝 ACE，因此传播也会清除子对象继承的 ACE。切回 `read-only` 会让能力 ACE 失效（该令牌不携带能力 SID），但不会移除它们。会话 temp 目录得到同样的授权，但它只随会话存在：会话结束时删除，ACE 与标签一并消失。每条模型发起的命令的 `TMP`、`TEMP`、`TMPDIR` 都被重写到该目录（见[会话 temp 目录](#会话-temp-目录)），因此共享的 `%TEMP%` 树自本版本起不再新增常驻改动。旧版本已经留在 `%TEMP%` 与工具存储上的常驻改动不会自动回收；下面的诊断技能可帮助定位，`/sandbox-release` 会移除本包的授权与标签。

**拒绝分类只认英文消息文本。** 工具用来注入 `[sandbox: …]` 拒绝标记、提权提示与 denial 记账的方言，都是英文的 Win32 / `cmd` / PowerShell 消息文本，且只匹配子进程的 **stderr**。在本地化（如 zh-CN）的 Windows 上这些消息会被本地化：沙箱**仍然拒绝**访问（强制层与语言无关），但工具可能不会标注该拒绝，denial 快速通道也不会记账（主动提权仍可发起，受进程级限流约束）。看不到拒绝标记时按“分类缺口”而非“强制失效”处理。

`koffi`（Win32 调用的 FFI 层）是常规依赖，懒加载且仅在 Windows 上加载——Win32 绑定表在其他平台上永不物化。

随包提供的 `diagnose-windows-sandbox-acl` 技能（诊断并修复“Windows 文件权限挡住 pi-sandbox 授权”的场景）**仅在 Windows 上**贡献给 pi。它的修复会修改安全描述符，必须由不受限的调用者执行——请通过一次已批准的 `danger-full-access`（或手工）运行。

#### 释放工作区的沙箱改动

`/sandbox-release <absolute path> [<absolute path> …]`（仅 Windows）逐个目录移除为该精确目录派生的显式能力 ACE（允许与拒绝）、那条精确的 world `FILE_DELETE_CHILD` 拒绝项以及根上的 Low 标签。根会被设为显式、不可继承的 Medium 标签，传播随之清除子对象继承的标签与 ACE；其它权限按原顺序保留，子对象上的显式标签保留。只有当目录自身的显式 DACL 带有一条 Allow/Deny ACE，且其受托人正是本包从该目录规范路径派生的 workspace、temp 或 extra 能力 SID 时，才识别它为授权根；显式 Low 标签、为其它路径派生的同形 SID 都不是证据。因此系统自己的 Low 完整性目录（`%TEMP%\Low`、`AppData\LocalLow` 等）会以 `not a sandbox authorization root` 拒绝，其它没有所属 ACE 的目录也一样。授权后重命名的目录不再匹配原来的路径派生 SID，需要手工修复。会导致 DACL 为空的释放也会被拒绝（`releasing would leave an empty DACL`）。参数按空白切分，双引号保留空格；相对路径会在任何操作执行前以 `sandbox-release: paths must be absolute: …` 拒绝。单条通知中每个目录有一行结果摘要。残留 Low 标签或能力 ACE、以及无法检查的条目会使摘要为 warning 级别，但不会让本来成功的释放变为失败。请仅在没有会话使用该目录时运行。若被释放目录是 `workspace-write` 下的当前工作区，下一条受限命令会重新授权。

**修复运行过旧版本的机器。** 旧版本还会给整棵 `%TEMP%` 树与内置工具存储根打标签，标签会沿硬链接到达与它们共享文件对象的每个可执行文件。先对每个受影响的根（工作区与各存储根）运行 `/sandbox-release`。再处理在打标期间被移出授权树的条目——浏览器组件缓存（`%LOCALAPPDATA%\Microsoft\Edge\User Data\component_crx_cache`、`%LOCALAPPDATA%\PC Manager Store\webview2\EBWebView\*`）——找出带 `S-1-4-*` ACE 的 Low 条目，手工设回 Medium（例如 `icacls <path> /setintegritylevel M`）。**不要**动系统自己的 Low 目录（`%TEMP%\Low`、`AppData\LocalLow`、`AppData\Local\Packages\*\AC`、`PlayReady`、`WindowsApps`、`DeviceSync` 等）：它们没有能力 ACE，本来就该是 Low。

## 三档权限模式

| 模式 | 文件效果 |
|---|---|
| `read-only` | 仅 `/dev/null` 可写 |
| `workspace-write`（默认） | 工作目录 + 会话 temp 目录（`$TMPDIR`）+ 检测到的内置工具存储 + `extraWritableDirs` 里的额外根可写，其余只读。Windows 上内置工具存储一律不可写，`extraWritableDirs` 中的根只对 write/edit 可写 |
| `danger-full-access` | 完全绕过沙箱（显式逃生门） |

网络始终放行（不做网络隔离）。

### 会话 temp 目录

每个会话有一个私有的 temp 目录，它是受限命令唯一可写的 temp 位置。「私有」指写入隔离：读取在整个沙箱里都不受限，另一个会话的 temp 目录可读、不可写：

```
<os.tmpdir()>/pi-sandbox-<uid>/<会话 id>/      Linux、macOS
<os.tmpdir()>/pi-sandbox/<会话 id>/            Windows
```

- **位置跟随 pi 进程的 `os.tmpdir()`**：在内存盘还是磁盘上、受什么系统清理策略约束，都与该主机上其它 temp 一致；你给 pi 设的 `TMPDIR` / `TEMP` 同样生效。每个 subagent 子会话各有一个目录。
- **命令如何找到它**：每条模型发起的命令——受限与否、三档模式——都在 `TMPDIR`、`TMP`、`TEMP` 指向该目录的环境下运行。遵循这些变量的工具（`mktemp`、Python、Node、Go、各类编译器……）自动落在那里，并在会话余下时间里保持可见。提权重试带同一组变量，所以受限调用写下的 `$TMPDIR/x` 正是非受限重试读到的文件。
- **不覆盖什么**：宿主 temp 目录（`/tmp`、`$TMPDIR`、`%TEMP%`）在受限模式下只读。写死 `/tmp/...` 的命令会被拒，并收到点名会话 temp 目录的提示；读取宿主 temp 里的文件、连接那里的 socket（X11、ssh-agent）不受影响。macOS 上不读 `TMPDIR` 的 API（例如 Java 的 `java.io.tmpdir`）仍使用系统 temp 目录，因而被拒。
- **生命周期**：会话的第一次模型发起的工具调用时创建（`/permission` 只显示路径、不创建），会话结束时删除（尽力而为：Windows 上仍被占用的文件留给清扫）。`/reload` 保留；`/new`、`/resume` 与 fork 结束它。pi 崩溃会留下带 pid 标记的目录，下一个 pi 进程在该 pid 消失或标记超过 7 天后清扫——因此空闲超过 7 天的会话可能丢失 temp 目录，下次调用时得到一个空的。
- **授予**：四个 runner 与 write/edit 围栏都以该目录为 temp 根，按真实路径授予（bwrap `--bind`、Landlock `--rw`、seatbelt `subpath`、windows-acl `--temp`）。`read-only` 下它存在但不可写。

## /permission 命令

- `/permission` —— 显示当前状态（模式及来源、runner、工作区、会话 temp 目录的 `temp:` 行、内置工具存储的 `tool storage: auto (...)` / `off` 行；使用内置 Windows runner 且工具存储启用时，改为显示 `tool storage: not granted on Windows`。自定义额外根显示 `extra writable:`；内置 Windows runner 在 `workspace-write` 下标注 `(file tools only on Windows — confined commands are denied)`，当前模式不适用时后缀 `(inactive: <模式>)`）
- `/permission <read-only|workspace-write|danger-full-access>` —— 切换模式，**进程级**生效：父会话与所有 subagent 子会话的下一次工具调用立即采用
- `/sandbox-release <absolute path> [<absolute path> …]`（仅 Windows）—— 移除常驻授权与 Low 标签；见[释放工作区的沙箱改动](#释放工作区的沙箱改动)

## 提权审批（模型发起，双轨准入）

bash/write/edit 带两个可选参数：`sandbox_permissions`（`workspace-write` 或 `danger-full-access`）+ `justification`（一句话理由）。严格更宽的请求经两条轨道之一进入一次性审批弹窗：

- **denial 快速通道**：本会话已有同类真实沙箱拒绝（bash ↔ `command`，write/edit ↔ `operation`）时，原样重试直接进入审批，不读也不扣主动额度——主动桶为空也照样放行。拒绝记录**一次性消费**：一次拒绝只放行一笔提权重试（批准仍只对那一次调用生效）；
- **主动请求**：没有匹配拒绝时仍可发起，但要消耗进程级令牌桶的 1 个令牌：初始 3 个、上限 3 个，每 5 分钟补 1 个（惰性结算、无定时器、不落盘，pi 重启后重新满桶）。同一 pi 进程内的父会话与**所有** subagent 子会话共享同一个桶，并发子代理无法成倍放大审批打扰；实际进入审批即扣款，Allow once、Deny、取消与审批异常结算**一律不退**。桶空时不弹窗：调用按当前档位受限执行，结果末尾附一行 `[sandbox: proactive escalation was rate-limited …]`（bash 非零退出同样带；工具抛错的路径——abort、timeout、runner 失败、围栏拒绝或工具自身的其它错误——不带，沿用既有 error 协议），告诉模型按当前档继续而不是改写命令绕行；
- **扣款提醒**：主动轨每扣 1 个令牌，发起请求的模型在下一次请求里都会看到一条提醒——令牌已扣除、无论用户 Allow / Deny / 取消都不退还、主动审批有限流。提醒经 `context_with_system` 事件注入，只作用于那一次请求、不写入会话，既有消息（含中途的 system 更新）原样保留；直到一条 assistant 消息正常完成才停止注入（provider 报错或中断后的下一次请求仍带着它）。denial 快速通道与被限流的调用不触发提醒；
- 同档请求与非法目标不进入任何一条轨道（不弹窗、不扣款）；
- **无可用审批通道**时（headless、跨进程子代理）严格更宽的请求照旧 fail-closed、什么都不执行，也不扣款。拿不到 session id 但持有直接 UI 的会话仍可主动申请；denial 快速通道仍严格要求 session id 与同类记录；
- 工具的常驻规则向模型声明同一套政策：只在确知原调用需要更宽档位时提权（绝不防御性附加）、denial 重试不消耗主动额度、被限流后按当前档继续且不得改写命令绕行、Deny 或无通道时停止并解释而不是绕路；
- 占位符参数按字段归一化：省略或传 JSON `null` 都表示"不提权"，参数 schema 也显式声明了 `null`——因此 strict schema 提供商（pi 会把这两个字段标成必填）下的模型有一个合法的"不提权"取值可传；`justification` 上的 `"null"` / 空白字符串同样归一化为"未提供"。字符串占位符（`"null"` / 空串 / 纯空白）另有一层兜底：工具的 `prepareArguments` 在参数校验前把它们剥掉——strict 提供商下模型常把必填的可选字段写成字符串 `"null"`，这层兜底让普通调用照常执行，不再产生与沙箱无关的硬错误。

弹窗提供 **Deny / Allow once**（Deny 在首位，误按回车不会授予任何权限）；选 Deny 后可再填一句**可选理由**（回车跳过），理由会随拒绝错误回传给模型，让它明白为什么被拒、不要换写法反复试探。subagent 子会话（前台与后台都算）的提权会转发到父会话弹窗（同进程 pi-subagents，且父会话需有 UI）；无父通道时（headless、跨进程子代理）提权一律拒绝（fail-closed），此时用 `/permission` 放宽进程档位解救。

只有逐字 **Allow once** 才批准提权；`Deny` 保持既有拒绝文案（可带可选理由），`undefined` 表示 *cancelled*。从 UI/RPC 边界回来的其它任何值（RPC 客户端回 `"Allow"`、`null`、对象）都算无效审批应答，一律 fail-closed 并报 `nothing was executed`。宿主不是 TUI 时每个弹窗另有 300 秒本地 deadline 与一条本地中断通道：客户端始终不应答时按 *cancelled* 结算（**不是**拒绝），命令与文件写入都不会发生；此后到达的结果一律丢弃。

审批并发时由宿主管理弹窗。TUI 中最新弹窗获得焦点；早先弹窗仍留在宿主的对话框栈中，只是暂时隐藏而**不是已取消**，上层弹窗关闭后会重新显示。若新审批持续到达，早到的请求可能延后处理；pi-sandbox **不承诺处理顺序**。`/reload` 或切换会话可能让**当次**调用的审批保持 pending（宿主行为），但不影响其他审批。RPC 模式下，各审批请求独立结算；无人应答的请求在 300 秒本地 deadline 处按 *cancelled* 结算。

在初始审批选择前，实际显示 UI 的实例发出 `notify:request`，payload 为 `{ title: "Approval required", body: <审批标题>, urgency: "critical" }`。转发审批使用父实例的事件总线，不使用发起请求的子实例总线。可选的拒绝理由步骤不再发送。投递是 fire-and-forget，公告失败不改变审批控制流。

**缓存/数据目录搬迁属于越界行为。** 工具的常驻规则要求模型不得为了绕开沙箱把全局缓存/数据目录搬进 workspace——无论是环境变量覆盖（`XDG_CACHE_HOME`、`HOME`、`UV_CACHE_DIR`、`npm_config_cache`、`PNPM_HOME` 等）、改缓存的 flag（`--cache-dir`、`--store-dir` 等）还是配置文件——正确做法是原样运行工具，包括提权重试也不得夹带搬迁：搬迁是无声的，它会消掉本可放行 denial 快速通道的那次拒绝，并直接绕过审批。这条政策目前仅停留在提示词层：pi-sandbox 不检测、也不拒绝这类命令，用户显式要求搬迁时仍然成立。常用工具由内置存储档案默认覆盖；其它自定义路径由**用户**加入全局 `extraWritableDirs` 数组。模型仍不得自行迁移缓存/数据目录。

## 配置

全局 `<agentDir>/settings.json` 与项目 `<cwd>/<CONFIG_DIR_NAME>/settings.json` 都使用 `extensionSettings.pi-sandbox` 命名空间。`CONFIG_DIR_NAME` 是宿主导出的项目配置目录名（默认 `.pi`，可由 pi 配置为其他值），pi-sandbox 不写死 `.pi`。只有 pi 判定项目已信任，且实际选中的进程 runner 能在可写工作区内保护该目录时，才会加载项目层。宿主会递归合并 `extensionSettings`：项目层的标量与数组替换全局值。全局配置在扩展实例生命周期内缓存，项目配置按 canonical cwd、信任状态与能力位分别缓存；重启 pi 是确保改动生效的方式，不保证 `/reload` 会重建这些缓存。旧的 `~/.pi/agent/sandbox.json` 与 `~/.pi/agent/sandbox-writable.json` 会被静默忽略，不产生兼容性告警。

`~/.pi/agent/settings.json`：

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "mode": "workspace-write",
      "runnerCommand": null,
      "runnerFailureSignatures": null,
      "probeTimeoutMs": 5000,
      "toolStorage": true,
      "extraWritableDirs": []
    }
  }
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `workspace-write` | 默认权限模式；非法值回落默认并告警 |
| `runnerCommand` | `null` | 自定义 bwrap 兼容 runner argv（须与下一项成对） |
| `runnerFailureSignatures` | `null` | 自定义 runner 的失败诊断签名（非空单行） |
| `probeTimeoutMs` | `5000` | runner 功能探测超时（正数） |
| `toolStorage` | `true` | 是否检测并开放内置工具存储；`false` 全部关闭，非法值告警并回落默认。Windows 上忽略——显式设为 true 时，加载时会发出告警说明这一点 |
| `extraWritableDirs` | `[]` | 额外可写目录路径；不是数组或数组含非字符串元素时整份告警并忽略 |

直接把自定义根加入同一个数组：

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "extraWritableDirs": ["~/.cache/uv", "~/.local/share/pnpm/store", "/srv/team-data"]
    }
  }
}
```

额外可写根仅在 `workspace-write` 下、工作区与会话 temp 目录之外生效。Windows 上它们只对 write 和 edit 工具可写：受限命令在那里会被拒并进入提权流程。条目必须是绝对路径；`~` / `~/`（Win32 `~\`）展开到家目录，不支持 `~user`。非绝对路径、不存在、非目录的条目在加载时逐条告警并忽略。`extraWritableDirs` 不是字符串数组时整份告警并忽略，不产生任何额外可写根；缺省或 `[]` 表示没有额外可写根，静默。该列表与核心字段互相独立：它不会改变 `mode` 或 runner 设置；即使 `runnerCommand` / `runnerFailureSignatures` 配对错误或 `probeTimeoutMs` 非法导致核心配置回落默认，合法的可写根仍然生效。若宿主无法解析整个 `settings.json`，语法错误由宿主负责，pi-sandbox 只会拿不到该命名空间并使用默认值。

### 项目配置目录保护

`workspace-write` 下，pi-sandbox 保护 `<workspace>/<CONFIG_DIR_NAME>`，即使工作区其余部分可写。这样受限进程无法写入项目扩展、子代理、技能、提示词、主题以及项目沙箱配置本身。所有平台上的 write/edit 围栏都会拒绝该路径：目录尚不存在时也拒绝，`extraWritableDirs` 显式包含它或其祖先时同样不能覆盖保护。`danger-full-access` 与获批的提权会解除保护；`read-only` 本就拒绝一切写入。

shell 侧强制能力取决于**实际选中的 runner**：

| Runner | 受限 shell 中的项目目录 | 项目 settings 层 |
|---|---|---|
| bwrap | 在所有可写挂载之后追加只读挂载 | 支持 |
| seatbelt | 在 allow 规则之后对词法路径与 realpath 追加 deny | 支持 |
| 自定义 bwrap 兼容 runner | 复用同一套 bwrap profile 行为 | 支持 |
| landlock | 无法表达：允许列表规则不能从子树中做减法 | 整个命名空间忽略 |
| windows-acl | 尚未实现嵌套 deny ACE 与删除权限收口 | 整个命名空间忽略 |
| unavailable | 没有已验证的进程侧强制面 | 整个命名空间忽略 |

在 Linux 上，如果 bwrap 不可用并回退到 landlock，即使 bwrap 本身支持，项目命名空间也会被忽略。“整个命名空间忽略”意味着包括 `mode`、`runnerCommand`、`extraWritableDirs` 在内的任何值都不校验、不生效；全局设置继续有效，非空项目命名空间会按缓存的 workspace/key 告警一次。`/permission` 会显示项目层是 enabled、untrusted、absent 还是因当前 runner 不支持而 ignored，并报告 shell 侧保护状态。

项目目录不存在时，bwrap 在该路径挂载只读 tmpfs，阻止受限命令创建它；bwrap 可能在宿主工作区留下一个空的挂载点目录。项目配置目录若是 symlink，会在 spawn 前 fail-closed。Seatbelt 同时拒绝词法路径与 realpath。保护是路径级的：指向目录内文件的既有硬链接仍可经别名修改；本仓库没有 macOS CI，Seatbelt 的真机行为也尚未验证。

配置告警不会直接写终端：配置在任何 UI 上下文出现之前就被读取，所以告警先入缓冲，由第一个带 UI 的会话送出——TUI 里它作为 `Warning: …` 行出现在对话区（而不是被界面盖掉），`-p` / JSON 模式则写到 stderr。

### 内置工具存储

**Windows（windows-acl）不授予其中任何存储。** 检测、目录创建与进程侧授权都会跳过：/permission 显示 tool storage: not granted on Windows，write/edit 被围栏挡在工具存储之外，需要写 store 的受限命令会在受限状态下失败并进入提权流程。授予共享 store 会经硬链接把 Low 完整性标签扩散到其中的可执行文件。必须写入共享 store 的受限 pnpm install 会在受限状态下失败并进入提权流程。

在 Linux 与 macOS 上，`workspace-write` 默认检测并开放常用工具的持久化存储，普通的 `uv sync`、`uv pip install`、`pnpm install` 等无需修改环境变量或提权。检测只看 PATH 入口（`playwright` 或 `playwright-cli`）和固定项目入口：`mvnw` / `gradlew`、`node_modules/.bin/playwright`、`playwright-cli`（含 `.cmd` / `.ps1`），以及项目内虚拟环境的 `playwright` 脚本（`.venv` 或 `venv` 下的 `bin/` / `Scripts/`）；不执行工具、不解析 shell 命令或依赖清单。Python 版 Playwright 与 Node 版写同一份浏览器存储，因此共用一个档案；venv 入口覆盖未激活环境时的 `python -m playwright install`，pipx、`uv tool` 与 `pip --user` 安装则由 PATH 入口覆盖。Corepack 入口会同时启用 Corepack、pnpm、Yarn 档案。`npx` 等通用启动器本身不会激活 Playwright，必须另有 PATH 或固定本地 Playwright 入口。

| 档案 | 纳入的存储 | 主要路径覆盖变量 |
|---|---|---|
| pip | HTTP/wheel cache | `PIP_CACHE_DIR`、`XDG_CACHE_HOME` |
| uv | 依赖 cache + managed Python 的 `python/` | `UV_CACHE_DIR`、`UV_PYTHON_INSTALL_DIR`、XDG |
| npm | cache、日志与 npx 内容 | `npm_config_cache` / `NPM_CONFIG_CACHE` |
| Corepack | 包管理器下载与 cache | `COREPACK_HOME` |
| pnpm | **store + cache + state + 具名锁目录** | `PNPM_HOME`、XDG cache/data/state |
| Yarn | Classic cache + Berry 全局 cache/metadata | `YARN_CACHE_FOLDER`、`YARN_GLOBAL_FOLDER` |
| Bun | 全局包 cache（含可选 links store） | `BUN_INSTALL_CACHE_DIR` |
| Go | module cache + build cache | `GOMODCACHE`、`GOCACHE`、`GOPATH` |
| Maven | local repository + Wrapper distributions | `MAVEN_USER_HOME` 只影响 wrapper |
| Gradle | `caches/`、`daemon/`、`jdks/`、`wrapper/dists/` | `GRADLE_USER_HOME` |
| vcpkg | binary/registries cache + manifest 的 `downloads/`、`buildtrees/`、`packages/` | `VCPKG_DEFAULT_BINARY_CACHE`、`X_VCPKG_REGISTRIES_CACHE`、`VCPKG_DOWNLOADS`、`VCPKG_ROOT`、XDG cache |
| Playwright | 下载的浏览器二进制 | `PLAYWRIGHT_BROWSERS_PATH`、`INIT_CWD`、Linux XDG cache |

路径按 Linux、macOS、Windows 的平台约定和父进程环境变量解析。例如 Linux 的 uv cache 是 `~/.cache/uv`、pnpm store 是 `~/.local/share/pnpm/store`；macOS 的 pip 是 `~/Library/Caches/pip`、pnpm store 是 `~/Library/pnpm/store`；Windows 的 uv cache 是 `%LOCALAPPDATA%\uv\cache`、managed Python 是 `%APPDATA%\uv\data\python`、pnpm store 是 `%LOCALAPPDATA%\pnpm\store`。pnpm 锁只开放 XDG runtime 或 `%LOCALAPPDATA%` 下的具名子目录，不开放共享根目录。

vcpkg cache 在 Windows 使用 `%LOCALAPPDATA%\vcpkg`，在 Linux/macOS 使用 `$XDG_CACHE_HOME/vcpkg` 或 `~/.cache/vcpkg`；设置 `VCPKG_ROOT` 时只额外开放其 `downloads/`、`buildtrees/`、`packages/` 子目录。Playwright 在 Windows 使用 `%LOCALAPPDATA%\ms-playwright`，macOS 使用 `~/Library/Caches/ms-playwright`，Linux 使用 `$XDG_CACHE_HOME/ms-playwright` 或 `~/.cache/ms-playwright`。相对 `PLAYWRIGHT_BROWSERS_PATH` 以 `INIT_CWD` 为基准，未设置时以 workspace 为基准。

缺失的内置存储根会在实际 `workspace-write` 调用前自动创建；read-only、danger-full-access 和 `/permission` 查询不会创建。每次调用都会复检，目录被删除后可在下次调用重建。单根创建或校验失败会告警并跳过该根，不让无关命令失去沙箱。PATH、环境变量与工具安装状态在进程内缓存，改动后重启 pi 生效。

**全局安装仍会被拦截。** `uv tool install`、`uv pip install --system`、`pnpm add -g`、全局自更新、PATH 上的 bin/shim、用户配置与凭据均不因存储档案自动开放。显式 `uv python install` 创建全局可执行入口也不属于存储授权；Windows 的 PEP 514 注册表写入不是目录授权。pnpm 因项目位于其它卷宗而选择的 store，以及配置文件或 CLI 参数指定的自定义路径，仍需用户显式授权。vcpkg classic 的 `installed/` 和 Playwright 的系统 Chrome/Edge 安装目录不在自动授权内。`PLAYWRIGHT_BROWSERS_PATH=0` 选择包内 `.local-browsers`：workspace 内的包已被覆盖，workspace 外的包位置仍需显式授权。

这些自定义路径和尚未内置的工具请使用全局 `extraWritableDirs` 数组。与内置档案不同，手工条目**必须是已存在目录**，扩展不会自动创建它们。Cargo 首版没有内置档案：其 `CARGO_HOME/.package-cache` 位于根目录，现有目录级管线若开放整个 `CARGO_HOME` 会连带开放 `bin/`；只有接受这一代价时才手工授予。CMake 常规构建不需要全局依赖 cache；显式启用用户 package registry 时可手工授权 POSIX `~/.cmake/packages`。

## 安全说明

- Windows 上 Low 标签跟随文件对象：它会到达带标签文件的每个硬链接（包管理器 store 与各项目的 node_modules 共享文件），以及打标期间被移出标签树的每个文件，并在 pi 退出后继续存在。本版本只对工作区与会话 temp 目录授权并打标签；除传播到修复遍历之间的短暂窗口外，多硬链接可执行文件保持 Medium（暂时性豁免失败由下一条受限命令重试）；并提供 /sandbox-release 撤销常驻改动
- 受约束进程可**读取**宿主上你有权读的一切（包括 `~/.ssh` 等）——这是本沙箱的设计语义（与 deepseek harness 一致）；root 专属文件受文件权限保护
- 内置 store/cache/managed runtime 属于同用户信任域：受限进程写入的内容可能被后续非受限工具复用；pnpm store 的完整性检查不能让不可信写者变安全。设置 `toolStorage:false` 可关闭全部内置授权
- **不要**把家目录、`~/.pi` 或 pi agent 目录的任何祖先目录放进 `extraWritableDirs`：否则受限模型可改写全局 `settings.json`、`AGENTS.md` 或扩展——它们会在下次启动时不受限运行；此类条目会在加载时告警，但仍会保留（warn-only）
- 宿主自己的 temp 目录在受限模式下只读：受限命令不能写 pi 进程自身使用的 `/tmp` / `$TMPDIR` / `%TEMP%`——在命令内部，这些变量已经指向[会话 temp 目录](#会话-temp-目录)。写死 `/tmp/...` 的命令被拒，并收到点名该目录的提示
- 临时文件不比会话活得久：会话 temp 目录在会话结束时删除，其后仍在运行的后台进程会失去它；空闲超过 7 天的会话，其 temp 目录可能被另一个 pi 进程清扫（下次调用时得到一个空的）。崩溃残留以同样方式清扫
- 受限子进程强制 `LC_MESSAGES=C`（保证拒绝诊断可分类），不改动你的 `LANG`/`LC_CTYPE`
- 受限 bash 在独立进程组中运行（detached）：timeout/abort 会杀掉整个进程组；但若 pi 自身被硬杀（如 SIGKILL），命令派生的后台孙进程可能存活（pi 内部的子进程追踪 API 不对扩展开放）
- landlock 回退在旧内核 ABI 上为 partial enforcement（状态里会标注）

## 从 pi-container-sandbox 1.x 迁移

- 配置位于 `<agentDir>/settings.json`；当项目已信任且选中 runner 能保护项目配置目录时，也会读取 `<cwd>/<CONFIG_DIR_NAME>/settings.json`，命名空间均为 `extensionSettings.pi-sandbox`。不支持的 runner 会忽略整个项目命名空间。旧 `sandbox.json` 与 `sandbox-writable.json` 静默忽略——请把依赖的设置迁入新命名空间；旧 `image`/`runtime`/`host` 段不再读取，也不会产生迁移效果
- 容器运行时（docker/podman）、镜像构建、`runtime.mounts`、`/sandbox` 命令、`--container*` flags、外部路径审批流不属于本包
- 容器级强隔离（独立文件系统/网络命名空间）：不在本包范围。旧的 `@yandy0725/pi-container-sandbox` 已在本仓退役（npm 包标记为 deprecated，源码见 git 历史 `pi-container-sandbox-v1.3.0`）
- 仍在用旧包 `@yandy0725/pi-container-sandbox` 的话注意：它与 `pi-sandbox` **互斥**：两者都接管 `bash`/`write`/`edit`，但配置格式不同（旧包读 `~/.pi/agent/sandbox.json`，本版本读 `~/.pi/agent/settings.json` 中的 `extensionSettings.pi-sandbox`）——同一时刻只启用一个，切换前先卸载或停用另一个。pi-sandbox 只在上述信任与 runner 能力规则下读取项目设置；旧包仍读它自己的项目 scope

## 开发

```bash
pnpm test              # 单元 + 集成（无 runner 环境集成自动 skip）
pnpm run typecheck
./tests/e2e.sh
```

`src/win32/*.js` 是纯 JavaScript——runner 与释放入口以独立 `node` 进程从 `node_modules` 启动，而 Node 不对 `node_modules` 里的文件做类型剥离。它们既有 lint 也有类型检查：`tsconfig.json` 开启了 `checkJs`，Win32 绑定表由 `ffi.js` 里的一个 typedef 描述，各模块的 `api` 参数都引用它。

### 宿主适配器与后端定义

平台知识只落在两处：

- 宿主适配器——操作系统事实来自本包捆绑的共享宿主适配器（`@yandy0725/pi-shared/host`）：路径语义（分隔符、大小写折叠、盘根规则）、环境变量读取、目录约定（XDG、`~/Library`、AppData）、uid 与 temp 根事实、进程控制（`spawnDetached` 与进程树终止：POSIX 用进程组，Windows 用 `taskkill /T /F`）。`src/host.ts` 只追加沙箱特有的 shell 策略——`confinableShells`、`refusedShells`、`registerPowerShellTool`、`unsupportedShellError`、`tempBaseDir()`——并在 Windows 上覆盖 `killTree`：只终止直接子进程，子孙由 Job Object 负责。`src/host.ts` 只在 `detectHost()` 里读取 `process.platform`。
- `src/backends/`——每种沙箱机制一个定义（`bwrap`、`landlock`、`seatbelt`、`windows-acl`，以及自定义 runner）：argv 前缀、可用性与探测、拒绝方言、失败规则、额外根能力，以及该后端贡献的平台专属命令与技能。

其余代码只读取这些对象，不比较平台名或后端名；`tests/unit/architecture.test.ts` 守住这条边界。新增后端就在 `BACKENDS` 里加一个定义；支持新的操作系统就扩展共享适配器。测试通过注入 `hostFor(platform)` 覆盖另一平台的分支与词法路径语义——依赖真实系统行为（ACL、大小写不敏感的文件系统、junction、权限位）的用例留在 `tests/win32/` 与 `tests/posix/`。

### 用本地构建验证提权转发

父会话可以用 `pi -e <path>` 直接加载本地 pi-sandbox，但 **`-e` 只影响父会话**：pi-subagents 为子会话另建资源加载器，子会话按 `agentDir` 与项目 `.pi/` **重新发现**扩展。若 `~/.pi/agent/settings.json` 里仍声明 `npm:@yandy0725/pi-sandbox`，子会话会加载发布版，转发会**静默失效**（子会话只报 `requires approval, but no approval channel is available`）。让父子两侧发现同一份构建：

```bash
AG=$(mktemp -d); cp ~/.pi/agent/auth.json "$AG/" 2>/dev/null || true
cat > "$AG/settings.json" <<EOF
{ "packages": ["<repo>/pi-sandbox", "<repo>/pi-subagents"] }
EOF
cd <可写项目目录> && PI_CODING_AGENT_DIR="$AG" pi
```

观察点与验证记录见 `docs/superpowers/specs/2026-09-30-escalation-approval-forwarding-design.md` §11。

## UI 能力

| 方法 | 守卫 | 非 TUI（RPC / headless） |
|---|---|---|
| `select` + `input`（`sandbox_permissions` / `file_operation` 提权审批；`input` 是拒绝时的可选理由） | `hasUI` 决定通道；`mode` 决定 deadline —— 只有 `tui` 视为有人值守。子会话沿 link 解析到最近一个仍有 UI 的父通道，并用**父会话的** `ctx.mode`，不看子会话 | 以 `extension_ui_request` 转发，带派生 `AbortSignal` 与 `timeout`。非 `tui` 宿主上每个弹窗有 300 秒本地 deadline，且本地结算与宿主 promise 竞争：客户端静默丢弃请求时按 *cancelled* 结算而不是挂住整轮，deadline 之后到达的任何结果（包括迟到的 `"Allow once"`）一律丢弃。只有逐字 `"Allow once"` 才批准提权（`"Deny"` 与取消各走自己的分支）；其它任何值（`"Allow"`、`null`、对象）一律 fail-closed 并报 `nothing was executed`。该 deadline 只取消本次审批：绝不批准，也不记作用户拒绝 |
| `notify`（配置告警、`/permission` 反馈） | 告警路径用 `hasUI` | 告警出口：有 UI 时走 `notify`；只有本进程从未出现过 UI（`pi -p`、JSON）才退 stderr；无 UI 的子会话留在缓冲里，不盖掉父会话的 TUI |
| `notify`（`/sandbox-release` 摘要） | 无——尽力而为 | RPC 与 headless 宿主中为 fire-and-forget：摘要可能被丢弃，但释放本身已经执行 |

## License

MIT

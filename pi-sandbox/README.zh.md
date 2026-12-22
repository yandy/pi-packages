# pi-sandbox

pi coding-agent 扩展：**进程级沙箱**（bwrap / landlock / seatbelt）——默认**工作目录与检测到的工具存储可写、其余宿主文件可读**，fail-closed。

## 安装

```bash
# 从 npm 安装
pi install npm:@yandy0725/pi-sandbox

# 或从本地仓库安装
pi install .
```

需要 pi >= 1.5.0。

低于 1.5.0 的宿主不受支持，且 pi 安装扩展时**不会校验或告警这个 peer 下限**。在这类宿主上，本扩展可能在 ESM 链接期加载失败，`bash` / `write` / `edit` 会回落到**未受限**的内建实现。请先升级 pi，再通过 `/permission` 与扩展加载状态确认 pi-sandbox 确实生效。

## 工作原理

bash 命令被包装进平台沙箱 runner 后在本地 spawn（**路径透明**：宿主路径原样有效）；write/edit 工具在执行前做进程内写围栏；read 不受限。临时文件落在每会话私有的 temp 目录：每条模型发起的命令都带着指向它的 `TMPDIR`、`TMP`、`TEMP` 运行（见[会话 temp 目录](#会话-temp-目录)）。

**适用范围仅限模型发起的动作。** 你自己输入的 `!命令` / `!!命令`（以及 RPC 的 `bash` 命令）由 pi 经 `user_bash` 事件执行，本扩展不处理该事件 —— 它由你自己的 shell 裸跑，不受上面三档模式约束。你在 pi 之外启动的进程同理。

| 平台 | Runner | 机制 |
|---|---|---|
| Linux | `bwrap`（首选） | `--ro-bind / /` 全盘只读 + 工作区与会话 temp 目录的 rw bind |
| Linux | `landlock-run`（回退，随包分发预编译二进制） | Landlock LSM 允许清单：`/` 只读，工作区 + 会话 temp 目录可写 |
| macOS | `sandbox-exec`（系统内置） | Seatbelt SBPL：`deny file-write*` + 工作区与会话 temp 目录例外 |
| 其他 | 无 | **fail-closed**：受约束命令一律拒绝执行，绝不静默裸跑 |

### 不支持 Windows

Windows 不是受支持平台。本包声明 `os: ["!win32"]`，在 Windows 上通过 npm 正常安装会以 `EBADPLATFORM` 失败。若通过 `--force` 强制安装或从开发检出运行，本版本仍是**空实现**：不注册任何工具或命令，也不注册技能或事件订阅，只在会话开始时警告一次。内建 `bash`、`powershell`、`write`、`edit` 因此保持**未受限**。有可用 UI 时警告经 `notify` 发送；`pi -p` / JSON 模式仅在本进程从未出现 UI 时写到 stderr；无 UI 的子会话保持静默，避免覆盖父会话 TUI。RPC 客户端可能丢弃通知，因此本 README 是持久告知渠道。

未声明该 `os` 限制的旧 2.x 版本仍可在 Windows 安装，并会保持未激活且发出警告。不要指望它们提供沙箱隔离；请卸载，或改用 Linux/macOS 运行 pi。

#### 清理旧版 Windows 安装

旧版本曾向工作区、会话 temp 目录和部分工具存储根写入常驻能力 ACE、拒绝 ACE 与 Low/Medium 完整性标签。升级不会移除它们，而新版本不再提供 `/sandbox-release` 与诊断技能。

升级前，请先在旧版中对每个受影响的工作区和旧存储根运行 `/sandbox-release`。如果已经升级，可临时安装 2.x 版本执行 `/sandbox-release`，再回到当前版本。不要把 Windows 自带的 Low 完整性目录（`%TEMP%\Low`、`AppData\LocalLow`、`AppData\Local\Packages\*\AC` 等系统目录）当作包残留。被移出打标目录树时仍带标签的文件可能保留标签；请单独检查这些条目，不要递归重置无关的系统目录。

## 三档权限模式

| 模式 | 文件效果 |
|---|---|
| `read-only` | 仅 `/dev/null` 可写 |
| `workspace-write`（默认） | 工作目录 + 会话 temp 目录（`$TMPDIR`）+ 检测到的内置工具存储 + `extraWritableDirs` 里的额外根可写，其余只读 |
| `danger-full-access` | 完全绕过沙箱（显式逃生门） |

网络始终放行（不做网络隔离）。

### 会话 temp 目录

每个会话有一个私有的 temp 目录，它是受限命令唯一可写的 temp 位置。「私有」指写入隔离：读取在整个沙箱里都不受限，另一个会话的 temp 目录可读、不可写：

```
<os.tmpdir()>/pi-sandbox-<uid>/<会话 id>/
```

- **位置跟随 pi 进程的 `os.tmpdir()`**：在内存盘还是磁盘上、受什么系统清理策略约束，都与该主机上其它 temp 一致；你给 pi 设的 `TMPDIR` / `TEMP` 同样生效。每个 subagent 子会话各有一个目录。
- **命令如何找到它**：每条模型发起的命令——受限与否、三档模式——都在 `TMPDIR`、`TMP`、`TEMP` 指向该目录的环境下运行。遵循这些变量的工具（`mktemp`、Python、Node、Go、各类编译器……）自动落在那里，并在会话余下时间里保持可见。提权重试带同一组变量，所以受限调用写下的 `$TMPDIR/x` 正是非受限重试读到的文件。
- **不覆盖什么**：宿主 temp 目录（`/tmp`、`$TMPDIR`）在受限模式下只读。写死 `/tmp/...` 的命令会被拒，并收到点名会话 temp 目录的提示；读取宿主 temp 里的文件、连接那里的 socket（X11、ssh-agent）不受影响。macOS 上不读 `TMPDIR` 的 API（例如 Java 的 `java.io.tmpdir`）仍使用系统 temp 目录，因而被拒。
- **生命周期**：会话的第一次模型发起的工具调用时创建（`/permission` 只显示路径、不创建），会话结束时删除。`/reload` 保留；`/new`、`/resume` 与 fork 结束它。pi 崩溃会留下带 pid 标记的目录，下一个 pi 进程在该 pid 消失或标记超过 7 天后清扫——因此空闲超过 7 天的会话可能丢失 temp 目录，下次调用时得到一个空的。
- **授予**：所有 runner 与 write/edit 围栏都以该目录为 temp 根，按真实路径授予（bwrap `--bind`、Landlock `--rw`、seatbelt `subpath`）。`read-only` 下它存在但不可写。

## /permission 命令

- `/permission` —— 显示当前状态（模式及来源、runner、工作区、会话 temp 目录的 `temp:` 行、检测到的工具存储，以及自定义额外根 `extra writable:`；当前模式不适用时额外根带 `(inactive: <模式>)` 后缀）
- `/permission <read-only|workspace-write|danger-full-access>` —— 切换模式，**进程级**生效：父会话与所有 subagent 子会话的下一次工具调用立即采用

## 提权审批（模型发起，双轨准入）

bash/write/edit 带两个可选参数：`sandbox_permissions`（`workspace-write` 或 `danger-full-access`）+ `justification`（一句话理由）。严格更宽的请求经两条轨道之一进入一次性审批弹窗：

- **denial 快速通道**：本会话已有同类真实沙箱拒绝（bash ↔ `command`，write/edit ↔ `operation`）时，原样重试直接进入审批，不读也不扣主动额度——主动桶为空也照样放行。拒绝记录**一次性消费**：一次拒绝只放行一笔提权重试（批准仍只对那一次调用生效）；
- **主动请求**：没有匹配拒绝时仍可发起，但要消耗进程级令牌桶的 1 个令牌：初始 3 个、上限 3 个，每 5 分钟补 1 个（惰性结算、无定时器、不落盘，pi 重启后重新满桶）。同一 pi 进程内的父会话与**所有** subagent 子会话共享同一个桶，并发子代理无法成倍放大审批打扰；实际进入审批即扣款，Allow once、Deny、取消与审批异常结算**一律不退**。桶空时不弹窗：调用按当前档位受限执行，结果末尾附一行 `[sandbox: proactive escalation was rate-limited …]`（bash 非零退出同样带；工具抛错的路径——abort、timeout、runner 失败、围栏拒绝或工具自身的其它错误——不带，沿用既有 error 协议），告诉模型按当前档继续而不是改写命令绕行；
- **扣款提醒**：主动轨每扣 1 个令牌，发起请求的模型在下一次请求里都会看到一条提醒——令牌已扣除、无论用户 Allow / Deny / 取消都不退还、主动审批有限流。提醒经 `context_with_system` 事件注入，只作用于那一次请求、不写入会话，既有消息（含中途的 system 更新）原样保留；直到一条 assistant 消息正常完成才停止注入（provider 报错或中断后的下一次请求仍带着它）。denial 快速通道与被限流的调用不触发提醒；
- 同档请求与非法目标不进入任何一条轨道（不弹窗、不扣款）；
- **无可用审批通道**时（headless、跨进程子代理）严格更宽的请求照旧 fail-closed、什么都不执行，也不扣款。拿不到 session id 但持有直接 UI 的会话仍可主动申请；denial 快速通道仍严格要求 session id 与同类记录；
- 工具的常驻规则向模型声明同一套政策：只在确知原调用需要更宽档位时提权（绝不防御性附加）、denial 重试不消耗主动额度、被限流后按当前档继续且不得改写命令绕行、Deny 或无通道时停止并解释而不是绕路；
- 占位符参数按字段归一化：省略或传 JSON `null` 都表示“不提权”，参数 schema 也显式声明了 `null`——因此 strict schema 提供商（pi 会把这两个字段标成必填）下的模型有一个合法的“不提权”取值可传；`justification` 上的 `"null"` / 空白字符串同样归一化为“未提供”。字符串占位符（`"null"` / 空串 / 纯空白）另有一层兜底：工具的 `prepareArguments` 在参数校验前把它们剥掉——strict 提供商下模型常把必填的可选字段写成字符串 `"null"`，这层兜底让普通调用照常执行，不再产生与沙箱无关的硬错误。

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
| `toolStorage` | `true` | 是否检测并开放内置工具存储；`false` 全部关闭，非法值告警并回落默认 |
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

额外可写根仅在 `workspace-write` 下、工作区与会话 temp 目录之外生效。条目必须是绝对路径；`~` / `~/` 展开到家目录，不支持 `~user`。非绝对路径、不存在、非目录的条目在加载时逐条告警并忽略。`extraWritableDirs` 不是字符串数组时整份告警并忽略，不产生任何额外可写根；缺省或 `[]` 表示没有额外可写根，静默。该列表与核心字段互相独立：它不会改变 `mode` 或 runner 设置；即使 `runnerCommand` / `runnerFailureSignatures` 配对错误或 `probeTimeoutMs` 非法导致核心配置回落默认，合法的可写根仍然生效。若宿主无法解析整个 `settings.json`，语法错误由宿主负责，pi-sandbox 只会拿不到该命名空间并使用默认值。

### 项目配置目录保护

`workspace-write` 下，pi-sandbox 保护 `<workspace>/<CONFIG_DIR_NAME>`，即使工作区其余部分可写。这样受限进程无法写入项目扩展、子代理、技能、提示词、主题以及项目沙箱配置本身。Linux 与 macOS 上的 write/edit 围栏都会拒绝该路径：目录尚不存在时也拒绝，`extraWritableDirs` 显式包含它或其祖先时同样不能覆盖保护。`danger-full-access` 与获批的提权会解除保护；`read-only` 本就拒绝一切写入。

shell 侧强制能力取决于**实际选中的 runner**：

| Runner | 受限 shell 中的项目目录 | 项目 settings 层 |
|---|---|---|
| bwrap | 在所有可写挂载之后追加只读挂载 | 支持 |
| seatbelt | 在 allow 规则之后对词法路径与 realpath 追加 deny | 支持 |
| 自定义 bwrap 兼容 runner | 复用同一套 bwrap profile 行为 | 支持 |
| landlock | 无法表达：允许列表规则不能从子树中做减法 | 整个命名空间忽略 |
| unavailable | 没有已验证的进程侧强制面 | 整个命名空间忽略 |

在 Linux 上，如果 bwrap 不可用并回退到 landlock，即使 bwrap 本身支持，项目命名空间也会被忽略。“整个命名空间忽略”意味着包括 `mode`、`runnerCommand`、`extraWritableDirs` 在内的任何值都不校验、不生效；全局设置继续有效，非空项目命名空间会按缓存的 workspace/key 告警一次。`/permission` 会显示项目层是 enabled、untrusted、absent 还是因当前 runner 不支持而 ignored，并报告 shell 侧保护状态。

项目目录不存在时，bwrap 在该路径挂载只读 tmpfs，阻止受限命令创建它；bwrap 可能在宿主工作区留下一个空的挂载点目录。项目配置目录若是 symlink，会在 spawn 前 fail-closed。Seatbelt 同时拒绝词法路径与 realpath。保护是路径级的：指向目录内文件的既有硬链接仍可经别名修改；本仓库没有 macOS CI，Seatbelt 的真机行为也尚未验证。

配置告警不会直接写终端：配置在任何 UI 上下文出现之前就被读取，所以告警先入缓冲，由第一个带 UI 的会话送出——TUI 里它作为 `Warning: …` 行出现在对话区（而不是被界面盖掉），`-p` / JSON 模式则写到 stderr。

### 内置工具存储

在 Linux 与 macOS 上，`workspace-write` 默认检测并开放常用工具的持久化存储，普通的 `uv sync`、`uv pip install`、`pnpm install` 等无需修改环境变量或提权。检测只看 PATH 入口（`playwright` 或 `playwright-cli`）和固定项目入口：`mvnw` / `gradlew`、`node_modules/.bin/playwright` / `playwright-cli`，以及项目内虚拟环境的 `playwright` 脚本（`.venv` 或 `venv` 下的 `bin/`）；不执行工具、不解析 shell 命令或依赖清单。Python 版 Playwright 与 Node 版写同一份浏览器存储，因此共用一个档案；venv 入口覆盖未激活环境时的 `python -m playwright install`，pipx、`uv tool` 与 `pip --user` 安装则由 PATH 入口覆盖。Corepack 入口会同时启用 Corepack、pnpm、Yarn 档案。`npx` 等通用启动器本身不会激活 Playwright，必须另有 PATH 或固定本地 Playwright 入口。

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

路径按 Linux、macOS 的平台约定和父进程环境变量解析。例如 Linux 的 uv cache 是 `~/.cache/uv`、pnpm store 是 `~/.local/share/pnpm/store`；macOS 的 pip 是 `~/Library/Caches/pip`、pnpm store 是 `~/Library/pnpm/store`。pnpm 锁只开放经过准入校验的 XDG runtime 根下按 uid 分片的具名子目录，不开放共享根目录。

vcpkg cache 在 Linux 使用 `$XDG_CACHE_HOME/vcpkg` 或 `~/.cache/vcpkg`，在 macOS 使用系统缓存约定；设置 `VCPKG_ROOT` 时只额外开放其 `downloads/`、`buildtrees/`、`packages/` 子目录。Playwright 在 macOS 使用 `~/Library/Caches/ms-playwright`，Linux 使用 `$XDG_CACHE_HOME/ms-playwright` 或 `~/.cache/ms-playwright`。相对 `PLAYWRIGHT_BROWSERS_PATH` 以 `INIT_CWD` 为基准，未设置时以 workspace 为基准。

缺失的内置存储根会在实际 `workspace-write` 调用前自动创建；read-only、danger-full-access 和 `/permission` 查询不会创建。每次调用都会复检，目录被删除后可在下次调用重建。单根创建或校验失败会告警并跳过该根，不让无关命令失去沙箱。PATH、环境变量与工具安装状态在进程内缓存，改动后重启 pi 生效。

**全局安装仍会被拦截。** `uv tool install`、`uv pip install --system`、`pnpm add -g`、全局自更新、PATH 上的 bin/shim、用户配置与凭据均不因存储档案自动开放。显式 `uv python install` 创建全局可执行入口也不属于存储授权。pnpm 因项目位于其它卷宗而选择的 store，以及配置文件或 CLI 参数指定的自定义路径，仍需用户显式授权。vcpkg classic 的 `installed/` 和 Playwright 的系统 Chrome/Edge 安装目录不在自动授权内。`PLAYWRIGHT_BROWSERS_PATH=0` 选择包内 `.local-browsers`：workspace 内的包已被覆盖，workspace 外的包位置仍需显式授权。

这些自定义路径和尚未内置的工具请使用全局 `extraWritableDirs` 数组。与内置档案不同，手工条目**必须是已存在目录**，扩展不会自动创建它们。Cargo 首版没有内置档案：其 `CARGO_HOME/.package-cache` 位于根目录，现有目录级管线若开放整个 `CARGO_HOME` 会连带开放 `bin/`；只有接受这一代价时才手工授予。CMake 常规构建不需要全局依赖 cache；显式启用用户 package registry 时可手工授权 POSIX `~/.cmake/packages`。

## 安全说明

- 受约束进程可**读取**宿主上你有权读的一切（包括 `~/.ssh` 等）——这是本沙箱的设计语义（与 deepseek harness 一致）；root 专属文件受文件权限保护
- 内置 store/cache/managed runtime 属于同用户信任域：受限进程写入的内容可能被后续非受限工具复用；pnpm store 的完整性检查不能让不可信写者变安全。设置 `toolStorage:false` 可关闭全部内置授权
- **不要**把家目录、`~/.pi` 或 pi agent 目录的任何祖先目录放进 `extraWritableDirs`：否则受限模型可改写全局 `settings.json`、`AGENTS.md` 或扩展——它们会在下次启动时不受限运行；此类条目会在加载时告警，但仍会保留（warn-only）
- 宿主自己的 temp 目录在受限模式下只读：受限命令不能写 pi 进程自身使用的 `/tmp` / `$TMPDIR`——在命令内部，这些变量已经指向[会话 temp 目录](#会话-temp-目录)。写死 `/tmp/...` 的命令被拒，并收到点名该目录的提示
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

### 宿主适配器与后端定义

平台知识只落在两处：

- 宿主适配器——操作系统事实来自本包捆绑的共享宿主适配器（`@yandy0725/pi-shared/host`）：路径语义、环境变量读取、XDG / `~/Library` 目录约定、uid 与 temp 根事实、进程控制。`src/host.ts` 只追加 `supported` 标志（Windows 为 false，扩展保持未激活）与 `tempBaseDir()`，并只在 `detectHost()` 里读取 `process.platform`。
- `src/backends/`——每种沙箱机制一个定义（`bwrap`、`landlock`、`seatbelt`，以及自定义 runner）：argv 前缀、可用性与探测、拒绝方言、失败规则、额外根能力，以及可选的命令、技能与状态扩展。

其余代码只读取这些对象，不比较平台名或后端名；`tests/unit/architecture.test.ts` 守住这条边界。新增后端就在 `BACKENDS` 里加一个定义；支持新的操作系统就扩展共享适配器。测试通过注入 `hostFor(platform)` 覆盖路径语义与平台分支；真实 POSIX 行为留在 `tests/posix/`，`tests/unit/` 保持平台无关。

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
| `notify`（配置告警、`/permission` 反馈与 Windows 未激活警告） | 告警路径用 `hasUI` | 有 UI 时走 `notify`；只有本进程从未出现过 UI（`pi -p`、JSON）才退 stderr；无 UI 的子会话保持静默，不盖掉父会话 TUI。Windows 警告是尽力而为，RPC 客户端可能丢弃 |

## License

MIT

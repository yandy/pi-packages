# pi-sandbox：Windows 授权根与 Low 完整性标签的范围设计

日期：2026-12-03
状态：方案与关键取舍已确认，spec 评审通过
前置设计：`2026-10-03-windows-acl-sandbox-design.md`（D5/D6、Ruling 3/4、§4.2、§7）、`2026-10-14-extra-writable-dirs-design.md`、`2026-11-27-tool-storage-design.md`、`2026-12-02-session-temp-design.md`
议题：#320

## 1. 目标与约束

`windows-acl` runner 把令牌降到 Low 完整性，并在每个授权根上打**常驻、可继承**的 Low 标签。标签属于文件对象：系统把它急切传播到整棵已存在的树，新建文件在创建时继承（与创建者无关），硬链接共享同一对象；以可执行镜像启动的进程，完整性级别取自该镜像。后果是：从授权树可达的可执行文件，不论直接位于其中还是经硬链接，都会变成 Low，在沙箱外以 Low 运行、写不了任何 Medium 对象；标签在 pi 退出后仍在。

目标：

1. Windows 上被打标签的树收敛到**工作区**与**会话 temp 目录**两处。
2. 工作区内**多硬链接的可启动镜像**不因授权而变 Low。
3. 提供一个**手动**的释放命令，把一个授权根上的沙箱改动完整撤销。
4. 令牌标志与上游（deepseek-harness `sandbox-windows-acl`）一致。

约束：

- 机制层不变：仍是 `WRITE_RESTRICTED` 受限令牌 + Low 强制完整性 + 环境性删除拒绝三层（前置设计 §4.2）。「令牌是否必须降到 Low」是独立议题。
- 不做标签按会话回收（需要跨进程租约，并与并发会话竞争）。
- runner 的 argv 契约与失败契约不变；新增代码须便于将来更换 Windows runner（§5）。
- POSIX 三个 runner 与围栏的行为不变。

## 2. 现状

| 授权根来源 | 现状 | 本次 |
|---|---|---|
| 会话 temp 目录 | 每会话一个，随会话删除（`2026-12-02-session-temp-design.md`） | 不变 |
| 工作区 | 每条 `workspace-write` 命令幂等授权；`node_modules` 里指向包管理器 store 的硬链接使 store 的文件对象在工作区被打标签时同步变 Low | §4 豁免 |
| 内置工具存储根（`toolStorage`，默认开） | 检测到的 store、cache、锁目录全部授权并打标签 | Windows 上不再产生根（§3） |
| 手工额外目录（`sandbox-writable.json`） | 每个目录一个 `--writable` | Windows 上只给 write/edit 围栏（§3） |

依据（Windows 10 22H2（19045）实测，2026-12-03）：

- 标签传播是双向的：根改成不可继承的 Medium，一次调用即清掉子树里继承来的 Low；残留的只有显式标签与传播时打不开的对象。
- 显式标签优先于传播：带显式标签的条目不被传播改动；授权之后补打的显式 Medium 扛得住之后的再次授权与撤销。
- 工作区授权一次即可让 store 一侧的同一文件对象变 Low，与是否在沙箱内跑过 `pnpm install` 无关。
- Low 令牌对未授权的 Medium 文件建硬链接得 `EPERM`，即便目标目录已授权。
- 本仓库 `node_modules` 25,868 项中 4 个多硬链接镜像；按扩展名枚举并逐个 `stat` 共 366 ms。

## 3. 授予面

表 1　`workspace-write` 下额外根的去向

| 额外根来源 | bwrap / Landlock / seatbelt | windows-acl |
|---|---|---|
| 内置工具存储 | 进程 + 围栏 | 都不授予；不检测、不物化 |
| 手工额外目录 | 进程 + 围栏 | 仅围栏 |
| 工作区、会话 temp 目录 | 进程 + 围栏 | 进程 + 围栏 |

「进程」指受限命令的可写根（runner argv），「围栏」指 `write` / `edit` 的进程内路径检查（`fence.ts`）。

- **判定输入是「生效的 runner 是不是 windows-acl」**，不是平台本身。未配置 `runnerCommand` 时，win32 的平台链只含 windows-acl，围栏、配置告警与状态行据此直接判定，不做探测；配置了 `runnerCommand` 的调用沿用 bwrap 的行（额外根照常授予，责任在自定义 runner）；shell 命令以实际选中的 runner 为准。围栏、配置告警与状态行共用一个纯函数判定（输入 `platform` 与 `runnerCommand`）。本文其余处的「Windows 上」均指 windows-acl 这一行。
- **内置工具存储在 windows-acl 下不生效**：`toolStorageRoots()` 不被调用，因此不创建任何目录。`sandbox.json` 里**显式**写了 `toolStorage: true`、平台为 win32 且未配置 `runnerCommand` 时，配置加载后告警一次（`reportConfigWarning`）；缺省值不告警。
- **手工额外目录只给围栏**：`fencePolicyOf.extraRoots` 保留它们；传给 runner 的 `extraRoots` 为空，argv 里不再出现 `--writable`。runner 继续接受 `--writable`（独立使用与测试需要），`windowsAclRunnerArgv` 对传入的 `extraRoots` 按 §5 的进程侧能力表过滤后再输出。
- 受限命令写这两类目录被拒，走既有的 denial → 提权流程；`write` / `edit` 写内置工具存储被围栏拒绝，走既有的文件操作提权流程。
- `/permission` 状态行如实显示（§9）。

## 4. 授权时刻的标签语义：多硬链接镜像豁免

`acl.js` 的 `grantWrite` 在**应用路径**上（精确三元组未命中）先做一次豁免遍历、执行 `SetNamedSecurityInfoW`，应用成功后再做一次修复遍历，全程在同一把 per-path 锁内。应用前顺序是约束：可继承 Low 标签的传播会改写没有显式标签的既有条目，而带显式标签的条目不被传播改写；先写显式 Medium，既有镜像不会被传播改写。应用之后的修复遍历覆盖遍历到传播之间新增的硬链接。共享镜像只在传播完成到修复遍历完成之间短暂为 Low；若某次豁免因暂时性失败未完成，下一条受限命令会重试。

1. 遍历授权根，不跟随重解析点（junction、符号链接）。
2. 候选：扩展名大小写无关地为 `.exe`、`.com`、`.scr`、`.pif` 的文件。DLL、脚本不是进程镜像，不列入。
3. `stat().nlink > 1` 的候选：读其当前标签。带**显式**标签且级别不低于 Medium 的跳过（不降级）；其余（无标签、只有继承标签、显式 Low）在该文件对象上写一条**显式、不可继承**的 Medium 标签（`NO_WRITE_UP` 策略，句柄版 `SetSecurityInfo`，`\\?\` 路径，`READ_CONTROL | WRITE_OWNER`）。
4. 精确跳过路径默认不遍历；若上一次豁免留有未完成标记，跳过路径也重跑豁免，成功后清除标记。应用路径在 `SetNamedSecurityInfoW` 成功后按第 1–3 步再跑一次修复遍历。
5. 尽力而为：单个候选失败（打不开、无权限）、无法列出的目录都不抛出、不影响命令。每次有失败的遍历结束后，runner 写入与该根 per-path 锁同目录、同路径摘要的 `.exempt` 未完成标记（每个失败路径一行，UTF-8；无失败则清除），并向 stderr 写一行 `windows-acl-label: exempted <n> multi-link image(s); <k> not exempted, first: <path>`（`n` 为遍历结束后处于豁免状态的候选数，含原本已有显式标签的；`k` 为失败数，含无法列出的目录；`first` 取第一个失败路径）。标记读写也不抛出。该前缀与失败签名 `windows-acl-run: ` 不同，退出码不变。

适用于 runner 授予的每一个根：工作区、会话 temp 目录、独立使用时传入的 `--writable`。`grantWrite` 提供应用前、应用后与精确跳过三个钩子，均在同一把锁内运行：runner 为每个授权根在应用前后各挂一次豁免遍历，精确跳过路径只在未完成标记存在时重跑；标记清除后不再遍历。

可观察结果（测试据此编写）：

- 授权应用后，根下每个多硬链接可启动镜像的 SACL 恰有一条显式 Medium 标签 ACE、没有继承 Low；同一文件对象的其它路径（store 一侧）同样显示 Medium。
- 其余条目照常继承 Low，包括多硬链接的非镜像文件。
- 受限令牌对这些文件写、删、改名替换得 `EPERM`；同目录其它文件照常可写。
- runner 再次运行（精确跳过）、根被释放后重新授权，豁免都保持；重跑幂等。
- 成本：遍历约 14 µs/项，只发生在授权真正应用时或上一次豁免留有未完成标记时。

`ffi.js` 增补句柄版 `GetSecurityInfo`、`SetSecurityInfo` 与 `GetSecurityDescriptorControl` 绑定，以及 SID 解码、原生字节读写与 `\\?\` 路径拼写的辅助函数。标签写入收敛为 `acl.js` 里的一个原语（给定 SID 与继承标志生成标签 ACL），`grantWrite`、豁免遍历与释放入口（§6）共用。新增 `walk.js`（不跟随重解析点、`\\?\` 长路径的子树遍历，豁免与释放的复核共用）与 `label.js`（句柄版安全描述符读写、标签读取与豁免遍历）；本包形状的 SID 判定是 `sid.js` 里的纯函数。

## 5. 结构约束：便于更换 Windows runner

1. **契约不变量。** runner 对 TS 只暴露三样：argv 前缀、失败签名（`windows-acl-run: ` + exit 127）、拒绝方言。TS 不 import `src/win32/*.js`，不依赖 runner 的输出格式。
2. **策略归 TS，按 runner 能力声明。** 哪些额外根可以授予，是 runner 的属性，在 `runners.ts` 里按 `RunnerKind` 声明一次：进程侧与围栏侧各一张表，字段为 `toolStorage` 与 `configuredDirs` 两个布尔值。windows-acl 的两行分别为「都不授予」与「仅手工目录」；其余三种 runner 全部授予。`tools.ts` 的 `extraRootsForCall` 按选中的 runner 查表，分别构造进程侧与围栏侧的额外根；`windowsAclRunnerArgv` 输出 `--writable` 前再按进程侧表过滤一次（纵深）。判定输入与自定义 `runnerCommand` 的处理见 §3。将来出现能安全授予额外根的 runner，只改它自己的行。
3. **授权时刻的语义归 runner，按行为写规格、黑盒测。** §4 封在 `grantWrite` 的应用路径内；单测走 `grantWrite` 与 `main(rawArgs, deps)` 的注入缝与 `makeApi` 假绑定表，e2e 走真实 runner，不测私有函数。
4. **长期存在的维护入口与 confine runner 分离。** 释放不做成 `runner.js` 的模式，而是 `src/win32/` 下的独立入口 `release.js`，与 runner 共用 `ffi.js` / `abi.js` / `acl.js` 的原语。将来 confine runner 换成原生可执行文件时，`runners.ts` 只换 argv 前缀；`release.js` 可继续使用。
5. `src/win32/*.js` 保持纯 ESM JavaScript（发布后位于 node_modules，Node 拒绝为其做类型剥离）。

## 6. 手动释放

入口：`<node> src/win32/release.js <dir>+`。

对每个目录：

1. 规范化为真实路径；目录本身是重解析点、不存在、或不是目录 → 该目录失败。
2. 在该路径的 per-path 锁内读取 DACL 与标签。
3. **拒绝条件**：目录自身的显式 DACL 里没有本包为**该目录的规范路径**派生的能力 ACE → 不做任何改动，报告「不是沙箱授权根」。对 `workspaceWriteSid(canonicalSidInput(path))`、`tempWriteSid(canonicalSidInput(path))`、`extraWriteSid(canonicalSidInput(path))` 三条 SDDL 分别调用 `ConvertStringSidToSidW`，Allow/Deny ACE 的受托人 SID 与其中任意一条原生 SID 完全相等即为该目录所有；显式（非 `INHERITED_ACE`）的所属 ACE 至少一条才授权释放。显式 Low 标签不再是证据，其它路径派生的 SID 与外来同形 SID 也不是证据；只从祖先继承来的 ACE 同样不算，授权树内部的子目录因此被拒。
4. 从 DACL 里移除：上述 owned 显式 ACE（允许与拒绝都算）；与 `grantWrite` 写入的完全相同的那条环境性删除拒绝（Deny、Everyone、掩码恰为 `FILE_DELETE_CHILD`、标志恰为 `CONTAINER_INHERIT_ACE`，且非继承）。其它 ACE（含继承项）一律保留，顺序不变；外来或陈旧的本包形状 ACE 也因此保留，并在复核的形状统计中计入 `residualAces`。移除后不再含任何 ACE → 拒绝且零改动（报告 `releasing would leave an empty DACL`）。
5. 标签设为显式、不可继承的 Medium。
6. DACL 与标签在同一次 `SetNamedSecurityInfoW` 中应用（DACL 原本受保护时附带 `PROTECTED_DACL_SECURITY_INFORMATION`，保护状态不变）；传播随即清掉子树里继承的能力 ACE、拒绝项与 Low 标签。
7. 复核：以 `READ_CONTROL` 句柄只读检查根自身并遍历子树（不跟随重解析点，长路径用句柄读），合并统计仍带 Low 标签（显式或继承）或本包形状 ACE（显式或继承）的条目数，记录打不开的对象。

释放的范围：本包写入的显式能力 ACE、那条环境性删除拒绝项，以及子树里**继承**来的 ACE 与 Low 标签。子对象上的**显式**标签一律保留，包括 §4 补写的显式 Medium：显式 Medium（`NO_WRITE_UP`）与缺省状态行为等价，且无法与用户或其它工具设置的同类标签区分。除对根目录的那一次写入外，释放不修改子树，第 7 步只读。

输出：每个目录一行 JSON（`path`、`capabilityAcesRemoved`、`denyAceRemoved`、`residualLow`、`residualAces`、`unopenable`、`unopenablePaths`（打不开对象的前 10 条）、`notes`、`error`）；被拒绝或失败的目录只带 `path` 与 `error`。相对路径按目录处理：输出一行 `path` 与 `error: "absolute path required: <dir>"`，退出码 1；空参数不产生目录行：stderr 给用法，退出码 1。退出码只反映第 1–6 步：全部成功 0；任一目录失败或被拒绝 1。复核数字不影响退出码：`residualLow`、`residualAces` 或 `unopenable` 非零时该行带 `notes` 说明，斜杠命令以 warning 级别提示（被释放的树里本来就可能有不属于本包的 Low 目录，如 `%TEMP%` 下的 `Low`），否则 info；被拒绝（不是授权根、会留下空 DACL）按 warning，执行失败按 error。Win32 失败携带 API 名、错误码、系统文本与路径。

接线：新增斜杠命令 `/sandbox-release <path>+`，只在 win32 注册（与诊断技能同一门控）。参数按空白切分，含空格的路径用双引号包裹；只接受绝对路径，以 `process.execPath` 调用入口，经 `ctx.ui.notify` 显示摘要：每个目录一行，整体级别取最严重的一档。输出注明：若该目录是当前工作区且模式为 `workspace-write`，下一条受限命令会重新授权。UI 能力表（README 的 `## UI 能力` / `## UI surface`）各加一行。`diagnose-windows-sandbox-acl` 技能的脚本继续保留标签，`SKILL.md` 加一句把标签问题指向本命令。

## 7. 令牌标志

`createRestrictedToken` 的标志改为 `DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED`，去掉 `LUA_TOKEN`。依据：上游在 2026-10-26 去掉该标志，带上它时内置 Administrator 账户无法启动任何进程；写限制来自 restricting SID 与 Low 标签，不依赖它。`abi.js` 的 `LUA_TOKEN` 常量随之删除，`win32-token.test.ts` 与 `win32-abi.test.ts` 的期望值同步。

## 8. 契约

- runner argv 不变：`[node, runner.js, --workspace, <dir>, --temp, <dir>, (--writable, <dir>)*, --mode, <read-only|workspace-write>, --, <argv…>]`。扩展在 windows-acl 上不再输出 `--writable`。
- runner 失败契约不变：`windows-acl-run: <detail>` + exit 127。
- 新增一条非致命 stderr 行（§4 第 5 步），前缀 `windows-acl-label: `。
- 释放入口契约见 §6。TS 侧以异步 `spawn` 调用并解析 stdout 的 JSON 行（复核遍历可达数秒以上，不得阻塞宿主事件循环）。

## 9. 文案、状态与文档

- 配置告警（win32、未配置 `runnerCommand`、显式 `toolStorage: true`）：`sandbox: toolStorage is ignored on Windows — granting shared tool storage would spread Low integrity labels to executables outside the sandbox. Commands that need to write tool storage fail confined and go through escalation.`
- `/permission` 状态行：
  - `tool storage: not granted on Windows`（配置了 `toolStorage: true` 或缺省时；判定条件同上）；`tool storage: off` 不变。
  - `extra writable: <dirs> (file tools only on Windows — confined commands are denied)`。
- 模型侧文案不变：`SANDBOX_NOTE` 与拒绝提示在 Windows 上本就只提工作区与会话 temp 目录，改后与事实一致。
- `README.md` / `README.zh.md`：
  - `### Windows`：机制段改为「只对工作区与会话 temp 目录授权并打标签」；`partial` 清单加「多硬链接的可启动镜像保持 Medium，对受限命令只读；多硬链接的非镜像文件仍可经外部别名写入」；常驻安全描述符段改为只涉及工作区，并指向释放命令。
  - 三档模式表 `workspace-write` 一行注明 Windows 差异。
  - `/permission` 一节加新的状态行与 `/sandbox-release`。
  - 配置表 `toolStorage` 一行与 `sandbox-writable.json` 段落注明 Windows 行为。
  - `### 内置工具存储` 加 Windows 段。
  - `## 安全说明` 加一条：标签经硬链接与 temp 扩散的机理、本次的收敛、残留（§11）与释放办法。
  - 新增小节「释放工作区的沙箱改动」：命令用法；已受影响机器的修复步骤——先用释放命令处理授权根；被移出授权树的条目（如浏览器组件缓存）按「带 `S-1-4-*` ACE 的 Low 条目」人工处理；系统自己的 Low 目录（`%TEMP%\Low`、`AppData\LocalLow`、`AppData\Local\Packages\*\AC`、`PlayReady`、`WindowsApps`、`DeviceSync` 等）没有能力 ACE，不要动。
  - UI 能力表加一行。

## 10. 测试策略

- `runners`：两张能力表的取值；windows-acl 即使收到 `extraRoots` 也不输出 `--writable`；其它 runner 的 argv 不变。
- `tools` / `fence`：注入 `selected = windows-acl` 时进程侧 `extraRoots` 为空、`toolStorageRoots` 不被调用（无目录创建），围栏侧保留手工目录；POSIX 下两侧都不变。
- `config`：win32 显式 `toolStorage: true` 告警一次；缺省、`toolStorage: false`、配置了 `runnerCommand`、非 win32 都不告警。
- `index`：win32 未配置 `runnerCommand` 时的两条新状态行（含 `inactive` 后缀）；`/sandbox-release` 只在 win32 注册，相对路径直接报错且不调用入口。
- `sandbox-release`：成功、拒绝、失败三种输出的级别，当前工作区的重新授权提示，带引号的含空格路径，入口不可用时的失败输出。
- `win32-ffi` / `win32-sid`：SID 解码、`\\?\` 路径拼写、本包形状 SID 判定（三种派生，与非能力 SID 的反例）。
- `win32-walk`：不跟随重解析点，逐层访问，访问失败与无法列出的目录被收集而不中断。
- `win32-label`（`makeApi` 假绑定表 + 临时树）：多硬链接 `.exe` 收到句柄版 `SetSecurityInfo` 且标签为不可继承 Medium，单链接文件与非镜像文件不处理；扩展名大小写无关；符号链接不跟随；显式 Medium 与更高级别的跳过，显式 Low 与仅继承的被改写；单个失败不抛且计入报告；stderr 行格式。
- `win32-acl`：`grantWrite` 的应用前/应用后钩子在 `SetNamedSecurityInfoW` 两侧、同一把锁内被调用，精确跳过路径只调用跳过后钩子。
- `win32-label`：未完成标记按失败路径写入、读取、清除，缺失或不可读写不抛出。
- `win32-runner`：应用路径跑应用前与修复两次遍历；失败留下标记并写非致命 stderr，下一次精确跳过重跑并在干净遍历后清除标记；无标记的精确跳过不遍历。
- `win32-runner`：工作区根的应用路径对多硬链接镜像调用句柄版 `SetSecurityInfo`，失败时写出一行 stderr。
- `win32-runner`：`--writable` 仍被授予（独立使用契约不变）。
- `win32-token`：标志位期望值去掉 `LUA_TOKEN`。
- 新增 `win32-release`：非授权根被拒且零改动；只有继承证据的子目录被拒；只移除本包形状的显式 ACE 与那条精确的拒绝项，其它 ACE（含继承项）按序保留；标签为 Medium；会留下空 DACL 时拒绝；DACL 受保护时带 `PROTECTED_DACL_SECURITY_INFORMATION`；复核统计与 `notes`；锁被持有；缺失、非目录、重解析点与 Win32 失败各带 `error`；入口分支逐行输出 JSON 与退出码。
- `tests/win32/e2e.test.ts`（Windows CI）：
  - 现有的「额外目录可写」（第 347 行）与「pnpm store 与具名锁目录可写」（第 435、454 行）三条用例改为断言被拒。
  - 新增：工作区内多硬链接 `.exe` 在首次授权后为显式 Medium（`icacls` 文本含 `Medium Mandatory Level:(NW)`）、同目录普通文件为 Low；受限进程对它写、删得 `EPERM` 方言，对普通文件可写；第二次运行 runner 后仍为 Medium。
  - 新增：对授权根执行 `release.js` 后，根标签为 Medium、`icacls` 输出不再含 `S-1-4-`、目录以 FullControl 打开成功；对非授权目录执行被拒且 `icacls` 输出不变。

## 11. 已知限制

- 会话期间任何人（包括沙箱外的不受限进程）在工作区里**新建的普通文件**仍继承 Low，编译型项目的构建产物属于此类；由释放命令恢复。沙箱外的不受限进程从 store 建的**新硬链接**不受影响。
- 受限命令对被豁免的镜像写、各替换得 `EPERM`，需提权。删除在 Windows 10（19045）上同样被拒；在较新的构建（26xxx）上可以成功——删除经父目录（Low）的 `DELETE_CHILD` 权利放行，强制完整性策略在该构建上不再拦这一步。
- 多硬链接的非镜像文件仍然变 Low 且可经外部别名写入；`partial` 强制的这一条不变。
- 释放要求没有会话正在使用该工作区；没有自动回收，崩溃残留靠人工或下次释放。
- Windows 上 `write` / `edit` 不再能写内置工具存储，受限命令不再能写手工额外目录与内置工具存储。

## 12. 真机验证结论

- 受限 `pnpm install --offline --frozen-lockfile --ignore-scripts` 在打开共享 store 的操作锁时被拒（`ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`，os error 5），退出码为 1；未创建 `node_modules`，未进入硬链接或复制阶段。
- 去掉 `LUA_TOKEN` 后本机（Windows 10 22H2（19045））e2e 全套通过：越界写与四条删除路径仍全部被拒。
- 多硬链接镜像豁免与释放的 e2e 用例在本机全部通过。

## 13. 备选与被否

1. **标签按会话回收**：能消除常驻标签，但需要跨进程的引用租约，并与并发会话、崩溃会话竞争；每次会话首尾各付一次全树传播。留作后续议题。
2. **目录级屏蔽**（给 `node_modules` 打不可继承的 Medium，切断整棵子树的继承）：机制已验证，但让 `node_modules` 在沙箱内整体只读，影响面大于按文件豁免。可作为日后的可配置项。
3. **受保护 SACL**：显式标签已足够，不需要。
4. **继续授予工具存储、只豁免镜像**：不够。Low 文件会在沙箱写入与创建时继承进入共享 store，与标签怎么打无关。
5. **不做豁免、与上游完全一致**：pnpm 项目每开一次 `workspace-write` 会话，共用 store 的镜像就对所有项目变 Low。
6. **不降 Low、换 AppContainer、原生 runner**：属于机制层或打包层的独立议题。

## 14. 对既有 spec 的修订

- `2026-10-03-windows-acl-sandbox-design.md`：D6 与 Ruling 4 的「不回收」加注「可用 `/sandbox-release` 手动撤销」；§4.2 层 ① 的标志去掉 `LUA_TOKEN`；§7 第 1 条与「standing 授权的残留」一段更正为「根标签改为不可继承 Medium 时子树继承的标签一次清掉，残留的只有显式标签与打不开的对象」，并指向本文的豁免与释放。
- `2026-10-14-extra-writable-dirs-design.md`：§2「Windows 一并支持」改为「Windows 上手工目录只给 write/edit 围栏」；§4 的 windows-acl 一行与 §8 第 3 条随之作废。
- `2026-11-27-tool-storage-design.md`：加注「Windows 上不产生任何根」。

## 15. 版本

minor：1.13.0 → 1.14.0。是否发版另行决定。

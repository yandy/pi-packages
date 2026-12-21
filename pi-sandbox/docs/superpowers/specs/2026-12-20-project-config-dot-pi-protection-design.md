# pi-sandbox：项目配置目录只读与项目级配置能力门控设计

日期：2026-12-20
状态：已实现（Linux bwrap 真机验证通过；2026-12-21 起 Windows 首选 windows-mxc 并支持项目层；landlock / windows-acl 按设计不支持项目层）
取代：`2026-10-14-global-only-config-decision.md` 中“项目级配置永久不读取”的结论；该文的历史风险分析仍有效。

## 1. 背景

`workspace-write` 目前授予整个工作区写权限，而 pi 会从会话 cwd 下的项目配置目录发现扩展、子代理、技能、提示词与主题。受限进程写入该目录后，`/reload` 或下一次子会话发现都可能让内容在沙箱外以完整权限运行。

因此 pi-sandbox 在 2026-10-14 移除了项目级 sandbox 配置，只保留全局 `settings.json`。这消除了“模型改写自己的 `mode` / `runnerCommand`”的直接入口，但也让不同项目无法声明自己的沙箱默认值。

现在重新开放项目层的前提是：在能够表达“可写工作区中的嵌套只读子树”的运行时上，把项目配置目录保护起来；不能表达该语义的运行时继续忽略整个项目命名空间。

## 2. 目标与非目标

### 目标

1. `workspace-write` 下保护**当前工作区根目录下的** `<CONFIG_DIR_NAME>`，默认名是 `.pi`，但必须使用宿主导出的 `CONFIG_DIR_NAME`，不得硬编码。
2. write/edit 围栏在所有平台拒绝写入该目录；shell 侧按后端能力保护。
3. 恢复项目级 `extensionSettings.pi-sandbox`，来源为 `<cwd>/<CONFIG_DIR_NAME>/settings.json`。
4. 项目层只在 pi 判定当前项目已信任时参与解析。
5. 实际选中的进程后端若不能保护该目录，则整个项目命名空间不生效，并如实告知。
6. 额外可写根不能绕过保护；经 symlink 进入保护目录的写入也不能绕过。

### 非目标

- 不保护 `.git`、`AGENTS.md` 或工作区任意层级的同名配置目录；本次只保护当前会话工作区根下的项目配置目录。
- 不在 windows-acl 上新增 deny ACE、断继承或释放逻辑。
- 不改变全局配置的字段、校验规则、fail-safe 行为与旧 JSON 文件忽略策略。
- 不实现 macOS 真机验证；Seatbelt 仍由 profile 单测覆盖。
- 不处理指向保护目录内文件的硬链接别名；路径级保护无法覆盖这种文件对象别名。

## 3. 核心决策

### D1：目录名与路径来源

- 从 `@earendil-works/pi-coding-agent` 导入 `CONFIG_DIR_NAME`。
- 保护根为 `join(canonicalWorkspace, CONFIG_DIR_NAME)`。
- `SettingsManager.create(cwd, agentDir, { projectTrusted })` 负责定位项目 `settings.json`，不自行拼接配置文件名。
- 如果 `CONFIG_DIR_NAME` 为空或包含 `/`、`\`，视为宿主配置畸形：不构造保护根，也不加载项目层；全局配置继续工作。这样不会把工作区自身或文件系统根变成只读。

### D2：围栏语义

- `danger-full-access` 直接放行；经审批提权到该模式后同样可写。
- `read-only` 仍走原有通用拒绝，不需要专用保护文案。
- `workspace-write` 下，先确认目标位于常规可写根，再检查是否位于保护根内。保护检查优先于 `extraWritableDirs` 与内置工具存储授予。
- 同时检查：
  - 未 canonical 化的词法目标是否位于词法保护根内，拦住“保护根是指向其他可写目录的 symlink”；
  - `canonicalizeTarget` 后的目标是否位于保护根的 realpath 内，拦住经父级 symlink 或存在祖先换绑进入真实目录的写法。
- 路径边界继续使用宿主 `PathSemantics`，不能把 `.pix`、`.pignore` 误判为受保护目录。
- 保护拒绝异常继承 `FenceDenialError`，确保 denial 账本、denial-first 提权和既有工具捕获链路不中断。
- 专用文案必须说明：该目录是 pi 的项目资源/配置目录；额外可写根不能抬动保护；首行仍复用 `sandboxDenialMarker`，并提供与现有提权协议一致的提示。不得再给出“workspace + temp 可写”或缓存目录重定向这类不适用于该拒绝的建议。

### D3：后端能力位

在进程后端对象上增加单一能力位，语义为“能否在 workspace-write 下可靠阻止对工作区项目配置目录的 shell 写入，并因此可以接受项目配置层”：

| 后端 | 能力 | 原因 |
|---|---|---|
| bwrap | 支持 | 可在所有 rw bind 之后追加只读挂载；缺失路径可用 tmpfs + remount-ro 阻止创建 |
| seatbelt | 支持 | 可在 allow 规则之后追加 deny；对不存在的路径也可拒绝创建 |
| custom runner | 支持 | 现有契约就是 bwrap-compatible argv，复用 bwrap profile 构造 |
| landlock | 不支持 | 路径规则是权限并集，没有 deny，无法从工作区授予中减去子树 |
| windows-mxc | 支持 | 请求级 probe 必须确认 deny paths；策略同时拒绝项目目录的词法路径与 realpath，并移除保护树内的写授权 |
| windows-acl | 不支持 | 本期未实现针对该目录的 deny ACE 与删除权限闭合 |
| unavailable | 不支持 | 没有可验证的进程侧强制面，不能让项目配置改变后续行为 |

该能力位只决定 shell 保护与项目配置是否可接受；write/edit 围栏始终独立生效。

### D4：bwrap profile

仅在 `mode === "workspace-write"` 且存在有效保护根时追加参数，顺序必须在工作区与所有 `extraRoots` 的 rw bind 之后：

- 保护路径已存在：`--ro-bind <root> <root>`。
- 保护路径不存在：`--tmpfs <root>`，随后 `--remount-ro <root>`，使受限进程无法在其中创建任何内容，也无法创建后改写。
- `lstat` 发现保护路径是 symlink：在 spawn 前抛 `SandboxUnavailableError`，fail-closed，不执行命令。
- `lstat` 与 mount 之间被换成 symlink 时，bwrap 自身会在执行命令前失败；该失败按 runner failure 处理，仍然 fail-closed。
- 保护挂载必须是最后一组挂载，防止覆盖工作区祖先或额外根的 rw bind 把保护盖掉。
- 缺失路径方案会让 bwrap 在宿主工作区创建一个空的挂载点目录；这是已知宿主副作用，README 必须说明。之后该路径按“已存在”形态处理。

### D5：Seatbelt profile

- 在现有 `(allow file-write* ...)` 之后追加保护 deny，保证后匹配规则覆盖前面的授予。
- 对词法保护根与 realpath 保护根分别生成 `(deny file-write* (subpath "..."))`；两者相同时去重。
- 词法规则负责阻止创建、替换 symlink 本体以及沿词法路径进入；realpath 规则负责阻止经 symlink 解析后的写入。
- 字符串继续使用现有 SBPL 转义。
- `read-only` 不需要追加；`danger-full-access` 不构造该 profile。

### D6：项目配置来源、合并与信任

- 全局层：`<agentDir>/settings.json` 的 `extensionSettings.pi-sandbox`。
- 项目层：`<cwd>/<CONFIG_DIR_NAME>/settings.json` 的同一命名空间。
- 使用 `SettingsManager.create(cwd, agentDir, { projectTrusted })`：
  - `projectTrusted === true` 时，`getSettings()` 返回宿主的 global/project deep merge；`extensionSettings` 对象递归合并，数组和标量由项目值替换。
  - `projectTrusted === false` 时，项目文件不加载，行为等同当前全局只读实现。
- 工具调用从 `ctx.isProjectTrusted()` 读取信任状态；方法缺失、读取抛错或返回非 `true` 一律视为不信任。
- `/permission` 使用其命令 ctx 的同一判断。
- 不信任时不读取、不校验、不告警项目命名空间；宿主仍负责自己的项目信任提示与诊断。
- 不变量：`ctx.cwd` 与 `ctx.isProjectTrusted()` 必须描述同一个宿主会话项目。若未来宿主允许单次工具调用携带与信任判定不同的 cwd，必须先取得该 cwd 的独立信任结论，不能把会话级 `true` 沿用到另一个项目；当前 pi 与 pi-subagents 的会话 cwd/信任关系满足该不变量。

### D7：先全局选型，再决定项目层是否可接受

项目配置本身可能修改 `runnerCommand` 或 `probeTimeoutMs`，因此不能用“读取项目配置后选出的 runner”反过来决定是否接受该项目配置，否则形成自举循环。

固定顺序：

1. 加载并校验全局配置；扩展 factory 顶部的 I2 fail-safe 仍只依赖全局层。
2. 取得本次会话 cwd 与项目信任状态。
3. 若项目可信，可先用 `SettingsManager.getProjectSettings()` 读取**原始项目层**，仅检测 pi-sandbox 命名空间是否存在，以及供“不支持时忽略”的告警使用；此时不得校验、采用或参与 runner 选型。
4. 只有项目命名空间显式存在且非空（或值不是普通对象）时，才使用**全局配置**做 runner 选型：
   - 全局配置了 custom runner：按 custom/bwrap 能力处理，不探测；
   - 否则调用既有 `selectRunner(global.probeTimeoutMs, hooks)`，选型结果仍按平台缓存。
5. 仅当实际进程后端的 `supportsProjectConfig === true` 时，才把项目层与全局层合并并执行字段校验。
6. 后端不支持时，完全忽略项目命名空间的字段值与校验；全局配置继续生效，并产生一次明确告警，说明哪个 runner 不支持、项目层被忽略。空对象不告警。
7. 项目层被接受后，其 `mode`、`runnerCommand`、`probeTimeoutMs` 等字段正常参与本次调用；runner 选型缓存语义不变。

没有项目 settings 文件、项目不受信任或 `CONFIG_DIR_NAME` 畸形时，不额外触发 runner 探测，避免 write/edit 因项目层判断承担首次探测成本。

### D8：缓存与告警

- 全局配置保留现有进程内单值缓存。
- 项目配置按“canonical cwd + 是否信任 + 是否允许项目层”缓存；不同子会话 cwd 不共享同一份配置。
- 项目信任在运行中可能变化，因此信任位必须进入缓存键。
- 同一 cwd/键下的“项目层被忽略”告警只产生一次；核心校验告警沿用现有配置告警缓冲与出口。
- 缓存也覆盖“项目命名空间不存在”的结论：会话中途新建该文件不保证被发现，重启 pi 是保证生效的方式。
- 与现有文档一致：重启 pi 是保证配置缓存重建的方式，不承诺 `/reload` 一定清空本模块缓存。

### D9：`/permission` 状态

状态行继续显示实际生效的 mode、runner、workspace、temp 与额外可写根，并增加或调整两类信息：

- 项目配置：`project config: enabled`、`ignored (untrusted)` 或 `ignored (<runner> cannot protect <CONFIG_DIR_NAME>)`。
- 项目目录保护：write/edit 始终拒绝；confined shell 按后端显示 protected 或 not protected。bwrap 缺失路径不再是“尚未保护”，而是 tmpfs 只读保护。

`danger-full-access` 下保护未激活的说明必须带 `inactive`，不能让用户误以为仍被强制。

## 4. 代码结构

新增 `src/protected.ts`，集中提供：

- 有效 `CONFIG_DIR_NAME` 校验与 `projectConfigDir(workspaceRoot)`；
- 词法/realpath 保护根；
- 目标是否位于保护根内的判定；
- 专用 `ProtectedPathDenialError` 与提示文案；
- `/permission` 所需的后端保护描述。

改动面：

- `src/backends/types.ts`：新增后端能力位；`RunnerPolicy` 携带保护根或等价的只读策略输入。
- `src/backends/bwrap.ts`、`seatbelt.ts`、`landlock.ts`、`windows-acl.ts`、`custom.ts`：声明能力并实现各自 profile 行为。
- `src/confine.ts`：仅在 workspace-write 下构造保护策略；bwrap symlink fail-closed 与路径 canonical 化。
- `src/fence.ts`：在常规可写根判定之后执行保护检查。
- `src/config.ts`：保留全局加载入口，增加按 cwd/信任/能力门控的 layered 加载与缓存。
- `src/tools.ts`：从 ctx 读取 cwd 与信任，按全局配置完成选型，再加载本次调用配置；`resolveCall` 复用同一份配置，避免一次调用读两层得出不同 mode。
- `index.ts`：factory 顶部仍做全局 fail-safe；`/permission` 按当前 cwd/信任/选型展示项目层与保护状态。
- `README.md`、`README.zh.md`：配置来源、合并规则、信任前提、后端矩阵、bwrap 宿主副作用、已知限制与迁移说明。

## 5. 失败与边界

- 项目 settings JSON 损坏由宿主统一报告；`SettingsManager` 给扩展的项目层为空，不重复解析或报错。
- 项目命名空间类型错误时按宿主 merge 结果处理；现有 `asRecord` / 校验与 fail-safe 规则不变。
- 项目核心配置校验失败时，沿用现有 `loadSandboxConfigParts`：核心字段回落默认，合法的 `extraWritableDirs` 保留。
- 项目配置中的额外可写根仍需绝对路径、已存在目录与 realpath；它们不能覆盖保护根。
- runner unavailable 时命令本来就 fail-closed；此时忽略项目层可避免项目把全局 workspace-write 改成 danger-full-access 后绕过“无 runner”的安全失败。
- 如果项目可信且配置把默认 mode 改为 danger-full-access，本次调用按该授权模式执行，不挂载保护；这是受信任项目的显式配置，不是沙箱逃逸。

## 6. 测试计划

### 单元测试

1. `CONFIG_DIR_NAME` 注入：保护根与项目 settings 路径随目录名变化；空串/分隔符 fail-closed；不得出现硬编码 `.pi` 断言。
2. fence：目录不存在也拒绝；普通兄弟路径与 `.pix`/`.pignore` 不受影响；额外根包含保护目录仍拒绝；词法 symlink 与祖先 symlink 均拒绝；`danger-full-access` 放行；`read-only` 走通用异常；保护异常是 `FenceDenialError`；文案不含错误的可写根提示。
3. bwrap：已存在路径的 `--ro-bind`、缺失路径的 `--tmpfs` + `--remount-ro`、顺序在所有 rw bind 之后、非 workspace-write 不追加；symlink 在 spawn 前 fail-closed。
4. seatbelt：deny 位于 allow 之后；词法与 realpath 两条规则；SBPL 转义与去重；非 workspace-write 不追加。
5. landlock/windows/unavailable：能力位为 false，profile 不声称保护。
6. config：全局与可信项目按宿主 deep merge；数组替换；不信任时项目值与告警都不出现；后端不支持时所有项目字段（含 `runnerCommand`、`extraWritableDirs`）均忽略；支持时逐字段生效；缓存按 cwd/信任/能力隔离且只告警一次；项目核心失败保留合法额外根。
7. tools：一次 prepare/resolve 使用同一配置；实际选中 landlock 时项目层被忽略，选中 bwrap 时接受；全局 custom runner 走 bwrap 能力；ctx 信任读取失败按不信任处理。
8. `/permission`：enabled / untrusted / unsupported / inactive 文案与实际 runner 一致。

### 真机与集成

- Linux + bwrap：已存在的 `<CONFIG_DIR_NAME>` 内写入、mkdir、删除被拒；普通工作区文件可写；缺失目录经 tmpfs 后无法创建；额外可写根不能覆盖保护；拒绝仍被现有 denial 分类识别并可走提权。
- write/edit 围栏：即使 shell 后端是 landlock/windows，也拒绝保护目录并记录 denial。
- Windows 只运行现有单元/测试矩阵，新增断言必须明确 windows-acl 不支持 shell 保护与项目层；不留下“应当已保护”的假绿。

## 7. 已知限制

1. landlock 回退与 windows-acl 的 shell 侧仍可写项目配置目录，只有 write/edit 围栏拦截；因此这两个运行时不支持项目级配置。
2. Seatbelt 的顺序优先、canonical 匹配与 subpath 语义来自现有 profile 所依赖的同一套规则理解，仓库没有 macOS CI，需在真机复核。
3. bwrap 对缺失保护路径的处理会在宿主工作区留下空目录挂载点。
4. 路径级保护不能阻止通过已存在硬链接别名改写同一文件对象。
5. 只保护项目配置目录；`.git/hooks`、`.git/config`、`AGENTS.md` 等需要单独的精确策略。

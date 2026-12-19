# @yandy0725/pi-shared

pi-packages monorepo 内部的私有共享工具包。

## 状态：私有，不可单独安装

本包是 **私有包**（`"private": true`，版本固定 `0.0.0`），不发布到任何 registry，也不能单独
安装——它没有 `pi-<name>-v*` 发布 tag、没有 `publishConfig`、没有 `pi` 清单字段，从 npm 安装它不是
受支持的路径。

唯一受支持的使用方式都在本 monorepo 内：

- 在完整 checkout 里开发与测试（先在仓库根执行 `pnpm install`）；
- 作为公开扩展的 **bundled dependency** 随其发布（该扩展的 tarball 会在
  `node_modules/@yandy0725/pi-shared` 下自带一份源码）。

本仓库其它扩展仍各自独立发布，不依赖本包是否发布。消费方必须成对声明：

```jsonc
{
  "devDependencies": {
    "@yandy0725/pi-shared": "workspace:*"
  },
  "bundleDependencies": ["@yandy0725/pi-shared"]
}
```

且不得放进普通 `dependencies`（pnpm 拒绝公开包依赖私有 workspace 包）。

每个消费方各带一份源码，因此没有跨扩展共享的运行时实例，也没有版本协商：对外契约是导出的
**类型与通道名**，实际行为以该消费方安装的那份源码为准。

## 模块

导出使用显式子路径，import 一个模块不会顺带加载其它模块。发布形态仍是 TypeScript 源码：
Pi 通过 jiti 直接加载，本包没有构建、bundler 或 `dist` 阶段。任何模块都不 import 宿主提供包，
除宿主适配器按平台做记忆化外，也不保存跨调用状态。

| 导出 | 内容 |
|------|------|
| `@yandy0725/pi-shared/model` | `ModelDescriptor`、`formatModelRef()`、`formatModelList()`、`findBestModelMatch()` |
| `@yandy0725/pi-shared/settings` | `EXTENSION_SETTINGS_ROOT`、`asRecord()`、`settingsSection()`、`SettingParser<T>`、`sanitizeFields()`、`asString()`、`asNonEmptyString()`、`asBoolean()`、`asFiniteNumber()`、`asInteger()`、`asStringArray()` |
| `@yandy0725/pi-shared/config` | `LayeredConfigSource<T>`、`loadLayeredConfig()` |
| `@yandy0725/pi-shared/notify-contract` | `NOTIFY_REQUEST`、`NotifyUrgency`、`NotifyRequest`、`parseNotifyRequest()` |
| `@yandy0725/pi-shared/subagent-contract` | `SUBAGENT_CHILD_SPAWNING`、`SUBAGENT_CHILD_SESSION_CREATED`、`SUBAGENT_CHILD_COMPLETED`、`SUBAGENT_CHILD_DISPOSED`、`SUBAGENT_RECORD_CUSTOM_TYPE`、事件与记录类型、`parseChildSessionCreatedEvent()`、`parseChildDisposedEvent()`、`parseSubagentRecordData()` |
| `@yandy0725/pi-shared/path-exec` | `PathCandidateOptions`、`enumeratePathCandidates()` |
| `@yandy0725/pi-shared/host` | `Host`、`PathSemantics`、`DirContext`、`DirConventions`、`CommandLaunch`、`ResolveCommandOptions`、`hostFor()`、`detectHost()`、`posixPaths`、`win32Paths`、`terminateTree()`、`quoteWindowsShellArg()`、`buildWindowsCommandLine()` |
| `@yandy0725/pi-shared/dialog` | `DialogCancelReason`、`DialogCallOptions`、`DialogOutcome<T>`、`DialogSettlement`、`createDialogSettlement()` |

### `model`

纯模型匹配函数：不 import 宿主运行时包，不保存跨调用状态。

- `formatModelRef(model)` → `` `${provider}/${id}` ``
- `formatModelList(models)` → 每个模型一行 `  provider/id`，按该完整引用排序、以 `\n` 连接；
  不修改输入数组
- `findBestModelMatch(query, models)` → 得分最高的模型；无候选达到 20 分或查询为空白时返回
  `undefined`。打分：精确 id / 完整引用 `100`；id 或完整引用包含查询
  `60 + query.length / id.length * 30`；显示名包含查询 `40 + query.length / name.length * 20`；
  查询各分段全部命中 `20`。同分保留输入顺序中的第一项。

provider / registry 相关策略留在调用方：可用模型过滤、图片输入过滤、精确 `provider/id` 回查、
错误文案都不在本模块内。

### `settings`

面向宿主管理的 `settings.json` 快照：命名空间提取与字段校验。快照由消费方从 pi 取得后传入；
本模块不读文件、不 import 宿主包、不合并层级，也不缓存或保存跨调用状态。

- `EXTENSION_SETTINGS_ROOT` → `"extensionSettings"`
- `settingsSection(settings, namespace)` → 命名空间的原始值；settings 或根不是对象、或命名空间
  缺失时返回 `undefined`。命名空间存在但形状畸形时原样返回，由消费方自行校验。
- `asRecord(value)` → 非 `null` 且非数组的对象原样返回，否则返回 `undefined`。
- `sanitizeFields(raw, parsers)` → `Partial<T>`，只包含 parsers 中声明且 parser 返回了值的字段。
  原始值不是普通对象时返回 `{}`；未知来源字段被忽略；parser 返回 `undefined` 的字段省略，而
  `""`、`0`、`false` 等合法 falsy 值会保留。
- 校验函数：`asString`（接受空字符串）、`asNonEmptyString`（拒绝空白字符串，返回值不 trim）、
  `asBoolean`、`asFiniteNumber(value, { min })`、`asInteger(value, { min, max })`（边界含端点）、
  `asStringArray`（每一项都必须是字符串）。

这些函数只校验、不强制转换：类型错误、非有限数字、超出范围的数字以及含非字符串项的数组都返回
`undefined`。默认值、命名空间选择、嵌套结构解析、错误文案、告警以及何时重新读取 settings，
均留在消费方。

### `config`

两层 JSON 配置的读取骨架：全局文件在 `<agentDir>/<filename>`，项目文件在
`<cwd>/<configDirName>/<filename>`。

- `loadLayeredConfig(source)` → 合并后的 `Partial<T>`
- `LayeredConfigSource<T>`：`agentDir`、`cwd`、`configDirName`（必填，无默认值）、`filename`、
  `sanitize(raw)`、可选 `merge(global, project)`、可选 `onInvalid({ layer, path, error })`

行为：

- 缺失的层贡献 `{}`，不调用 `onInvalid`；
- 存在但读不出、解析不了或 `sanitize` 抛错时，该层贡献 `{}`，并在提供 `onInvalid` 时上报；
- 默认合并是浅 spread，项目层覆盖全局层；需要嵌套 / 逐字段 / 逐字段回落语义时传 `merge`；
- 文件与解析失败从不抛出，调用之间不留状态。

边界：宿主目录（`getAgentDir()`、`CONFIG_DIR_NAME`）、字段校验、合并策略、告警出口与缓存都留在
调用方。本模块不读环境变量、不写文件、不 import 宿主包。

### `notify-contract`

显式桌面通知请求在 `pi.events` 总线上的线上契约。

- `NOTIFY_REQUEST` → `"notify:request"`
- `NotifyRequest` → `{ title: string; body?: string; urgency?: NotifyUrgency }`
- `NotifyUrgency` → `"low" | "normal" | "critical"`
- `parseNotifyRequest(data)` → 校验后的请求，或 `undefined`

parser 对「不是对象、或缺少非空白字符串 `title`」的载荷返回 `undefined`；`body` 存在时必须是字符串，
`urgency` 存在时必须是三个值之一，否则整条载荷被拒。标题会被 trim，未知字段被丢弃，渲染默认值
（urgency、body）留给消费方。

边界：渲染、实例装饰、后端投递与发射时机留在消费方。第三方扩展可以直接手写 emit；未知字段被忽略。

### `subagent-contract`

子会话生命周期事件与持久化的完成记录。

- `SUBAGENT_CHILD_SPAWNING`、`SUBAGENT_CHILD_SESSION_CREATED`、`SUBAGENT_CHILD_COMPLETED`、
  `SUBAGENT_CHILD_DISPOSED` → 四个总线 topic，配套 `ChildSpawningEvent`、
  `ChildSessionCreatedEvent`、`ChildCompletedEvent`、`ChildDisposedEvent`
- `SUBAGENT_RECORD_CUSTOM_TYPE` → `"subagents:record"`，配套 `SubagentRecordData` 与
  `SubagentLifetimeUsage`
- `parseChildSessionCreatedEvent(data)` / `parseChildDisposedEvent(data)` → 校验后的事件；载荷不是
  对象或 `sessionId` 不是非空白字符串时返回 `undefined`；`parentSessionId` 不是非空白字符串时按
  **缺失** 处理
- `parseSubagentRecordData(data, fallbackStartedAt)` → 校验后的记录，或 `undefined`

记录解析规则：

- `id` 与 `status` 必须是非空白字符串，并原样返回（含首尾空格也不 trim），因为调用方会把 id 拼进
  路径、当作键比较；
- `type` 缺省为 `"unknown"`，`description` 缺省为记录 id——仅当值缺失或不是字符串时；空字符串与
  纯空白字符串原样保留；
- `startedAt` 只要是数字就保留（含 `NaN`，与写入方的 `typeof === "number"` 规则一致），否则回落到
  `fallbackStartedAt`；`completedAt`、`toolUses`、`lifetimeCost` 同规则；
- `lifetimeUsage` 只在 `input`、`output`、`cacheWrite` 都是有限数字时才保留；
- 未知字段被丢弃。

边界：发布时机、fail-closed 路由、祖先链、`globalThis` broker、恢复与报告重建留在各自包内。
畸形输入得到 `undefined` 或文档化默认值，不会变成半有效的强制类型对象。

### `path-exec`

纯函数：枚举一次 `PATH` 查找会探测的路径。不访问文件系统、不缓存、不 import 宿主、不判断是否可用。

- `enumeratePathCandidates(command, options?)` → 按探测顺序排列的候选路径
- `PathCandidateOptions`：`env`、`platform`、`cwd`（默认都取当前进程）

规则：

- `PATH` 在 POSIX 按 `:` 分段，在 Windows 按 `;` 分段；Windows 环境变量名大小写无关（`Path` 即
  `PATH`），POSIX 按原样；
- Windows 用 `PATHEXT`（缺省 `.COM;.EXE;.BAT;.CMD`）扩展每个候选，每个目录先放命令本身；命令本身
  已带扩展名（`playwright.cmd`）时不再叠加 `PATHEXT`；
- 空条目或显式为空的 `PATH` 表示 `cwd` 本身，相对条目相对 `cwd` 解析；POSIX 缺少 `PATH` 时返回
  空候选列表，Windows 缺少 `PATH` 时仍按一个空条目处理，因此探测 `cwd`；
- 候选在 Windows 上按大小写无关去重，POSIX 上按原样去重；
- `command` 为空时返回 `[]`。

边界：候选是否可接受（`existsSync`、最小体积、`X_OK`、注入的谓词）以及是否回查平台包，都由调用方
决定。需要相对 `process.cwd()` 之外的根解析时，显式传 `cwd`。

### `host`

操作系统事实集中在同一个适配器上。通用层读取这里的字段，不按平台分支：`process.platform` 只在
`detectHost()` 读取，`process.arch` 只在适配器的构造处读取。

- `hostFor(platform)` → 该平台的 `Host`，每个平台一个缓存对象；除 `win32` 外的平台都用 POSIX 语义
- `detectHost()` → 当前进程的适配器
- `Host`：`platform`、`arch`、`paths`、`envValue(env, name)`、`dirs`、`uid`、`hasUids`、
  `userTempDir(name)`、`isExecutable(path)`、`spawnDetached`、`treeKill(pid, signal)`、
  `killTree(child, signal)`、`executableName(name)`、`commandSpellings(command, env)`、
  `searchesCwdWhenPathIsUnset`、`pathCandidates(command, { env, cwd })`、
  `resolveCommand(name, options?)`、`launch(file, args)`
- `posixPaths` / `win32Paths`：`PathSemantics`——所用的 `node:path` 实现、大小写规则、
  `key(path)`（比较键）与 `isSameOrUnder(child, root)`
- `terminateTree(child, signal, host?)` → 终止命令是否成功，不带回落
- `quoteWindowsShellArg(argument)` / `buildWindowsCommandLine(command, args)` → `shell: true` 启动所需的
  `cmd.exe` 引号处理
- 类型：`PathSemantics`、`DirContext`、`DirConventions`、`CommandLaunch`、`ResolveCommandOptions`

字段承载的事实：

- `paths`——分隔符、大小写折叠、盘根规则，以及该用哪个 `node:path` 实现，因此通用文件不自己 import
  `win32` / `posix`；
- `envValue`——读单个变量，Windows 上大小写无关（`pAtH` 即 `PATH`）；
- `dirs`——缓存、数据、状态与用户目录约定：XDG 变量（只接受绝对值）、macOS 的 `~/Library`、Windows 的
  `LOCALAPPDATA` / `APPDATA`，另有 `listDelimiter` 与 `runtimeRoot`。只在一侧平台存在的约定在另一侧返回
  `undefined`，调用方用 `??` 接另一侧的位置；
- `userTempDir`——POSIX 按 uid 隔开（`<tmpdir>/<name>-<uid>`），Windows 的 `%TEMP%` 本来就按用户隔离；
  `uid` 与 `hasUids` 表达同一区别；
- `isExecutable`——POSIX 检查文件类型与可执行位，Windows 只认普通文件；
- `spawnDetached` / `treeKill` / `killTree`——spawn 是否建立独立进程组、如何强杀整棵树
  （`process.kill(-pid)`、`taskkill /T /F`），以及没有 pid 或终止命令失败时回落到 `child.kill(signal)`；
- `commandSpellings` / `pathCandidates` / `resolveCommand`——`PATHEXT` 展开、空条目与相对条目、去重，以及把
  命令名解析成具体可执行文件；
- `launch`——启动形态：Windows 的 `.cmd` / `.bat` 垫片经 `ComSpec` 并带 `windowsVerbatimArguments`，其余原样启动。

不变量：`commandSpellings`、`killTree`、`pathCandidates`、`resolveCommand` 与 `launch` 通过 `this` 读取宿主
状态。必须作为宿主对象的方法调用，不得解构下来单独调用。

边界：候选是否可接受（`existsSync`、最小体积、`X_OK`、注入的谓词）以及是否回查平台包，仍由调用方决定——
`@yandy0725/pi-shared/path-exec` 就是这样的调用方，它只委派给 `pathCandidates`。哪种 shell 可以受限运行、
用哪个后端、会话 temp 目录布局，留在消费方。需要另一平台的分支时注入 `hostFor(platform)`，不要改写
`process.platform`。

### `dialog`

一次逻辑对话交互的本地结算：deadline、外部 abort 与迟到的宿主 Promise。

- `createDialogSettlement({ signal?, timeout?, unrefTimer? })` → `DialogSettlement`
- `DialogSettlement`：`reason`（`"timeout" | "abort" | undefined`）、`timeout`、
  `run(call)` → `{ status: "answered"; value } | { status: "cancelled"; reason }`

不变量：

- 一个 settlement 持有一个派生 `AbortController`；串行的多次 `run()` 共用它的 signal；
- 每次 run 自己武装并清理 deadline 与外部 abort listener，并把同一个 signal 与 `timeout` 传给宿主；
- 首个本地取消原因即最终原因：先记录原因再 abort，因此 abort 同步触发的宿主 reject 无法覆写它；
  本地取消结果在宿主收到关闭通知之后才可见；
- 宿主的 Promise 立即订阅，本地取消后的迟到 resolve/reject 被消费，既不会变成应答，也不会产生
  unhandled rejection；
- 没有本地取消时，宿主同步抛错与 Promise rejection 继续向外抛，由调用方映射；
- 宿主返回 `undefined` 仍是 `{ status: "answered", value: undefined }`——它是否表示用户取消，由调用方
  解释；
- 外部 signal 已 aborted 或此前已本地取消时，不再调用宿主。

边界：`timeout` 取值、多步顺序、模式 / UI 守卫、错误映射与 `details` 文案留在调用方。共享核心不承诺
同一 settlement 上并发弹窗的排序。

## 开发

在本目录执行，或在仓库根用 `--filter pi-shared`：

```bash
pnpm test        # vitest run
pnpm typecheck   # tsc --noEmit
pnpm lint        # biome lint .
pnpm format      # biome format --write .
```

`pnpm install` 必须在仓库根执行；本包不支持脱离 workspace 使用。打包与真实加载验收（每个消费方
tarball、每个导出目标、命令与工具探针）由仓库根的 `pnpm run check:packed-shared` 覆盖。

## License

MIT

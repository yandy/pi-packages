# 共享宿主适配器与各包平台逻辑的收敛：结构设计

日期：2026-12-08
状态：定稿
前置设计：`pi-sandbox/docs/superpowers/specs/2026-12-08-host-and-backend-adapters-design.md`

## 1. 目标与约束

目标：

1. 操作系统事实全仓库只有一个来源：`@yandy0725/pi-shared/host`。各包的通用层只读取宿主适配器的字段，不读取 `process.platform` / `process.arch`，不与平台名比较。
2. 平台相关的机制事实（通知后端、ast-grep 的平台包）各写成定义对象，通用层只查表与读字段。新增平台或机制时增加一个定义对象，通用层不改。
3. 测试用注入适配器表达平台假设；依赖真实系统行为的用例按目录隔离；用例上不再出现按平台跳过。
4. 架构守卫覆盖全部包。

约束：

- 可观察行为不变，第 8 节列出的差异除外。
- pi-sandbox 对外的名称与签名不变：`Host`、`hostFor`、`detectHost`、`posixPaths`、`win32Paths`、`PathSemantics`、`DirConventions`、`UnsupportedShellError`、`UnsupportedWindowsShellError`。其既有测试的期望值不变。
- pi-shared 保持源码发布形态与显式子路径 `exports`，新增 `./host`。源码不得 import 宿主提供包。
- 本机是 Linux：Windows 真机行为由 CI 的 windows-latest 腿验证，本机只跑注入适配器的用例。

## 2. 现状

| 包 | 位置 | 平台判断 |
|---|---|---|
| pi-shared | `src/path-exec.ts` | 6 处 `isWindows` 分支：path 实现、环境变量名大小写、`PATH` 缺失语义、`PATHEXT`、分隔符、去重键 |
| pi-coding-tools | `src/ast-grep/binary.ts` | 3 处 `process.platform`：平台包键、`ast-grep.exe`、`sg.exe` |
| pi-coding-tools | `src/lsp/client.ts` | 没有平台分支。直接 `spawn` 服务器命令，Windows 上 npm 安装的服务器是 `.cmd` 垫片，不带 shell 启动失败；`start()` 不监听 spawn 的 `error` 事件 |
| pi-notify | `src/config.ts`、`src/notifier.ts` | 平台 → 后端 → 命令的三元；argv 按后端名三元 |
| pi-subagents | `src/session/env.ts`、`src/session/session-dir.ts` | 直读 `process.platform`；temp 根用 `getuid` 区分用户 |
| pi-sandbox | `src/host.ts` | 已收敛。操作系统事实与沙箱特有的 shell 策略同在一个接口里 |
| 仓库脚本 | `scripts/lib/process-tree.ts` | `quoteWindowsShellArg`、`buildWindowsCommandLine`、`taskkill /T` 的实现与 pi-sandbox 的 `killTree` 平行 |

没有平台分支、本次不改的包：pi-ask-user、pi-todo、pi-web-tools、pi-vision-tools、pi-context-insight。pi-vision-tools 同时接受两种路径拼写，是对输入数据的分类；pi-context-insight 按会话数据里记录的工具名（`bash` / `powershell`）分派命令行解析，不读取运行宿主的平台。两者都是与运行平台无关的写法。

测试里的同类存量：`pi-coding-tools/tests/lsp/servers.test.ts` 与 `tests/ast-grep/binary.test.ts` 共 3 处 `skipIf(process.platform …)` 或按平台的三元；`pi-notify/tests/windows-toast.test.ts` 的 `itOnWindows`；`pi-shared/tests/path-exec.test.ts` 的 2 处按平台的三元；`pi-shared/tests/process-tree.test.ts` 的 `posixIt` / `windowsIt`。

## 3. 共享宿主适配器

定义在 `pi-shared/src/host.ts`，经 `@yandy0725/pi-shared/host` 导出。

```ts
export interface PathSemantics { /* 自 pi-sandbox 原样迁入 */ }
export const posixPaths: PathSemantics;
export const win32Paths: PathSemantics;
export interface DirContext { /* 自 pi-sandbox 原样迁入 */ }
export interface DirConventions { /* 自 pi-sandbox 原样迁入 */ }

/** spawn 之前确定的可执行文件、参数与附加选项 */
export interface CommandLaunch {
	readonly file: string;
	readonly args: readonly string[];
	readonly options: SpawnOptions;
}

export interface Host {
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	readonly paths: PathSemantics;
	readonly envValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
	readonly dirs: DirConventions;
	readonly uid: number | null;
	readonly hasUids: boolean;
	/** 包级临时目录的根 */
	userTempDir(name: string): string;
	isExecutable(path: string): boolean;
	readonly spawnDetached: boolean;
	/** 杀掉子进程及其全部子孙 */
	killTree(child: ChildProcess, signal: NodeJS.Signals): void;
	/** 对一棵进程树执行强杀，返回强杀命令是否成功；不回退 */
	readonly treeKill: (pid: number, signal: NodeJS.Signals) => boolean;
	/** 一个命令名在单个 PATH 目录内的拼写，按探测顺序 */
	commandSpellings(command: string, env: NodeJS.ProcessEnv): readonly string[];
	/** PATH 未设置时是否仍然探测 cwd */
	readonly searchesCwdWhenPathIsUnset: boolean;
	/** 命令名的全部 PATH 候选，按探测顺序 */
	pathCandidates(command: string, options: { env: NodeJS.ProcessEnv; cwd: string }): string[];
	/** 可执行文件名：调用方传不带扩展名的基本名 */
	executableName(name: string): string;
	/** 一个命令名在单个 PATH 目录内的拼写，按探测顺序 */
	commandSpellings(command: string, env: NodeJS.ProcessEnv): readonly string[];
	/** PATH 未设置时是否仍然探测 cwd */
	readonly searchesCwdWhenPathIsUnset: boolean;
	/** 解析命令名为可启动的文件；解析不到返回 undefined */
	resolveCommand(
		name: string,
		options?: { env?: NodeJS.ProcessEnv; cwd?: string; isExecutable?: (path: string) => boolean },
	): string | undefined;
	/** 启动参数：Windows 的脚本垫片经 cmd.exe，其余原样 */
	launch(file: string, args: readonly string[]): CommandLaunch;
}

export function hostFor(platform: NodeJS.Platform): Host;
export function detectHost(): Host;
/** 强杀一棵进程树的命令是否成功；`Host.killTree` 在它失败时回退到直接终止子进程 */
export function terminateTree(child: ChildProcess, signal: NodeJS.Signals, host?: Host): boolean;
export function quoteWindowsShellArg(argument: unknown): string;
export function buildWindowsCommandLine(command: string, args: readonly string[]): string;
```

规则：

- 实现有 POSIX 与 Windows 两个，非 win32 平台共用 POSIX 实现。`hostFor` 对同一平台返回同一对象；`detectHost()` 是 pi-shared 唯一读取 `process.platform` 与 `process.arch` 的位置。`hostFor(platform)` 构造的适配器的 `arch` 同样取 `process.arch`：适配器按平台区分，不按架构区分。
- `paths`、`envValue`、`dirs`、`uid`、`hasUids`、`isExecutable`、`spawnDetached`、`killTree`、`PathSemantics`、`DirConventions` 的实现与语义自 pi-sandbox 的 `src/host.ts` 逐字迁入。
- `userTempDir(name)` 取代 pi-sandbox 的 `tempBaseDir()`：POSIX 为 `join(tmpdir(), \`${name}-${uid}\`)`，Windows 为 `join(tmpdir(), name)`。`%TEMP%` 已按用户隔离，不再附加 uid。
- `executableName`：Windows 返回 `${name}.exe`，POSIX 返回 `name`。
- `commandSpellings`：POSIX 为 `[command]`；Windows 为 `[command, ...PATHEXT 的每个扩展名]`，`PATHEXT` 缺失或为空时取 `.COM;.EXE;.BAT;.CMD`，空扩展名与重复扩展名跳过，命令本身已带扩展名时只有 `[command]`。实现自 `path-exec.ts` 的 `windowsNames` 迁入。
- `searchesCwdWhenPathIsUnset`：Windows 为 true，POSIX 为 false。
- `killTree` 调用 `treeKill`：POSIX 杀进程组；Windows 执行 `taskkill /PID <pid> /T /F`，它同步终止整棵树。`treeKill` 返回强杀命令是否成功，没有 pid 时为 false；`killTree` 在它返回 false 时回退 `child.kill(signal)`。`killTree` 经 `this` 读取 `treeKill`，测试用覆盖该字段的宿主对象注入。
- `resolveCommand`：命令名含路径分隔符时只判定该文件；否则按 `enumeratePathCandidates` 的顺序取第一个可执行的候选。Windows 上带 `PATHEXT` 扩展名的候选优先于裸名候选：npm 的 bin 目录里的裸名文件是给 POSIX 用的 shell 脚本，Windows 无法执行。没有任何带扩展名的候选可执行时才返回裸名候选。`env`、`cwd` 与可执行性判定的缺省值是 `process.env`、`process.cwd()` 与适配器自己的 `isExecutable`。
- `launch`：POSIX 原样返回。Windows 上 `file` 的扩展名是 `.cmd` 或 `.bat`（大小写无关）时经 `ComSpec`（缺省 `cmd.exe`，经 `envValue` 读取）：`file` 为该解释器，`args` 为 `["/d", "/s", "/c", "<命令行>"]`，其中命令行是 `buildWindowsCommandLine(file, args)` 外加一层双引号，`options` 为 `{ windowsVerbatimArguments: true }`。其余文件原样返回。
- `quoteWindowsShellArg` 与 `buildWindowsCommandLine` 的实现自 `scripts/lib/process-tree.ts` 逐字迁入。

## 4. `path-exec` 读取适配器

`enumeratePathCandidates(command, options)` 的签名、结果与文档注释里的规则不变，`platform` 仍是 `PathCandidateOptions` 的字段。函数体改为委托：取 `hostFor(options.platform ?? detectHost().platform)`，调用它的 `pathCandidates`。候选枚举的逻辑迁入 `pathCandidates`，其中的 6 处分支改为读取适配器字段：

| 原分支 | 改为 |
|---|---|
| `isWindows ? win32 : posix` | `host.paths.impl` |
| `envValue(env, "PATH", isWindows)` | `host.envValue(env, "PATH")` |
| `pathValue === undefined && !isWindows` | `!host.searchesCwdWhenPathIsUnset` |
| `windowsNames(command, …)` | `host.commandSpellings(command, env)` |
| `split(isWindows ? ";" : ":")` | `split(host.dirs.listDelimiter)` |
| `isWindows ? candidate.toLowerCase() : candidate` | `host.paths.key(candidate)` |

去重键由 `host.paths.key` 给出。候选都由 `resolve` 与 `join` 生成，已是规范化形式，与原先的「Windows 转小写、POSIX 原样」结果相同。

## 5. 各包

### 5.1 pi-sandbox

- `src/host.ts` 保留，`Host` 变为共享 `Host` 加上沙箱特有的字段：`confinableShells`、`refusedShells`、`registerPowerShellTool`、`unsupportedShellError`、`tempBaseDir()`。`hostFor` 与 `detectHost` 基于共享适配器构造并缓存，对同一平台仍返回同一对象。
- `killTree` 在 pi-sandbox 的适配器里覆盖为只杀直接子进程：受限命令由 Job Object 负责子孙，与现状一致。
- `tempBaseDir()` 委托 `userTempDir("pi-sandbox")`。
- `PathSemantics`、`DirContext`、`DirConventions`、`posixPaths`、`win32Paths` 从共享适配器再导出，包内其它模块与测试的导入路径不变。
- `session-temp.ts` 继续只导入包内的 `./host.ts`：它由 `node:worker_threads` 以 Node 原生方式加载，对共享适配器的解析发生在包内 `host.ts`。
- `tests/unit/host.test.ts` 里路径语义、环境变量、uid 命名空间三组用例迁到 `pi-shared/tests/host.test.ts`；shells、进程控制、temp、可执行性的用例留在原处，期望值不变。`tests/posix/host.test.ts` 的可执行位用例同样迁到 pi-shared 的 `tests/posix/`。

### 5.2 pi-coding-tools

ast-grep（`src/ast-grep/binary.ts`）：

- 平台包表改为纯函数 `platformPackageFor(platform, arch)`，键与取值不变；`getPlatformPackageName()` 读取 `detectHost()` 的两个字段。
- `ast-grep.exe`、`sg.exe` 两处改为 `host.executableName`。
- `findAstGrepPathSync` 增加可选的 `{ host, env }` 依赖参数，缺省为 `detectHost()` 与 `process.env`，供测试注入。

LSP（`src/lsp/client.ts`）：

- `LspClient` 接收宿主适配器，缺省 `detectHost()`；`LspManagerOptions` 增加同名注入点并传给客户端工厂。
- `start()`：命令首项经 `resolveCommand` 解析，解析不到时沿用原命令名；`launch` 的结果交给 `spawn`，`cwd` 与 `stdio` 照旧。返回的 Promise 在子进程发出 `spawn` 事件时落定，在 `error` 事件上拒绝；此后的 `error` 事件由一个常驻监听器接收，`alive` 随之变为 false。
- `stop()` 的顺序不变：`shutdown` 请求、`exit` 通知、关闭 stdin，最后 `host.killTree`。不启用 `detached`：语言服务器在 stdin 关闭后自行退出，强杀只是兜底。
- `isCommandOnPath` 的 `CommandLookupDeps` 增加 `platform`，缺省的候选枚举带上它；安装判定的方式不变。

### 5.3 pi-notify

后端定义放在 `src/backends.ts`：

```ts
export interface NotifyBackendDef {
	readonly kind: NotifyBackend;
	readonly command: string;
	/** 以它为缺省后端的平台 */
	readonly platforms: readonly NodeJS.Platform[];
	argv(request: DesktopNotification, context: { windowsScriptPath: string }): string[];
}

export const NOTIFY_BACKENDS: readonly NotifyBackendDef[];
export function defaultBackendFor(platform: NodeJS.Platform): NotifyBackendDef;
export function customNotifyBackend(command: string): NotifyBackendDef;
```

- `NOTIFY_BACKENDS` 依次为 notify-send（`platforms: ["linux", "darwin"]`，argv 不变）与 windows-toast（`platforms: ["win32"]`，argv 不变，脚本路径取自 context）。
- `defaultBackendFor` 取 `platforms` 包含该平台的第一个后端；没有时取 `NOTIFY_BACKENDS` 的第一个。darwin 的缺省后端因此仍是 notify-send。
- `customNotifyBackend(command)` 的 argv 为 `[title, body]`，`kind` 为 `"custom"`。
- `loadConfig(env, platform)` 与 `createNotifier({ command, backend, windowsScriptPath, spawnFn, onError })` 的签名与返回值不变：前者的 `backend` 与 `command` 取自后端定义，后者的 argv 取自 `kind` 对应定义的 `argv`。`spawnFn` 收到的命令与参数逐字不变。
- `index.ts` 的 `deps.platform` 注入点保留，缺省值改为 `detectHost().platform`。

### 5.4 pi-subagents

- `detectEnv(exec, cwd, platform = detectHost().platform)`：平台名仍是写进子代理系统提示的数据，只是来源改为适配器，并带注入点。
- `deriveSubagentSessionDir(parentSessionFile, cwd, host = detectHost())`：temp 根改为 `host.userTempDir("pi-subagents")`。cwd 编码为目录名的规则不变。

### 5.5 仓库脚本

`scripts/lib/process-tree.ts` 的 `quoteWindowsShellArg` 与 `buildWindowsCommandLine` 改为从共享适配器再导出，导出名不变。它的 `killTree` 改为调用 `terminateTree` 并直接返回结果：Windows 上强杀失败时它不回退，这一语义不变。`IS_WINDOWS`、`spawnTracked` 的 shell 启动与其余编排不变。

## 6. 架构守卫

- 实现放在 `scripts/lib/architecture-guard.ts`，规则与 pi-sandbox 现有的 `tests/unit/architecture.test.ts` 相同，另加两条：不读取 `process.arch`；不与该包声明的机制名比较。
- 每个包有 `tests/architecture.test.ts`，声明自己的适配器路径与机制名，断言通用层没有违规文件。pi-sandbox 现有的守卫用例改为调用共享实现，其后端注册表顺序的断言留在包内。

| 包 | 适配器路径（允许出现平台判断） | 机制名 |
|---|---|---|
| pi-shared | `src/host.ts` | — |
| pi-sandbox | `src/host.ts`、`src/backends/`、`src/win32/` | bwrap、landlock、seatbelt、windows-acl |
| pi-notify | `src/backends.ts` | notify-send、windows-toast、custom |
| pi-coding-tools、pi-subagents、pi-ask-user、pi-todo、pi-vision-tools、pi-web-tools、pi-context-insight | 无 | — |

平台包表的键（`"win32-x64"`）与后端定义的 `platforms` 字段是数据，守卫只拦截比较与 `process.platform` / `process.arch` 的读取。

## 7. 测试

目录约定推广到所有包：

| 目录 | 放什么 | 平台过滤 |
|---|---|---|
| `tests/`、`tests/unit/` | 跨平台：注入适配器或依赖的用例 | 两个平台都跑 |
| `tests/win32/` | 只有 Windows 才成立的真实系统行为 | 非 Windows 上整目录排除 |
| `tests/posix/` | 只有 POSIX 才成立的真实系统行为 | Windows 上整目录排除 |
| `tests/fixtures/` | 夹具 | — |

需要平台专属目录的包，在 `vitest.config.ts` 里写与 pi-sandbox 相同的 `platformExclude`。

pi-shared：

- `tests/host.test.ts`：迁入的路径语义、环境变量、uid 用例；`userTempDir`、`executableName`、`commandSpellings`、`searchesCwdWhenPathIsUnset` 的取值；`resolveCommand` 注入 `env`、`cwd` 与可执行性谓词，验证候选顺序与「Windows 上带扩展名的候选优先于 npm 的裸名脚本」。win32 适配器生成的是 Windows 路径，POSIX 宿主访问不到，所以这些用例的谓词是假谓词，按路径后缀作答；`launch` 断言三种输入（`.exe`、`.cmd`、POSIX）的 `file`、`args`、`options`；`killTree` 与 `terminateTree` 用假 `ChildProcess` 与注入的强杀执行器断言两个实现各自的分支、返回值与回退。
- `tests/posix/host.test.ts`：执行位决定可执行性。
- `tests/win32/host.test.ts`：`taskkill /T` 终止真实子孙进程；`resolveCommand` 在真实的 npm 式 bin 目录（裸名脚本与 `.cmd` 并存）里选中 `.cmd`。
- 契约套件对 linux、darwin、win32 三个适配器跑同一组不变量：`platform` 回显；`paths.impl.sep` 与 `dirs.listDelimiter` 配对；`launch` 对非垫片输入原样返回；`resolveCommand` 对含分隔符的命令只判定该文件。
- `tests/path-exec.test.ts` 的 2 处按平台的三元改为与 `detectHost().paths.impl` 同源。
- `tests/process-tree.test.ts` 拆成三处：引号与 `runTracked` 的基础用例留在原文件，进程组用例进 `tests/posix/process-tree.test.ts`，`taskkill` 用例进 `tests/win32/process-tree.test.ts`。

pi-coding-tools：

- `tests/lsp/servers.test.ts` 的夹具文件名改为由 `detectHost().executableName("clangd")` 派生；「POSIX PATH 缺失」用例注入 `platform: "linux"`，去掉 `skipIf`，在两个平台上都执行。
- `tests/ast-grep/binary.test.ts` 同样处理这两处。
- `tests/lsp/client.test.ts` 增加用 `hostFor("win32")` 启动夹具的用例，断言交给 `spawn` 的命令经 `cmd.exe`；`start()` 在 spawn 失败时拒绝。
- `tests/win32/lsp-shim.test.ts`：夹具是一个调用 node 运行现有 `fake-lsp-server.mjs` 的 `.cmd` 文件；用它完成 `initialize` 与 `documentSymbols`，`stop()` 之后垫片进程与服务器进程都已退出。

pi-notify：`tests/windows-toast.test.ts` 移到 `tests/win32/`，去掉 `itOnWindows`。其余测试的期望值不变。

pi-subagents：`tests/session/env.test.ts` 注入平台名断言写进环境信息的值；`tests/session/session-dir.test.ts` 注入 win32 适配器断言 temp 根。

pi-sandbox：`tests/unit/host.test.ts`、`tests/unit/architecture.test.ts` 按第 5.1 节与第 6 节调整，其余测试不动。

三层证据（`docs/guides/testing.md`「共享模块测试」）：共享核心单测在 pi-shared；消费方只保留策略层集成测试；真实 tarball 探针沿用现有登记，`./host` 的必需文件由 `exports` 派生。

## 8. 行为差异

1. LSP 在 Windows 上：脚本垫片经 `cmd.exe` 启动，原先启动失败。spawn 失败由 `start()` 以拒绝报告，不再是没有监听者的 `error` 事件。
2. LSP 在全部平台上：子进程的可执行文件由命令名变为 `resolveCommand` 解析出的路径，解析不到时仍是命令名。`stop()` 的强杀在 Windows 上终止整棵进程树，原先只终止直接子进程。
3. pi-subagents 在 Windows 上：父会话未持久化时（API / headless 模式），子代理会话的 temp 根由 `<tmpdir>/pi-subagents-0` 变为 `<tmpdir>/pi-subagents`。`recover-subagents` 从同一函数取目录，新旧目录之间不迁移。
4. POSIX 上 `userTempDir` 的 uid 回退值统一为 `0`。`process.getuid` 在 POSIX 上恒有定义，回退值不可达。

其余包的 argv、spawn 选项、配置取值、提示词文本、路径取值不变。

## 9. 对既有文档的修订

- `docs/guides/pi-package-spec.md`：`exports` 示例与「共享模块调用规范」表增加 `./host`；新增「平台相关代码的落点」一节，写明两条规则：操作系统事实进共享宿主适配器，`process.platform` 只在 `detectHost()` 读取；平台相关的机制事实在本包写成定义对象，通用层只查表。
- `docs/guides/testing.md`：「平台门控」由 pi-sandbox 推广到所有包，更新目录表；「共享模块测试」表增加 host。
- `pi-shared/README.md`、`README.zh.md`：增加 `host` 一节。
- `pi-sandbox/README.md`、`README.zh.md`：宿主适配器一段改为说明操作系统事实来自共享适配器。
- `pi-coding-tools/README.md`、`README.zh.md`：说明 Windows 上的语言服务器垫片经 `cmd.exe` 启动。

## 10. 备选与被否

1. **各包自建适配器，pi-shared 与 pi-sandbox 不动**。路径语义、环境变量名大小写、`.exe`、temp 根这些事实会在四五个包里各有一份，新增平台要逐包修改。
2. **只收敛 `path-exec`**。pi-notify、pi-coding-tools、pi-subagents 里的平台比较原样保留。
3. **共享适配器放进新的私有包**。pi-shared 已是私有共享包，相关包都已把它打进 tarball，新包只增加分发与清单登记。
4. **pi-sandbox 不改为复用共享适配器**。路径语义、目录约定、环境变量名大小写会有两份实现。
5. **Windows 的 `killTree` 保持只杀直接子进程**。它只在 Job Object 下满足「杀掉全部子孙」，对普通 spawn 不成立；pi-sandbox 以覆盖的方式保留自己的实现。
6. **LSP 的 Windows 启动问题留待单独处理**。适配器的目的就是承载这类差异，启动方式与 `resolveCommand` 属于同一组宿主事实。

## 11. 版本

不单独发版，随各包的下一个版本交付。

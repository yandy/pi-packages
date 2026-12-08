# pi-sandbox：宿主适配器与后端定义的结构设计

日期：2026-12-08
状态：定稿
前置设计：`2026-09-29-process-sandbox-design.md`、`2026-10-03-windows-acl-sandbox-design.md`、`2026-11-27-tool-storage-design.md`、`2026-12-02-session-temp-design.md`、`2026-12-03-windows-label-scope-design.md`

## 1. 目标与约束

目标：

1. 通用层（`index.ts`、`tools.ts`、`confine.ts`、`shell-ops.ts`、`fence.ts`、`session-temp.ts`、`config.ts`、`tool-storage/`）不再出现平台比较（`=== "win32"`、对 `process.platform` 的分支）与后端比较（`runner === "<kind>"`）。操作系统事实集中在宿主适配器，沙箱机制事实集中在后端定义。
2. `process.platform` 只作为入口的默认值被读取，不参与任何分支。
3. 测试用同一套适配器表达平台假设：注入适配器即可覆盖另一平台的分支与词法语义；依赖真实系统行为的用例按目录隔离。

约束：

- 可观察行为不变，第 10 节列出的差异除外。可观察行为指：runner argv（逐字）、spawn 选项、子进程 env、工具定义（label、description、schema、`exposure`）、`/permission` 输出、错误类型与文案及其抛出时机、副作用顺序、未知平台与 runner 不可用时的 fail-closed 结果。
- `src/win32/*.js` 保持纯 ESM JavaScript：runner 与释放入口在独立 node 进程里从 `node_modules` 执行。
- 新增一个后端或一个宿主只增加一个定义对象，通用层不改。

## 2. 现状

- 按后端键控的六张表分居两个模块：`runners.ts` 的 `PROCESS_EXTRA_ROOTS`、`FENCE_EXTRA_ROOTS`、`PLATFORM_CHAINS`、`STATIC_ENFORCEMENT`，`confine.ts` 的 `DENIAL_SIGNATURES`、`RUNNER_FAILURE_RULES`。按后端的命令式分支有四处：`chainVerdict`、`probeRunner`、`runnerInvocation`、`confine`。windows-acl 的可用性探测写在通用的 `runners.ts`。
- `win32/` 之外有 15 处 `process.platform` 直读（9 个文件）。其中进程控制（进程组与 Job、`detached`）、路径大小写与分隔符、temp 目录约定是操作系统事实；可受限的 shell 集合、是否带 release 命令与诊断技能、`/permission` 的三处 Windows 文案、toolStorage 被忽略的告警，是 windows-acl 后端的事实。
- 同一次调用的后端归属有两个输入：进程侧的额外可写根按实际选中的 runner 查表（`tools.ts` 的 `shellOptions`），围栏侧按 `isWindowsAclPlatformChain` 查表（`fencePolicyOf`）。
- 「转小写后比较」这条规则在五个文件里各有一份（`tool-storage/paths.ts`、`materialize.ts`、`detect.ts`、`fence.ts`、`sandbox-release.ts`），「同根或在其下」有三份（`materialize.ts`、`config.ts`、`fence.ts`）。`fence.ts` 的大小写可以注入，分隔符却取自宿主的 `path.sep`，所以 Windows 的词法用例只能在 Windows 上执行。
- `tool-storage/catalog.ts` 有 21 处平台三元：XDG 覆盖与缺省目录的嵌套分支在七个 profile 里各写一遍，darwin 与 linux 的缺省目录分叉在五处重复。
- 测试：`tests/unit/index-smoke.test.ts` 与 `tests/unit/config.test.ts` 共 17 处用 `withPlatform()` 改写 `process.platform`，因为 `index.ts` 与 `loadSandboxConfig` 没有注入点。`tests/unit/integration.test.ts` 带 `describe.skipIf(… || process.platform === "win32")` 并写死 `/etc/…`。`tests/unit/win32/ffi.test.ts` 有一条用例在内部按平台分叉。`symlinkSync(…, process.platform === "win32" ? "junction" : "dir")` 这类夹具三元散落在四个文件。

## 3. 宿主适配器

宿主适配器承载操作系统事实，定义在 `src/host.ts`：

```ts
export interface PathSemantics {
	readonly impl: typeof posix | typeof win32;
	readonly caseSensitive: boolean;
	/** 比较键：规范化、去尾部分隔符（盘根与 UNC 共享根保留一个字符的语义）、大小写不敏感的平台转小写 */
	key(path: string): string;
	/** child 与 root 相同，或位于 root 之下（分隔符边界） */
	isSameOrUnder(child: string, root: string): boolean;
}

export interface Host {
	readonly platform: NodeJS.Platform;
	readonly paths: PathSemantics;
	/** 缓存、数据与用户目录的平台约定（第 8 节） */
	readonly dirs: DirConventions;
	/** 读一个环境变量；变量名大小写不敏感的平台先精确匹配再按小写回退 */
	readonly envValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
	/** 受限模式下可以执行的 shell 工具名 */
	readonly confinableShells: readonly Shell[];
	/** 受限模式下必须拒绝执行的 shell 工具名 */
	readonly refusedShells: readonly Shell[];
	/** 是否注册 pwsh 工具覆盖 */
	readonly registerPowerShellTool: boolean;
	/** shell 在 refusedShells 之内时抛给模型的错误 */
	unsupportedShellError(shell: string): Error;
	/** spawn 是否建立独立进程组 */
	readonly spawnDetached: boolean;
	/** 杀掉子进程及其全部子孙 */
	killTree(child: ChildProcess, signal: NodeJS.Signals): void;
	/** 会话 temp 根的基目录 */
	tempBaseDir(): string;
}

export type Shell = "bash" | "powershell";
export function hostFor(platform: NodeJS.Platform): Host;
export function detectHost(): Host;
```

规则：

- 实现有两个：POSIX 与 Windows。linux、darwin 及其余非 win32 平台共用 POSIX 实现，与现状一致；未知平台由后端链为空兜底为 unavailable。
- `hostFor` 对同一平台返回同一对象。`detectHost()` 是全包唯一无条件读取 `process.platform` 的位置，结果缓存在模块级：同一模块实例内共享，`/reload` 重新 import 后重新求值。
- 各字段的来源：`killTree` 与 `spawnDetached` 来自 `shell-ops.ts`；`tempBaseDir` 来自 `session-temp.ts` 的 `sessionTempBaseDir`；`confinableShells` 与 `unsupportedShellError` 来自 `confine.ts` 的 `assertShellAllowed`、`tools.ts` 的 pwsh 装配与 bash 隐藏、`index.ts` 的 shell 状态行；`paths` 见第 7 节。
- 通用层只读取 `Host` 的字段，不比较 `host.platform`。bash 注册为 `exposure: "hidden"`、受限模式下拒绝 bash、`/permission` 输出 shell 行（列出 `confinableShells`），判据都是 `refusedShells` 是否包含 bash；是否装配 pwsh 覆盖的判据是 `registerPowerShellTool`。Windows 的三个取值分别为 `["powershell"]`、`["bash"]`、true，POSIX 为 `["bash", "powershell"]`、`[]`、false。
- `Host` 是平台事实的唯一来源。`BackendHooks.platform` 只是后端链的测试覆盖：缺省取宿主的平台，测试显式传入时只影响平台链。

## 4. 后端定义

后端定义承载沙箱机制的事实，定义在 `src/backends/`：

```ts
export interface SandboxBackend {
	readonly enforcement: SandboxEnforcement;
	readonly processExtraRoots: ExtraRootCapability;
	readonly fenceExtraRoots: ExtraRootCapability;
	readonly denialSignatures: readonly string[];
	readonly failureRules: readonly RunnerFailureRule[];
	/** 是否为该后端发现 GPU 设备 */
	readonly discoversGpuDevices: boolean;
	/** 可解析性解析，不 spawn 进程；选型期与 confine 各调用一次 */
	prepare(hooks: BackendHooks): BackendPreparation;
}

export type BackendPreparation =
	| { readonly ok: true; readonly argvPrefix: (policy: RunnerPolicy) => string[] }
	| { readonly ok: false; readonly detail: string };

export interface PlatformBackend extends SandboxBackend {
	readonly kind: RunnerKind;
	readonly platforms: readonly NodeJS.Platform[];
	/** 功能探测；缺省视为可用 */
	probe?(hooks: BackendHooks, timeoutMs: number): "usable" | "unusable";
	/** 交给 pi 的技能目录 */
	readonly skillPaths?: readonly string[];
	/** 向宿主注册的平台专属命令 */
	contribute?(pi: ExtensionAPI): void;
	/** /permission 的 extra writable 行后缀，仅 workspace-write */
	readonly extraWritableStatusSuffix?: string;
	/** /permission 的 tool storage 行，替代默认的探测行 */
	readonly toolStorageStatusLine?: string;
	/** 配置显式打开 toolStorage 却不会被授予时的告警 */
	readonly toolStorageIgnoredWarning?: string;
}

export const BACKENDS: readonly PlatformBackend[];
export function chainFor(platform: NodeJS.Platform): readonly PlatformBackend[];
export function selectRunner(probeTimeoutMs: number, hooks?: BackendHooks): SelectedRunner;
export function backendFor(kind: RunnerKind): PlatformBackend;
export function customRunnerBackend(config: {
	runnerCommand: readonly string[];
	runnerFailureSignatures: readonly string[];
}): SandboxBackend;
```

规则：

- `BACKENDS` 固定顺序为 bwrap、landlock、seatbelt、windows-acl，`chainFor` 按 `platforms` 过滤并保持该顺序。文件按后端拆分：`types.ts`、`bwrap.ts`、`landlock.ts`、`seatbelt.ts`、`windows-acl.ts`、`custom.ts`、`index.ts`。
- 六张表的每一行迁入对应后端的字段，取值不变。各后端的 profile 构造函数（`bwrapProfileArgs` 等）随文件迁移并继续导出，测试继续对 argv 做字面量断言。
- `prepare` 只有 windows-acl 可能失败（node、`runner.js`、koffi 任一缺失），`detail` 原样进入 `SandboxUnavailableError`；其余后端恒成功。注入即权威的语义不变：`windowsAclRung` 钩子存在时其返回值就是结论，`confine` 每次调用只解析一次。
- `probe` 由需要功能探测的 bwrap 与 landlock 实现。选型规则：沿平台链取首个 `prepare` 成功且 `probe` 通过（或没有 `probe`）的后端；全部不通过或链为空即 unavailable。
- `selectRunner` 的名称与签名不变。探测结果按平台缓存：同一平台在同一模块实例内只探测一次，`/reload` 后重新探测。
- `confine()` 只做编排：选型、`prepare`、按 `discoversGpuDevices` 发现 GPU、拼接 `[...argvPrefix(policy), "--", ...argv]`，并读取 `enforcement`、`denialSignatures`、`failureRules`。
- 自定义 runner（配置了 `runnerCommand`）是一个由配置构造的 `SandboxBackend`：argv 为 `[...runnerCommand, ...bwrapProfileArgs(policy)]`，拒绝方言为 bwrap 与 landlock 两种，失败签名为配置值，两侧额外根能力同 bwrap。
- `BackendHooks` 沿用 `RunnerHooks` 的字段。它是测试缝，不表达平台分支。
- `windows-acl.ts` 同时承载 `/sandbox-release` 命令（现 `sandbox-release.ts`）与诊断技能路径（现 `win32/skill-paths.ts`），经 `contribute` 与 `skillPaths` 交给 `index.ts` 注册。`sandbox-release.ts` 不 import JS 入口、与 `release.js` 逐字一致的两条拒绝文案各保留一份的约束不变。

## 5. 一次调用的后端归属

```ts
/** 围栏侧后端；不探测 runner，配置加载也可调用 */
export function fenceBackendFor(
	platform: NodeJS.Platform,
	runnerCommand: readonly string[] | null,
): SandboxBackend;
/** 进程侧后端；selected 为 unavailable 时取平台链首位 */
export function processBackendFor(
	platform: NodeJS.Platform,
	selected: SelectedRunner,
): SandboxBackend;
/** 一次调用的两侧后端 */
export function resolveGovernance(
	platform: NodeJS.Platform,
	runnerCommand: readonly string[] | null,
	selected: SelectedRunner,
): BackendGovernance;
```

- 配置了自定义 runner：进程侧为 `customRunnerBackend(config)`，围栏侧为 bwrap。
- 其余：围栏侧为平台链首位，链为空时取 bwrap；进程侧为实际选中的后端，没有可用后端时取平台链首位。
- `tools.ts` 的 `shellOptions` 与 `fencePolicyOf` 经由 `resolveGovernance`，`index.ts` 的 `/permission` 文案经由 `fenceBackendFor`，不再各自推导。`config.ts` 只用 `fenceBackendFor`：加载配置不探测 runner，与现状一致。`policy.ts` 的 `isWindowsAclPlatformChain` 删除。
- `/permission` 的 extra writable 后缀、tool storage 行、toolStorage 被忽略的告警，文案取自围栏侧后端的字段，逐字不变。

## 6. 模块布局

```
src/
  host.ts                  操作系统事实：路径语义、环境变量、shell 集合、进程控制、temp 约定
  backends/
    types.ts               RunnerKind、SelectedRunner、RunnerPolicy、ExtraRootCapability、BackendHooks、两个后端接口
    bwrap.ts  landlock.ts  seatbelt.ts  windows-acl.ts  custom.ts
    index.ts               BACKENDS、chainFor、selectRunner、backendFor、resolveGovernance
  confine.ts               通用编排与失败/拒绝分类
  runners.ts               删除
  win32/                   Windows 后端的独立进程实现（JavaScript），不变
```

`SandboxToolDeps`、`ShellOpsOptions` 的 `platform?: string` 换成 `host?: Host`。`index.ts` 导出具名的 `createSandboxExtension(pi, deps)`，`deps.host` 缺省为 `detectHost()`；默认导出以空依赖调用它。`loadSandboxConfig(deps)` 只接受 `platform`（它只需要平台链），缺省为 `detectHost().platform`。

## 7. 路径语义的收敛

- `PathSemantics` 的两个实例 `posixPaths`、`win32Paths` 是全包唯一的比较键与包含判定实现。`key` 为 `impl.normalize` 后去尾部分隔符，大小写不敏感的平台再转小写。
- `fence.ts`：`isWithinRoots(target, roots, paths = detectHost().paths)` 的第三参由布尔值换成 `PathSemantics`，词法包含改用 `paths.isSameOrUnder`，盘符相对路径的拒绝改由 `paths.caseSensitive` 门控；文件系统身份回退不变。`FencePolicy.caseSensitive` 换成 `FencePolicy.paths`，`assertWriteAllowed` 缺省取宿主的语义。解析符号链接的 `canonicalizeTarget` 继续使用宿主的 `node:path`，因为它操作真实文件系统。
- `tool-storage/paths.ts` 的 `pathApi`、`comparablePath`、`dedupePaths`、`envValue` 委托给 `hostFor(platform)`；`detect.ts` 与 `materialize.ts` 的内联比较键与私有包含判定删除。
- `config.ts` 的 `isSameOrUnder`、`sandbox-release.ts` 的 `comparablePath` 删除，改用 `detectHost().paths` 与 `win32Paths`。
- 包含判定对「裸盘符」与其盘根返回相同：围栏入口先拒绝盘符相对路径，该结果不可达。

## 8. 工具存储的目录约定

缓存与用户目录的位置是操作系统约定，属于宿主适配器（`Host.dirs`）。XDG 覆盖与缺省目录的优先级只写一次：

```ts
export interface DirContext {
	env: NodeJS.ProcessEnv;
	home: string;
}

export interface DirConventions {
	/** XDG_CACHE_HOME；未设置时 darwin 为 ~/Library/Caches，其余 POSIX 为 ~/.cache。win32 恒用 LOCALAPPDATA */
	libraryCache(context: DirContext, ...tail: string[]): string;
	/** XDG_CACHE_HOME；未设置时恒为 ~/.cache */
	dotCache(context: DirContext, ...tail: string[]): string;
	/** XDG_DATA_HOME；未设置时为用户数据目录 */
	data(context: DirContext, ...tail: string[]): string;
	/** XDG_STATE_HOME；未设置时为 ~/.local/state */
	state(context: DirContext, ...tail: string[]): string;
	/** 用户数据目录：darwin 为 ~/Library，linux 为 ~/.local/share，win32 为 LOCALAPPDATA；忽略 XDG */
	userLibrary(context: DirContext, ...tail: string[]): string;
	/** LOCALAPPDATA；未设置时为 ~/AppData/Local */
	localAppData(context: DirContext, ...tail: string[]): string;
	/** APPDATA；未设置时为 ~/AppData/Roaming */
	roamingAppData(context: DirContext, ...tail: string[]): string;
	/** PATH、GOPATH 一类列表的分隔符 */
	readonly listDelimiter: string;
}
```

POSIX 实现里 `localAppData` 与 `roamingAppData` 不会被调用。各 profile 只保留工具自身的差异：环境变量覆盖，以及缓存落在哪一种约定目录下的哪一段。不读取 XDG 的工具（如 corepack）直接以 `home` 拼路径。`tests/unit/tool-storage-catalog.test.ts` 按三平台钉住的全部路径期望不变。

## 9. 类型与守卫

- 平台名的类型由 `string` 改为 `NodeJS.Platform`。
- `src/win32/*.js` 以 `// @ts-check` 与 JSDoc 纳入 `tsc --noEmit`（`allowJs`、`checkJs`、`types: ["node"]`），门槛是 strict 下零错误，不使用 `@ts-nocheck` 与 `@ts-ignore`。绑定表由 `ffi.js` 里的一个 typedef 描述，各模块的 `api` 参数引用它。类型标注只改注释，不改语句；类型检查暴露的真实缺陷单独修并带测试。
- 新增架构守卫测试 `tests/unit/architecture.test.ts`：`src/` 下除 `host.ts`、`backends/`、`win32/` 外，不得出现 `"win32"`、`"linux"`、`"darwin"` 字面量与 `runner === "` 比较；`process.platform` 只允许出现在入口默认值处（`host.ts`、`backends/index.ts`、`tools.ts`、`fence.ts`、`session-temp.ts`、`config.ts`、`tool-storage/detect.ts`）。

## 10. 行为差异

以下差异由收敛引入，均已核对为不影响受限命令的授权结果：

1. runner 不可用时，进程侧的额外根能力取平台链首位后端。win32 上原本取 bwrap 行，会为一条随后即被拒绝的命令物化内置工具存储目录；现在不再物化。命令不执行的结果不变。
2. `extraWritableDirs` 条目与 pi agent 目录的重叠判定改用宿主的路径语义，在 Windows 上大小写不敏感。只影响是否告警，条目照旧保留。
3. 包含判定对裸盘符与其盘根返回相同（第 7 节），围栏路径不可达。
4. `selectRunner` 的探测缓存按平台隔离，同一进程内用不同平台注入的调用互不影响。生产环境只有一个平台，结果不变。

## 11. 测试策略

- `tests/unit/host.test.ts`：两个适配器的纯逻辑。路径语义用表驱动用例覆盖规范化、尾部分隔符、盘根、UNC、大小写；环境变量名的大小写；`killTree` 用假 `ChildProcess` 断言两种实现各走各的分支。
- `tests/unit/backends/contract.test.ts`：对全部 `PlatformBackend` 与自定义后端跑同一组不变量：argv 以 `--` 加原命令结尾；workspace-write 的 profile 恰好授予 `writableRoots`，read-only 不授予任何根；拒绝方言非空且为小写单行；失败规则至少有一条签名；`prepare` 成功时 `argvPrefix` 对同一策略幂等。
- `tests/unit/backends/` 下每个后端一个文件，承载现有 `runners.test.ts`、`bwrap-probe.test.ts`、`confine.test.ts` 里对应后端的 argv 字面量、探测与注入缝用例，期望值不变。`selection.test.ts` 覆盖链选择、按平台缓存与 unavailable。
- 现有 `tests/unit/confine.test.ts` 保留分类函数与 `confine()` 编排的用例。
- `index-smoke.test.ts` 改为向 `createSandboxExtension` 注入 `host`，`config.test.ts` 改为向 `loadSandboxConfig` 注入 `platform`，`withPlatform` 删除。
- 用例归位：`tests/unit/integration.test.ts` 移到 `tests/posix/`，去掉用例级平台门控；`tests/unit/win32/ffi.test.ts` 的绑定表用例拆成 `tests/win32/ffi.test.ts` 的成功用例与 `tests/posix/ffi.test.ts` 的拒绝用例。
- 共享夹具：`tests/fixtures/links.ts` 提供 `symlinkOrJunction(target, link)`；按平台派生 venv 布局的夹具收进同一处。
- Windows 的词法围栏用例（`tests/win32/fence.test.ts`）改用 `win32Paths` 注入后移入 `tests/unit/`，在两个平台都执行。

## 12. 对既有文档的修订

- `docs/guides/testing.md`「平台门控」：注入适配器的规则取代「stub `process.platform` 只改变分支」的告警；目录表补充 `tests/unit/backends/`。
- 本包 README 的开发说明补充「宿主适配器与后端定义」一段：新增平台或后端时改哪里。

## 13. 备选与被否

1. **每个平台一个大对象，同时承载操作系统事实与沙箱机制**。两者独立变化：Windows 配置了自定义 `runnerCommand` 之后，进程侧的机制换成自定义 runner，操作系统事实不变。合并会让这个对象成为新的大杂烩。
2. **只把六张表并成一张，不引入宿主适配器**。进程控制、路径语义、shell 集合这些操作系统事实无处安放，通用层仍要比较平台。
3. **把 `RunnerHooks` 拆成每个后端一组字段**。它只是测试缝，拆分的收益是类型上的局部性，代价是全部注入点改写；保留扁平结构。
4. **`process.platform` 收窄为三值联合类型并用穷尽 `Record` 表达平台链**。未知平台必须兜底为 unavailable，穷尽表会丢掉这条兜底，因此保留 `NodeJS.Platform` 与过滤式平台链。

## 14. 版本

不单独发版，随下一个版本交付。

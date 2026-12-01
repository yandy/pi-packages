# 私有 workspace 共享包设计

**日期:** 2026-12-01  
**状态:** 已批准

## 背景

多个扩展各自维护了近似实现：

- `pi-subagents/src/session/model-resolver.ts` 与 `pi-vision-tools/src/model-resolver.ts` 使用相同的模型打分公式、候选排序阈值和可用模型列表格式。
- `pi-coding-tools/src/config.ts` 与 `pi-web-tools/src/config.ts` 重复实现全局 / 项目 JSON 配置读取、按 cwd 缓存等骨架。
- 对话框本地结算、宿主内容块文本提取、工具结果预览等逻辑也有重复，但行为契约和抽取风险不同。

当前扩展直接发布 TypeScript 源码，由 Pi 通过 jiti 加载，没有编译或 bundling 阶段。共享实现需要同时满足两个条件：仓库内只有一份源码；扩展单独发布后仍包含运行所需的全部代码。

## 目标

- 新增一个 `private: true`、不发布到 npm registry 的 workspace 内部包，作为共享逻辑的唯一源码来源。
- 消费方继续独立发布、独立安装；用户不需要安装共享包，也不需要访问私有 registry。
- 保留现有 TypeScript 源码发布形态，不引入整包编译或 bundler。
- 第一批抽取模型匹配中行为完全一致的纯函数，保持两个扩展现有解析策略和用户可见文案不变。
- 用真实发布 tarball 和真实 Pi 加载过程验证分发链路，而不只依赖开发树中的类型检查与测试。
- 为后续配置加载等共享逻辑建立明确的依赖、测试和发布约束。

## 非目标与反目标

- 不把共享包发布到 npm，不把它变成 Pi 扩展，不给它添加 `pi` 字段或 release tag。
- 不引入跨扩展共享单例、缓存、注册表或可变的进程级状态。
- 不用一个参数众多的 `resolveModel()` 统一所有模型策略；视觉能力过滤、父模型继承、错误回落和错误文案仍归各扩展。
- 不顺手统一 provider 回落、模型 tier、鉴权、UI 文案、配置校验或缓存语义。
- 不抽取 `package.json` / `tsconfig.json` / `vitest.config.ts` 样板，也不抽取一行错误字符串转换等琐碎惯用法。
- 不为当前文档未承诺的 git 源直接安装增加另一套分发机制。消费方的公开安装入口仍是 npm；本地开发入口是完整 monorepo。
- 不在第一批引入对话框守卫、TUI 展示 helper 或带宿主运行时依赖的模块。

## 约束与事实

| 约束或事实 | 设计影响 |
|---|---|
| 根 `packageManager` 固定为 `pnpm@12.23.0` | 使用该版本原生支持的私有 workspace 依赖与 `bundleDependencies` 打包能力；不得通过把私有包放进公开包的普通 `dependencies` 绕过限制 |
| pnpm 12.23 会拒绝公开包把私有 workspace 包列入普通 `dependencies`，错误为 `ERR_PNPM_PRIVATE_WORKSPACE_DEPENDENCY` | 共享包放入消费方 `devDependencies`，同时列入 `bundleDependencies` |
| `pnpm pack` / `pnpm publish` 会把 `workspace:` 依赖改写为版本号，不会自动把私有包发布到 registry | 共享代码必须物理存在于每个消费方 tarball 的 `node_modules` 中 |
| Pi 文档要求其它 Pi 包依赖必须包含在发布 tarball 内，并通过其 `node_modules` 资源路径引用 | `bundleDependencies` 是发布契约的一部分，不能只保留 workspace 链接 |
| Pi 用 jiti 加载扩展；当前 jiti 会转换 TypeScript，包括 `node_modules` 中的 TypeScript 文件 | 共享包可以直接携带 `.ts` 源码，无需新增构建产物；仍须用真实安装冒烟验证该解析链 |
| 安装后的包有独立模块根，不能假定两个扩展共享同一个依赖实例 | 共享 API 必须是纯函数或显式传递状态；不得依赖跨包内存一致性 |
| 宿主提供的 `@earendil-works/*`、`typebox` 只能由宿主注入 | 第一批共享模块不导入宿主运行时包；后续模块如需要，必须声明 peer dependency，且不得把宿主副本打入共享包 |
| 本地目录安装不会替作者安装依赖 | 本地加载共享消费方时，必须先在 monorepo 根运行 `pnpm install`；不支持把单个源码目录脱离 workspace 后直接安装 |
| 各包 README 只承诺 npm 安装 | npm tarball 是分发验收基线；git 源是否可用不作为本次成功判据 |

## 方案选择

### 方案 A：私有 workspace 包 + `bundleDependencies`（选定）

共享包在开发时通过 `workspace:*` 链接；发布时作为 bundled dependency 放进消费方 tarball。优点是没有构建阶段、没有资源路径迁移，符合 Pi 对包内依赖的分发要求。代价是各扩展产物各带一份源码，以及必须新增发布物验收。

### 方案 B：发布前 bundler

把共享代码直接 bundler 进各扩展入口。也能保持私有源码包，但会改变所有消费方的发布形态，并需要处理 `import.meta.url`、非 TypeScript 资源和原生依赖。第一批纯函数复用不需要承担这些成本，因此不采用。

### 方案 C：源码生成副本 + 一致性校验

仓库维护一份源文件，生成或校验各包内的物理副本。发布链路不变，但仍有生成物、同步规则和多处源码，不符合“内部逻辑载体”的目标，因此不采用。

## 设计

### 1. 内部包形态

新增目录 `pi-shared/`，包名 `@yandy0725/pi-shared`。它是第三类 workspace：**Internal Library**，既不是 Extension，也不是 Pure Skills。

```jsonc
{
  "name": "@yandy0725/pi-shared",
  "version": "0.0.0",
  "private": true,
  "description": "Private shared utilities for workspace extensions",
  "license": "MIT",
  "repository": {
    "type": "git",
    "url": "https://github.com/yandy/pi-packages",
    "directory": "pi-shared"
  },
  "type": "module",
  "files": ["src/"],
  "exports": {
    "./model": "./src/model.ts"
  },
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit",
    "lint": "biome lint .",
    "format": "biome format --write ."
  },
  "devDependencies": {
    "@biomejs/biome": "catalog:",
    "@types/node": "catalog:",
    "typescript": "catalog:",
    "vitest": "catalog:"
  }
}
```

约束：

- `version` 固定为 `0.0.0`，不参与发布版本编排；共享代码随消费方版本发布。
- 不使用 `publishConfig`，不添加 `pi.extensions` / `pi.skills`，不加入根 README 的公共扩展目录。
- 保留双语 README，明确“仅供本 workspace 内部使用，不能单独安装”。
- 使用明确子路径导出，避免根入口 eager import 未来所有模块。第一批只导出 `./model`。
- `files` 至少包含 `src/`；源码、测试、tsconfig、vitest 配置和四个标准 scripts 与其它 TypeScript 包一致。

### 2. 消费方依赖声明

第一批消费方是 `pi-subagents` 与 `pi-vision-tools`：

```jsonc
{
  "devDependencies": {
    "@yandy0725/pi-shared": "workspace:*"
  },
  "bundleDependencies": [
    "@yandy0725/pi-shared"
  ]
}
```

两条声明必须同时存在：

- `devDependencies + workspace:*` 让开发、测试和打包阶段解析到 workspace 源码，并避免公开包声明不可发布的运行时依赖。
- `bundleDependencies` 让共享包物理进入发布 tarball；只有前者会导致安装后的扩展找不到模块。

消费方仍不得把 `@yandy0725/pi-shared` 放进普通 `dependencies`。其它运行时依赖与宿主 peer dependencies 不变。

### 3. 第一批共享 API：`model.ts`

```ts
export interface ModelDescriptor {
  id: string;
  name: string;
  provider: string;
}

export function formatModelRef(
  model: Pick<ModelDescriptor, "provider" | "id">,
): string;

export function formatModelList(
  models: readonly ModelDescriptor[],
): string;

export function findBestModelMatch<T extends ModelDescriptor>(
  query: string,
  models: readonly T[],
): T | undefined;
```

行为契约：

- `formatModelRef()` 返回 `${provider}/${id}`。
- `formatModelList()` 逐项前加两个空格，按完整 `provider/id` 字符串排序，以 `\n` 连接；不修改输入数组。
- `findBestModelMatch()` 在函数内做 `toLowerCase()`，但不替调用方 `trim()`；空白查询返回 `undefined`。
- 打分保持现状：精确 id / 完整名 100；id 或完整名包含查询为 `60 + query.length / id.length * 30`；显示名包含为 `40 + query.length / name.length * 20`；查询分段全部命中为 20；低于 20 不返回候选。
- 严格使用 `score > bestScore` 替换最佳项，因此同分保留原候选数组中的第一项。
- 不调用 `registry.find()`，不检查 auth / available，不筛选 image input，不构造完整错误消息。

调用方保留的策略：

| 调用方 | 保留逻辑 |
|---|---|
| `pi-vision-tools` | 查询 trim、可用模型选择、image input 过滤、精确匹配后回查 registry、非视觉模型提示、空配置与无可用视觉模型文案 |
| `pi-subagents` | 当前 trim / lowercase 次序、availableSet 精确匹配、registry 回查失败后的处理、`resolveInvocationModel()` 的父模型继承与参数 / 配置两种失败策略 |
| `pi-subagents/src/session/session-config.ts` | `resolveDefaultModel()` 暂不改；它的大小写与静默回落语义不同，不纳入第一批 |

两个包已有的 resolver 测试是行为基线。迁移只替换打分、最佳候选和列表格式化实现，不修改既有测试期望来迁就新行为。

### 4. 发布物与真实加载验收

新增可重复执行的发布物检查，至少覆盖所有声明了 `@yandy0725/pi-shared` 的消费方。检查在临时目录中进行，不写包目录或真实 agent 配置。

每个消费方必须验证：

1. `pnpm pack` 成功；普通 `dependencies` 中没有 `@yandy0725/pi-shared`，发布 manifest 不残留 `workspace:` 协议。
2. tarball 包含 `node_modules/@yandy0725/pi-shared/package.json`、`src/model.ts` 以及其导出的运行时代码。
3. tarball 内的共享包不含宿主依赖副本；消费方原有第三方依赖与资源文件不减少。
4. 从生成的 tarball 安装到隔离的 agent 目录，再用真实 `pi` 进程加载安装后的扩展。
5. 真实加载断言没有 `Cannot find module`、扩展资源加载错误或共享包解析错误。模型 API 是否可用不属于该测试；若测试命令进入模型调用阶段，允许其以缺少模型 / 鉴权结束，但不能把这类错误误报为分发成功。

发布 workflow 在 `pnpm publish` 前运行同一发布物检查。CI 的单元测试不能替代 tarball 检查，因为 workspace 链接会掩盖缺失的 bundled dependency。

### 5. CI、校验脚本与文档

- `pnpm-workspace.yaml`：按字母序注册 `pi-shared`。
- 根 `vitest.config.ts`：注册共享包测试 project。
- `.github/workflows/test.yml`：
  - 为 `pi-shared` 增加 paths-filter 条目，使内部包自身测试可运行。
  - 同时把 `pi-shared/**` 加入 `root` 过滤器；共享代码变化必须触发全量测试，覆盖所有直接和潜在消费方。
- `.github/workflows/publish.yml`：不添加共享包 tag 分支；在消费方 publish 前执行发布物检查。
- `scripts/check-dev-deps.mjs`：增加 Internal Library 分类，应用四个标准 devDependencies 与 catalog 规则，消除 `unclassified workspace` 警告。
- `scripts/check-host-deps.mjs`：继续扫描共享包 `src/**/*.ts`；第一批无宿主 import，无需放宽任何规则。
- 增加 manifest 护栏：源码 import 了 `@yandy0725/pi-shared/*` 的公开包必须同时具有对应 `devDependencies: workspace:*` 与 `bundleDependencies`；仅声明其中一项即失败。
- `scripts/check-license.mjs`：内部包继续遵守全仓统一 license 规则。
- `docs/guides/pi-package-spec.md`：新增 Internal Library 类型，写明上述依赖对、无 `pi` 字段、无发布分支、CI 与发布物验收要求。
- `docs/guides/release.md`：共享包不独立发版；其改动必须随每个消费方的新版本发布，发布前需通过 bundled tarball 验收。

### 6. 后续候选与边界

第二批可抽 `pi-coding-tools` 与 `pi-web-tools` 的配置读取骨架，但只共享以下机制：

- 显式接收 `agentDir`、`cwd` 和文件名的分层读取；
- JSON 读取与调用方提供的 sanitize / merge；
- 缓存键和缓存生命周期留在调用方，或由调用方显式持有缓存对象。

不得借抽取改变非法配置处理、项目层是否可信、session_start 重读或原子写语义。`pi-sandbox` 只读全局配置是安全策略，`pi-vision-tools` 的写回与校验是包特定策略，都不能被默认配置覆盖。

对话框本地结算只共享 deadline / abort / 迟到 promise 处理机制，另设行为测试与专项设计；内容块提取保留调用方选择的分隔符；格式化函数和一行惯用法不进入共享包。

## 分批迁移

1. **分发垂直切片**：建立 `pi-shared`，先实现最小模型 helper，接入 `pi-subagents`，完成 manifest 护栏、tarball 检查和真实 Pi 加载验收。
2. **模型匹配去重**：补齐完整 `model.ts`，迁移 `pi-subagents` 与 `pi-vision-tools` 的共同内核，保持全部既有行为测试不变。
3. **规范与 CI 收尾**：完成 Internal Library 文档、路径过滤和发布检查，使后续消费方不需要重复设计分发链路。
4. **后续独立改动**：配置加载骨架、内容访问器等按消费方逐个迁移；高风险 UI 机制另立设计，不与第一批混合。

每一步都可以独立回退。共享包被移除前，必须先移除所有消费方 import 和 bundled dependency 声明。

## 测试与完成判据

- `pi-shared` 单元测试覆盖所有打分分支、阈值、同分顺序、空白输入、格式化及输入数组不变性。
- 两个消费方现有模型解析测试逐字保持原期望，并新增必要的跨包一致性用例；不得通过更新文案或 fallback 期望让迁移变绿。
- 发布物检查对两个消费方都通过，真实 Pi 能从 tarball 安装后的位置解析共享 TypeScript。
- Windows 与 Linux 均通过共享包及消费方测试；共享代码变化触发全量测试。
- 根 `pnpm run typecheck`、`pnpm run lint`、`pnpm test`、`pnpm run check:dev-deps`、`pnpm run check:host-deps`、`pnpm run check:license` 全部通过。
- registry 上不存在也不需要存在 `@yandy0725/pi-shared`；消费方安装过程不请求该包的 registry 元数据。

## 留给实施者

- 发布物检查与 manifest 护栏是拆成独立脚本还是并入最相近的现有脚本。
- tarball 内容枚举和真实 Pi 加载测试的具体测试工具与辅助函数。
- 共享包内部测试文件划分，以及不依赖宿主具体类型的测试 fixture 写法。

上述选择不得改变已确定的依赖形态、模型行为契约、支持的分发渠道和验收标准。

# pi-shared 配置、跨包契约、PATH 与 dialog 重构设计

**日期:** 2026-12-02  
**状态:** 已批准

## Intent

把多个扩展中机制相同但重复维护的实现收敛到 `@yandy0725/pi-shared`，并在宿主已经提供公开能力时直接复用宿主。重构同时把原先只靠注释或文档维持的仓库内约定改为可调用的共享 API，使配置、跨包事件、持久化记录和 RPC dialog 结算具备单一事实源。

共享的目标是消除机制重复和契约漂移，不是追求最少行数，也不是统一各扩展有意不同的产品策略。

## Goals

- 为 `pi-shared` 增加显式子路径 `./config`、`./notify-contract`、`./subagent-contract`、`./dialog`、`./path-exec`；保留现有 `./model` 的行为与消费方式。
- 抽取全局/项目 JSON 配置读取骨架，合并、校验、告警和缓存策略仍由调用方控制。
- 将 `notify:request`、子会话生命周期事件、`subagents:record` 的常量、结构类型及必要的 runtime guard 收敛到共享模块。
- 抽取 dialog 的本地 deadline/abort/迟到 Promise 结算机制，消除 `pi-ask-user` 与 `pi-sandbox` 的高危竞态重复。
- 抽取 PATH 候选路径枚举，统一 Windows 环境变量、PATHEXT 和相对条目的处理，文件验收策略仍归调用方。
- `pi-subagents` 与 `pi-vision-tools` 的相同文本块拼接改用宿主 `pi-ai` 包根公开的 `contentText`。
- 在语义一致的 `provider/id` 展示与可用性键中采用现有 `formatModelRef`，包括字段名为 `model`/`modelId` 时的显式适配。
- 发布验收覆盖所有共享导出目标，并覆盖没有 slash command 的纯工具包。
- 更新维护规范：仓库内已有共享能力时必须调用共享模块，不得新增平行实现；外部事件协议仍保持向后兼容。

## Non-goals

- 不抽取完整模型 resolver，不改变 exact 匹配、registry 回查、视觉过滤、父模型继承或模型错误文案。
- 不统一 token、usage、duration、cost、Markdown、截断、escape 或 widget 布局逻辑。
- 不统一 PATH 候选的文件大小、可执行位或“存在即可”等验收策略。
- 不做与本重构无关的包内清理，包括 ast-grep 进程收集、web provider 格式化、工具结果预览和单选列表折行。
- 不抽取缓存、warn-once、配置告警缓冲、globalThis broker 或其他模块级状态。
- 不给 `pi-subagents` 设置/会话命令新增 dialog 超时，不重构 `pi-ask-user` 的 custom UI 结算通道。
- 不恢复或共享已退役的 `notify:non-blocking-prompt`；旧声明继续被忽略。
- 不修改历史设计文档，不发版，不调整扩展版本号。

## Anti-goals

- 不以共享为名改变配置优先级、项目层信任、缓存生命周期、配置写回、安全策略或用户可见文案。
- 不让 `pi-shared` import 宿主提供包，不引入跨调用或跨包模块单例。
- 不把跨包常量共享误当成不同已安装版本之间的协议兼容保证。
- 不为发布测试给产品扩展增加无用户价值的诊断命令。
- 不通过修改既有行为测试期望来掩盖迁移回归；明确列出的畸形输入和配置路径修正必须新增独立用例。

## Verified constraints

- `pi-shared` 是私有 Internal Library，公开消费方必须成对声明 `devDependencies["@yandy0725/pi-shared"] = "workspace:*"` 与 `bundleDependencies`，每个 tarball 各带一份共享源码。
- 共享模块只能用结构化类型和显式注入，不依赖宿主实例身份，也不能假设不同扩展共享同一模块根。
- 当前发布物校验在 `scripts/lib/packed-shared.ts` 硬编码 `src/model.ts`，新增导出必须改为从共享 manifest 的实际 exports 生成必需文件。
- 当前真实加载检查在 `scripts/checks/packed-shared.ts` 只支持 `get_commands`。Pi 1.5.0 RPC 没有 `get_tools`，纯工具包需要额外的真实扩展探针。
- Pi 1.5.0 的 `@earendil-works/pi-ai` 包根导出 `contentText(content, separator = "\n")`；包根属于宿主允许注入的模块 ID。
- RPC dialog 在客户端不应答且没有本地结算时可以永久挂起。两个现有实现都要求先确定本地裁决，再处理派生 signal 导致的同步宿主异常。
- 当前 `pi-notify` 的显式通知设计已移除 prompt-start 推断和 non-blocking 声明；只有 `notify:request` 是现行跨包通知协议。
- 基线：worktree 中全仓顺序测试为 2578 passed、38 skipped，未发现基线失败。

## Approaches

### 1. 共享最小机制与契约，策略留在调用方 — 选定

配置共享读取骨架，事件共享常量/类型/guard，dialog 共享一次交互的结算核心。调用方继续拥有业务语义、文案、UI 流程、缓存和错误映射。

这能消除真正重复的机制，同时避免参数众多的统一 resolver、formatter 或 UI 框架。

### 2. 共享所有相似实现

统一完整配置策略、模型解析、usage 和 UI 格式化会改变现有可观测行为，并产生大量配置开关，因此不采用。

### 3. 只复制共享源码到各包

物理副本仍可能漂移，也不符合 Internal Library 的单一事实源目标，因此不采用。现有 bundled workspace 包继续作为分发机制。

### 4. 为宿主已有能力再建共享副本

`contentText` 已由宿主包根公开导出，复制到 `pi-shared` 会增加第二事实源，因此直接复用宿主。

## Design

### 1. 共享包导出与消费方

`pi-shared/package.json` 增加：

```jsonc
{
  "exports": {
    "./model": "./src/model.ts",
    "./config": "./src/config.ts",
    "./notify-contract": "./src/notify-contract.ts",
    "./subagent-contract": "./src/subagent-contract.ts",
    "./dialog": "./src/dialog.ts",
    "./path-exec": "./src/path-exec.ts"
  }
}
```

新增或继续作为消费方的扩展：

| 扩展 | 使用的共享模块 |
|---|---|
| `pi-ask-user` | config、notify-contract、dialog |
| `pi-coding-tools` | config、path-exec |
| `pi-context-insight` | subagent-contract |
| `pi-notify` | notify-contract |
| `pi-sandbox` | notify-contract、subagent-contract、dialog、path-exec |
| `pi-subagents` | model、config、subagent-contract |
| `pi-vision-tools` | model；文本拼接直接复用宿主 |
| `pi-web-tools` | config |
| `pi-todo` | 不接入 |

所有新增消费方补齐依赖对并更新 lockfile；不引入新的第三方运行期依赖。

### 2. `./config`

提供同步的全局 + 项目 JSON 配置读取骨架：

```ts
export interface LayeredConfigSource<T> {
  agentDir: string;
  cwd: string;
  configDirName: string;
  filename: string;
  sanitize: (raw: unknown) => Partial<T>;
  merge?: (global: Partial<T>, project: Partial<T>) => Partial<T>;
  onInvalid?: (info: { layer: "global" | "project"; path: string; error: unknown }) => void;
}

export function loadLayeredConfig<T>(source: LayeredConfigSource<T>): Partial<T>;
```

契约：

- 全局文件为 `<agentDir>/<filename>`，项目文件为 `<cwd>/<configDirName>/<filename>`。
- 缺失层返回 `{}`；读取、JSON 解析或 sanitize 抛错时该层按 `{}` 处理，并调用可选 `onInvalid`。
- 默认合并为浅 spread，项目层覆盖全局层；自定义 `merge` 完整控制合并语义。
- 不缓存，不 import `getAgentDir` / `CONFIG_DIR_NAME`，不决定告警出口，不提供写回。
- 不单独导出通用 `readJsonFile`，避免没有第二消费策略的宽 API。

迁移：

- `pi-subagents`：删除本地通用 loader；`settings.ts` 传入宿主 `CONFIG_DIR_NAME` 和保留原警告文本的 `onInvalid`。
- `pi-coding-tools`：保留逐字段 `??` 合并与 `(cachedConfig, cachedCwd)`。
- `pi-web-tools`：保留 section 级浅合并与现有缓存。
- `pi-ask-user`：保留字段过滤、浅合并和静默失败；全局目录改为宿主 `getAgentDir()`，项目目录使用宿主 `CONFIG_DIR_NAME`。

`pi-ask-user` 因此开始尊重 `PI_CODING_AGENT_DIR` 和宿主自定义配置目录。这是明确的配置路径修正，需独立测试和中英文 README 更新，不作为隐式行为变化。

`pi-sandbox` 的 global-only 安全策略与 `pi-vision-tools` 的校验/原子写回不接入此双层 API。

### 3. `./notify-contract`

将 `pi-notify/src/contract.ts` 的现行实现和测试移动为共享事实源：

```ts
export const NOTIFY_REQUEST = "notify:request";
export type NotifyUrgency = "low" | "normal" | "critical";
export interface NotifyRequest { title: string; body?: string; urgency?: NotifyUrgency }
export function parseNotifyRequest(data: unknown): NotifyRequest | undefined;
```

- `pi-notify` 直接从共享模块导入常量、类型和 parser，删除本地 contract 副本。
- `pi-sandbox` 与 `pi-ask-user` 的发射点使用共享常量和类型；标题、正文、urgency 及发射时机不变。
- 通知渲染、实例装饰、后端投递和自动完成通知留在 `pi-notify`。
- 外部第三方扩展仍可按照公开事件协议直接 emit；仓库内第一方扩展不得再手写该通道名或 payload 类型。

### 4. `./subagent-contract`

共享两类协议。

#### 子会话生命周期事件

移动四个 `SUBAGENT_CHILD_*` 常量和对应 payload 类型，并提供 sandbox 实际需要的 guard：

```ts
export function parseChildSessionCreatedEvent(data: unknown): ChildSessionCreatedEvent | undefined;
export function parseChildDisposedEvent(data: unknown): ChildDisposedEvent | undefined;
```

- `pi-subagents` 的 publisher 留在本包，但使用共享常量与类型。
- `pi-sandbox` 删除本地字符串常量和手写 payload 读取，guard 失败时不 link/unlink，继续 fail-closed。
- guard 同时使 `null`、数组和错误字段类型安全返回 `undefined`，不再依赖类型断言后的属性访问。

#### 持久化子代理记录

共享：

```ts
export const SUBAGENT_RECORD_CUSTOM_TYPE = "subagents:record";
export interface SubagentLifetimeUsage { input: number; output: number; cacheWrite: number }
export interface SubagentRecordData { /* persisted fields */ }
export function parseSubagentRecordData(
  data: unknown,
  fallbackStartedAt: number,
): SubagentRecordData | undefined;
```

Parser 契约：

- `id` 和 `status` 必须为非空字符串，否则返回 `undefined`。
- `type` 缺省为 `"unknown"`，`description` 缺省为 `id`。
- `startedAt` 为数字时保留，否则使用调用方从 entry timestamp 得到的 `fallbackStartedAt`。
- 可选字符串、数字、`lifetimeUsage` 和 `lifetimeCost` 按当前 `pi-context-insight` 的防御式字段规则读取。
- `lifetimeUsage` 必须含有限的 `input/output/cacheWrite`。
- outputFile 回填、文件存在性判断、排序和报告展示不属于共享 parser。

`pi-subagents` 的写入和恢复、`pi-context-insight` 的读取统一使用上述常量、类型和 parser。有效记录输出保持不变；畸形记录不再因单纯类型断言形成半无效恢复对象，新增用例固定丢弃/回落行为。

审批路由、祖先链、globalThis broker、恢复算法和报告族谱仍归各包。

### 5. `./dialog`

API 以一次逻辑交互为单位创建显式状态对象：

```ts
export type DialogCancelReason = "timeout" | "abort";
export interface DialogCallOptions { signal: AbortSignal; timeout?: number }
export type DialogOutcome<T> =
  | { status: "answered"; value: T }
  | { status: "cancelled"; reason: DialogCancelReason };

export interface DialogSettlement {
  readonly reason: DialogCancelReason | undefined;
  readonly timeout: number | undefined;
  run<T>(call: (opts: DialogCallOptions) => Promise<T>): Promise<DialogOutcome<T>>;
}

export function createDialogSettlement(options: {
  signal?: AbortSignal;
  timeout?: number;
  unrefTimer?: boolean;
}): DialogSettlement;
```

核心不变量：

- 一个 settlement 持有一个派生 `AbortController`；同一次逻辑交互的多步调用复用其 signal。
- 每次 `run()` 重新武装 deadline；宿主收到同一 signal 和相同 timeout。
- 首个本地原因固定为最终原因；先写 reason，再 abort 派生 signal，再让本地取消结果参与结算。
- 宿主 Promise 立即订阅；本地取消后的迟到 resolve/reject 均被消费，不能改写成应答或产生 unhandled rejection。
- 没有本地取消时，宿主同步异常和 Promise rejection 继续 reject，由调用方决定错误映射。
- 宿主正常返回 `undefined` 是 `{ status: "answered", value: undefined }`，是否表示用户取消由调用方解释。
- 调用前外部 signal 已 aborted 或此前已本地取消时，不再调用宿主。
- 每次调用清理 timer 和外部 abort listener；`unrefTimer` 由调用方选择。
- 调用方串行执行多步 `run()`；共享核心不承诺同 settlement 的并发弹窗排序。

迁移：

- `pi-ask-user` 的 `createDialogGuard` 只保留很薄的领域适配：把 answered 映射为原值、cancelled 映射为 `undefined`，并暴露原 `reason/timeout`；删除 Sentinel 和本地 race 实现。工具文案、`details.cancelReason`、默认 timeout 计算与多轮流程不变。
- `pi-sandbox` 保留 `runApprovalDialog` 的两步审批、announce、deadlineFor 和 fail-closed 错误映射，使用 `unrefTimer: true`；两个步骤复用同一 settlement。
- 两侧现有 fake-timer、abort listener 内同步 reject、迟到应答、signal 同一性和错误路径测试继续作为消费方集成测试。

### 6. `./path-exec`

提供无 IO 的 PATH 候选路径枚举：

```ts
export interface PathCandidateOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
}

export function enumeratePathCandidates(command: string, options?: PathCandidateOptions): string[];
```

共同契约：

- POSIX 读取 `PATH` 并按 `:` 分段，缺少 `PATH` 时不返回候选；Windows 对环境变量名做大小写无关查找，读取 `PATH` / `PATHEXT` 并按 `;` 分段，缺少 `PATH` 时仍按一个空条目处理。
- Windows 缺省 PATHEXT 为 `.COM;.EXE;.BAT;.CMD`；候选先包含命令本身，再包含尚未重复的 PATHEXT 组合。命令已带扩展名时只生成命令本身。
- 空 PATH 条目（包括显式空 `PATH` 的唯一条目）与相对条目都相对显式 `cwd` 解析；生产调用默认 `process.cwd()`，sandbox tool-storage 传 canonical workspace。POSIX 缺少 `PATH` 不隐含空条目，Windows 缺少 `PATH` 保留 cwd 搜索行为。
- 使用 `node:path` 的 `win32` / `posix` API 生成路径，Windows 候选按大小写无关归一去重，POSIX 按原样去重。
- 不检查文件是否存在，不读取文件元数据，不判断 X_OK，不缓存结果。

迁移四处 PATH 扫描：

- `pi-coding-tools/src/ast-grep/binary.ts`：继续用 `existsSync && isValidBinary` 验收，保留 ast-grep 的包内 shim 和平台包回查。
- `pi-coding-tools/src/lsp/servers.ts`：继续以 `existsSync` 验收，改用共享候选后获得 Windows `Path`、标准 PATHEXT 和原生路径拼接语义。
- `pi-sandbox/src/tool-storage/detect.ts`：继续用调用方注入的 executable 谓词和 workspace 相对路径基准。
- `pi-sandbox/src/runners.ts`：继续查找固定 `node.exe` 并只用 `existsSync` 验收。

明确的行为变化限于候选集合：Windows 的混合大小写环境变量、完整 PATHEXT 和相对/空 PATH 条目按同一规则处理；POSIX 缺少 `PATH` 时不再搜索 cwd，显式空 `PATH` 与空条目的行为不变。文件是否可接受仍由各包决定。共享纯函数覆盖 POSIX/Windows 的缺失与显式空值，各消费方覆盖 POSIX 无 `PATH` 回归和新的 Windows 候选语义；不为保留旧缺陷增加兼容开关。

### 7. 复用宿主 `contentText` 与现有 `formatModelRef`

直接导入：

```ts
import { contentText } from "@earendil-works/pi-ai";
```

迁移仅覆盖语义相同的调用点：

- `pi-subagents/src/session/context.ts` 及其 conversation/subagent-session 调用链；
- `pi-subagents/src/ui/display.ts`；
- `pi-vision-tools/src/vision.ts`。

调用方继续选择分隔符和 trim/回落策略。必要的窄类型适配留在消费方，不在 `pi-shared` 建 wrapper。

`pi-notify` 的空格拼接、`pi-context-insight` 的 type-agnostic 工具结果和 image 占位不变。

同时采用已有 `formatModelRef`，不新增模型 API：

- `pi-vision-tools/index.ts` 的鉴权错误、result details、状态/配置通知，以及 `src/state.ts` 的 footer。
- `pi-subagents/src/session/session-config.ts` 的可用性键、`src/tools/spawn-config.ts` 的完整 provider/id 分支、`src/session/conversation.ts` 的完整 attribution 分支。
- `pi-context-insight/src/report.ts`、`session/events.ts`、`session/usage.ts`、`render/overview.ts` 中 provider 与 id/model/modelId 都已确定存在的拼接。

调用方保留缺字段回落、条件 guard、大小写和展示文案；`responseModel ?? model`、`name ?? id` 等优先级不变。`pi-context-insight` 在 Task 4 成为共享消费方后再采用，不为此单独增加 manifest 依赖。

### 8. 发布物与真实加载验收

#### 所有导出目标

`validatePackedShared` 接收共享包源 manifest，根据 `exports` 的字符串目标生成：

- bundled `package.json`；
- 每个导出目标在 tarball 内的对应文件。

exports 的 key 与 target 都必须是非根、`./` 前缀的显式子路径，target 必须是字符串；通配符、反斜杠、空/`.`/`..` 段、缺失、非字符串或其它不受支持的形态必须明确失败。校验函数保持 IO 外置，便于纯数据单测；真实 checker 负责读取 `pi-shared/package.json`。

#### 命令包与工具包

消费方登记从单一 `command` 扩展为两种探针：

```ts
type Consumer = { dir: string } & (
  | { command: string; tools?: string[] }
  | { command?: undefined; tools: string[] }
);
```

- 命令包继续使用 `get_commands`，要求命令来自隔离安装树。
- 工具包通过临时 probe extension 验收：probe 与目标扩展在同一真实 Pi RPC 进程中加载，在 `session_start` 使用 `pi.getAllTools()`，只把工具名与 `sourceInfo.path` 写入临时输出文件。
- checker 等条件成立而非猜固定 sleep，确认每个目标工具存在且来源路径位于隔离安装包内，然后按既有 process-tree 协议回收进程。来源 containment 按目标平台先 `resolve` 再 `relative` 判断，Windows 大小写无关，POSIX 不把反斜杠当分隔符。
- probe 由 `pi --extension <temp-path>` 显式加载，不修改产品包，不调用模型，不读取真实 agent 配置。
- 未登记消费方、缺工具、错误来源、扩展加载错误和 probe 超时均失败。

命令消费方：`pi-context-insight`、`pi-notify`、`pi-sandbox`、`pi-subagents`、`pi-vision-tools`。  
工具消费方：`pi-ask-user`、`pi-coding-tools`、`pi-web-tools`。`pi-vision-tools` 同时登记 `describe_image`，使第一批基础设施改动就真实覆盖工具探针。

### 9. 规范与文档更新

`docs/guides/pi-package-spec.md` 增加或更新以下现行规则：

- 已有共享模块覆盖的机制，仓库内扩展必须调用对应子路径，不得复制平行实现；语义不同的策略仍留在调用方。
- 分层配置通过 `./config` 获取读取骨架，宿主目录、合并、校验、告警和缓存由调用方显式提供。
- 第一方跨扩展事件与持久化记录使用 `./notify-contract` / `./subagent-contract` 的常量、类型和 guard，不以文档或字符串复制作为仓库内契约。
- 需要本地 deadline/abort 结算的 dialog 使用 `./dialog`；调用方仍必须选择非 TUI timeout，并遵守现有 UI 能力矩阵。
- PATH 命令发现通过 `./path-exec` 生成候选，不以新的平台分支复制环境变量和 PATHEXT 规则；文件验收谓词留在调用方。
- 与宿主公开 helper 语义一致时直接复用宿主，例如从 `pi-ai` 包根导入 `contentText`，不再复制到共享包。
- 完整模型引用使用现有 `./model` 的 `formatModelRef`；字段适配和缺字段回落留在调用方，不再内联另一份 `${provider}/${id}`。
- 发布验收必须覆盖所有共享 exports 和每个命令/工具消费方。

同步更新：

- `pi-shared/README.md` / `README.zh.md` 的模块表、API 边界和消费方规则；
- `docs/guides/testing.md` 的共享核心单测、消费方集成测试、真实安装探针要求；
- `pi-ask-user` 中英文 README 的实际配置路径；
- 源码中“通道名只是文档约定”或“本模块拥有契约”的过时注释。

包 README 仍只描述本包行为；跨包调用规范集中维护在 package spec 和 `pi-shared` 文档。历史设计文档保持原样。

## Consequences

- 共享包从一个模型 helper 扩展为多个小型、显式子路径模块；每个扩展只加载自己 import 的模块。
- 新增六个共享消费方，manifest 和发布验收覆盖扩大，但分发形态不变。
- 常规有效输入的用户可见行为保持不变。明确的行为变化是：`pi-ask-user` 配置目录与宿主对齐、畸形子代理事件/记录的防御式处理更一致、Windows PATH 候选发现规则统一，以及 POSIX 缺少 PATH 时不再搜索 cwd。
- 不同版本扩展混装时，事件与记录协议仍须按公开兼容协议演进；共享源码不提供运行时版本协商。
- dialog 核心减少一份高危竞态实现，但其迁移风险高于普通函数抽取，必须独立批次和独立验证。

## Testing strategy

采用测试驱动，先为共享模块建立行为测试，再迁移消费方；既有消费方测试作为行为基线。

1. **配置**：缺失、损坏、sanitize 抛错、onInvalid、自定义目录、浅合并、自定义 merge；coding/web 缓存与优先级不变，ask-user 的 agentDir/configDirName 路径修正有独立测试。
2. **通知契约**：现有 parser 用例全部迁到 `pi-shared`；两个生产者的发射次数、payload 和时机不变。
3. **子代理契约**：四个通道字面值、有效/无效 guard、记录默认值、可选字段、有限 lifetime usage、恢复与报告有效数据不变。
4. **dialog**：永不 settle、deadline、预先/中途 abort、首原因优先、同步抛错、abort listener 内同步 reject、迟到 resolve/reject、正常 undefined、每步 timeout/signal、listener/timer 清理、unref 两态。
5. **PATH**：混合大小写 Path/PATHEXT、自定义与缺省扩展名、命令已有扩展名、空/相对条目、去重、POSIX 分支；共享测试分别覆盖 POSIX/Windows 的 `env: {}` 与显式空 `PATH`，消费方回归覆盖 POSIX 无 `PATH` 不搜索 cwd；四个消费方保留各自验收谓词，并覆盖新的 Windows 候选行为。
6. **现有 helper 复用**：现有 subagents/vision 文本行为测试不改期望，覆盖 string、多个 text block、非 text block 和分隔符；formatModelRef 的调用测试覆盖完整引用，spawn/attribution/usage/overview 测试固定缺字段回落和展示输出不变。
7. **发布物**：exports 派生、缺任一导出、key/target 的显式子路径校验（含通配 key + 常量 target、通配/反斜杠 target 与非法路径段）、工具 probe 数据解析与来源判断（含 `..` sibling、Windows 大小写和 POSIX 反斜杠字面量）；随后对全部八个消费方运行真实 pack/install/Pi 加载。
8. **全仓**：`pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm run check:shared-deps`、`pnpm run check:host-deps`、`pnpm run check:license`、`pnpm run check:packed-shared`；Windows 与 Linux 均须通过 CI。

## Implementation batches

1. 升级共享 manifest 验收和命令/工具真实加载探针。
2. 实现并迁移 `./config`，包含 ask-user 配置路径修正。
3. 实现并迁移 `./notify-contract` 与 `./subagent-contract`。
4. 实现并迁移 `./path-exec`，单列 Windows 候选行为测试。
5. 实现并迁移 `./dialog`，单独跑竞态与完整消费方测试。
6. 复用宿主 `contentText`，并在语义一致站点采用现有 `formatModelRef`。
7. 更新规范与 README，运行全量检查。

每批都保持可独立审查和回退；不把格式化、UI 布局或其他包内重构混入这些批次。

# 统一扩展设置与共享模型档位设计

日期：2026-12-19

## 1. 意图与目标

仓库内扩展的用户配置目前分散在多个文件和环境变量中：

- `pi-ask-user`、`pi-coding-tools`、`pi-web-tools`、`pi-subagents` 各自实现 global/project 两层 JSON 合并；`pi-shared` 只提供文件读取骨架。
- `pi-vision-tools` 只读写全局 `vision-tools.json`，另有 `PI_VISION_*` 压缩参数。
- `pi-notify` 使用 `PI_NOTIFY_*`。
- `pi-sandbox` 使用全局 `sandbox.json` 与 `sandbox-writable.json`，并刻意不读项目层。
- `pi-subagents` 的 `modelTiers` 归属于 subagents 配置，其他包无法复用。

本次目标：

1. 所有非密钥用户配置统一进入 pi 的 `settings.json`，复用宿主的 global/project 合并、项目信任和 `/reload` 语义。
2. `pi-shared` 只保留真正通用的设置读取原语，消除路径拼接、命名空间提取和重复类型判断。
3. `modelTiers` 提升为跨包共享配置；需要模型引用的包都能把已配置档位当作模型别名解析。
4. 旧独立文件与旧非密钥环境变量采用硬切换：运行时不再读取，不做自动迁移，不保留兼容回退。
5. 移除运行时写配置的子命令，所有扩展配置只读；用户统一手工编辑 `settings.json`。

## 2. 非目标与边界

- 不迁移 API key、OAuth 凭据或 provider 密钥。它们继续由环境变量、pi 的 provider 配置和认证存储负责。
- 不把 `.pi/agents/*.md`、prompt、skill、theme、MCP 等非 settings 资源迁入 `settings.json`。
- 不引入扩展设置的远程下发、文件监听、热更新或通用写回 API。
- 不修改宿主，也不依赖上游尚未提供的 `pi.settings.register` / `pi.settings.get`。
- 不保留旧配置文件、旧环境变量的兼容读取或弃用警告；历史设计文档不改写。
- 不把 `PI_NOTIFY_TEST_SCRIPT`、`PI_SUBAGENTS_DEBUG` 这类测试或开发诊断开关视为用户配置；它们可以继续以环境变量存在。
- 不让 `pi-sandbox` 支持项目级配置。它仍然只读 global settings。

## 3. 约束与宿主事实

已核对宿主 1.5.0 与 1.10.0：

- `settings.json` 根 schema 为 `additionalProperties: true`，未知扩展字段会被保留；宿主写回时也会保留当前文件中未被宿主修改的字段。
- 宿主对 global/project 设置做递归对象深合并，project 优先；数组整体替换。`modelTiers` 因此天然按 tier 合并，`lsp.servers` 也按服务器条目合并。
- `pi.getSettings()` 返回当前宿主管理器的有效设置副本，包含 global/project 合并及 overrides；项目未获信任时，project 设置不进入有效设置。
- `pi.getSettings()` 在扩展 factory 阶段尚不可用：此时 runtime action 仍是 `notInitialized`，调用会抛错。session/tool 执行阶段才可调用。
- `SettingsManager` 从宿主包根公开导出，`getGlobalSettings()` 可用于只需要 global 层的场景；`getProjectSettings()` 不是 ExtensionAPI 的一部分。
- 宿主没有公开的通用扩展字段 setter。本次移除运行时写入后，不需要扩展自行加锁或改写 `settings.json`。
- 手工修改 settings 后，用户执行 `/reload` 生效；`pi-sandbox` 保持进程内缓存，仍要求重启 pi。
- `pi-shared` 会被物理打进每个消费方 tarball，必须保持纯函数、无跨包单例、无共享可变缓存。

## 4. 方案比较

### 4.1 设置读取抽象

采用 **命名空间提取 + 字段 guard**：`pi-shared` 固定 `extensionSettings` 根和 `shared` 保留命名空间，提供对象遍历、字段解析与原始类型 guard；各包保留自己的类型、默认值、校验严格度、错误文案和读取时机。

不采用完整 `defineSettings` 框架：sandbox 的 fail-safe/告警、web-tools 的延迟 provider 报错、ask-user 的调用参数优先级、subagents 的规范化与事件都需要不同策略。统一 schema 框架会需要额外逃逸口，收益低于复杂度。

也不采用只共享根常量的方案：重复的 `typeof`、整数范围和数组检查仍会留在多个包中。

### 4.2 运行时写回

不保留 `/vision config ...` 和 `/subagents:settings` 的编辑/持久化能力，因此 `pi-shared` 不提供 settings 写入、锁或原子替换。`/vision` 保留状态查看；`/subagents:settings` 改为只读的有效设置摘要。

### 4.3 共享 modelTiers

采用 `extensionSettings.shared.modelTiers`。`shared` 是保留给跨包共享配置的命名空间，不属于任何单一扩展。subagents 不再拥有该映射，vision 等包读取同一份配置。

曾考虑把映射留在 `pi-subagents` 命名空间，但那会让未安装 subagents 的包在配置语义上依赖它；直接放在 `extensionSettings.modelTiers` 又会让共享项与包命名空间混在同一层。

## 5. 统一配置契约

完整结构示例：

```json
{
  "extensionSettings": {
    "shared": {
      "modelTiers": {
        "fast": "provider/model-a",
        "standard": "provider/model-b",
        "advanced": "provider/model-c"
      }
    },
    "pi-ask-user": {
      "displayMode": "overlay",
      "overlayToggleKey": "alt+o",
      "commentToggleKey": "ctrl+g"
    },
    "pi-coding-tools": {
      "ast_grep_search": true,
      "ast_grep_replace": true,
      "lsp_symbols": true,
      "lsp_hover": true,
      "lsp_navigate": true,
      "lsp": {
        "disabled": false,
        "servers": {
          "clangd": { "command": ["clangd"], "disabled": false }
        }
      }
    },
    "pi-web-tools": {
      "websearch": { "provider": "exa" },
      "webfetch": { "provider": "local" }
    },
    "pi-notify": {
      "enabled": true,
      "minDurationMs": 10000,
      "urgencyDone": "normal",
      "command": "notify-send"
    },
    "pi-vision-tools": {
      "model": "advanced",
      "defaultThinkLevel": "high",
      "compression": { "maxDim": 1568, "jpegQuality": 85 }
    },
    "pi-subagents": {
      "maxConcurrent": 4,
      "defaultMaxTurns": 0,
      "defaultTimeoutSeconds": 0,
      "graceTurns": 5
    },
    "pi-sandbox": {
      "mode": "workspace-write",
      "runnerCommand": null,
      "runnerFailureSignatures": null,
      "probeTimeoutMs": 5000,
      "toolStorage": true,
      "extraWritableDirs": ["~/custom-cache"]
    }
  }
}
```

规则：

- 每个包使用包目录名作为命名空间，例如 `pi-web-tools`。`shared` 为保留键。
- 所有字段可选；缺失时使用各包现有默认值。
- global 文件为 `<agentDir>/settings.json`，project 文件为 `<cwd>/.pi/settings.json`。普通包直接读取 `pi.getSettings()`，不再自行定位这两个文件。
- 嵌套对象的 global/project 合并由宿主完成；包内不得再实现逐层 merge。数组替换而非拼接。
- 非法 JSON 由宿主统一报告，宿主有效设置退化为空；扩展不重复解析或报告 settings.json 语法错误。
- 字段级类型/范围错误由各包处理。除明确说明为“整组失败”的 sandbox 安全字段外，非法字段按缺失处理。

## 6. pi-shared 设计

### 6.1 `@yandy0725/pi-shared/settings`

删除现有 `./config` 子路径及 `loadLayeredConfig`，新增 `./settings`。建议 API：

```ts
export const EXTENSION_SETTINGS_ROOT = "extensionSettings";
export const SHARED_SETTINGS_NAMESPACE = "shared";

/** 返回命名空间原始值；根/命名空间缺失或不是普通对象时返回 undefined。 */
export function settingsSection(settings: unknown, namespace: string): unknown;

export type SettingParser<T> = (value: unknown) => T | undefined;

/** 只遍历 parsers 中的键；原始值不是普通对象时返回 {}。 */
export function sanitizeFields<T extends object>(
  raw: unknown,
  parsers: { [K in keyof T]?: SettingParser<T[K]> },
): Partial<T>;

export const settingParsers: {
  string(value: unknown): string | undefined;
  nonEmptyString(value: unknown): string | undefined;
  boolean(value: unknown): boolean | undefined;
  finiteNumber(value: unknown, range?: { min?: number }): number | undefined;
  integer(value: unknown, range?: { min?: number; max?: number }): number | undefined;
  stringArray(value: unknown): string[] | undefined;
};
```

具体命名可以在实现时收紧，但职责不变：

- 不 import 宿主包，不读文件，不读取 `getAgentDir()` / `CONFIG_DIR_NAME`。
- 不缓存 settings，不保存调用间状态。
- 不负责默认值填充、嵌套 section merge 或错误告警。
- 数组、`null`、原始值均不得被当成普通配置对象。

`pi-shared/package.json` 的 `exports`、`docs/guides/pi-package-spec.md` 的共享模块表和 `pi-shared/tests/` 同步更新。

### 6.2 共享模型档位

把 `pi-subagents/src/config/model-tiers.ts` 的词汇与解析规则迁到 `@yandy0725/pi-shared/model`（或其内部实现模块后由 `./model` 再导出），包括：

- `MODEL_TIERS = ["fast", "standard", "advanced"]`、`ModelTier`、`ModelTierMap`。
- `normalizeModelTier`：去除首尾空格并大小写不敏感；只有完整匹配已知档位才视为 tier。
- `resolveModelTier`：把已配置档位解析为 trim 后的真实模型引用；未配置时给出可操作错误。
- `MODEL_TIER_INTENTS`、`MODEL_TIER_USE_FOR`：subagents 工具描述与指南继续使用。
- `sanitizeModelTiers` / `readModelTiers(settings)`：只接受三个已知档位，值为非空字符串并 trim；未知键、空值和错误类型丢弃。`readModelTiers` 从 `extensionSettings.shared.modelTiers` 读取。

错误提示统一指向 `extensionSettings.shared.modelTiers.<tier>` 和 global/project `settings.json`，不再出现 `subagents.json`。

档位解析规则保持：

- 已知档位名优先于 fuzzy 模型匹配；未配置的已知档位直接报错，不退化为普通模型名。
- 映射值只解析一次，允许 `provider/modelId` 或 fuzzy 名称；不递归解析另一个档位。
- 映射模型最终无法解析时，错误说明档位名、映射值以及底层模型解析错误。
- agent frontmatter 中固定的模型仍是普通真实模型引用，不按 tier 展开；工具调用和程序化 per-call model override 可以使用档位。

## 7. 各包改动

### 7.1 pi-ask-user

命名空间：`pi-ask-user`。

| 旧来源 | 新字段 |
|---|---|
| `ask-user.json` 的 `displayMode` | `displayMode` |
| `ask-user.json` 的 `overlayToggleKey` | `overlayToggleKey` |
| `ask-user.json` 的 `commentToggleKey` | `commentToggleKey` |
| `PI_ASK_USER_DISPLAY_MODE` | `displayMode` |
| `PI_ASK_USER_OVERLAY_TOGGLE_KEY` | `overlayToggleKey` |
| `PI_ASK_USER_COMMENT_TOGGLE_KEY` | `commentToggleKey` |

- 优先级：SDK/直接调用参数 > settings > 内置默认值。模型可见 tool schema 仍不暴露这些外观字段。
- 每次工具 execute 时读取 `pi.getSettings()`，不再使用 `ctx.cwd` 定位文件。
- 非法 `displayMode`、非法快捷键按缺失处理并继续走默认值。
- 更新 `skills/ask-user/SKILL.md` 及其 reference 中关于 `PI_ASK_USER_DISPLAY_MODE` 的说明：需要尊重用户偏好时不要传 `displayMode`，偏好来自 settings。

### 7.2 pi-coding-tools

命名空间：`pi-coding-tools`。

字段保持 `ast_grep_search`、`ast_grep_replace`、`lsp_symbols`、`lsp_hover`、`lsp_navigate`、`lsp`。

- 五个工具开关只接受 boolean；非法值按缺失处理，默认 `true`。
- `lsp.disabled` 只接受 boolean；`lsp.servers` 只保留对象形式的已知服务器覆盖，`command` 必须是字符串数组，`disabled` 必须是 boolean。非法覆盖项忽略，不能把字符串 command 当数组消费。
- 删除 `(cachedConfig, cachedCwd)`。`session_start` 刷新工具集时用 `pi.getSettings()` 解析；LSP 解析路径在需要配置时读取同一纯函数结果。
- 采用宿主深合并：project 的 `lsp` 不再整体替换 global `lsp`，而是逐字段、逐服务器覆盖。README 明确这一变化。

### 7.3 pi-web-tools

命名空间：`pi-web-tools`。

字段保持 `websearch.provider` 与 `webfetch.provider`。

- 每次工具 execute 从 `pi.getSettings()` 解析，删除文件缓存和 cwd 缓存。
- section 由宿主深合并；包内不再实现 `mergeConfigs`。
- 保留“非法 provider 在实际选择该工具时报错”的行为。错误文案改为指出 `extensionSettings.pi-web-tools.<tool>.provider` 及允许值，不再提 `web-tools.json`。

### 7.4 pi-notify

命名空间：`pi-notify`。

| 旧环境变量 | 新字段 | 默认 |
|---|---|---|
| `PI_NOTIFY` | `enabled: boolean` | `true` |
| `PI_NOTIFY_MIN_DURATION_MS` | `minDurationMs: number` | `10000` |
| `PI_NOTIFY_URGENCY_DONE` | `urgencyDone: string` | `normal` |
| `PI_NOTIFY_COMMAND` | `command: string` | 平台默认后端 |

- `enabled` 只接受真正的 JSON boolean；不再解析 `"0"` / `"false"` 字符串。
- `minDurationMs` 接受有限、非负数字；非法或负值回落 `10000`。
- `urgencyDone` 接受非空字符串；`command` 接受非空字符串并继续驱动现有 custom backend 判定。
- 初始配置在首次 `session_start` 读取并应用；`/notify` 的内存开关语义不变，每次 session_start 按 settings 重置。
- 若在 runtime action 绑定前收到极早期通知，可先用默认配置完成首次初始化，session_start 后重新读取；不得在 factory 阶段直接调用会抛错的 `pi.getSettings()`。
- 测试注入从 `deps.env` 改为 settings 快照/返回 `pi.getSettings()` 的窄接口。

### 7.5 pi-vision-tools

命名空间：`pi-vision-tools`。

| 旧来源 | 新字段 |
|---|---|
| `vision-tools.json` 的 `model` | `model` |
| `vision-tools.json` 的 `defaultThinkLevel` | `defaultThinkLevel` |
| `PI_VISION_MAX_DIM` | `compression.maxDim` |
| `PI_VISION_JPEG_QUALITY` | `compression.jpegQuality` |

- `model` 为非空字符串；`defaultThinkLevel` 仍只接受 `off/minimal/low/medium/high/xhigh`。
- `maxDim` 为 1–10000 的整数，默认 1568；`jpegQuality` 为 1–100 的整数，默认 85。非法压缩字段单独回落默认值。
- 采用逐字段忽略非法值：一个非法 `defaultThinkLevel` 不再让合法 `model` 一起被丢弃。
- 删除 `configPath`、`loadConfig(agentDir)`、`saveConfig` 及文件系统往返测试；配置改为从 `pi.getSettings()` 解析。
- session_start 时加载完整配置（含压缩参数）；工具 execute 使用该快照。`/reload` 后由新扩展实例重新读取。
- `resolveVisionModel` 增加共享 tiers 参数。`config.model` 可以是 `fast/standard/advanced`；先展开档位，再执行现有 exact/fuzzy 与图片输入过滤。映射到无图片输入的模型时，保留现有“不支持图片”错误，并补充 tier 上下文。
- `/vision` 只保留 `/vision` 与 `/vision status`。删除 `config model` / `config default-think-level` 写分支及 `saveConfig` 调用；未知子命令的用法提示指向 settings.json 与 `/reload`。未配置 model 的错误提示同样改为设置路径。

### 7.6 pi-subagents

命名空间：`pi-subagents`。只保留：

- `maxConcurrent`：整数 1–1024，默认 4。
- `defaultMaxTurns`：整数 0–10000，默认 undefined；0 表示 unlimited。
- `defaultTimeoutSeconds`：整数 0–86400，默认 undefined；0 表示 unlimited。
- `graceTurns`：整数 1–1000，默认 5。

`modelTiers` 从该类型、sanitizer、merge 和持久化 snapshot 中移除，改由 `readModelTiers(pi.getSettings())` 读取。

`SettingsManager` 收敛为只读的运行时配置持有者：

- 删除 `saveSettings`、`projectPath`、`saveAndNotify`、`snapshot`、各 `apply*` 方法及 `subagents:settings_changed` 事件。
- 保留规范化 setter 或等价的加载期规范化。
- 保留 `subagents:settings_loaded`；在扩展实例首次 `session_start`、`pi.getSettings()` 可用后加载并发射。事件 payload 可继续附带解析后的共享 `modelTiers`，以维持现有事件消费者所需信息，但 `modelTiers` 不再由 subagents 文件拥有。
- `AgentTool`、spawn 配置和 service adapter 使用同一份共享 tiers。工具参数路径保持“仅 per-call override 可使用 tier”，frontmatter 不展开；service 的 `options.model` 属于 per-call override，也支持 tier。
- 由于 AgentTool 的参数描述在 factory 注册时生成，而 `pi.getSettings()` 当时不可用：factory 先用空 tiers 注册工具；首次 session_start 加载共享 tiers 后，用同一 AgentTool 实例重新调用 `pi.registerTool(agentTool.toToolDefinition())` 替换同名定义。宿主的 post-bind `registerTool` 会刷新工具注册表与系统提示，从而在首次模型请求前显示真实档位。该重复注册只在每个扩展实例首次加载时发生。
- `/subagents:settings` 改为只读摘要：通过 `ui.notify` 列出当前并发、默认轮数、默认超时、grace turns，以及可选的已配置 tier 映射；不再调用 `select` / `input`，也不再有挂起等待客户端响应的设置编辑对话框。

### 7.7 pi-sandbox

命名空间：`pi-sandbox`。

字段：

- `mode`、`runnerCommand`、`runnerFailureSignatures`、`probeTimeoutMs`、`toolStorage`。
- `extraWritableDirs`：原 `sandbox-writable.json` 的字符串数组直接成为该字段。

global-only 读取：

```ts
const manager = SettingsManager.create(process.cwd(), getAgentDir(), { projectTrusted: false });
const globalSettings = manager.getGlobalSettings();
const raw = settingsSection(globalSettings, "pi-sandbox");
```

- 不使用 `pi.getSettings()`，因为它包含 project 层；也不读取 `<cwd>/.pi/settings.json`，即使项目文件存在或已信任。
- `cwd` 只用于满足 `SettingsManager.create` 的路径上下文；测试可注入临时 cwd。`projectTrusted: false` 保证不会加载 project settings。
- 现有 `sandbox.json` / `sandbox-writable.json` 读取、legacy `image/runtime/host` 警告和 `extraWritableDirs` 迁移警告全部删除。硬切换后这些文件被静默忽略。
- `mode`、`toolStorage` 的非法值继续告警并回落；`runnerCommand`/`runnerFailureSignatures` 必须成对，`probeTimeoutMs` 必须为正有限数，这两类错误继续使整份核心配置 fail-safe 到默认 workspace-write。
- `extraWritableDirs` 独立解析：非数组、含非字符串、JSON 结构错误或单条路径无效时，只告警并忽略相应条目/整个列表，不影响 `mode`、runner 和 probe 字段。核心配置抛错并回落默认时，仍要尽力保留合法的 `extraWritableDirs`。
- 路径规范化语义不变：`~` 展开、必须是绝对路径、必须已存在且为目录、realpath、按宿主路径语义去重、agent 目录覆盖告警。
- 告警来源写成 global `settings.json` 中的 `extensionSettings.pi-sandbox...`，不再引用旧文件名。
- 进程内只加载一次的缓存策略不变；测试继续通过 reset helper 隔离。

## 8. 测试策略

### 8.1 pi-shared

- `settingsSection`：接受普通对象；拒绝数组、`null`、字符串和缺失根/命名空间。
- `sanitizeFields` 与每个 guard：错误类型、边界值、trim、范围、字符串数组。
- `readModelTiers`：只保留固定 tier、trim、忽略未知键和非法值；global/project 合并由宿主负责，不在 shared 重测。
- tier normalize/resolve：大小写、空白、未知档位、未配置、空映射、错误提示路径。

### 8.2 普通包

- 包内 config 测试改为向纯函数传入 settings 快照，不再创建 `coding-tools.json`、`web-tools.json`、`ask-user.json`、`subagents.json`、`vision-tools.json`。
- 每个包至少有一个接线测试证明生产入口读取 `pi.getSettings()`，并正确使用 `extensionSettings.<pkg>`，而不是其他包的命名空间。
- 删除旧 env 生效用例；保留 call param > settings > default（ask-user）、provider 延迟报错（web）、非法字段丢弃（subagents/vision/notify）等语义测试。
- subagents 删除写入、持久化、`settings_changed` 和编辑 UI 测试；新增只读摘要测试、首次 session_start 加载测试、加载后重新注册 AgentTool 的描述测试，以及 tool/service/frontmatter 三种路径的 tier 测试。
- vision 删除 save/load 文件测试；新增 compression 字段、tier 解析、tier 映射到无图片模型、`/vision status` 与拒绝 `config` 写命令的测试。
- notify 测试改为直接构造 boolean/number settings，不再传 env 字符串。

### 8.3 宿主合并与 sandbox

- 至少保留一个真实 `SettingsManager` 的集成用例：写临时 global/project `settings.json`，验证 `extensionSettings` 内对象和 `modelTiers` 按层深合并、数组替换。该用例只验证宿主契约与共享读取入口的组合。
- sandbox 单元/集成测试写临时 global `settings.json`，并同时放置一个会改变 `mode` 的 project `.pi/settings.json`，断言 project 值完全不生效。
- sandbox 保留核心字段与 `extraWritableDirs` 的失败隔离、路径规范化、agent 目录告警和缓存 reset 用例。
- 所有临时 agent 目录继续按 `docs/guides/testing.md` 使用 `PI_CODING_AGENT_DIR` 或 mock `getAgentDir`；除真实 SettingsManager 集成测试外，不依赖真实 `~/.pi`。

### 8.4 仓库验证

实施完成后至少运行：

```bash
pnpm run typecheck
pnpm run lint
pnpm test
pnpm run check:shared-deps
pnpm run check:packed-shared
```

`check:packed-shared` 必须在真实打包/隔离安装树中验证所有引用 shared 的包，不能只依赖 workspace 单元测试。

## 9. 文档与兼容说明

每个受影响包的 `README.md` / `README.zh.md` 同步修改：

- 配置位置改为 global/project `settings.json` 的 `extensionSettings.<pkg>`。
- 给出完整或常用 JSON 示例，并明确 project 覆盖与 `/reload`。
- 给出旧文件/旧环境变量到新字段的迁移表；明确旧来源不再读取。
- notify、vision、ask-user 删除旧 env 优先链；subagents 删除 `/subagents:settings` 编辑持久化说明和 `settings_changed` 事件。
- subagents 的 model tiers 文档改为 `extensionSettings.shared.modelTiers`，并说明 vision 也可使用；vision README 只描述自身如何使用共享 tier，不点名依赖 subagents。
- 更新 UI surface：subagents 移除 `select` / `input` 设置编辑行，保留只读 `notify`；vision 的 `/vision` 仍为 best-effort `notify`。
- 根 `README.md` / `README.zh.md` 的模型档位介绍改为跨包共享配置。
- 更新 `docs/guides/pi-package-spec.md` 的共享模块表与配置约束、`docs/guides/testing.md` 的参数注入示例；发布指南中“shared 当前消费方”改为以各 package.json / packed-shared 登记为准。

这是配置契约的破坏性变更。发版时各包按自身 semver 规则提升版本；本次实施不执行版本发布、merge 或 release。

## 10. 留给实施计划的细节

- 各文件的具体拆分、函数命名和测试夹具调整。
- `/subagents:settings` 摘要的具体排版。
- 各 README 示例的取舍与迁移表措辞。
- 哪些现有测试按新行为改写、哪些随旧写入路径删除。

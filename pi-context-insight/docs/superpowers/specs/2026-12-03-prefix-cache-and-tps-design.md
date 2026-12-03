# pi-context-insight 前缀缓存与速度分解设计

日期：2026-12-03

## 目的

耗时卡只有一个总体 TPS（总输出 token ÷ 总模型时间），加上请求 TPS 的最近 / 中位 / 最快 / 最慢与逐请求表。它回答不了三个问题：模型实际跑多快（按模型、按上下文大小看）、慢下来是不是缓存丢了、缓存是哪几次请求丢的、丢在什么上、代价多少。

缓存侧只有一个口径 `cacheRead ÷ 本轮 prompt`，出现在总览 KPI、Token 卡徽章、按模型账本、步骤详情四处。这个分母含本轮新增、尚未写入缓存的内容，量的是"本次 prompt 有多少走了缓存"，不是"上次发过去的前缀这次还在不在"。报告里没有任何"何时丢、为何丢"的信息。

本次新增两张卡（速度、前缀缓存），扩展逐请求表，并在时间轴上加 TPS 与保持率折线。数据全部来自会话条目与现有的逐步骤重建，不引入新数据源。

## 目标

- 逐请求给出「前缀保持率」与「未命中 token 量」，并汇总为加权保持率、命中 / 部分 / 未命中请求数、未命中 token 与估算成本。
- 列出未命中事件，每条带会话侧归因：换模型、system prompt 或工具定义变更、compaction、context edit、分支切换、请求前空闲；都没有则标「会话侧未发现原因」。
- 按模型给出保持率，并标出 `cacheWrite` 是否上报。
- TPS 按模型、按上下文大小、按缓存命中与否分解；多模型会话能直接对比。
- 时间轴可叠加 TPS 与保持率折线，与现有耗时折线并列。
- 现有 `cacheRead ÷ 本轮 prompt` 保留并改名为「缓存占本轮 prompt」，与保持率并列、不混用。
- 子代理的紧凑报告补 TPS 与前缀保持率两行，使不同模型的子代理可以横向对比。
- 中英文报告同口径；缺 usage、无参照请求、样本不足时显示 `—`，不输出 `NaN` 或 `Infinity`。

## 非目标

- 不展示 TTFT、纯解码 TPS、推理与回答的 TPS 拆分：会话条目没有流式 token 时间戳，`durationMs` 是从请求发出到最后一个事件的整次时长，无法拆分。基于回归的解码速度估算不做，理由同上。
- 不内置各服务商的缓存有效期或价格表：空闲时长只作为提示展示，成本只用该请求自身的用量单价估算。
- 不做跨 session、跨报告的对比，不做新的命令行选项。
- 不改用量聚合范围（账本含全部条目，步骤只含当前分支）、`--short` 的正文剥离规则与降级链。
- 不升级报告与 payload 的 schema 版本，只追加字段。

## 反目标

- 把 TPS 写成或暗示成"解码速度"。报告里的 TPS 一律是 `输出 token ÷ 整次请求时长`，含首个 token 之前的等待。
- 把归因写成确定结论。归因是启发式：只陈述会话里发生了什么，服务商侧的逐出、网关路由、缓存块粒度不在可见范围内。
- 两个缓存口径共用"命中率"一个词。保持率与缓存占 prompt 比例必须各自有专名。

## 约束

- 单 HTML、离线、严格 CSP、无 `eval`、无外部资源；不新增依赖。
- 页面必须容忍 JS 不执行：新卡片与工具栏是静态 HTML，时间轴默认视图不带折线。
- 所有可见文本来自词典，en / zh 键集完全相同（现有测试强制）。服务端渲染的文本节点带 `data-i18n` 与 `data-i18n-params`，客户端重绘的文本走 `say()`。
- 不把内部 id（分类 id、分组 id、事件 kind、归因 kind）泄漏到可见文本。
- 数值缺失去向 `—`；全文档不得出现 `NaN`（现有守门测试）。

## 口径

以下常量与定义是报告的中英文共同口径。

### 逐请求扩展

每个步骤（当前分支上的一次模型请求）新增：

- `model`：`provider/model` 引用，取自 assistant 消息的 `provider` 与 `responseModel ?? model`，格式与用量账本的按模型键一致。消息缺这两个字段时省略，汇总时归入"未知模型"一行。
- `actual.nonCachedCost`：`usage.cost.input + usage.cost.cacheWrite`，即该请求未命中部分的全价与写入成本之和。

`durationMs`、`actual.prompt`、`actual.output`、`actual.cacheRead`、`actual.cacheWrite`、`actual.cost` 沿用现有定义。

### 前缀保持率

参照请求是当前分支上的上一个请求。只对同时满足以下条件的请求求值：本请求与参照请求都有 usage，且可复用量大于 0。

```
reusable  = min(参照请求 prompt, 本请求 prompt)
cacheRead = min(本请求 cacheRead, reusable)
retention = cacheRead ÷ reusable            // 恒在 0–1 之间
lost      = reusable − cacheRead            // 未命中 token
```

- 取小截断：compaction 或分支切换后本请求可能比参照请求短，此时可复用量以本请求为限。
- 超过 100% 截断：部分服务商把上一轮输出也计入命中，`cacheRead` 可能大于参照 prompt。
- 会话的第一次请求没有参照，不求值，不计入保持率与未命中的汇总。它的 `cacheRead` / `cacheWrite` 计入缓存读 / 写总量与「写入是否上报」的判断。
- 加权保持率 = Σ`reused` ÷ Σ`reusable`，只对求值过的请求求和。`reused` 是截断后的命中量，原始值仍在 `actual.cacheRead`。

**未命中成本**：`lost × 单价`，单价 = `nonCachedCost ÷ (prompt − cacheRead)`，分母为 0 或单价为 0 时为 `null`。汇总成本是事件列表里所有可估算事件的成本之和；没有任何一条可估算时为 `null`。未进入事件列表的请求（包括有单价的完全命中）不参与成本汇总，避免把未知的正丢失成本变成 0。成本一律标注"估算"。

### 分档

| 档 | 条件 |
|---|---|
| 命中 | `retention ≥ 0.95` |
| 部分命中 | `0.05 ≤ retention < 0.95` |
| 未命中 | `retention < 0.05` |

### 未命中事件

满足 `retention < 0.95` 且 `lost ≥ 1024` token 的求值请求进入事件列表，按请求顺序排列，最多展示 50 行，超出部分登记为 `rows` 截断条目（`actual` 为被截断的行数，与说明文字的口径一致）。

归因对每个事件独立检测，全部命中者都列出：

| 归因 | 检测 |
|---|---|
| 换模型 | 本请求与参照请求的 `model` 不同，或两者之间有 `model_change` 条目 |
| system prompt 变更 | 两者的 `system.base` 或 `system.sections` 不同 |
| 工具定义变更 | 两者的 `system.tools` 的名称顺序或定义不同 |
| compaction | 两者之间有 compaction 条目 |
| context edit | 两者之间有 `context_edit` 条目 |
| 分支切换 | 两者之间有 `branch_summary` 条目 |
| 请求前空闲 | 本请求发出时刻减去会话内（任意分支）此前最后一次请求的结束时刻，≥ 5 分钟。结束时刻是该请求的 `timestamp + durationMs`；它没有有效时长时，空闲时长记为未知，不触发此归因 |

"之间"指时间戳落在 `(参照请求 timestamp, 本请求 timestamp]`。以上都不成立时显示「会话侧未发现原因」。

**cacheWrite 是否上报**：按模型统计，该模型所有带 usage 请求的 `cacheWrite` 全为 0 记为"未上报"，有非零值记为"已上报"，没有带 usage 的请求时为 `null`。首请求与未求值的请求都参与判断。全为 0 也可能是协议本身没有写入上报，文案统一用"未上报"。

**缓存读 / 写总量**：当前分支上所有带 usage 请求的 `cacheRead` 与 `cacheWrite` 之和。它与总览里的账本口径不同：账本含 compaction、工具子调用与其它分支的用量。

### TPS 统计样本

逐请求 TPS 沿用 `输出 ÷ (durationMs ÷ 1000)`，输出或时长非正数时无值。

**请求样本**：当前分支上带 usage 且 `durationMs` 为正的请求。所有速度统计（请求数、输出、模型时间、加权 TPS、各分位数）都只在样本上计算；没有 usage 的请求输出未知，时长为 0 或无效的请求算不出速率，都不进样本。速度卡的徽章是样本量。

**加权 TPS** = 样本内 Σ输出 ÷ Σ模型时间，任一为 0 时无值。它与耗时卡的总 TPS 不同：总 TPS 的分母含没有 usage 的请求的时长，口径保持不变。

最近 / 中位 / 最快 / 最慢请求 TPS，以及各分解表里的「TPS 中位数」，只统计样本内输出 ≥ 256 token 的请求（下称合格样本）。小输出请求的 TPS 主要反映首 token 之前的等待，混入后量不到模型速度。

### 上下文大小分桶

按 `actual.prompt` 分五档：`< 25k`、`25k–50k`、`50k–100k`、`100k–200k`、`≥ 200k`，左闭右开。只展示非空档。

### 命中与未命中分组

求值过的请求按分档归入「命中」（≥ 0.95）与「未命中」（< 0.95）。未求值的请求两组都不进。

## 已考虑的方式

**前缀缓存**

1. 只加汇总数字（保持率、未命中 token）。改动最小，但定位不了是哪次请求丢的、丢在什么上。
2. 汇总 + 未命中事件归因列表 + 时间轴折线（选定）。逐步骤重建里已有每个请求的 system / tools 快照，事件流里已有 compaction、context edit、分支、换模型的时间戳，时长计算里已有请求起止，归因不需要新数据。
3. 独立的逐请求缓存热力图或时间线。信息量最大，但要新增图表类型与整行布局；时间轴折线已能表达趋势，逐请求表已能表达明细。

**请求 TPS 的样本**

1. 全部请求。小输出请求把中位与最慢拉成 prefill 的读数。
2. 只统计输出 ≥ 256 token 的请求（选定）。逐请求表仍然列出每一次请求。
3. 用多个请求回归出 prefill 与解码两个系数。结果依赖样本量与输出分布，无法验证，不报。

**现有缓存口径**

1. 删除，只留保持率。丢失"本次 prompt 有多少走了缓存"这个计费视角。
2. 保留并改名（选定）。两个口径回答不同问题，并列展示。

## 设计

### 数据

新增三个计算模块，都在 `computeTiming` 之后运行，把结果写回 `Step` 并汇入报告：

- `src/session/cache.ts`：`computePrefixCache({ entries, steps, events })`，求值每个请求并写回 `step.prefixCache`，返回 `PrefixCacheReport`。报告字段 `cache`。
- `src/session/speed.ts`：`computeSpeed({ steps })`，按模型、按分桶、按命中与否统计，返回 `SpeedReport`。报告字段 `speed`。
- `src/session/timing.ts`：请求 TPS 四项改为只取合格样本；`averageModelMs`、`p95ModelMs` 的样本不变。

类型要点：

```
PrefixCacheSample  { reusable, reused, retention, lost, lostCost: number | null,
                     idleMs: number | null, causes: PrefixCacheCause[] }
PrefixCacheEvent   { stepIndex, referenceIndex, sample }
PrefixCacheModelRow { model, requests, evaluated, retention, fullHits, partialHits, misses,
                      lostTokens, lostCost, cacheReadTokens, cacheWriteTokens, cacheWriteReported }
PrefixCacheReport  { evaluated, fullHits, partialHits, misses, reusedTokens, reusableTokens,
                     retention, lostTokens, lostCost, cacheReadTokens, cacheWriteTokens,
                     cacheWriteReported, byModel, events }

// requests 是样本量；medianTps 只取合格样本，无合格样本时为 null
SpeedStats  { requests, output, modelMs, weightedTps, medianTps, medianModelMs, p95ModelMs }
SpeedReport { byModel: Array<{ model } & SpeedStats>, byPromptBucket: Array<{ bucket } & SpeedStats>,
               byCacheState: { hit: SpeedStats | null, miss: SpeedStats | null } }
```

`PrefixCacheCause` 为 `model | system | tools | compaction | contextEdit | branch | idle`。空闲时长的计算复用时长模块的请求起止（任意分支的 assistant 消息），以导出函数或入参的方式共享，不复制实现。

统计函数（分位数、合格样本过滤、加权 TPS）只写一份，`computeTiming`、`computeSpeed`、`computePrefixCache` 共用。

### 前缀缓存卡

`id="cache"`，标题「前缀缓存」/ "Prefix cache"，`span-6`，导航锚点 `anchor.cache`。

五个指标块，沿用 `.throughput-grid`：

| 指标 | 值 | 副文 |
|---|---|---|
| 前缀保持率 | 加权保持率 | `{n} 次请求有参照` |
| 命中 / 部分 / 未命中 | 三个请求数 | 三段堆叠条（命中绿、部分黄、未命中红） |
| 未命中 token | Σ`lost` | `占可复用 {p}%` |
| 未命中成本（估算） | Σ`lostCost` | `按各请求未缓存单价` |
| 缓存写入（当前分支请求） | 徽章「写入已上报」或「写入未上报」 | `读 {read} · 写 {write}`，为当前分支请求的总量 |

- **按模型**表（仅会话内出现两个及以上模型时渲染）：模型 | 请求 | 保持率 | 命中 / 部分 / 未命中 | 未命中 token | 写入。写入列全为 0 时显示「未上报」徽章。
- **未命中事件**列表，每行：时间 · `T# · S#` · `可复用 → 命中（保持率%）` · `未命中 token · 估算成本` · 归因徽章。行带 `data-locate-step`，点击定位到该请求。空闲归因显示空闲时长，换模型归因显示目标模型。
- 口径说明（`dim` 段落）：保持率的定义与取小截断；部分命中可能来自服务商的缓存块粒度；归因是会话侧的启发式。
- 没有任何带 usage 的请求时只渲染一条空状态说明。

### 速度卡

`id="speed"`，标题「速度分解」/ "Speed breakdown"，`span-6`，导航锚点 `anchor.speed`，卡头徽章为参与统计的请求数。

三张小表：

| 表 | 列 | 渲染条件 |
|---|---|---|
| 按模型 | 模型 · 请求 · 输出 · 模型时间 · 加权 TPS · TPS 中位数 · P95 延迟 | 两个及以上模型 |
| 按上下文大小 | 区间 · 请求 · 加权 TPS · TPS 中位数 · 延迟中位数 | 至少一档非空 |
| 命中 vs 未命中 | 分组 · 请求 · 加权 TPS · TPS 中位数 · 延迟中位数 | 至少一组有请求 |

说明段：TPS = 输出 token ÷ 整次请求时长（含首个 token 之前的等待）；中位数只含输出 ≥ 256 token 的请求。没有带 usage 的请求时只渲染空状态说明。

### 耗时卡

- 逐请求表改名「逐请求明细」，列：请求 ·（模型，仅多模型时）· prompt · 缓存保持率 · 未命中 token · 输出 · 模型时长 · TPS。未求值的请求保持率与未命中两列显示 `—`。
- 表格行带 `data-locate-step`，点击定位到该请求；行高亮为可点击。
- 行数上限与时间轴一致（4000，取最近的请求），超出登记 `rows` 截断条目。
- 指标网格的四个请求 TPS 按合格样本计算，表下说明改为列出全部三条排除规则（无 usage、非正数时长、输出不足 256）。

### 时间轴

工具栏在「耗时」后追加两个开关：「TPS」与「缓存」。三者都是独立布尔开关，可同时叠加，各画一条折线：

| 折线 | 颜色 | 每个柱位的取值 | 纵轴 |
|---|---|---|---|
| 耗时（现有） | `--warn` | 步骤 `activeMs`；轮次为求和 | 归一化到可见柱位的最大值 |
| TPS | `--accent` | 步骤 `tps`；轮次为样本内 Σ输出 ÷ Σ时长 | 同上 |
| 缓存 | `--ok` | 步骤 `retention`；轮次为 Σ`reused` ÷ Σ`reusable` | 固定 0–100% |

无值的位置断开折线。折线下方有一行图例（色块 + 名称），任一开关打开时显示，默认隐藏。客户端与静态 HTML 都不画点、不加 `title`，精确数值看逐请求表。

payload 的每个步骤追加六个字段：`out`（输出 token，无 usage 时为 0）、`sp`（是否在请求样本内，1 或 0）、`tps`（已按有效性规则算好，或 `null`）、`ret`（保持率或 `null`）、`re` 与 `ru`（截断后的命中量与可复用量，供轮次聚合）。`turnBuckets` 同步累加 `out`、`durMs`（只累加样本内的步骤）、`re`、`ru`。`schema` 保持 2。

### Agent 家族

紧凑子报告（`<details data-child-report>`）的键值表追加两行：TPS、前缀保持率，取自子报告自己的 `timing` 与 `cache`。

### 页面结构与 i18n

导航与栅格顺序：总览 · Token 构成 · 耗时 · 速度分解 · 前缀缓存 · 当前上下文 · 时间线 · ……。速度分解与前缀缓存各 `span-6`，同排，位于耗时之后、当前上下文之前。无子代理时导航为 11 项，有子代理 12 项。

改名的现有键（键名不变，只改文案）：

| 键 | 新文案（zh） | 新文案（en） |
|---|---|---|
| `kpi.cacheHit` | 缓存占本轮 prompt | Cached share of prompt |
| `tokens.cacheHitChip` | 缓存占 prompt {p}% | cached share {p}% |
| `table.cacheHit` | 缓存占比 | Cached share |
| `detail.cache` | 缓存占 prompt {p}% | cached share {p}% |
| `timing.requests` | 逐请求明细（{count}） | Per-request detail ({count}) |

新增键前缀：`anchor.speed`、`anchor.cache`、`cache.*`（标题、指标、表头、归因徽章、说明、空状态）、`speed.*`、`toggle.tps`、`toggle.cache`、`timing.requestPrompt`、`timing.requestCache`、`timing.requestLost`、`family.tps`、`family.retention`。

## 验收

- `tests/cache.test.ts`：保持率的取小截断与 100% 截断；首请求与参照请求无 usage 时不求值；首请求的 `cacheWrite` 计入总量与上报判断；分档边界（0.95、0.05）；事件阈值（1024 token）；七种归因各自触发与「未发现原因」；空闲归因用任意分支的最后一次请求，该请求没有有效时长时不触发；成本单价缺失时为 `null`；按模型行与写入是否上报；空输入不产生 `NaN`。
- `tests/timing.test.ts`：请求 TPS 四项只取输出 ≥ 256 的样本；无合格样本时为 `null`；加权 TPS 与延迟样本不受影响。
- `tests/speed.test.ts`：无 usage 或时长非正的请求不进样本；按模型、按分桶（边界值 25k、50k、100k、200k 归属左闭右开）、命中与未命中三组统计；未求值请求不进命中分组。
- `tests/render-cards.test.ts`：前缀缓存卡的五个指标块、堆叠条、事件行的 `data-locate-step` 与归因徽章、按模型表的条件渲染、写入未上报徽章；速度卡三张表的条件渲染与 `—`；逐请求表的新列与行属性；改名的四处文案。
- `tests/render-timeline.test.ts`：工具栏含 TPS 与缓存开关；图例默认隐藏。
- `tests/runtime.test.ts`：`buildTimeline` 在打开 TPS、缓存开关时产出对应折线；轮次粒度下 TPS 与保持率按定义聚合；无值位置断开。
- `tests/render-document.test.ts`：导航 11 / 12 项，顺序正确。
- `tests/final-gates.test.ts` 与 `tests/i18n-keys.test.ts` 现有守门继续通过；新增归因 kind 不得出现在可见文本。
- 中文渲染用例覆盖两张新卡的标题、表头与归因徽章。
- README 与 README.zh 同步：报告内容表增加两行并更新耗时行，数据语义增加「前缀缓存」与「吞吐」两小节。

## 留给实现者

- 三张速度表的列宽、事件行的栅格列宽与徽章换行方式。
- 归因徽章是否附带细节（变更的分区名、工具数量），以及 detail 的 i18n 参数形式。
- 请求起止的共享方式（从时长模块导出，或由报告组装层算一次后分别传入）。
- 逐请求表的列顺序在窄屏下的折行策略。
- 是否在选中步骤的详情面板里追加保持率与 TPS。

## 取舍记录

- **参照请求取当前分支的上一个请求，而不是时间上的上一个请求**：回退到更早的节点再发消息时，新请求的前缀延伸自回退点之前的那个请求；时间上的上一个请求属于被放弃的分支，它的长度不是可复用量的上界。
- **可复用量取小截断**：compaction 之后本请求短于参照请求，超出本请求的部分从未发出，不算未命中。此时保持率的含义是"本次 prompt 里有多少是新的"，归因到 compaction。
- **换模型的请求照常求值并计入汇总**：换模型后旧前缀按全价重算是真实成本，不是统计噪音，用归因解释而不是剔除。
- **速度统计只用带 usage 且时长为正的请求，总 TPS 口径不动**：没有 usage 的请求输出未知，计入只会压低分组速率；总 TPS 是既有口径，不因新增的分解表而改义。两者在有这类请求时会略有差异，说明文字点明。
- **上一请求没有有效时长时不给空闲归因**：时长缺失时无论怎么估算都会错一半，而错误的「请求前空闲」会把丢失误导到缓存过期上；不给归因只会留下「会话侧未发现原因」。
- **事件阈值 1024 token**：过滤掉服务商缓存块粒度带来的零星缺口，同时保留小 prompt 下的真实丢失。
- **请求 TPS 只统计输出 ≥ 256 的请求**：这是为了剔除"整次时长几乎全是等待"的请求，不是对解码速度的估计，说明文字照此表述。
- **未命中成本只用该请求自身的单价**：不内置价格表，报告不替服务商报价；单价缺失时显示 `—` 而不是 0。
- **两个缓存口径并列而不是替换**：保持率回答"前缀还在不在"，缓存占 prompt 回答"这次按缓存价计了多少"，删掉任何一个都会让另一类问题无法回答。
- **时间轴折线用独立开关而不是单选**：耗时、TPS、保持率三者对照着看才有意义，单选会迫使读者反复切换。

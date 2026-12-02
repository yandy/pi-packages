# pi-sandbox：主动提权双轨令牌桶设计

日期：2026-11-30
状态：已批准，已实现
前置设计：`2026-10-02-denial-first-escalation-design.md`、`2026-09-29-process-sandbox-design.md` §7、`2026-09-30-escalation-approval-forwarding-design.md`

## 1. 意图

允许模型在已经知道原调用需要更宽权限时直接申请一次性提权，不再为了取得 denial 记录而故意先失败一次。同时限制无 denial 的主动审批频率，避免防御性提权造成弹窗轰炸。

denial 从唯一准入条件改为快速通道：真实拒绝后的原样重试不受主动提权额度限制；无 denial 的请求使用进程级令牌桶。

## 2. 目标、非目标与反目标

### 目标

- 无 denial 的严格更宽请求可以直接进入现有一次性用户审批。
- 真实 denial 后的同类重试始终可进入审批，不被主动提权额度耗尽阻塞。
- 同一 pi 进程内父会话与所有子会话共享主动提权额度，限制用户总的审批打扰。
- 无额度时按当前 effective mode 执行原调用，并给模型明确的限流反馈。
- 提示词、结果标记和双语文档与运行时语义一致。

### 非目标

- 不改变 Allow once、Deny、取消、无通道 fail-closed、Deny 可选理由或一次性权限语义。
- 不改变 `/permission`、effective mode 优先级、同档免审批、非法目标报错或 denial 账本粒度。
- 不新增配置项、持久化状态、定时器或跨进程共享。
- 不自动批准任何调用，不把限流器当作权限边界。

### 反目标

- 不用统一限流器阻塞真实 denial 后的必要重试。
- 不按会话分桶，使并发子代理可以成倍放大审批频率。
- 不在 Allow、Deny 或取消后退还主动额度。
- 不通过改写命令、缓存搬迁或其他沙箱绕行消化限流失败。

## 3. 方案比较

### A. denial 快速通道 + 主动提权令牌桶（采用）

有匹配 denial 时走现有快速通道；无匹配 denial 时才消耗主动额度。必要重试不受额度影响，主动审批仍有全局频率上限。

### B. 所有提权共用一个令牌桶

所有严格更宽请求统一扣额度。主动请求可能耗尽额度并阻塞真实 denial 后的重试；为必要重试增加豁免后仍会形成双轨语义，因此不采用纯令牌桶。

### C. 每会话主动提权令牌桶

只限制主动请求，但父子会话各自计数。会话隔离较好，却会让总审批量随子代理数量增长，不符合限制用户审批打扰的目标。

## 4. 准入语义

严格更宽请求按以下顺序处理：

| 条件 | 行为 | 主动额度 |
|---|---|---|
| 本会话存在同 kind 的未消费 denial | 消费 denial，进入既有审批通道 | 不消耗 |
| 无匹配 denial，无可用审批通道 | 既有 `no approval channel` 错误，nothing executed | 不消耗 |
| 无匹配 denial，有通道且令牌充足 | 同步扣 1 个令牌，进入既有审批 | 消耗 1 个 |
| 无匹配 denial，有通道但令牌不足 | 不弹窗，按 effective mode 执行，返回限流标记 | 不消耗 |

补充约束：

- 主动请求实际进入审批即扣额度；Allow、Deny、取消和审批异常结算均不退还。
- 同档请求和非法目标不进入限流器，保持现有返回与校验顺序。
- 不匹配的 denial 记录不得被主动请求消费。例如只有 `operation` 记录时，`command` 请求可走主动通道，且该 `operation` 记录仍保留。
- 直接 UI 通道不要求 sessionId；拿不到 sessionId 但有可用 UI 时仍可主动申请。denial 快速通道仍严格要求 sessionId 与同 kind 记录。
- 限流发生在 `await` 审批之前，令牌检查与扣除必须是同步原子步骤，避免并发请求超额进入审批。

## 5. 令牌桶

新增 `src/proactive-escalation-limiter.ts`，固定参数：

```ts
const CAPACITY = 3;
const REFILL_MS = 5 * 60 * 1000;

interface ProactiveEscalationLimiter {
  tryConsume(): boolean;
}
```

- 初始 3 个令牌；每次成功 `tryConsume()` 扣 1 个。
- 每经过 5 分钟补充 1 个，允许小数累计，最多 3 个。
- 惰性按 `Date.now()` 结算，不创建定时器；时钟回退时负 elapsed 按 0 处理。
- 工厂接收 `now: () => number` 以便测试注入逻辑时钟；生产单例使用真实时钟。
- 单例挂在 `globalThis[Symbol.for("@yandy0725/pi-sandbox:proactive-escalation-limiter")]`，跨 jiti 实例共享。
- 桶随进程存活；session shutdown、session 替换和子会话 disposed 均不重置。测试使用专用 reset 函数清理全局槽位。
- 不落盘，进程重启后重新从 3 个令牌开始。

## 6. `resolveCall` 与结果契约

保留参数归一化、配对校验、effective mode 解析与 `approveEscalation`。严格更宽请求改为：

1. 先尝试消费同 session、同 kind 的 denial；命中则直接审批，不读取主动桶。
2. 未命中时解析一次审批通道；无通道交给 `approveEscalation` 产生既有 fail-closed 错误，不扣令牌。
3. 有通道时同步 `tryConsume()`；失败则返回当前 effective mode 与限流状态，成功则用已解析通道审批。

`ResolvedCall` 的 `ignoredEscalation` 改为 `rateLimitedEscalation: boolean`，不再保留含义已过时的名称。bash、write、edit、powershell 在限流且宿主返回结果时追加 `proactiveEscalationRateLimitedMarker(mode)`（bash 非零退出同样返回结果）；原有一次性批准标记不变。主动轨的扣款提醒见 `2026-12-02-proactive-escalation-budget-reminder-design.md`。

限流标记必须明确：未显示审批、调用已按当前档执行、不得主动重试或改写绕行；若受限调用返回 denial marker，则可原样重试一次并进入快速通道。

## 7. 模型可见规则

### 工具 description

三个工具共用以下 `SANDBOX_NOTE`，三条合计 540 字符，保持既有 560 字符预算：

> Sandbox: omit escalation (or JSON null) by default; workspace-write covers the workspace and OS temp dir. Escalate narrowly with justification; proactive requests are rate-limited.

### 全局 guideline

`ESCALATION_GUIDELINE` 必须同时说明：

- 只有已经知道原调用需要更宽权限时才申请，不得防御性附加提权参数；
- 主动审批有限流；
- denial 后原样重试一次，使用最小更宽档位和具体 justification，且不消耗主动额度；
- 主动提权限流后按当前档继续，不得改写命令绕过沙箱；
- Deny 或无通道时停止并解释。

不向模型暴露容量、补充周期或剩余额度。缓存搬迁禁令继续位于提权协议之前。现有三通道总预算 4800 与单条 guideline 700 字符上限保持不变；若新文案超预算，缩短文案而不是提高预算。

## 8. 安全与生命周期

- 限流器只决定是否显示主动审批，不直接提升权限；实际提升仍只由逐字 `Allow once` 产生，且仅覆盖当次调用。
- 无额度与无通道都保持 fail-closed：前者按较窄档执行，后者什么都不执行。
- denial 快速通道是可用性保障，不是对恶意模型的总弹窗上限；威胁模型仍是防误用与审批轰炸，用户审批保持最终边界。
- 进程级共享防止同进程子代理分桶绕行；跨进程子代理各有桶，且其既有无父通道 fail-closed 语义不变。
- `globalThis` 可被同进程扩展篡改，沿用 denial ledger 与 escalation broker 的既有威胁模型。

## 9. 验收标准

- 单元测试覆盖初始容量、4 连发仅前 3 次成功、5 分钟补 1、容量封顶、时钟回退与全局单例。
- `resolveCall` 测试覆盖主动 Allow/Deny/取消扣款、无 UI 不扣款、同档与非法目标不扣款、无 sessionId 的直接 UI 主动审批、跨会话共享、并发不超支。
- denial 测试覆盖空桶仍放行、优先于主动桶、kind 隔离与不匹配记录保留。
- 工具级测试覆盖限流后 confined 执行与标记、真实 denial 后空桶重试、子代理主动审批转发及 disposed 后无通道。
- 提示词测试覆盖双轨措辞、规则顺序、560/4800/700 字符预算；不再出现“Never send escalation fields before a denial”或旧 ignored 标记。
- README 中英双份和受影响的既有 spec 指向当前双轨语义。
- `pnpm --filter @yandy0725/pi-sandbox test`、`typecheck`、`lint` 全部通过。

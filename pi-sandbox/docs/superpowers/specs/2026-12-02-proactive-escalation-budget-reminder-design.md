# pi-sandbox：主动提权扣款提醒设计

日期：2026-12-02
状态：已批准，已实现
前置设计：`2026-11-30-proactive-escalation-rate-limit-design.md`、`2026-10-02-denial-first-escalation-design.md`

## 1. 意图

主动轨每扣除一个令牌，发起请求的模型都必须知道三件事：令牌已扣除、令牌不退还、主动审批有限流。
批准、拒绝、取消与审批异常结算一视同仁。

此前只有批准路径经一次性批准标记间接体现「用过主动额度」；拒绝与取消走 throw，模型无从得知
额度已被消耗，容易把被拒绝的请求当成「没花代价」再试一次。

## 2. 目标、非目标与反目标

### 目标

- 主动轨每扣 1 个令牌，发起请求的那个会话的模型在下一次 provider 请求里看到一条提醒。
- 提醒只作用于请求，不写入会话，不随历史累积。
- provider 报错或用户中断之后提醒不丢；每次扣款恰好提醒一次。
- 不触发轨道不注入：denial 快速通道、被限流、无审批通道、同档请求、非法目标。

### 非目标

- 不改工具 description、`promptGuidelines` 与任何结果 / 错误标记。
- 不改令牌桶参数、准入顺序与审批协议。
- 不新增配置项，不落盘，不创建定时器。
- 文案不暴露容量、补充周期或剩余额度。

### 反目标

- 不把提醒写进工具结果或会话条目：每次主动审批都会在上下文里永久多一份。
- 不用进程级状态保存待发标记：会话之间会串扰。

## 3. 方案比较

### A. `context_with_system` 事件注入一次性 user 消息（采用）

每次 provider 请求前触发，返回的消息列表只作用于本次请求。批准、拒绝、取消、抛错之后都还没有发出
下一次请求，所以一个「扣款即置位」的标记能统一覆盖全部结算结果。

### B. 在工具结果或错误文本里追加标记

拒绝与取消走 throw，没有结果可追加，需要另建一套错误协议；写进结果的部分随会话持久累积。

### C. 只靠常驻规则声明

常驻规则是政策声明，不是事件反馈；模型无法从它得知「刚才那一次扣了」。

## 4. 宿主契约

按 pi 1.5.0 核实（本包 `peerDependencies` 下限）：

- `context` 与 `context_with_system` 事件在 agent 主循环每次 provider 请求之前触发：`streamAssistantResponse` →
  `transformContext` → 扩展 runner 的 `emitContext`。两类 handler 的返回都只影响本次请求，不写 session。
  标题生成、压缩等旁路模型调用不经过这里。
- `context` 的 handler 只看到不含 system 消息的会话；它一旦返回改动后的列表，宿主会把所有 system 消息
  （含工具中途变更时插入的更新）回放折叠成一条头部消息，带提醒的那次请求因此失去已缓存的前缀。
  `context_with_system` 的 handler 收到含 system 消息的完整会话，返回的列表原样发出。
- 注入点因此是 `context_with_system`：把新消息追加在列表末尾 `[...event.messages, note]`，
  既有消息（含中途的 system 更新）的位置与内容不变，前缀缓存不受影响。
- `message_end` 在每条 assistant 消息完成时触发；`message.stopReason` 为 `error` 或 `aborted`
  表示这次响应没有正常完成，模型没有产出可用回复。
- 扩展工厂对每个会话各调用一次，父子会话各自持有工厂闭包里的状态。

## 5. 设计

### 5.1 扣款登记

`resolveCall` 在 `tryConsume()` 返回 `true` 之后、`await approveEscalation` 之前，同步调用
`deps.onProactiveTokenConsumed?.()`。这是「令牌已被扣除」的唯一通知点：登记发生在审批之前，
所以 `approveEscalation` 无论是返回还是抛出，登记都已完成。

同档请求、非法目标、denial 快速通道、无通道、令牌不足都不走到这一行，因此不登记。

### 5.2 待发标记

`index.ts` 的每次 activate 持有一个会话级闭包变量：

| 事件 | 行为 |
|---|---|
| `onProactiveTokenConsumed` | 置位 |
| `context_with_system` | 已置位 → 末尾追加一条提醒；未置位 → 不返回消息 |
| `message_end`（assistant，`stopReason` 不是 `error` / `aborted`） | 清除 |

时序：assistant 消息发起工具调用 → 工具执行并扣款（置位）→ 下一次 provider 请求带提醒 →
assistant 消息正常完成（清除）。清除放在 assistant 完成而不是放在注入时，是为了让 provider 报错后的
重试请求、用户中断后的下一次请求仍然带着提醒；两条正常完成的 assistant 消息之间只有一次
provider 请求，所以每次扣款恰好提醒一次。

同一个 assistant 回合里并发多笔主动请求只置位一次，合并成一条提醒。一笔回合里既有扣款又有被限流的
请求时，被限流的那笔在自己的结果里带限流标记，提醒的措辞只针对实际进入审批的请求。

两个 handler 都不读取 `ctx`：会话替换或 reload 之后 `ctx` 的取值器会抛 stale 错误，提醒不依赖它。

### 5.3 文案

常量函数 `proactiveTokenConsumedReminder()` 位于 `src/escalation.ts`，与其余模型可见标记同处。

## 6. 模型可见规则

提醒逐字如下，以 XML 标签包裹并声明不是用户消息（注入的角色是 `user`，没有框定语会被当成用户改口）：

```
<sandbox-escalation-budget>
Automatic note from pi-sandbox, not a user message. Each proactive escalation request that entered approval
spent one token from the process-wide proactive-approval budget (rate-limited ones spent none). Tokens are
never refunded, whatever the user answered, and the budget is rate-limited: once it is empty, proactive
requests show no prompt and run under the current mode. Retrying after a real denial marker spends none of it.
</sandbox-escalation-budget>
```

与常驻规则有意重叠：常驻规则声明政策，提醒把政策绑定到刚发生的那次扣款上。

## 7. 安全与生命周期

- 提醒只传递信息，不授予任何权限；提权仍只由逐字 `Allow once` 产生。
- 待发标记随 activate 闭包回收：会话结束、reload、会话替换之后自然清空，无需清理钩子，也不落盘。
- 子会话扣的令牌由子会话自己的 `context_with_system` handler 注入，提醒发给实际发起请求的模型；
  弹窗仍按既有规则转发到父会话。

## 8. 附带更正：结果标记的追加边界

pi 1.5.0 起 bash 非零退出返回 `isError: true` 的结果而不是 throw，所以限流标记与批准标记
同样随非零退出的结果下发。拿不到标记的只有 throw 路径：abort、timeout、`SANDBOX_UNAVAILABLE`、
Windows 上的 bash 拒绝壳、write / edit 的围栏拒绝（`FenceDenialError` 自带拒绝标记与提权提示），
以及工具自身抛出的其它错误（例如 edit 找不到 `oldText`）。

## 9. 验收标准

- `escalation.test.ts` 逐字钉住提醒文案。
- `tools.test.ts`：主动轨 Allow / Deny / 取消 / 审批异常各登记一次；denial 快速通道、被限流、
  无通道、同档、非法目标不登记。
- `index-smoke.test.ts`：经扩展工厂走通「扣款 → 下一次 `context_with_system` 在末尾多一条 user 消息，
  含中途 system 更新的原有消息原样保留 → assistant 以 `stop` / `length` 正常完成后不再带」；注入之后请求
  以 `error` / `aborted` 结束、或完成的是非 assistant 消息时不清除；并发两笔扣款合并为一条；Deny 同样
  提醒；父子会话互不提醒；空会话只多一条；未扣款时不注入。
- bash 非零退出且被限流时结果为 `isError: true` 且仍带限流标记（钉住 §8）。
- `pnpm --filter @yandy0725/pi-sandbox test`、`typecheck`、`lint` 全部通过。

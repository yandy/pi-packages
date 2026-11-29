# Windows 工具链兼容性验证（#307 / #308 / #310）

## 环境与判据

- Windows x64 build 26300；Node 26.13.1（libuv 1.52.1）；pnpm 12.23.0；Git for Windows 2.53.0。
- 所有变体使用真实 Win32 API、真实独立 fixture；每次运行后删除 fixture，最终残留数为 0。
- N 是直接继承宿主令牌的正常对照。R 保留 restricting SID、Medium integrity，只授 capability DACL。I 不含 restricting SID、不使用 `WRITE_RESTRICTED`，只保留 Low integrity 对照。C 是当前实现。D 比 C 少新增 Everyone delete-deny。L 比 C 多一条 logon SID 的令牌默认 DACL full-access ACE。
- 原先无 restricting SID 但保留全部 flags 的令牌不能完成 DLL 初始化，因此不作为正常对照；N/I 使用上述有效路径。R 与 C 的比较分离 integrity，C 与 D/L 的比较分别分离 deny ACE 和默认 DACL。
- Node 同时读取 `spawnSync().error/status` 与异步 `spawn` 的 error/exit；Schannel 直接调用 `AcquireCredentialsHandleW`；MSYS 只执行 `sh.exe -c exit 0`。

## #308 / #310 变体矩阵

| 变体 | 同步 pipe | 异步 pipe | ignore 控制 | Schannel outbound | MSYS 初始化 |
|---|---|---|---|---|---|
| N | exit 0 | exit 0 | exit 0 | `0x00000000` | exit 0 |
| R | `EPERM` | `EPERM` | exit 0 | `0x8009030E` | `0xC0000142` |
| I | exit 0 | exit 0 | exit 0 | `0x00000000` | exit 0 |
| C | `EPERM` | `EPERM` | exit 0 | `0x8009030E` | `0xC0000142` |
| D | `EPERM` | `EPERM` | exit 0 | `0x8009030E` | `0xC0000142` |
| L | `EPERM` | `EPERM` | exit 0 | `0x8009030E` | `0xC0000142` |

真实 runner 的 fail-first e2e 同时报告了同步/异步 `EPERM`，两个 ignore 控制均为 exit 0。矩阵证明该行为不能通过 Low 标签、delete-deny 或额外 logon 默认 DACL 修复，因此目标成功断言未留在提交中。

## 命名管道双检查对照

C 与 L 的结果一致：

| 管道创建方式 | server/对象创建 | client 写打开 |
|---|---|---|
| 匿名管道 + 令牌默认 DACL | 成功 | 不适用 |
| 命名管道 + 默认安全描述符 | 成功 | Win32 5 |
| 命名管道 + logon SID full control | 成功 | 成功 |
| 命名管道 + Everyone full control | 成功 | 成功 |
| 命名管道 + temp capability SID full control | 成功 | Win32 5 |

这组结果区分了两趟检查：capability SID 只满足 restricting-SID pass，不能满足普通 SID pass；logon SID 与 Everyone 同时满足两趟。给**令牌**默认 DACL 再合并 logon SID（L）不改变命名管道的默认安全描述符，因此不能修复 libuv/MSYS 的管道。

## 当前结论

- **#308：需兜底。** 当前后端的默认命名管道 client 写打开被 restricted-token 双检查拒绝。通用根治需要管道创建者提供同时满足两趟检查的 DACL，或更换隔离后端；本仓不得通过 DLL 注入或 monkey-patch 第三方运行时伪造这条能力。
- **#310 Schannel：需兜底。** R 在 Medium 下仍失败，I 在 Low 下成功，说明 Low integrity 不是根因；restricting-SID 状态才是必要触发条件。没有证据支持继续增加 SID 或目录授权。
- **#310 MSYS：需兜底。** 与 Schannel 具有相同的 R/I/C/D/L 分组；默认 DACL 补丁不能修复 signal pipe。
- 本阶段只验证 TLS 与 MSYS 两个组成故障，没有读取凭据、调用凭据助手或执行远端写；不能据此声称完整 `git push` 已恢复。

## #307

isolated 变体矩阵与结论将在下一阶段追加。

# Windows 工具链兼容性验证（#307 / #308 / #310）

## 环境与判据

- Windows x64 build 26300；Node 26.13.1（libuv 1.52.1）；pnpm 12.23.0；Git for Windows 2.53.0。
- 所有变体使用真实 Win32 API、真实独立 fixture；每次运行后删除 fixture，最终残留数为 0。
- N 是直接继承宿主令牌的正常对照。R 保留 restricting SID、Medium integrity，只授 capability DACL。I 不含 restricting SID、不使用 `WRITE_RESTRICTED`，只保留 Low integrity 对照。C 是当前实现。D 比 C 少新增 Everyone delete-deny。L 比 C 多一条 logon SID 的令牌默认 DACL full-access ACE。
- 原先无 restricting SID 但保留全部 flags 的令牌不能完成 DLL 初始化，因此不作为正常对照；N/I 使用上述有效路径。R 与 C 的比较分离 integrity，C 与 D/L 的比较分别分离 deny ACE 和默认 DACL。
- Node 同时读取 `spawnSync().error/status` 与异步 `spawn` 的 error/exit；Schannel 直接调用 `AcquireCredentialsHandleW`；MSYS 只执行 `sh.exe -c exit 0`。
- MSYS 矩阵只接受原生 PowerShell 中的结果。Git Bash 父进程会持有 MSYS 共享对象，使 Low-only 对照受到既有对象影响；Node/Schannel 与 MSYS 因此分别运行并各自断言。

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
- **#310 Schannel：需兜底。** R 在 Medium 下仍失败，I 在 Low 下成功，排除 Low integrity 作为单独根因；本矩阵中只有带 restricting SID 的变体复现，但没有继续分离 restricting list 与相关 token flags。没有证据支持继续增加 SID 或目录授权。
- **#310 MSYS：需兜底。** 与 Schannel 具有相同的 R/I/C/D/L 分组；默认 DACL 补丁不能修复 signal pipe。
- 本阶段只验证 TLS 与 MSYS 两个组成故障，没有读取凭据、调用凭据助手或执行远端写；不能据此声称完整 `git push` 已恢复。

### Git 传输链路在受限模式下的可用范围（补充实测）

真实 runner、`workspace-write` 模式、临时工作区；`GIT_TERMINAL_PROMPT=0`：

| 命令 | 结果 |
|---|---|
| `git ls-remote https://github.com/<owner>/<repo>.git HEAD`（默认） | exit 128，`schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS` |
| 同命令 + `-c http.sslBackend=openssl -c credential.helper=` | **exit 0**，返回 HEAD SHA |
| 已知公开仓库 `git/git` 同参数（匿名对照） | **exit 0** |
| `C:\Windows\System32\OpenSSH\ssh.exe -V` | **exit 0** |
| `C:\Program Files\Git\usr\bin\sh.exe -c exit 0` | exit `0xC0000142`，`couldn't create signal pipe, Win32 error 5` |
| `git … push origin HEAD:refs/heads/<scratch>`（默认助手链） | exit 128；`sh.exe` signal pipe 失败后回退交互询问，被 `GIT_TERMINAL_PROMPT=0` 拒绝 |
| 同上但 `-c credential.helper=` | exit 128；无凭据来源，`could not read Username` |

结论：不需要凭据的 Git HTTPS 操作可以在受限模式下完成，因为 `credential.helper=` 清空助手列表后不再启动 MSYS shell。需要认证的操作（含 `push`）在受限模式下仍然失败：默认助手链被 MSYS signal pipe 阻断，清空助手后没有凭据来源。本次未读取任何凭据文件、未调用凭据助手完成认证、未产生远端分支；原生 OpenSSH 只能证明二进制可启动，用它完成认证未测试。

完整 `git push` 仍只能通过经批准的一次性 `danger-full-access` 完成。注意：在不受限会话（`danger-full-access`）里成功的 push **不能**作为该结论的证据。

## #307 pnpm 变体矩阵

每个变体、每个 linker 都使用只含 `@earendil-works/pi-ai@1.5.0` 的全新项目，运行 `pnpm install --ignore-scripts`。N 使用宿主全局 store；其余变体使用各自项目内的隔离 store。关键的 R/I 对照具有相同的 project-local store 形态，不把 store 位置作为根因。

| 变体 | isolated | hoisted 控制 |
|---|---|---|
| N | exit 0 | exit 0 |
| R | exit 0 | exit 0 |
| I | `0xC00000FD` stack overflow | exit 0 |
| C | `0xC00000FD` stack overflow | exit 0 |
| D | `0xC00000FD` stack overflow | exit 0 |
| L | `0xC00000FD` stack overflow | exit 0 |

- restricting SID 在 R 下不足以触发崩溃；Low-only 的 I 反而稳定复现，因此 #307 的触发机制是 **Low integrity**，不是 #308/#310 的 restricting-SID 机制。
- delete-deny（D）和额外 logon 默认 DACL（L）均不改变结果。
- 本实验没有取得 Rust 调用栈，不能进一步声称是 pnpm 的某个内部函数；isolated 与 hoisted 的行为差异是实测结论。

### 为什么不能直接移除 Low

在临时目录上验证普通授权根外写入与 Everyone-writable Medium 目录写入：

| 变体 | workspace | 普通根外目录 | Everyone-writable Medium 目录 |
|---|---|---|---|
| N | 允许 | 允许（正常宿主对照） | 允许 |
| R | 允许 | 拒绝 | **允许** |
| I | 允许 | 拒绝 | 拒绝 |
| C | 允许 | 拒绝 | 拒绝 |

R 虽修复 pnpm isolated，但会重新开放 Low 当前阻断的环境性写权限，因此不是安全修复。

**#307：需兜底。** 在当前约束下不修改完整性级别，不自动改写 linker；对 pnpm isolated 的原生崩溃码以及 pwsh 折叠后的 exit 1 提供准确分类与一次性提权。

## 兜底实现验收

- 新增独立 Windows 兼容性分类器，分别识别 Node piped spawn、Schannel/SSPI、MSYS signal pipe 和 pnpm isolated stack overflow；反向用例拒绝任意 EPERM、任意 Rust 崩溃、缺少 install 上下文的 pnpm 与不完整 MSYS 特征。
- `windows-acl` 通过 `compatibilityBackend` 显式选择该分类器；runner failure 优先，兼容命中只记一次 command denial，输出专用 compatibility 标记与一次性提权提示，不复用 file-access-denied 文案。
- 分类器 26 项测试通过；Node 特征限制在同一行，pnpm 仅接受实际 install 子命令与 #307 特定线程文本，排除 `pnpm exec` / `dlx` / `run` 和跨行拼接误报。分类器、confine 与 PowerShell 接线合计 59 项通过、1 项跳过。整个包 36 个测试文件通过、1 个跳过，637 个测试通过、28 个跳过。
- 真实 `pwsh -Command` 接缝回归使用临时 `pnpm.cmd` 产生 `STATUS_STACK_OVERFLOW`：pwsh 将原生状态折叠为 exit 1 后，仍输出专用 pnpm compatibility 标记、一次性提权提示并恰好记录一次 command denial。
- 未修改生产令牌、SID 列表、完整性级别或 ACL。完整 `git push` 未作为自动测试执行，因此不声明 #310 已在受限模式根治。
- 全仓 typecheck、lint、`check:dev-deps`、`check:host-deps` 与 `check:license` 全部通过。串行全仓测试 179 个测试文件通过、2 个跳过；2527 个测试通过、29 个跳过。

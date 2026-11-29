# Windows 工具链兼容性修复设计（#307 / #308 / #310）

## 目标

在 `windows-acl` 保持现有文件写边界的前提下，恢复三类常见工作流：

1. `pnpm install` 的 isolated 布局不再发生 `STATUS_STACK_OVERFLOW`。
2. Node `spawn` / `spawnSync` 能使用 piped stdio，vitest、jest、构建脚本因此可用。
3. Git 的 HTTPS 传输与凭据链不再被 Schannel、MSYS signal pipe 阻断。

无法在不扩大文件权限或引入新后端的情况下修复的项目，必须获得明确诊断、一次性提权入口和中英文文档；不得把兜底描述成根治。

## 非目标与约束

- 本变更不引入 AppContainer/MXC 新后端，不提高现有 Windows 版本下限。
- 不改变 `workspace-write` / `read-only` 的授权根，不把用户 SID、Authenticated Users 等加入 restricting list 来换取兼容性。
- 不自动改写项目的 pnpm `node-linker`，不强制安装或替换用户的 Node、pnpm、Git。
- 排查不读取凭据文件，不调用真实凭据助手，不执行远端写操作；`git push` 只作为最终经用户批准的一次性提权验收，不作为探针。
- 不为兼容任意第三方进程而注入 DLL、 monkey-patch Node API 或修改系统级命名管道安全配置。
- 所有 Win32 失败继续 fail-closed；实验变体不得进入发布路径。

## 已确认事实

| Issue | 本机受控结果 | 当前因果边界 |
|---|---|---|
| #307 | isolated + `--ignore-scripts` 在 `early-link-N` 以 `0xC00000FD` 崩溃；`append-only`、`RAYON_NUM_THREADS=1` 同样崩溃；`--force` 转到 `thread '<unknown>'` 崩溃；hoisted 安装 87 包成功 | 故障位于 isolated 物化/链接路径；不是 postinstall、reporter、并发数或 early-materializer 单点。三种沙箱机制尚未分离 |
| #308 | `spawn` 与 `spawnSync` 的 `stdio:'pipe'` 返回 `EPERM`，inherit/ignore 可用 | 默认 DACL 补丁没有消除故障。libuv 使用命名管道；Microsoft 文档规定默认命名管道 DACL 只给 Everyone 读访问，客户端写打开仍需单独定位 |
| #310 | `curl.exe` 与 `git ls-remote` 在 Schannel `AcquireCredentialsHandle` 返回 `SEC_E_NO_CREDENTIALS`；Git for Windows 的 `sh.exe` 在 signal pipe 初始化返回 Win32 5 | TLS 与 MSYS 是两个故障点。外部 restricted-token A/B 报告指向 restricting-SID 状态，但本仓仍需本地变体验证 |

现有 `setTokenDefaultDaclGrant` 只改变新对象的默认 DACL。匿名管道与命名管道必须分开测量，不能再用同一条注释同时解释两者。

## 方案比较

### A. 先做受限令牌/ACL 变体矩阵，再实现最小修复并补兜底（选定）

每种变体只改一个机制，使用临时 fixture 和公开只读探针。若能定位到可安全调整的令牌或 ACL 组成，就用真实 e2e 钉住修复；若某一症状在当前架构下不可修复，则只对该症状增加兼容性分类与提权兜底。

代价是需要一次沙箱外的本地实验；收益是不会把未经验证的 SID/ACE 放宽带进安全边界。

### B. 只做错误分类与文档

实现最小，能让 denial-first 提权覆盖这些间接失败，但 pnpm、Node 管道和 Git 在受限模式下仍然不可用。它作为 A 的兜底保留，不单独作为首选。

### C. 新增 AppContainer/MXC 后端

有机会绕开 restricted-token 的 Schannel 限制，但属于独立项目：需要新的能力模型、对象命名空间和完整验收。当前实测 Node 26.13.1 仍带 libuv 1.52.1，而 AppContainer 命名管道的 `LOCAL` 修复在 libuv 1.53.0；直接切换不能可靠解决 #308。本次不采用。

## 第一阶段：一次性变体实验

实验程序只在独立 worktree/临时目录中存在，不作为产品代码提交。每个变体运行适用探针，并记录退出码与原始错误，不根据错误文案猜根因。

### 变体矩阵

| 变体 | restricting SID | 完整性 | 写授权 | 目的 |
|---|---|---|---|---|
| N | 无 | Medium | 宿主原有权限 | 非受限对照 |
| R | 当前列表 | Medium | 仅临时根的 capability DACL grant | 分离 restricted token |
| I | 无 | Low | 临时根 Low 标签 | 分离 Low integrity |
| C | 当前列表 | Low | 当前 capability grant + Low 标签 + Everyone delete deny | 当前行为基线 |
| D | 当前列表 | Low | 同 C，但不新增 Everyone delete deny | 分离 deny ACE |
| L | 当前列表 | Low | 同 C，默认 DACL 额外合并 logon SID | 验证普通 SID + restricting SID 双检查假设，仅限新对象 |

需要运行写探针的变体使用各自新建的临时根，避免 standing ACE/标签串扰。R/I/N 不是可用沙箱，只用于归因，不作为修复候选。

### 探针

1. **#307**：`@earendil-works/pi-ai@1.5.0` + `pnpm install --ignore-scripts`；isolated 为主，hoisted 为对照。不得为通过实验而清理或重定向全局 store。
2. **#308**：分别测同步/异步 pipe、inherit、ignore；再用显式安全描述符的命名管道对照区分“创建 server 端”和“写打开 client 端”。
3. **#310 TLS**：直接调用 `AcquireCredentialsHandleW(Schannel, SECPKG_CRED_OUTBOUND)`；成功句柄立即释放。公开 HTTPS 只作补充，不读取任何凭据。
4. **#310 MSYS**：直接运行 Git for Windows 的 `sh.exe -c exit 0`，不经过 credential helper。
5. **边界控制**：每个候选修复至少验证 workspace/temp 可写、授权根外写入失败、read-only 不获得写能力。

### 判定

- 只有 C 失败而 N/R/I 中某一臂成功，才能把该臂对应机制列为候选根因。
- 若所有带 restricting SID 的变体均失败，而 N/I 成功，则停止尝试 SID/ACE 微调，该症状转入兜底；除非另立后端设计，不继续叠加修复。
- #307 若仍无法取得调用栈，只根据单变量矩阵确定触发机制，不声称已定位到 pnpm 内部函数。
- 任一候选修复若扩大授权根外的写能力，立即放弃。

## 第二阶段：产品改动

### 可根治项

- 在 `src/win32/token.js` / `acl.js` / `runner.js` 中只实现矩阵证明必要且安全的最小改动。
- 更新 `tests/win32/e2e.test.ts`：已修复的行为从“预期拒绝”改为“预期成功”，同步/异步与控制组都保留。
- 保留并运行授权根外写入、跨根删除、read-only、standing grant 失效等现有回归。
- #307 的真实安装与 #310 的本地 SSPI/MSYS 探针纳入 Windows 真机验收；外部网络不作为 CI 必需条件。

### 不可根治项的兼容性兜底

在 `confine.ts` 增加与文件访问拒绝分开的 Windows 兼容性规则，在 `shell-ops.ts` 统一处理：

| 类型 | 必要匹配条件 | 用户可见指引 |
|---|---|---|
| Node piped spawn | 非零退出 + stderr 中 `spawn`/`spawnSync` 与 `EPERM` 的限定组合 | 说明当前 Windows 后端的命名管道限制，允许按原命令申请一次性提权 |
| Schannel/SSPI | 非零退出 + `0x8009030e` / `SEC_E_NO_CREDENTIALS` | 说明 Schannel 限制；不读取或转发凭据，允许原命令一次性提权 |
| MSYS signal pipe | 非零退出 + `couldn't create signal pipe` + `Win32 error 5` | 说明 Git for Windows/MSYS 初始化限制，允许原命令一次性提权 |
| pnpm stack overflow | pnpm install 命令上下文 + `0xC00000FD` 或 Rust stack-overflow 文本 | 说明 isolated 链接器限制；不自动改 hoisted，允许原命令一次性提权 |

兜底命中后调用同一 `onDenial` 账本并输出 `escalationHintMarker("command")`，使下一次且仅下一次相同命令可申请 `danger-full-access`。兼容性标记不得复用 `[sandbox: file access denied …]`；应明确写 `Windows compatibility limitation`，避免把间接失败伪报为文件 ACL 拒绝。

匹配规则必须要求多个特征共存，不能把任意 `EPERM`、任意 Rust 崩溃或任意凭据错误都归为沙箱故障。runner 自身失败仍优先走 `SandboxUnavailableError`。

### 文档

同步更新 `README.md` / `README.zh.md`：

- 记录最终实测支持的命令与仍存在的限制，不写未验证推论。
- 对每个兜底说明一次性提权路径；只在实际验证后列可选绕行。
- “网络始终放行”改为准确区分 TCP/Node OpenSSL 与 Windows Schannel/SSPI，不再暗示 Schannel HTTPS 可用。
- 删除或更正把 piped grandchild 写成一般匿名管道默认 DACL 问题的旧说明。

## 测试与验收

1. 新分类器：跨平台单测覆盖四个类型、必要特征缺失、exit 0、runner failure 优先级。
2. shell 接线：命中兼容性规则时记录 command denial、输出专用标记与提权提示；普通失败不记账；一次性提权仍由现有审批门禁消费。
3. Windows e2e：真实 runner 验证修复项及全部既有边界；未修复项保持真实失败，不用 mock 冒充成功。
4. #307：同目录、同 store 的 isolated 复现；若修复，默认 isolated 安装成功且 postinstall 不再触发 #308。
5. #308：同步与异步 piped spawn 均验证，不能只测 `spawnSync` 或只看进程是否抛异常。
6. #310：Schannel 与 MSYS 分开验收；只有真实 `git push` 成功才称整条 push 链恢复。凭据与远端写不在自动测试中覆盖。
7. 全仓运行格式、lint、typecheck、test 与既有检查。若本机仍受当前后端限制，先通过明确批准的一次性提权运行验证，不把无法执行写成通过。

## 完成口径

- PR 对每一项分别记录“已根治”或“仅有兜底”。
- 只有受限模式下原始工作流真正恢复，PR 才使用对应 `Closes #...`；仅有兜底时使用 `Refs #...` 并保留 issue 开放。
- 若矩阵显示必须更换后端才能根治，本变更只交付诊断、兜底与文档，新后端另行设计。

# pi-sandbox：会话私有 temp 目录设计

日期：2026-12-02
状态：已与用户确认方案与关键取舍
前置设计：`2026-09-29-process-sandbox-design.md` §3/§4/§7、`2026-10-03-windows-acl-sandbox-design.md` D2/Ruling 4/Ruling 5
议题：#319

## 1. 目标与约束

四个 runner（bwrap / Landlock / seatbelt / windows-acl）与 write/edit 围栏不再授予宿主 temp（`/tmp`、`$TMPDIR`、`%TEMP%`），改为每会话一个私有 temp 目录：

1. **会话内稳定**：第 N+1 次 shell 调用能看到第 N 次写入的文件。
2. **不是宿主 temp**：受限命令不能写宿主的 `/tmp`、`$TMPDIR`、`%TEMP%`。
3. **会话之间互不可写**：按需创建，一个会话的受限命令不能写或删另一个会话的目录；会话结束时删除，崩溃残余有清理手段。读取与整个沙箱一致，不受限。
4. **同一个模型**：四个 runner 与围栏用同一套授予，彼此不漂移。

非目标：不改默认模式与其它可写根；不做路径映射（不把私有目录挂到 `/tmp` 上）；不给 `read` 工具做映射；不处理工作区与工具存储根上的 Windows 完整性标签（#320）；不新增配置项。

## 2. 模型

**会话 temp 根**（下文记 S）：每个会话一个的真实宿主目录。

- S 是 `workspace-write` 下**唯一的** temp 可写根。四个 runner 与围栏按其真实路径授予（表 1）；宿主 `/tmp`、`$TMPDIR`、`%TEMP%` 在受限模式下只读。
- 「私有」指写入隔离：受限进程能读宿主上一切可读内容，另一个会话的 temp 目录同样可读、不可写。
- S 同时是模型发起的命令进程的 `TMPDIR`、`TMP`、`TEMP` 取值，**三档模式一致**。遵循这些变量的工具自动落到 S；写死 `/tmp`、`%TEMP%` 的写入在受限模式下被拒，读取与 unix socket 连接不受影响。

**不做挂载映射的约束**：

- 只有 bwrap 有 mount namespace。Landlock / seatbelt / windows-acl 只能对真实路径放行或拒绝，把 S 挂到 `/tmp` 会让同一条命令随 runner 不同而结果不同。
- pi-sandbox 只接管 bash / write / edit / powershell；`read` 与 pi 本体在宿主侧运行。覆盖 `/tmp` 会让同一路径在会话内外指向两个文件——pi 写在宿主 temp 的输出文件（`pi-bash-*.log` 等）在沙箱内不可见，沙箱写出的 `/tmp/x` 对 `read` 工具不存在或是另一个旧文件。

表 1　授予映射（`workspace-write`）

| 层 | 授予方式 |
|---|---|
| bwrap | `--bind S S`（与工作区、extraRoots 同手法） |
| Landlock | `--rw S` |
| seatbelt | `(allow file-write* (subpath "S"))`，与围栏共用 `writableRoots()` |
| windows-acl | `--temp S` |
| write/edit 围栏 | `writableRoots()` 含 S |

`read-only` 不授予 S（可写根为空），与现状一致。`defaultTmpRoots()` 删除：tmp 根不再有「缺省宿主路径」，`writableRoots(mode, workspaceRoot, tempRoot, extraRoots)` 的 `tempRoot` 由调用方显式传入。`TMPDIR` 不指向 `/tmp` 时 bwrap / Landlock 与 seatbelt / 围栏的残留差集随之消失。

## 3. 位置与布局

```
<os.tmpdir()>/pi-sandbox-<uid>/<sessionKey>/           POSIX
<os.tmpdir()>/pi-sandbox/<sessionKey>/                 Windows
<基目录>/.<sessionKey>.pid                             存活标记（位于 S 之外）
```

- 基目录跟随 pi 进程的 `os.tmpdir()`：内存盘还是磁盘、系统 temp 的清理策略都沿用宿主的 temp 策略；给 pi 设的 `TMPDIR` / `TEMP` 同样生效。不使用 `$XDG_RUNTIME_DIR`（容量只有物理内存的一小部分，且不总是存在）。
- POSIX 的 `-<uid>` 后缀：`/tmp` 是多用户共享目录，固定名会被首个用户独占或被他人抢占。
- `sessionKey`：会话 id 中 `[^\w.-]` 的字符替换为 `_` 并截断到 100 字符；拿不到会话 id 时为 `process-<pid>`（异常宿主的兜底，仍不是宿主 temp）。
- 子会话（subagent）有自己的会话 id，各自一个目录。
- 存活标记放在 S **之外**：S 对受限命令可写，标记放在里面会被 `find $TMPDIR -delete` 一类命令删掉，存活会话随即被清扫误删。

## 4. 创建与校验

`ensure` 在每次模型发起的工具调用（bash / powershell / write / edit，任何模式）之前执行：

1. 基目录 `mkdir(0700)`；已存在则 `lstat` 必须是目录且不是 symlink（含 junction），POSIX 上属主必须是当前 uid。校验先于清扫：被抢占的基目录下不做任何 `readdir` / `rm`。
2. 本实例首次调用时清扫残余（§6）。
3. 先写存活标记（内容为 pid），再 `mkdir(0700)` S 并做同样校验。先标记后建目录，清扫方因此见不到「有目录无标记」的中间态。
4. 标记的发布与刷新是原子的：同一进程再次调用只刷新 mtime，进程变化时写临时文件再 rename 覆盖。就地重写会留下让并发清扫读到空标记的窗口。

任一校验失败即 fail-closed：抛 `SessionTempError`，命令不执行，错误文本给出路径与原因。被抢占的基目录（他人属主或 symlink）不会被授予。

## 5. 环境变量与提权接缝

子进程 env = `process.env` + pi 的 shell env + `LC_MESSAGES=C` + `TMPDIR=S`、`TMP=S`、`TEMP=S`（最后一组覆盖前值）。

三档模式一致，因此提权重试（非受限执行）与受限调用对 `$TMPDIR/x` 解析到同一个文件。`danger-full-access` 下除这三个变量外一切不变（宿主 temp 仍可写）。

## 6. 生命周期

- **创建**：首次模型发起的工具调用时按需创建。`/permission` 查询不创建。
- **删除**：`session_shutdown` 且 `reason !== "reload"` 时删除本实例创建过的全部 S 与标记（尽力而为，失败静默，留给清扫）。`reload` 不删：同一会话继续使用同一目录。
- **清扫**：每个实例首次 `ensure` 时扫描基目录一次，删除满足任一条件的会话目录及其标记：
  - 对应的标记不存在；
  - 标记里的 pid 已不存在（`process.kill(pid, 0)` 抛 ESRCH；EPERM 视为存活）；
  - 标记的 mtime 距今超过 7 天（覆盖「重启后 pid 被其它进程复用」的残余；活跃会话每次调用都刷新标记）。

  先删标记再删目录；删除失败（Windows 上文件被占用）静默跳过，留给下次清扫。孤儿标记（目录已不存在）一并删除；标记写入的中转文件 `.<key>.pid.<pid>.tmp` 在其 pid 不存活时一并删除。

## 7. 文案

- `SANDBOX_NOTE`（按工具 ×3）：`workspace-write covers the workspace and the session temp dir ($TMPDIR)`。
- 新增常驻规则 `TEMP_GUIDELINE`（×1）：临时文件写 `$TMPDIR`（会话私有、跨调用稳定）；OS temp（`/tmp`、`%TEMP%`）在受限模式下只读，写死它的命令被拒后的修法是改用 `$TMPDIR` 或 `mktemp`，不是提权。
- 拒绝提示（围栏与 bash / powershell 的 denial 分类共用）给出 S 的真实路径：`writable here: the workspace + the session temp dir <S>`。
- `/permission` 状态增加一行 `temp: <S>`，目录尚未创建时追加 `(created on first use)`。

## 8. Windows 专项

- runner argv 契约不变：`--temp S`。`TMP` / `TEMP` / `TMPDIR` = S 由 runner 进程继承后传给受限命令；`acl.js` 的锁文件随之落在 `S\dsh-acl-locks\`（每会话一个 S，锁不再跨会话共享）。
- 能力 ACE、world `FILE_DELETE_CHILD` 拒绝项与 Low 标签只打在 S 及其子树，随会话删除。共享的 `%TEMP%` 树不再被新版本打上常驻改动；旧版本已打上的残留不回收（诊断技能处理）。
- `assertGrantRootsDisjoint` 不变：工作区是 S 的祖先（如 cwd 为用户目录或 `%TEMP%`）时 runner 拒绝启动。

## 9. 已知限制

- 写死 `/tmp`、`%TEMP%` 的程序在受限模式下写入被拒；在 `/tmp` 下创建 unix socket 的服务类程序同理。macOS 上不读 `TMPDIR` 的 API（如 Java 的 `java.io.tmpdir`）不受环境变量影响。
- S 在会话结束时删除：其后仍在运行的后台进程访问 S 会失败。空闲超过 7 天的会话，其 S 可能被另一个 pi 进程清扫，下次调用时重建为空目录。
- 宿主 `os.tmpdir()` 对 pi 不可写时 `ensure` 失败，所有模型发起的命令被拒。
- 同一会话内的并发命令共享 S（与它们本来就共享工作区同类）。

## 10. 测试策略

- `session-temp`：键规范化、布局、`ensure`（0700、标记在 S 之外、幂等）、env、`dispose`、清扫的三个条件、孤儿标记、被抢占的基目录（symlink）fail-closed 且其后既有内容不变、标记刷新不重写内容、并发清扫不误删活跃会话、无会话 id 兜底。基目录经 `_baseDir` 注入，测试不触碰真实 temp。
- `policy` / `runners` / `confine` / `fence`：表 1 的 argv 与可写根；围栏拒绝 S 之外的 temp 路径。
- `shell-ops`：三档模式下子进程 env 的 `TMPDIR` / `TMP` / `TEMP` 等于 S 且覆盖继承值，`LC_MESSAGES` 钉定不变。
- `tools`：接线——`ensure` 以 ctx 会话 id 调用，根传入 ops 与围栏。
- `index`：`/permission` 的 `temp:` 行；`session_shutdown` 非 reload 删除、reload 保留。
- 真实 runner 集成（bwrap / Landlock 可用时）：`$TMPDIR` 可写且跨两次调用可见；写宿主 temp 被拒且宿主文件不变；宿主 temp 可读；一个会话不能写、删另一个会话的目录。
- Windows e2e（windows-latest）：`--temp S` 下 S 可写、`%TEMP%` 下 S 之外的路径被拒、围栏与 runner 根一致。

## 11. 对既有 spec 的修订

- `2026-09-29-process-sandbox-design.md` §3/§4/§7/§11：profile、`writableRoots`、拒绝提示与测试策略中凡指宿主 `/tmp` + `os.tmpdir()` 之处，以本文为准。
- `2026-10-03-windows-acl-sandbox-design.md` D2 / Ruling 4 / Ruling 5：temp 语义改为本文的 S，「不重写 TMP/TEMP」作废。

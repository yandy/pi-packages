# pi-coding-tools

提供 AST/LSP 代码智能工具的 Pi 扩展包。

## AST/LSP 代码理解工具

新增 5 个 token-efficient 工具，让 LLM 用最少 token 理解代码库：

| 工具 | 用途 | 机制 |
|------|------|------|
| `ast_grep_search` | 按 AST 结构搜索代码（比 grep 精准，不匹配注释/字符串） | ast-grep CLI |
| `ast_grep_replace` | AST-aware 重写代码（dry-run 预览，apply=true 写盘） | ast-grep CLI `-r`/`-U` |
| `lsp_symbols` | 文件骨架大纲（比 read 省 ~95% token） | LSP documentSymbol |
| `lsp_hover` | 查符号类型/文档（唯一能答"这表达式什么类型"） | LSP hover |
| `lsp_navigate` | 语义跳转：定义在哪 / 谁在用（operation: definition\|references） | LSP definition/references |

### 支持语言

服务器以 pi 会话的工作目录为根启动，所以项目内的文件（`node_modules`、`compile_commands.json`、
Gradle/Maven 元数据）都相对它解析。

服务器命令经宿主适配器启动：第一个词按 `PATH` 解析成具体文件，Windows 上的 `.cmd` / `.bat` 垫片（npm
安装 typescript-language-server、pyright 这类服务器的方式）经 `cmd.exe` 启动；解析不到时按原名交给 spawn。
关闭一个客户端会关闭服务器的 stdin：Windows 上随后的强杀终止整棵进程树（`taskkill /T /F`），POSIX 上服务器
随 stdin 关闭退出，回落的 kill 只到直接子进程。

| 语言 | LSP 服务器 | 安装 |
|------|-----------|------|
| TypeScript/JavaScript | tsc（native，TypeScript ≥ 7）→ typescript-language-server | TypeScript ≥ 7 无需安装；≤ 6：`npm i -g typescript-language-server typescript@6` |
| Python | pyright | `npm i -g pyright` |
| Java | jdtls | Eclipse JDT LS（需 Java 21+） |
| Kotlin | kotlin-language-server | [fwcd/kotlin-language-server](https://github.com/fwcd/kotlin-language-server)（需 JDK 11+） |
| C/C++ | clangd | `apt install clangd` / `brew install llvm` |

除服务器二进制本身外的前置依赖：

- **TypeScript/JavaScript** —— 最近的 `typescript`（按会话工作目录逐级向上找）≥ 7 时，直接用它内置的 native
  LSP：`tsc --lsp --stdio`，无需额外安装、也不经过 `tsserver.js`。用 `lsp.servers.tsc.disabled` 可强制回落。
  旧项目（TypeScript ≤ 6）回落到 typescript-language-server，它需要一个带 `lib/tsserver.js` 的 TypeScript：
  全局装 `npm i -g typescript-language-server typescript@6`，或装进项目（`npm i -D typescript@6`）按仓库固定
  版本。`typescript` 7.x 是 native 移植版、没有 `tsserver.js`，无法充当这个回落；两者都没有时服务器会报
  `Could not find a valid TypeScript installation`。
- **Python** —— 无额外依赖：解析标准库符号不需要解释器或 virtualenv。
- **Java** —— 需要 Java 21+（`JAVA_HOME` 或 `PATH`）；`jdtls` 包装脚本会自己挑 `-data` 目录。
- **Kotlin** —— 需 JDK 11+；classpath 由 Gradle、Maven 或 `kls-classpath` 脚本解析，所以单独的 `.kt`
  文件只有有限结果。fwcd 版已废弃，官方 [kotlin-lsp](https://github.com/Kotlin/kotlin-lsp)（alpha）可用：
  把命令覆盖为 `"lsp": { "servers": { "kotlin-language-server": { "command": ["kotlin-lsp.sh", "--stdio"] } } }`。
- **C/C++** —— `compile_commands.json` 只在需要项目专属 include 路径与宏时才必需；没有它 clangd 会退回
  默认编译命令，基本 hover/跳转仍可用。

`ast_grep_search` 支持 ts/tsx/js/python/java/kotlin/c/cpp，无需 LSP。上表之外的语言（Rust、Go、Ruby……）不在
覆盖范围内：`ast_grep_*` 会拒绝未知的 `lang`，`lsp_*` 也只认上面这些语言——其它文件返回
`No LSP server for <path>`。配置只能覆盖内置服务器，不能新注册。

### ast-grep 二进制

`ast_grep_search` 需要 `ast-grep`（或 `sg`）二进制。安装：`npm i -g @ast-grep/cli` / `cargo install ast-grep` / `brew install ast-grep`。

## 安装

```bash
pi install npm:@yandy0725/pi-coding-tools
```

需要 pi >= 1.5.0。

## 配置

工具开关与 LSP server 覆盖项位于 `settings.json` 的 `extensionSettings.pi-coding-tools` 下：

- 全局：`$PI_CODING_AGENT_DIR/settings.json`（默认 `~/.pi/agent/settings.json`）
- 项目：`<cwd>/.pi/settings.json`

```json
{
  "extensionSettings": {
    "pi-coding-tools": {
      "ast_grep_search": true,
      "ast_grep_replace": true,
      "lsp_symbols": true,
      "lsp_hover": true,
      "lsp_navigate": true,
      "lsp": {
        "disabled": false,
        "servers": {
          "clangd": { "disabled": true },
          "kotlin-language-server": { "command": ["kotlin-lsp.sh", "--stdio"] }
        }
      }
    }
  }
}
```

每个 server 覆盖项支持 `command`（字符串数组，如 `["clangd", "--background-index"]`）和
`disabled`（布尔值）。内置 server id：`tsc`（native TypeScript ≥ 7）、`typescript-language-server`、
`pyright`、`jdtls`、`kotlin-language-server`、`clangd`。

全局与项目 settings 由 pi 先合并，再交给扩展读取。工具开关按字段覆盖；嵌套的 `lsp` 对象以及
`lsp.servers.<id>` 的各个条目也逐字段合并：项目为某个 server 配置 `command` 时，不会丢弃全局对同一
server 设置的 `disabled`，项目未提及的其他 server 覆盖项也会继承。若要在项目中重新启用被全局禁用的
server，显式设置 `disabled: false`。`command` 等数组整体替换全局数组，不会拼接。这与旧的
`coding-tools.json` 分层不同：旧逻辑中项目一旦出现 `lsp` 块，就会整体替换全局 `lsp` 块。在活动会话中
手动编辑 `settings.json` 后，运行 `/reload` 使其生效。

只有真正的 JSON 布尔值才能启停工具；`"false"`、`0`、`null` 及其他非法值会被忽略并回落到 `true`。
`lsp.disabled` 与 server 级 `disabled` 使用同样的规则；`command` 必须是只含字符串的数组，非法字段会被
忽略。`settings.json` 的 JSON 语法错误由 pi 报告；`pi-coding-tools` 命名空间缺失或形状非法时使用默认值。

### 字段说明

| 字段 | 默认值 | 说明 |
|-------|---------|------|
| `ast_grep_search` | `true` | 启用基于 AST 的代码搜索工具 |
| `ast_grep_replace` | `true` | 启用基于 AST 的代码重写工具（默认 dry-run） |
| `lsp_symbols` | `true` | 启用 LSP 文档符号工具 |
| `lsp_hover` | `true` | 启用 LSP 悬停（类型/文档）工具 |
| `lsp_navigate` | `true` | 启用 LSP 定义/引用工具 |
| `lsp` | — | LSP 配置块（`disabled`、`servers` 覆盖） |

### 从 `coding-tools.json` 迁移

旧的全局 `~/.pi/agent/coding-tools.json` 与项目 `<cwd>/.pi/coding-tools.json` 不再读取。请把原有值移到
对应的 settings 字段：

| 旧 `coding-tools.json` 字段 | 新 settings 字段 |
|---|---|
| `ast_grep_search` | `extensionSettings.pi-coding-tools.ast_grep_search` |
| `ast_grep_replace` | `extensionSettings.pi-coding-tools.ast_grep_replace` |
| `lsp_symbols` | `extensionSettings.pi-coding-tools.lsp_symbols` |
| `lsp_hover` | `extensionSettings.pi-coding-tools.lsp_hover` |
| `lsp_navigate` | `extensionSettings.pi-coding-tools.lsp_navigate` |
| `lsp.disabled` | `extensionSettings.pi-coding-tools.lsp.disabled` |
| `lsp.servers.<id>.command` | `extensionSettings.pi-coding-tools.lsp.servers.<id>.command` |
| `lsp.servers.<id>.disabled` | `extensionSettings.pi-coding-tools.lsp.servers.<id>.disabled` |

## License

MIT

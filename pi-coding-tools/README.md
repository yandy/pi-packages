# pi-coding-tools

Pi package providing AST/LSP code-intelligence tools for pi.

## AST/LSP 代码理解工具

新增 5 个 token-efficient 工具，让 LLM 用最少 token 理解代码库：

| Tool | 用途 | 机制 |
|------|------|------|
| `ast_grep_search` | 按 AST 结构搜索代码（比 grep 精准，不匹配注释/字符串） | ast-grep CLI |
| `ast_grep_replace` | AST-aware 重写代码（dry-run 预览，apply=true 写盘） | ast-grep CLI `-r`/`-U` |
| `lsp_symbols` | 文件骨架大纲（比 read 省 ~95% token） | LSP documentSymbol |
| `lsp_hover` | 查符号类型/文档（唯一能答"这表达式什么类型"） | LSP hover |
| `lsp_navigate` | 语义跳转：定义在哪 / 谁在用（operation: definition\|references） | LSP definition/references |

### Supported languages

Servers are started with the pi session working directory as their root, so project-scoped files
(`node_modules`, `compile_commands.json`, Gradle/Maven metadata) are resolved relative to it.

A server command is started through the host adapter: the first word is resolved on `PATH` to a
concrete file, and on Windows a `.cmd` / `.bat` shim — how npm installs servers such as
typescript-language-server or pyright — is started through `cmd.exe`. When nothing resolves, the
name is spawned unchanged. Stopping a client closes the server's stdin; on Windows the kill that
follows terminates the server's whole process tree (`taskkill /T /F`), while on POSIX the server
exits when its stdin closes and the fallback kill reaches the direct child only.

| Language | LSP server | Install |
|------|-----------|------|
| TypeScript/JavaScript | tsc (native, TypeScript ≥ 7) → typescript-language-server | nothing for TypeScript ≥ 7; for ≤ 6: `npm i -g typescript-language-server typescript@6` |
| Python | pyright | `npm i -g pyright` |
| Java | jdtls | Eclipse JDT LS (needs Java 21+) |
| Kotlin | kotlin-language-server | [fwcd/kotlin-language-server](https://github.com/fwcd/kotlin-language-server) (needs JDK 11+) |
| C/C++ | clangd | `apt install clangd` / `brew install llvm` |

Prerequisites beyond the server binary itself:

- **TypeScript/JavaScript** — when the nearest `typescript` (walking up from the session working directory) is
  ≥ 7, the LSP built into it is used: `tsc --lsp --stdio` — no extra install, no `tsserver.js` involved.
  Force the fallback with `lsp.servers.tsc.disabled`. Older projects (TypeScript ≤ 6) fall back to
  typescript-language-server, which needs a TypeScript that ships `lib/tsserver.js`: install it globally
  (`npm i -g typescript-language-server typescript@6`), or in the project (`npm i -D typescript@6`) to pin it
  per repository. `typescript` 7.x is the native port and has no `tsserver.js`, so it cannot serve as that
  fallback; with no usable TypeScript the server fails with `Could not find a valid TypeScript installation`.
- **Python** — none: no interpreter or virtualenv is required to resolve standard-library symbols.
- **Java** — Java 21+ on `JAVA_HOME` or `PATH`. The `jdtls` wrapper picks its own `-data` directory.
- **Kotlin** — JDK 11+. The classpath is resolved with Gradle, Maven or a `kls-classpath` script, so a lone
  `.kt` file only gets partial results. fwcd's server is deprecated in favour of the official
  [kotlin-lsp](https://github.com/Kotlin/kotlin-lsp) (alpha); to use it, override the command:
  `"lsp": { "servers": { "kotlin-language-server": { "command": ["kotlin-lsp.sh", "--stdio"] } } }`.
- **C/C++** — `compile_commands.json` is only needed for project-specific include paths and defines;
  without it clangd falls back to a default compile command and basic hover/navigation still work.

`ast_grep_search` supports ts/tsx/js/python/java/kotlin/c/cpp and needs no LSP. Languages outside this
list (Rust, Go, Ruby, …) are not covered: `ast_grep_*` rejects unknown `lang` values, and `lsp_*` only knows
the languages above — for any other file it returns `No LSP server for <path>`. Configuration can override
the built-in servers but cannot register new ones.

### ast-grep 二进制

`ast_grep_search` 需要 `ast-grep`（或 `sg`）二进制。安装：`npm i -g @ast-grep/cli` / `cargo install ast-grep` / `brew install ast-grep`。

## Installation

```bash
pi install npm:@yandy0725/pi-coding-tools
```

Requires pi >= 1.5.0.

## Configuration

Tool switches and LSP server overrides live in `settings.json` under `extensionSettings.pi-coding-tools`:

- Global: `$PI_CODING_AGENT_DIR/settings.json` (`~/.pi/agent/settings.json` by default)
- Project: `<cwd>/.pi/settings.json`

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

Per-server overrides accept `command` (string array, e.g. `["clangd", "--background-index"]`) and
`disabled` (boolean). Built-in server ids: `tsc` (native TypeScript ≥ 7), `typescript-language-server`,
`pyright`, `jdtls`, `kotlin-language-server`, `clangd`.

The host merges global and project settings before this extension reads them. Tool switches override per
field. Nested `lsp` objects and individual `lsp.servers.<id>` entries also merge field by field: a project
`command` for a server does not discard a global `disabled` flag for that same server, and overrides for
other servers are inherited. Set `disabled: false` in the project to re-enable a server disabled globally.
Arrays such as `command` replace the global array instead of being concatenated. This differs from the old
`coding-tools.json` layering, where a project `lsp` block replaced the entire global `lsp` block. Run
`/reload` after manually editing `settings.json` in an active session.

Only real JSON booleans enable or disable tools; `"false"`, `0`, `null` and other invalid values are ignored
and fall back to `true`. `lsp.disabled` and server-level `disabled` are parsed the same way, and `command`
must be an array containing only strings; invalid fields are ignored. JSON syntax errors in `settings.json`
are reported by pi. A missing or malformed `pi-coding-tools` namespace produces the defaults.

### Fields

| Field | Default | Description |
|-------|---------|-------------|
| `ast_grep_search` | `true` | Enable the AST-based code search tool |
| `ast_grep_replace` | `true` | Enable the AST-based code rewrite tool (dry-run by default) |
| `lsp_symbols` | `true` | Enable the LSP document symbols tool |
| `lsp_hover` | `true` | Enable the LSP hover (type/docs) tool |
| `lsp_navigate` | `true` | Enable the LSP definition/references tool |
| `lsp` | — | LSP configuration block (`disabled`, `servers` overrides) |

### Migrating from `coding-tools.json`

The old global `~/.pi/agent/coding-tools.json` and project `<cwd>/.pi/coding-tools.json` files are no longer
read. Move their values into the corresponding settings fields:

| Old `coding-tools.json` field | New settings field |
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

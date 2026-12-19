# pi-web-tools

为编程 agent 提供网页搜索和网页抓取工具的 [pi](https://pi.dev/docs/latest/packages) 包。

## 工具

| 工具 | 描述 | Provider |
|------|------|----------|
| `websearch` | 纯网页搜索，返回原始结果（标题、URL、摘要） | Exa → DeepSeek → 阿里云回退 |
| `webfetch` | 抓取 URL 并把 HTML 转为可读 Markdown，或返回原始响应正文 | Local → DeepSeek 回退 |

## 快速开始

```bash
# 从 npm 安装
pi install npm:@yandy0725/pi-web-tools

# 或从本地仓库安装
pi install ./path/to/pi-web-tools

# 或直接运行
pnpm install
pi -e ./index.ts
```

需要 pi >= 1.5.0。

### 前置条件

- `websearch`：无需配置——Exa MCP 免费层（150次/天）。可选：设置 `DEEPSEEK_API_KEY`（或在 pi 中配置 `deepseek` provider）启用 DeepSeek 回退位；设置 `ALIYUN_API_KEY`（或配置 `aliyun` provider）启用阿里云回退位。
- `webfetch`：无需配置——直接 HTTP 抓取。可选：设置 `DEEPSEEK_API_KEY`（或在 pi 中配置 `deepseek` provider）启用 DeepSeek 回退，服务端渲染 JS 重度页面。

## 配置

### API Key（环境变量或 pi provider 配置）

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `EXA_API_KEY` | Exa API key，不设则走 MCP 免费层（150次/天） | — |
| `DEEPSEEK_API_KEY` | DeepSeek API key，用于 websearch/webfetch 的 deepseek provider。也会自动从 pi 的 deepseek provider 配置解析 | — |
| `ALIYUN_API_KEY` | 阿里云百炼 API key，用于 websearch 回退。也会自动从 pi 的 aliyun provider 配置解析 | — |

### 在 `settings.json` 中配置默认 provider

可选：在 `extensionSettings.pi-web-tools` 下为每个工具固定默认 provider：

- 全局：`$PI_CODING_AGENT_DIR/settings.json`（默认 `~/.pi/agent/settings.json`）
- 项目：`<cwd>/.pi/settings.json`

全局示例：

```json
{
	"extensionSettings": {
		"pi-web-tools": {
			"websearch": { "provider": "exa" },
			"webfetch": { "provider": "local" }
		}
	}
}
```

项目示例：

```json
{
	"extensionSettings": {
		"pi-web-tools": {
			"websearch": { "provider": "aliyun" }
		}
	}
}
```

宿主会先合并全局与项目设置，再交给扩展读取。按上面两个示例，生效的默认值是项目中的 `websearch.provider = "aliyun"`，以及从全局继承的 `webfetch.provider = "local"`。项目值覆盖同名字段，其他段和嵌套字段继续继承。在活动会话中手动修改 `settings.json` 后，运行 `/reload` 使其生效。

- 合法值：`websearch` → `"exa" | "deepseek" | "aliyun"`；`webfetch` → `"local" | "deepseek"`。
- 优先级：工具调用 `provider` 参数 > 宿主合并后的 settings > 内置回退链。
- 通过参数或 settings 指定的 provider 独占使用——失败不回退其他 provider。
- 非法 provider 字符串会在对应工具执行时产生明确报错，指出 `extensionSettings.pi-web-tools.<tool>.provider` 与期望值列表。非字符串 provider 和结构畸形的段会被忽略。
- `settings.json` 的 JSON 语法错误由宿主统一报告。设置快照或 `pi-web-tools` 命名空间缺失、结构畸形时，使用内置回退链。

### 从 `web-tools.json` 迁移

旧的全局/项目 `web-tools.json` 不再被读取。请把其中的 provider 值迁移到对应的 settings 字段：

| 旧 `web-tools.json` 字段 | 新 settings 字段 |
|---|---|
| `websearch.provider` | `extensionSettings.pi-web-tools.websearch.provider` |
| `webfetch.provider` | `extensionSettings.pi-web-tools.webfetch.provider` |

## 工具参考

### websearch

搜索网页，自动回退到可用 provider。

**参数：**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `query` | string | 是 | — | 搜索查询 |
| `numResults` | number | 否 | 10 | 结果数量（1-20） |
| `provider` | `"exa"` \| `"deepseek"` \| `"aliyun"` | 否 | — | 搜索 provider（指定即独占） |

**Provider：**

- **Exa**（默认首选）— AI 原生搜索 API。有 `EXA_API_KEY`：完整 REST API。无 key：MCP 免费层（150次/天，3 QPS）。无需 key 即可使用。
- **DeepSeek**（回退位 2）— [DeepSeek Search API](https://api-docs.deepseek.com/zh-cn/guides/search)，自研搜索引擎。中文查询效果好；query 支持搜索语法（`site:`、`lang:`、`after:`、`before:`、精确短语）；摘要字段面向模型阅读。需要 `DEEPSEEK_API_KEY` 环境变量或在 pi 中配置 `deepseek` provider。按成功请求计费（5元/1000次；空结果不计费）。
- **阿里云**（回退位 3）— [百炼 WebSearch MCP](https://bailian.console.aliyun.com/cn-beijing?tab=mcp#/mcp-market/detail/WebSearch)。需要 `ALIYUN_API_KEY` 环境变量或在 pi 中配置 `aliyun` provider。中文搜索效果更好。

某个 provider 失败时自动回退到下一个（exa → deepseek → aliyun）。未配置 key 的 provider 在链中快速失败并被跳过。

### webfetch

抓取 URL 内容：返回可读的 Markdown，或原样的响应正文。

**参数：**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `url` | string | 是 | — | 要抓取的 URL |
| `format` | `"markdown"` \| `"origin"` | 否 | `"markdown"` | `markdown`：清洗后的正文；`origin`：原样正文 |
| `timeout` | number | 否 | 30 | 超时秒数（1-120） |
| `provider` | `"local"` \| `"deepseek"` | 否 | — | 抓取 provider（指定即独占） |

- `markdown`（默认）——HTML 裁剪到正文容器（`main` → `article` → `[role=main]` → `body`，命中项全部拼接）后转成 Markdown，页面 `<title>` 改放输出的 `Title:` 行；JSON 按 2 空格美化；其余文本类型原样返回。
- `origin`——除既有的 100,000 字符截断外，响应正文原样返回。
- 二进制响应在两种格式下都会报错，错误里带媒体类型与字节数。

**Provider：**

- **Local**（默认首选）— 直接 HTTP GET，按上节所述做抽取与转换。
- **DeepSeek**（回退）— [DeepSeek Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search)，服务端抓取并返回 Markdown。能处理 local 搞不定的 JS 渲染页。需要 `DEEPSEEK_API_KEY` 环境变量或在 pi 中配置 `deepseek` provider。按成功请求计费（5元/1000次；失败不计费）。

回落触发条件（仅链式模式）：local 硬失败（网络错误/超时/非 2xx），或 local 内容薄（有效文本 < 200 字符）；若 DeepSeek 也失败，则返回 local 原结果。DeepSeek 这一腿需要 key，且只对 `format: "markdown"` 生效。二进制响应与未知 `format` 值永不回落——换 provider 也拿不到文本。显式指定 `provider`（参数或 settings）时独占使用——唯一例外：`provider: "deepseek"` + `format: "origin"` 自动走 local。

## 开发

```bash
# 从仓库根目录：
pnpm install              # 安装全部依赖
pnpm run typecheck        # 全包类型检查
pnpm run lint             # Biome lint
pnpm test                 # 运行全部测试

# 包内：
pi -e ./index.ts          # 本地运行扩展（在包目录下）
```

## 许可证

MIT

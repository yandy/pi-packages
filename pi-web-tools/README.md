# pi-web-tools

A [pi](https://pi.dev/docs/latest/packages) package providing web search and web fetch tools for coding agents.

## Tools

| Tool | Description | Provider |
|------|-------------|----------|
| `websearch` | Pure web search, returns raw results (titles, URLs, snippets) | Exa → DeepSeek → Aliyun fallback |
| `webfetch` | Fetch a URL and convert HTML to readable markdown, or return the raw body | Local → DeepSeek fallback |

## Quick Start

```bash
# Install from npm
pi install npm:@yandy0725/pi-web-tools

# Or install from a local checkout
pi install ./path/to/pi-web-tools

# Or run directly
pnpm install
pi -e ./index.ts
```

Requires pi >= 1.5.0.

### Prerequisites

- `websearch`: No config needed — Exa MCP free tier (150 calls/day). Optional: set `DEEPSEEK_API_KEY` (or configure a `deepseek` provider in pi) for the DeepSeek fallback slot; set `ALIYUN_API_KEY` (or configure an `aliyun` provider) for the Aliyun fallback slot.
- `webfetch`: No config needed — direct HTTP fetch. Optional: set `DEEPSEEK_API_KEY` (or configure a `deepseek` provider in pi) to enable the DeepSeek fallback, which renders JS-heavy pages server-side.

## Configuration

### API Keys (environment variables or pi provider config)

| Variable | Description | Default |
|----------|-------------|---------|
| `EXA_API_KEY` | Exa API key. If not set, uses MCP free tier (150 calls/day) | — |
| `DEEPSEEK_API_KEY` | DeepSeek API key for websearch/webfetch providers. Also resolved from pi's deepseek provider config automatically | — |
| `ALIYUN_API_KEY` | Aliyun Bailian API key for websearch fallback. Also resolved from pi's aliyun provider config automatically | — |

### Provider defaults in `settings.json`

Optionally pin a default provider per tool under `extensionSettings.pi-web-tools`:

- Global: `$PI_CODING_AGENT_DIR/settings.json` (`~/.pi/agent/settings.json` by default)
- Project: `<cwd>/.pi/settings.json`

Global example:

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

Project example:

```json
{
	"extensionSettings": {
		"pi-web-tools": {
			"websearch": { "provider": "aliyun" }
		}
	}
}
```

The host merges global and project settings before the extension reads them. With the examples above, the effective defaults are `websearch.provider = "aliyun"` from the project and `webfetch.provider = "local"` inherited from global. Project values override the same fields; other sections and nested fields are inherited. Run `/reload` after manually editing `settings.json` in an active session.

- Valid values: `websearch` → `"exa" | "deepseek" | "aliyun"`; `webfetch` → `"local" | "deepseek"`.
- Precedence: tool-call `provider` parameter > effective settings > built-in fallback chain.
- A provider specified by parameter or settings is used exclusively — no fallback to other providers on failure.
- An invalid provider string produces an explicit error when that tool executes, naming `extensionSettings.pi-web-tools.<tool>.provider` and the expected values. Non-string provider values and malformed sections are ignored.
- JSON syntax errors in `settings.json` are reported by the host. If the settings snapshot or the `pi-web-tools` namespace is missing or malformed, the built-in fallback chain is used.

### Migrating from `web-tools.json`

The old global/project `web-tools.json` files are no longer read. Move their provider values into the corresponding settings fields:

| Old `web-tools.json` field | New settings field |
|---|---|
| `websearch.provider` | `extensionSettings.pi-web-tools.websearch.provider` |
| `webfetch.provider` | `extensionSettings.pi-web-tools.webfetch.provider` |

## Tools Reference

### websearch

Search the web with automatic provider fallback.

**Parameters:**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | string | yes | — | Search query |
| `numResults` | number | no | 10 | Number of results (1-20) |
| `provider` | `"exa"` \| `"deepseek"` \| `"aliyun"` | no | — | Search provider (exclusive when specified) |

**Providers:**

- **Exa** (default first) — AI-native search API. With `EXA_API_KEY`: full REST API. Without: MCP free tier (150 calls/day, 3 QPS). Always available, no key needed for basic usage.
- **DeepSeek** (fallback slot 2) — [DeepSeek Search API](https://api-docs.deepseek.com/zh-cn/guides/search), self-developed search engine. Good for Chinese queries; supports search syntax in the query (`site:`, `lang:`, `after:`, `before:`, quoted phrases). Returns LLM-oriented summaries as snippets. Requires `DEEPSEEK_API_KEY` env var or a configured `deepseek` provider in pi. Billed per successful request (¥5/1000; empty results are free).
- **Aliyun** (fallback slot 3) — [Bailian WebSearch MCP](https://bailian.console.aliyun.com/cn-beijing?tab=mcp#/mcp-market/detail/WebSearch). Requires `ALIYUN_API_KEY` env var or a configured `aliyun` provider in pi. Better for Chinese-language queries.

When a provider fails, the tool automatically falls back to the next one (exa → deepseek → aliyun). Providers without a configured key fail fast and are skipped in the chain.

### webfetch

Fetch content from a URL as readable markdown, or as the raw response body.

**Parameters:**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `url` | string | yes | — | URL to fetch |
| `format` | `"markdown"` \| `"origin"` | no | `"markdown"` | `markdown`: cleaned main content; `origin`: raw body |
| `timeout` | number | no | 30 | Timeout in seconds (1-120) |
| `provider` | `"local"` \| `"deepseek"` | no | — | Fetch provider (exclusive when specified) |

- `markdown` (default) — HTML is reduced to its main content container (`main` → `article` → `[role=main]` → `body`, all matches joined) and converted to markdown, with the page `<title>` reported on the `Title:` line; JSON is pretty-printed; other text types are returned verbatim.
- `origin` — the response body unmodified, apart from the existing 100,000-character truncation.
- Binary responses are rejected in both formats, with the media type and byte size in the error.

**Providers:**

- **Local** (default first) — direct HTTP GET with the extraction described above.
- **DeepSeek** (fallback) — [DeepSeek Fetch API](https://api-docs.deepseek.com/zh-cn/guides/search), server-side fetch returning markdown. Handles JS-rendered pages that local fetch cannot. Requires `DEEPSEEK_API_KEY` env var or a configured `deepseek` provider in pi. Billed per successful request (¥5/1000; failures are free).

Fallback triggers (chain mode only): local hard failure (network error / timeout / non-2xx), or thin local content (< 200 meaningful characters); if DeepSeek also fails, the local result is returned as-is. The DeepSeek leg needs a key and runs only for `format: "markdown"`. Binary responses and unknown `format` values never fall back — another provider cannot turn them into text either. With `provider` specified (parameter or settings), it is used exclusively — except `provider: "deepseek"` + `format: "origin"`, which auto-routes to local.

## Development

```bash
# From repo root:
pnpm install              # Install all dependencies
pnpm run typecheck        # Type-check all packages
pnpm run lint             # Biome lint
pnpm test                 # Run all tests

# Package-specific:
pi -e ./index.ts          # Run the extension locally (from this dir)
```

## License

MIT

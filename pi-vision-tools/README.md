# pi-vision-tools

Lets non-multimodal models analyze images by delegating to a configured vision model. A single `describe_image` tool + `/vision` command.

## Features

- **One tool** (`describe_image`) that sends an image + prompt to a vision-capable model and returns the text result to the calling model
- **Calling model controls cost/quality per call**: `compress` (on/off), `thinkLevel` (off through xhigh), and the prompt itself — no preconfiguration needed
- **Fuzzy model selection** — configure the vision model by name (`"haiku"`, `"qwen vl"`) or exact `provider/id`; only models that accept image input are considered
- **Always follows the calling model's modality**: if the current model already has image input, the tool disables itself; otherwise it's on
- **Footer indicator** (`👁 provider/model`) visible when the tool is active and a vision model is configured
- **Settings live in `settings.json`** under `extensionSettings.pi-vision-tools`; run `/reload` after editing them

## How it works

```
calling model  →  describe_image  →  vision model  →  text back to calling model
 (no vision)       (image+prompt)      (sees image)
```

1. The calling model invokes `describe_image` with an image and a prompt
2. The tool decodes the image, optionally compresses it with sharp, then calls the configured vision model
3. The vision model's text answer is returned as the tool result

## Prefix cache

Model switching already invalidates the prefix cache (different provider or model name is part of the request). The `setActiveTools` add/remove of `describe_image` is simply part of the new model's system prompt — there is zero additional cache churn.

The tool list is deterministic per model (vision models never include `describe_image`, non-vision models always do). Switching to another model and back therefore produces the same prefix as before, and the original cache hit is preserved.

## Install

```bash
pi install npm:@yandy0725/pi-vision-tools
```

Or add to `~/.pi/agent/settings.json`:

```json
{
  "packages": ["npm:@yandy0725/pi-vision-tools"]
}
```

Requires pi >= 1.5.0.

## Configuration

### Settings

Vision settings live under `extensionSettings.pi-vision-tools` in pi's settings files:

- Global: `$PI_CODING_AGENT_DIR/settings.json` (`~/.pi/agent/settings.json` by default)
- Project: `<cwd>/.pi/settings.json`

```json
{
  "extensionSettings": {
    "pi-vision-tools": {
      "model": "anthropic/claude-haiku-4-5",
      "defaultThinkLevel": "high",
      "compression": { "maxDim": 1568, "jpegQuality": 85 }
    }
  }
}
```

All fields are optional. The host merges global and project settings before pi-vision-tools reads them; project values override global values for the same field. Run `/reload` after editing `settings.json` in an active session.

| Field | Default | Description |
|-------|---------|-------------|
| `model` | unset | Vision model: exact `provider/id` (e.g. `openai/gpt-4o`) or a fuzzy name (e.g. `haiku`, `qwen vl`). Must be a non-empty string |
| `defaultThinkLevel` | `off` (built-in) | Default think level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`. The `thinkLevel` tool parameter overrides it |
| `compression.maxDim` | `1568` | Longest-edge pixel limit; integer from 1 to 10000 |
| `compression.jpegQuality` | `85` | JPEG quality; integer from 1 to 100 |

Invalid fields are ignored individually, so one bad value does not discard valid settings. A missing or malformed `pi-vision-tools` section uses defaults; the host reports JSON syntax errors in `settings.json`.

### `/vision` command

| Command | What it does |
|---------|-------------|
| `/vision` or `/vision status` | Show the resolved provider/model, default think level, whether the tool is active, and whether the calling model has vision |

`/vision config model ...` and `/vision config default-think-level ...` have been removed. The command no longer writes configuration; removed subcommands return usage pointing to `settings.json` and `/reload`.

Activation is always automatic: `describe_image` is removed from the tool list when the calling model accepts image input, and enabled otherwise — there is no force switch.

### Migrating from `vision-tools.json` and `PI_VISION_*`

The old `~/.pi/agent/vision-tools.json` file and the `PI_VISION_MAX_DIM` / `PI_VISION_JPEG_QUALITY` environment variables are no longer read. Move their values into `extensionSettings.pi-vision-tools`:

| Old source | New field |
|------------|-----------|
| `vision-tools.json` `model` | `model` |
| `vision-tools.json` `defaultThinkLevel` | `defaultThinkLevel` |
| `PI_VISION_MAX_DIM` | `compression.maxDim` (JSON number) |
| `PI_VISION_JPEG_QUALITY` | `compression.jpegQuality` (JSON number) |

The legacy `enabled` and `defaultReasoning` keys are unknown and ignored; activation is automatic and the think-level setting is `defaultThinkLevel`.

### Model selection

The `model` entry is either an exact `provider/id` or a fuzzy name. Fuzzy matching scores every available model that accepts image input: exact id > id/full substring > display-name substring > all words present. So `haiku`, `qwen vl`, or `anthropic haiku` all resolve to a concrete model, as long as auth for it is configured. Models without image input are never chosen; when nothing matches, the error lists the available vision models.

`/vision status` and the footer indicator show the **resolved** `provider/id`, so a fuzzy name always tells you what it picked:

```json
{
  "extensionSettings": {
    "pi-vision-tools": { "model": "haiku" }
  }
}
```

There is no separate `provider` setting. To pin one specific provider, put it in the `model` value: `"model": "anthropic/claude-haiku-4-5"`.

### Optional: sharp

Install sharp for automatic image compression before sending:

```bash
npm install sharp
```

sharp is optional. Without it, images are sent as-is (no error). With it, compression downsamples the longest edge to at most `compression.maxDim` (default 1568px), removes alpha, and converts to JPEG at `compression.jpegQuality` (default 85).

Set `compress: false` on any call to skip compression for pixel-perfect needs (reading coordinates, inspecting tiny UI elements).

## Tool reference

```
describe_image(image_path: string, prompt: string, compress?: boolean, thinkLevel?: string)
```

| Parameter | Required | Default | Description |
|-----------|:--------:|---------|-------------|
| `image_path` | yes | — | File path, `data:` URL, or raw base64 (>100 chars) |
| `prompt` | yes | — | Instruction for the vision model |
| `compress` | no | `true` | Compress before sending; set `false` for pixel-perfect |
| `thinkLevel` | no | `defaultThinkLevel`, else `off` | Think level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` |

### Example tool call

```json
{
  "image_path": "/home/user/screenshot.png",
  "prompt": "Describe what you see in this screenshot.",
  "compress": true,
  "thinkLevel": "high"
}
```

### Example prompts

| Goal | prompt |
|------|--------|
| Describe an image | `"Describe this image in detail."` |
| Read coordinates/position | `"What are the pixel coordinates of the submit button?"` |
| Extract text (OCR) | `"Extract all visible text from this image."` |
| Find UI bugs | `"Inspect this screenshot for layout, alignment, or text overflow issues."` |
| Explain a diagram | `"Explain this architecture diagram step by step."` |
| Analyze an error | `"What does this error message mean and how can it be fixed?"` |

### Think levels

| Level | When to use |
|-------|-------------|
| `off` | Simple description, text extraction, basic Q&A |
| `minimal` | Quick glance, "what is this?" |
| `low` | Slightly more thought, moderate detail |
| `medium` | Detailed description, UI inspection |
| `high` | Complex analysis, architecture diagrams, code screenshots |
| `xhigh` | Deep reasoning, bug hunting, multi-step visual puzzles |

## Image formats

Supported: PNG, JPEG, GIF, WebP, BMP.

Input can be:
- A file path (`/path/to/image.png`, `./relative.png`, `~`-prefixed)
- A `data:` URL (`data:image/png;base64,...`)
- Raw base64 (string >100 characters, auto-detected)

## UI surface

| Method | Guard | Outside TUI (RPC / headless) |
|---|---|---|
| `setStatus` (footer label with the routed vision model) | `hasUI` | Forwarded fire-and-forget; a client that ignores status updates shows no label |
| `notify` (`/vision` status and usage feedback) | none | Forwarded fire-and-forget; may be dropped. print / json produce no output |

## License

MIT

# pi-sandbox

pi coding-agent extension: process-level sandbox (bwrap / landlock / seatbelt / windows-acl) — workspace and detected tool storage writable, everything else readable, fail-closed.

## Install

```bash
# From npm
pi install npm:@yandy0725/pi-sandbox

# Or from a local checkout
pi install .
```

Requires pi >= 1.5.0.

Hosts older than 1.5.0 are unsupported, and pi does not check or warn about this peer floor when installing the extension. On such a host the extension may fail during ESM linking; pi then falls back to the **unconfined** built-in `bash`, `write`, and `edit` tools (and `powershell` on Windows). Upgrade pi first, then use `/permission` and the extension load status to confirm that pi-sandbox is active.

## How it works

bash commands are wrapped in a platform sandbox runner and spawned locally (**path transparent**: host paths work as-is); the write/edit tools run an in-process write fence before execution; read is unrestricted. Temp files go to a session-private temp dir: every model-issued command runs with `TMPDIR`, `TMP` and `TEMP` pointing at it (see [Session temp dir](#session-temp-dir)).

**Scope: model-issued work only.** A `!command` / `!!command` you type yourself (also the RPC `bash` command) is executed by pi itself through the `user_bash` event, which this extension does not handle — it runs as your own shell, unconfined by the modes above. The same holds for any other process you start outside pi.

| Platform | Runner | Mechanism |
|---|---|---|
| Linux | `bwrap` (preferred) | `--ro-bind / /` whole filesystem read-only + rw binds of the workspace and the session temp dir |
| Linux | `landlock-run` (fallback, precompiled binary shipped with the package) | Landlock LSM allow list: `/` read-only, workspace + session temp dir writable |
| macOS | `sandbox-exec` (built in) | Seatbelt SBPL: `deny file-write*` + workspace and session temp dir exceptions |
| Windows | `windows-acl` (built in, `partial` enforcement) | Restricted-token sandbox: `WRITE_RESTRICTED` token + capability-SID ACL grants on the workspace and the session temp dir + Low mandatory integrity label; **powershell tool only** (`bash` is refused in confined modes) |
| Other | none | **fail-closed**: confined commands are always refused, never silently run bare |

### Windows

The `windows-acl` runner starts each confined command from a `WRITE_RESTRICTED` token whose integrity level is lowered to Low. In `workspace-write` the token also carries capability SIDs granted write access to the workspace and the session temp dir, each root carrying an inheritable `NO_WRITE_UP` label. These two directories are the only ones that ever get a grant and a label: built-in tool storage is not granted on Windows, and directories listed in `extraWritableDirs` are writable for the write/edit tools only. `read-only` grants no write capability. Enforcement is **`partial`**, with three structural gaps inherited from the reference implementation:

- **an NTFS hard link aliases the file object**: a hard link to an authorized file inside the workspace is equally writable from outside it. Executables are the exception: a file with more than one hard link whose extension is .exe, .com, .scr or .pif receives a Medium integrity label before the grant and a repair pass immediately after propagation, so it runs at Medium outside the sandbox and is read-only for confined commands (writing or replacing it needs escalation). Deleting such a file from a confined command is denied on Windows 10 (19045) but allowed on newer builds (26xxx), where the delete is authorized through the Low parent's `DELETE_CHILD` right. A hard link created during propagation can be Low only until that repair pass; if a transient exemption failure leaves it Low, the next confined command retries the repair. Multi-hard-link files that are not executables stay writable through their outside alias
- **reads are unconfined**: like every other runner here, a confined process can read everything you can read
- **files tagged by another AppContainer tool's package SID are unreadable** to the Low-integrity child (remove the foreign ACE or reinstall the tree to recover)

The confined shell is the **`powershell` tool only**. On Windows, pi-sandbox registers its confined `bash` with `exposure: "hidden"`, which makes it *registered but unreachable*: the model never sees it, and naming it (`defaultTools`, `--tools`, `setActiveTools()`) does not activate it. Keeping the registration is deliberate — extension tools shadow same-named built-ins, so the `bash` name stays occupied by this definition and no unconfined built-in `bash` can be reached on Windows; should a future host change how `hidden` is honored, that definition still refuses every confined call (fail-closed, never spawned). `bash` is never run unconfined here unless you explicitly switch to `danger-full-access`, the only bypass (where it runs bare, as everywhere else).

Known limitation: **`defaultTools` cannot deselect an extension-registered tool** (`-name` entries only remove built-ins, and extension tools are auto-activated unless their definition opts out). pi-sandbox does not ask you to configure around this: on Windows the `bash` name is withdrawn from the model at the definition level (`exposure: "hidden"`), so there is nothing to configure away. If `powershell` is not active (a selection that leaves it out), `/permission` shows `shell: powershell only (not activated)`; `{ "defaultTools": ["+powershell"] }` adds it back. When the activation state cannot be determined at all — the extension ctx is stale after a session swap or reload, or reading the active tool list throws — the status line says `shell: powershell only (activation unknown)` instead of guessing: a bare `shell: powershell only` would read as "activated".

**Supported Windows range.** Same as the upstream design this backend ports (deepseek-harness): **no new OS floor** — the mechanism is a `WRITE_RESTRICTED` token plus a Low mandatory label, both legacy APIs — which is exactly why that route was chosen over `mxc` (Windows 11 24H2+). End-to-end verification in this repository ran on **Windows 10 Enterprise LTSC 2019 (build 17763.316)**: the automated e2e suite and the manual acceptance checklist are green there. The automated e2e suite of this change also ran green on **Windows 10 22H2 (build 19045)**. Other newer builds are expected to work (nothing in the backend depends on them), but have not been exercised here yet. Note the upstream *tests* run on Windows Server 2025, so its test fixtures are not portable to older builds; this package's Windows fixtures deliberately use version-independent primitives.

PowerShell language mode follows startup constraints, not the ACL boundary: under `read-only` PowerShell may degrade to ConstrainedLanguage (`Add-Type`/COM/reflection fail) because the session temp dir is not writable; `workspace-write` keeps FullLanguage.

**`NUL` is writable in both modes** — an environment property of the device (its DACL grants Everyone read/write/execute), not a capability grant, so it holds regardless of which roots the token was granted. It is reachable only through the device spellings: `cmd`'s `> NUL` and Node's `\\.\NUL`. A *relative* `NUL` is not the device: libuv builds NT paths and does not apply the Win32 device-name mapping, so `writeFileSync('NUL', …)` is an ordinary file named `NUL` in the child's cwd — allowed inside the workspace, denied outside it, exactly like any other name.

**Standing security-descriptor changes.** Granting is idempotent but is not revoked automatically. On Windows only the workspace and the session temp dir receive grants and labels: neither directories listed in the global `extraWritableDirs` array nor detected built-in tool storage roots receive standing ACEs or labels. After pi exits, the workspace's capability ACEs, world `FILE_DELETE_CHILD` deny and Low mandatory label remain. A workspace that cannot be granted (you cannot change its ACL — no WRITE_DAC/WRITE_OWNER) makes the confined command **fail closed** — it is never run unconfined. The first grant to a large existing workspace recursively propagates descriptors and can lengthen that command substantially; propagation runs in the standalone runner, and later calls hit the exact-match fast path. The Low label relaxes those trees for **any** Low-integrity process running as the same user, follows the file object across hard links, and stays on a file moved out of a labeled tree while it was labeled. Setting the root label back to an explicit, non-inheritable Medium label clears the labels that child objects inherited; [`/sandbox-release`](#releasing-the-sandbox-changes-on-a-workspace) does that and removes the capability and delete-deny ACEs in the same operation, so propagation also clears the ACEs children inherited. Switching back to `read-only` makes the capability ACEs inert (that token carries no capability SID) but does not remove them. The session temp dir receives the same grant, but it lives only as long as the session: it is deleted on session shutdown, taking its ACEs and label with it. `TMP`, `TEMP` and `TMPDIR` are rewritten to that directory for every model-issued command (see [Session temp dir](#session-temp-dir)), so the shared `%TEMP%` tree receives no standing change from this version on. Standing changes that earlier releases already left on `%TEMP%` and tool storage are not revoked automatically; the diagnostic skill below helps locate them, and `/sandbox-release` removes this package's grants and labels.

**Denial classification is English-only.** The denial dialects the tool matches to inject the `[sandbox: …]` denial marker, the escalation hint and the denial ledger are English Win32/`cmd`/PowerShell message text, matched against the child's **stderr**. On a localized Windows those messages are localized: the sandbox still denies the access (enforcement is language-independent), but the tool may not annotate the denial and the denial fast path will not arm (a proactive escalation request is still possible, subject to the process-wide rate limit). Treat a missing marker as a classification gap, not as a confinement failure.

`koffi` (the FFI layer for the Win32 calls) is a regular dependency, loaded lazily and only on Windows — the Win32 binding table is never materialized elsewhere.

The bundled `diagnose-windows-sandbox-acl` skill (diagnoses and repairs cases where Windows file permissions block pi-sandbox's grants) is contributed to pi **on Windows only**. Its repair modifies security descriptors, so it needs an unconfined caller — run it from an approved `danger-full-access` (or by hand).

#### Releasing the sandbox changes on a workspace

`/sandbox-release <absolute path> [<absolute path> …]` (Windows only) removes the explicit capability ACEs (allow and deny) derived for that exact directory, the exact world `FILE_DELETE_CHILD` deny and the root's Low label from each directory. The root receives an explicit, non-inheritable Medium label, so propagation clears the labels and ACEs that child objects inherited; other permissions are kept in their existing order, and explicit labels on child objects are kept. A directory is recognized only when its own explicit DACL carries an Allow/Deny ACE naming the workspace, temp or extra capability SID this package derives from that directory's canonical path; an explicit Low label or a same-shaped SID derived for another path is not evidence. The system's own Low-integrity directories (`%TEMP%\Low`, `AppData\LocalLow`, …) are therefore refused with `not a sandbox authorization root`, as is any other directory without an owned ACE. A directory renamed after its grant no longer matches the original path-derived SID and needs manual repair. A release that would leave an empty DACL is also refused (`releasing would leave an empty DACL`). Paths are split on whitespace, with double quotes preserving spaces; relative paths are rejected with `sandbox-release: paths must be absolute: …` before anything runs. A single notification carries one result line per directory. Residual Low labels or capability ACEs and entries that could not be inspected produce a warning-level summary but do not make an otherwise successful release fail. Run the command only while no session is using the directory. If a released directory is the current workspace in `workspace-write`, the next confined command grants it again.

**Repairing a machine that ran an earlier release.** Earlier releases also labeled the entire `%TEMP%` tree and built-in tool storage roots, and the labels reached every executable sharing a hard link with them. First run `/sandbox-release` on each affected root (the workspace and each storage root). Then handle entries moved out of an authorized tree while it was labeled — browser component caches (`%LOCALAPPDATA%\Microsoft\Edge\User Data\component_crx_cache`, `%LOCALAPPDATA%\PC Manager Store\webview2\EBWebView\*`) — by finding Low entries with an `S-1-4-*` ACE and setting them back to Medium manually (for example, `icacls <path> /setintegritylevel M`). **Do not** touch the system's own Low directories (`%TEMP%\Low`, `AppData\LocalLow`, `AppData\Local\Packages\*\AC`, `PlayReady`, `WindowsApps`, `DeviceSync`, etc.): they have no capability ACE and are supposed to be Low.

## Three permission modes

| Mode | File effects |
|---|---|
| `read-only` | only `/dev/null` writable |
| `workspace-write` (default) | working directory + the session temp dir (`$TMPDIR`) + detected built-in tool storage + the extra roots listed in `extraWritableDirs` writable, everything else read-only. On Windows built-in tool storage is never writable and the `extraWritableDirs` roots are writable for write/edit only |
| `danger-full-access` | sandbox bypassed entirely (explicit escape hatch) |

Network is always allowed (no network isolation).

### Session temp dir

Every session gets one private temp directory, and it is the only temp location a confined command can write. Private means write-private: reads are unconfined everywhere in this sandbox, so another session's temp dir is readable but never writable:

```
<os.tmpdir()>/pi-sandbox-<uid>/<session id>/      Linux, macOS
<os.tmpdir()>/pi-sandbox/<session id>/            Windows
```

- **Location follows the pi process's `os.tmpdir()`**: memory-backed or on disk, and governed by the OS temp policy, like any other temp on that host; a `TMPDIR` / `TEMP` you set for pi is honoured. Each subagent session gets its own directory.
- **How commands find it**: every model-issued command — confined or not, in all three modes — runs with `TMPDIR`, `TMP` and `TEMP` pointing at the directory. Tools that honour them (`mktemp`, Python, Node, Go, compilers, …) land there automatically and stay there for the rest of the session. The same variables are set on an escalated retry, so `$TMPDIR/x` written by a confined call is the file the unsandboxed retry reads.
- **What is not covered**: the host temp dir (`/tmp`, `$TMPDIR`, `%TEMP%`) is read-only in confined modes. A command that hard-codes `/tmp/...` is denied and receives a hint naming the session temp dir; reading host temp files and connecting to sockets there (X11, ssh-agent) still works. On macOS, APIs that ignore `TMPDIR` (for example Java's `java.io.tmpdir`) keep using the OS temp dir and are denied.
- **Lifecycle**: created on the first model-issued tool call of the session (`/permission` shows the path and creates nothing) and deleted on session shutdown (best effort: files still in use on Windows are left for the sweep). A `/reload` keeps it; `/new`, `/resume` and fork end it. A crashed pi leaves the directory behind with a pid marker, and the next pi process sweeps it once that pid is gone or the marker is more than 7 days old — an idle session can therefore lose its temp dir after 7 days and gets an empty one on its next call.
- **Grant**: the same directory is the temp root of all four runners and of the write/edit fence, granted at its real path (bwrap `--bind`, Landlock `--rw`, seatbelt `subpath`, windows-acl `--temp`). Under `read-only` it exists but is not writable.

## /permission command

- `/permission` — show the current status (mode/source, runner, workspace, the session temp dir as `temp:`, and `tool storage: auto (...)` / `off`; with the built-in Windows runner, enabled tool storage instead shows `tool storage: not granted on Windows`. Custom roots appear as `extra writable:`, with `(file tools only on Windows — confined commands are denied)` for the built-in Windows runner in `workspace-write`, and `(inactive: <mode>)` when not applicable)
- `/permission <read-only|workspace-write|danger-full-access>` — switch mode, **process-wide**: the next tool call in the parent session and in every subagent child session adopts it immediately
- `/sandbox-release <absolute path> [<absolute path> …]` (Windows only) — remove standing grants and Low labels; see [Releasing the sandbox changes on a workspace](#releasing-the-sandbox-changes-on-a-workspace)

## Escalation approval (model-initiated, dual-track)

bash/write/edit take two optional parameters: `sandbox_permissions` (`workspace-write` or `danger-full-access`) + `justification` (a one-sentence reason). A strictly wider request reaches the one-shot approval prompt through one of two tracks:

- **Denial fast path**: when this session already had a **real sandbox denial** of the same kind (bash ↔ `command`, write/edit ↔ `operation`), the retry goes straight to approval and neither reads nor consumes the proactive budget — it is honored even when that budget is empty. A denial record is **consumed once**: one denial buys exactly one escalation retry (approval still applies to that one call only);
- **Proactive request**: without a matching denial the request may still ask, but it consumes one token from a process-wide bucket: 3 tokens to start and at most 3, one refilled every 5 minutes (settled lazily, no timer, never persisted — a pi restart starts full again). The parent session and **every** subagent session in the same pi process share that one bucket, so concurrent children cannot multiply the prompts; a token is consumed when the request actually enters approval, and Allow once, Deny, cancellation and approval errors **never refund** it. With an empty bucket no prompt is shown: the call runs at the current mode and its result carries a `[sandbox: proactive escalation was rate-limited …]` note telling the model to continue confined rather than rewrite the call (a non-zero bash exit carries it too; paths that throw — abort, timeout, runner failure, a fence denial, or any other error the tool itself raises — carry none and keep the existing error protocol);
- **Token-spent reminder**: every token the proactive track consumes produces one reminder for the model that made the request, in its very next request: a token was spent, it is never refunded whether the user allowed, denied or cancelled, and proactive approval is rate-limited. The reminder is injected through the `context_with_system` event, applies to that request only and is never written to the session; existing messages, mid-conversation system updates included, stay exactly where they are; it repeats until an assistant message completes normally (so the request after a provider error or an abort still carries it). Denial fast-path retries and rate-limited calls emit no reminder;
- same-mode requests and invalid targets enter neither track (no prompt, no token);
- with **no approval channel** (headless, cross-process subagents) a strictly wider request still fails closed and nothing is executed, without consuming a token. A session with a direct UI can make proactive requests even without a session id; the denial fast path still requires a session id and a same-kind record;
- the tools' standing rules state the same policy: escalate only when the exact call is known to need a wider mode (never defensively), denial retries do not consume the proactive budget, a rate-limited call continues at the current mode without being rewritten to bypass the sandbox, and Deny or unavailability ends in an explanation rather than a workaround;
- placeholder parameters are normalized per field: omission and JSON `null` both mean "no request", and the parameter schema declares `null` explicitly — so models on strict-schema providers (where pi marks both fields as required) have a valid "no escalation" value to send; a `"null"` or blank string in `justification` is normalized the same way. String placeholders (`"null"` / empty / whitespace) get one more layer of protection: the tools' `prepareArguments` strips them **before** pi validates the arguments — strict-schema models often write the required-but-optional fields as the string `"null"`, and this keeps such calls running instead of failing with an error that has nothing to do with the sandbox.

The prompt offers **Deny / Allow once**, Deny first so a stray Enter does not grant anything; after choosing Deny you may type an **optional reason** (press Enter to skip) that is passed back to the model with the rejection, so it understands why instead of retrying a rewritten command. A subagent child session's escalation (foreground or background) is forwarded to the parent session's prompt (in-process pi-subagents, and the parent must have UI); with no parent channel available (headless, cross-process subagents) escalation is always refused (fail-closed) — widen the process mode with `/permission` to unblock it.

Only the literal **Allow once** grants the escalation; `Deny` keeps its rejection message (plus the optional reason) and `undefined` means *cancelled*. Any other value coming back through the UI/RPC boundary (an RPC client echoing `"Allow"`, `null`, an object) is an invalid approval and fails closed with `nothing was executed`. When the host is not a TUI, each dialog also carries a 300 s local deadline plus a local abort path: if the client never answers, the approval settles as *cancelled* (not as a denial) and nothing runs; a result arriving after that is discarded.

When approvals overlap, the host manages their dialogs. In the TUI, the newest dialog receives focus; earlier dialogs remain on the host's dialog stack, temporarily hidden rather than cancelled, and reappear when the dialogs above them close. If new approvals keep arriving, an earlier request may be handled later; pi-sandbox makes no ordering guarantee. `/reload` or switching sessions may leave the approval for the current call pending (host behavior) without affecting other approvals. In RPC mode, each approval request settles independently, and an unanswered one settles as *cancelled* at its 300 s local deadline.

Immediately before the initial approval selection, the visible UI's instance emits `notify:request` with `{ title: "Approval required", body: <approval title>, urgency: "critical" }`. Brokered approvals use the parent instance's event bus, never the requesting child's. The optional denial-reason step emits nothing further. Delivery is fire-and-forget, and an announcement failure does not change approval control flow.

**Cache/data relocation is out of policy.** The tools' rules instruct the model never to work around the sandbox by relocating global cache/data directories into the workspace — via environment-variable overrides (`XDG_CACHE_HOME`, `HOME`, `UV_CACHE_DIR`, `npm_config_cache`, `PNPM_HOME`, …), cache-relocating flags (`--cache-dir`, `--store-dir`, …), or config files — and to run tools unmodified instead, including on the escalated retry: a relocation is silent, it suppresses the denial that would have armed the fast-path retry and bypasses approval altogether. This is a prompt-level policy only: pi-sandbox does not detect or refuse such commands, and an explicit user request to relocate stays legitimate. Common tools are covered by built-in storage profiles; other custom paths are added by the **user** to the global `extraWritableDirs` array. The model still must not relocate cache/data directories itself.

## Configuration

Settings are read under `extensionSettings.pi-sandbox` from both the global `<agentDir>/settings.json` and the project `<cwd>/<CONFIG_DIR_NAME>/settings.json`. `CONFIG_DIR_NAME` is the host's project config directory name (`.pi` by default; it can be customized by pi), so pi-sandbox does not hardcode `.pi`. The project layer is loaded **only when pi reports the project as trusted** and the selected process runner can protect that directory inside a writable workspace. The host merges `extensionSettings` recursively; scalar values and arrays from the project replace their global counterparts. Global config stays cached for the extension instance, and project config is cached per canonical cwd, trust state, and capability: restarting pi is the guaranteed way to pick up changes, and `/reload` is not guaranteed to rebuild these caches. The legacy `~/.pi/agent/sandbox.json` and `~/.pi/agent/sandbox-writable.json` files are ignored silently, with no compatibility warnings.

`~/.pi/agent/settings.json`:

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "mode": "workspace-write",
      "runnerCommand": null,
      "runnerFailureSignatures": null,
      "probeTimeoutMs": 5000,
      "toolStorage": true,
      "extraWritableDirs": []
    }
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `mode` | `workspace-write` | default permission mode; invalid values fall back to the default with a warning |
| `runnerCommand` | `null` | custom bwrap-compatible runner argv (must be paired with the next field) |
| `runnerFailureSignatures` | `null` | fatal diagnostic signatures for the custom runner (non-empty single lines) |
| `probeTimeoutMs` | `5000` | runner capability probe timeout (positive) |
| `toolStorage` | `true` | detect and grant built-in tool storage; `false` disables all profiles, invalid values warn and use the default. Ignored on Windows — a load-time warning says so when it is set to true explicitly |
| `extraWritableDirs` | `[]` | additional writable directory paths; a non-array or an array containing non-strings is warned about and ignored as a whole |

Add custom roots directly to the same array:

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "extraWritableDirs": ["~/.cache/uv", "~/.local/share/pnpm/store", "/srv/team-data"]
    }
  }
}
```

Extra writable roots apply in `workspace-write` mode only, beyond the workspace and the session temp dir. On Windows they are writable for the write and edit tools only: confined commands are denied there and go through escalation. Entries must be absolute paths; `~` / `~/` (Win32 `~\`) expand to your home, `~user` is unsupported. Non-absolute, missing, or non-directory entries are warned about at load and ignored one by one. An `extraWritableDirs` value that is not an array of strings is warned about and ignored as a whole, leaving no extra roots; an absent value or `[]` means no extra roots, silently. The list is independent of the core fields: it never changes `mode` or the runner settings, and valid roots still apply if invalid `runnerCommand` / `runnerFailureSignatures` or `probeTimeoutMs` make the core config fall back to defaults. If the host cannot parse the whole `settings.json`, it owns that syntax error and pi-sandbox receives no namespace, so its defaults apply.

### Project config directory protection

In `workspace-write`, pi-sandbox protects `<workspace>/<CONFIG_DIR_NAME>` even though the rest of the workspace is writable. This keeps confined writes away from project extensions, agents, skills, prompts, themes, and the project sandbox settings themselves. The write/edit fence denies the path on every platform, including when it does not exist and when `extraWritableDirs` names it or one of its ancestors. `danger-full-access` and an approved escalation bypass the protection; `read-only` already denies all writes.

Shell-side enforcement depends on the **actually selected** runner:

| Runner | Project dir in confined shell | Project settings layer |
|---|---|---|
| bwrap | read-only bind after all writable mounts | supported |
| seatbelt | trailing SBPL deny for lexical and resolved paths | supported |
| custom bwrap-compatible runner | same bwrap-profile behavior | supported |
| landlock | not enforceable: allow-list rules cannot subtract a child tree | ignored entirely |
| windows-acl | no nested deny ACE / delete-right carve-out yet | ignored entirely |
| unavailable | no verified process confinement | ignored entirely |

On Linux, if bwrap is unavailable and the chain falls back to landlock, the project namespace is therefore ignored even though bwrap would have supported it. “Ignored entirely” means none of its values—including `mode`, `runnerCommand`, and `extraWritableDirs`—are validated or applied; global settings remain in effect and a non-empty project namespace produces one warning per cached workspace/key. `/permission` shows whether the project layer is enabled, untrusted, absent, or ignored for the selected runner, and reports the shell protection state.

For a missing project directory, bwrap mounts a read-only tmpfs at that path. This blocks creating it from the confined command; bwrap may leave an empty mountpoint directory in the host workspace. A symlinked project config directory fails closed before spawn. Seatbelt denies both the lexical path and its realpath. The protection is path-based: an existing hard link to a file inside the directory can still be modified through that alias, and Seatbelt's real-macOS behavior remains unverified because this repository has no macOS CI.

Config warnings never go straight to the terminal: the config is read before any UI context exists, so warnings are buffered and then delivered by the first session with a UI — in the TUI they show up in the chat as a `Warning: …` line (rather than being painted over by the interface), while `-p` / JSON mode writes them to stderr.

### Built-in tool storage

**Windows (windows-acl) grants none of it.** Detection, directory creation and the process-side grant are all skipped: /permission shows tool storage: not granted on Windows, write/edit are fenced out of tool storage, and a confined command that needs to write a store fails confined and goes through escalation. Granting shared stores would spread Low integrity labels — through hard links — to the executables they contain. A confined pnpm install that must write the shared store fails confined and goes through escalation.

On Linux and macOS, `workspace-write` detects and grants persistent storage for common tools by default, so ordinary `uv sync`, `uv pip install`, `pnpm install`, and similar commands need neither environment relocation nor escalation. Detection inspects PATH entries (`playwright` or `playwright-cli`) and fixed project entry points: `mvnw` / `gradlew`, `node_modules/.bin/playwright` / `playwright-cli` (including `.cmd` / `.ps1`), and a project-local virtualenv's `playwright` script (`.venv` or `venv`, `bin/` or `Scripts/`). It never runs the tools, parses shell commands, or reads dependency manifests. Python Playwright writes the same browser storage as the Node package, so one profile covers both; the venv entries cover `python -m playwright install` without an activated venv, while pipx, `uv tool`, and `pip --user` installs are covered by the PATH entry. A Corepack entry activates the Corepack, pnpm, and Yarn profiles. Generic launchers such as `npx` do not activate Playwright unless a PATH or fixed local Playwright entry exists.

| Profile | Storage included | Main path overrides |
|---|---|---|
| pip | HTTP and wheel cache | `PIP_CACHE_DIR`, `XDG_CACHE_HOME` |
| uv | dependency cache + managed Python `python/` | `UV_CACHE_DIR`, `UV_PYTHON_INSTALL_DIR`, XDG |
| npm | cache, logs, and npx content | `npm_config_cache` / `NPM_CONFIG_CACHE` |
| Corepack | package-manager downloads and cache | `COREPACK_HOME` |
| pnpm | **store + cache + state + named lock directories** | `PNPM_HOME`, XDG cache/data/state |
| Yarn | Classic cache + Berry global cache/metadata | `YARN_CACHE_FOLDER`, `YARN_GLOBAL_FOLDER` |
| Bun | global package cache (including optional links store) | `BUN_INSTALL_CACHE_DIR` |
| Go | module cache + build cache | `GOMODCACHE`, `GOCACHE`, `GOPATH` |
| Maven | local repository + Wrapper distributions | `MAVEN_USER_HOME` affects the wrapper only |
| Gradle | `caches/`, `daemon/`, `jdks/`, `wrapper/dists/` | `GRADLE_USER_HOME` |
| vcpkg | binary/registries caches + manifest `downloads/`, `buildtrees/`, `packages/` | `VCPKG_DEFAULT_BINARY_CACHE`, `X_VCPKG_REGISTRIES_CACHE`, `VCPKG_DOWNLOADS`, `VCPKG_ROOT`, XDG cache |
| Playwright | downloaded browser binaries | `PLAYWRIGHT_BROWSERS_PATH`, `INIT_CWD`, XDG cache on Linux |

Paths follow Linux, macOS, and Windows conventions plus the parent process's environment. Examples on Linux: uv cache is `~/.cache/uv` and the pnpm store is `~/.local/share/pnpm/store`. On macOS, pip uses `~/Library/Caches/pip` and the pnpm store uses `~/Library/pnpm/store`. On Windows, uv cache is `%LOCALAPPDATA%\uv\cache`, managed Python is `%APPDATA%\uv\data\python`, and the pnpm store is `%LOCALAPPDATA%\pnpm\store`. pnpm locks grant only named children under the XDG runtime root or `%LOCALAPPDATA%`, never either shared base itself.

vcpkg caches use `%LOCALAPPDATA%\vcpkg` on Windows and `$XDG_CACHE_HOME/vcpkg` or `~/.cache/vcpkg` on Linux/macOS; setting `VCPKG_ROOT` adds only its `downloads/`, `buildtrees/`, and `packages/` children. Playwright uses `%LOCALAPPDATA%\ms-playwright` on Windows, `~/Library/Caches/ms-playwright` on macOS, and `$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright` on Linux. A relative `PLAYWRIGHT_BROWSERS_PATH` resolves from `INIT_CWD`, falling back to the workspace.

Missing built-in storage roots are created before an actual `workspace-write` call. Read-only, danger-full-access, and `/permission` queries create nothing. Every call revalidates the roots, so a deleted directory can be recreated on the next call. A root that cannot be created or validated is warned about and omitted without disabling confinement for unrelated commands. PATH, environment, and tool installation state are cached per process; restart pi after changing them.

**Global installs stay blocked.** `uv tool install`, `uv pip install --system`, `pnpm add -g`, global self-updates, PATH bin/shim directories, user configuration, and credentials gain no automatic write access. Creating global executable entries with an explicit `uv python install` is outside the storage grant; PEP 514 registry writes on Windows are not directory grants. A pnpm store selected on another volume, and custom paths set through config files or CLI flags, still require explicit user authorization. vcpkg's classic `installed/` tree and Playwright's system Chrome/Edge install locations are not granted. `PLAYWRIGHT_BROWSERS_PATH=0` selects package-local `.local-browsers`: workspace-local packages are already covered, while package locations outside the workspace require explicit authorization.

Use the global `extraWritableDirs` array for those custom paths and tools without a built-in profile. Unlike built-in roots, manual entries **must already exist**; the extension does not create them. Cargo has no first-version profile: its `CARGO_HOME/.package-cache` lives at the root, so granting the whole directory with the current directory-only pipeline would also grant `bin/`. Add it manually only if you accept that trade-off. Normal CMake builds need no global dependency cache; projects explicitly using the user package registry can grant POSIX `~/.cmake/packages` manually.

## Security notes

- On Windows the Low label follows the file object: it reaches every hard link of a labeled file (package-manager stores share files with each project's node_modules) and every file moved out of a labeled tree while it was labeled, and it outlives pi. This version grants and labels only the workspace and the session temp dir, keeps multi-hard-link executables at Medium except for the brief propagation-to-repair window (a temporarily failed exemption is retried by the next confined command), and ships /sandbox-release to undo the standing changes
- Confined processes can **read** everything you can read on the host (including `~/.ssh` and the like) — that is this sandbox's design semantics (same as the deepseek harness); root-only files stay protected by file permissions
- Built-in stores/caches/managed runtimes are part of the same-user trust domain: content written by a confined process may be reused by later unconfined tools. pnpm store integrity checks do not make an untrusted writer safe. Set `toolStorage:false` to disable all built-in grants
- **Do not** put your home directory, `~/.pi`, or any ancestor of pi's agent dir into `extraWritableDirs`: the confined model could then rewrite the global `settings.json`, `AGENTS.md`, or extensions — which run unconfined on the next start; such entries are warned about at load time, but still kept (warn-only)
- The host's own temp dir is read-only in confined modes: confined commands cannot write the `/tmp` / `$TMPDIR` / `%TEMP%` the pi process itself uses — inside a command those variables already point at the [session temp dir](#session-temp-dir). A command that hard-codes `/tmp/...` is denied and gets a hint naming the session temp dir
- Temp files do not outlive the session: the session temp dir is deleted on session shutdown, so a background process that keeps running after it loses its temp dir, and a session idle for more than 7 days may have its temp dir swept by another pi process (it gets an empty one on the next call). Crash leftovers are swept the same way
- Confined child processes force `LC_MESSAGES=C` (so denial diagnostics stay classifiable) and do not touch your `LANG`/`LC_CTYPE`
- Confined bash runs in its own process group (detached): timeout/abort kills the whole group, but if pi itself is hard-killed (e.g. SIGKILL), background grandchildren spawned by the command may survive (pi's internal child-tracking API is not available to extensions)
- The landlock fallback is partial enforcement on older kernel ABIs (the status output says so)

## Migrating from pi-container-sandbox 1.x

- Config lives in `<agentDir>/settings.json` and, when the project is trusted and the selected runner supports project-config protection, `<cwd>/<CONFIG_DIR_NAME>/settings.json`, under `extensionSettings.pi-sandbox`. Unsupported runners ignore the entire project namespace. The legacy `sandbox.json` and `sandbox-writable.json` files are ignored silently — move any settings you rely on into the new namespace. The old `image`/`runtime`/`host` sections are not read and have no migration effect
- The container runtime (docker/podman), image builds, `runtime.mounts`, the `/sandbox` command, `--container*` flags, and the external-path approval flow are not part of this package
- Container-grade isolation (separate filesystem/network namespaces) is out of scope for this package. The old `@yandy0725/pi-container-sandbox` is retired from this repo (npm package deprecated; source in git history at `pi-container-sandbox-v1.3.0`)
- If you still run the old `@yandy0725/pi-container-sandbox`: it and `pi-sandbox` are **mutually exclusive** — both take over `bash`/`write`/`edit`, but their configuration formats differ (the old package reads `~/.pi/agent/sandbox.json`; this version reads `extensionSettings.pi-sandbox` in `~/.pi/agent/settings.json`) — enable only one at a time, and uninstall or disable the other before switching. pi-sandbox reads project settings only under the trust and runner-capability rules above; the old package still reads its own project scope

## Development

```bash
pnpm test              # unit + integration (integration auto-skips without a runner)
pnpm run typecheck
./tests/e2e.sh
```

`src/win32/*.js` is plain JavaScript — the runner and the release entry start as standalone `node` processes from `node_modules`, where Node does not strip TypeScript. It is linted and type-checked: `tsconfig.json` enables `checkJs`, and the Win32 binding table is described by one typedef in `ffi.js` that every module's `api` parameter refers to.

### Host adapters and backend definitions

Platform knowledge lives in exactly two places:

- the host adapter — the operating-system facts come from the shared host adapter bundled with this package (`@yandy0725/pi-shared/host`): path semantics (separators, case folding, drive roots), environment lookup, directory conventions (XDG, `~/Library`, AppData), uid and temp-root facts, and process control (`spawnDetached` and tree termination: a process group on POSIX, `taskkill /T /F` on Windows). `src/host.ts` appends only the sandbox-specific shell policy — `confinableShells`, `refusedShells`, `registerPowerShellTool`, `unsupportedShellError`, `tempBaseDir()` — and overrides `killTree` on Windows to terminate only the direct child, since the Job Object owns the descendants. `src/host.ts` reads `process.platform` only inside `detectHost()`.
- `src/backends/` — one definition per sandbox mechanism (`bwrap`, `landlock`, `seatbelt`, `windows-acl`, plus the custom runner): argv prefix, availability and probe, denial dialect, failure rules, extra-root capabilities, and the platform-specific commands and skills a backend contributes.

Everything else reads those objects and never compares platform or backend names; `tests/unit/architecture.test.ts` enforces the boundary. To add a backend, add a definition to `BACKENDS`; to support another OS, extend the shared adapter. Tests inject `hostFor(platform)` to cover another platform's branches and lexical path semantics — behaviour that depends on the real OS (ACLs, case-insensitive file systems, junctions, permission bits) stays in `tests/win32/` and `tests/posix/`.

### Verifying escalation forwarding with a local build

The parent session can load a local pi-sandbox via `pi -e <path>`, but **`-e` only affects the parent**: pi-subagents builds a separate resource loader for each child session, so the child **re-discovers** extensions from `agentDir` and the project `.pi/`. If `~/.pi/agent/settings.json` still declares `npm:@yandy0725/pi-sandbox`, the child loads the published build and forwarding **fails silently** (the child only reports `requires approval, but no approval channel is available`). Make both sides discover the same build:

```bash
AG=$(mktemp -d); cp ~/.pi/agent/auth.json "$AG/" 2>/dev/null || true
cat > "$AG/settings.json" <<EOF
{ "packages": ["<repo>/pi-sandbox", "<repo>/pi-subagents"] }
EOF
cd <writable project dir> && PI_CODING_AGENT_DIR="$AG" pi
```

Observations and the verification record live in `docs/superpowers/specs/2026-09-30-escalation-approval-forwarding-design.md` §11.

## UI surface

| Method | Guard | Outside TUI (RPC / headless) |
|---|---|---|
| `select` + `input` (escalation approval for `sandbox_permissions` / `file_operation` requests; the `input` step collects an optional denial reason) | `hasUI` picks the channel; `mode` picks the deadline — only `tui` is treated as attended. A subagent session resolves the nearest registered parent channel that still has UI and uses **that parent's** `ctx.mode`, never the child's | Forwarded as `extension_ui_request` with a derived `AbortSignal` and `timeout`. A host that is not `tui` gets a local 300 s deadline per dialog plus a local abort path that races the host promise, so a client that silently drops the request settles as *cancelled* instead of hanging the turn, and anything that arrives after the deadline (including a late `"Allow once"`) is discarded. Only the literal `"Allow once"` grants the escalation (`"Deny"` and cancellation keep their own branches); any other value (`"Allow"`, `null`, an object) fails closed with `nothing was executed`. The deadline only cancels that approval: it never grants it and never records a user denial |
| `notify` (config warnings, `/permission` feedback) | `hasUI` for warnings | Warning routing: `notify` when a UI is available; stderr only when no UI has ever appeared in the process (`pi -p`, JSON); a no-UI subagent session buffers them instead of printing over the parent's TUI |
| `notify` (the `/sandbox-release` summary) | none — best-effort | Fire-and-forget in RPC and headless hosts: the summary may be dropped, but the release itself has already run |

## License

MIT

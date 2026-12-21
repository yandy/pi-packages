# pi-sandbox

pi coding-agent extension: process-level sandbox (bwrap / landlock / seatbelt / windows-mxc / windows-acl) — workspace and detected tool storage writable, everything else readable, fail-closed.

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
| Windows | `windows-mxc` (preferred, `partial` enforcement) | MXC ProcessContainer with explicit read/write/deny path policy; optional `@microsoft/mxc-sdk` 1.2.0; **powershell tool only** (`bash` is refused in confined modes) |
| Windows | `windows-acl` (fallback, `partial` enforcement) | `WRITE_RESTRICTED` token at the caller's integrity level + capability-SID ACL grants; no new Low labels or Everyone delete-child deny; **powershell tool only** |
| Other | none | **fail-closed**: confined commands are always refused, never silently run bare |

### Windows

Windows selects **`windows-mxc` first and `windows-acl` second**. Both report **`partial`** enforcement and use the `powershell` tool only. In `workspace-write`, both backends pass the workspace, session temp dir and every valid directory in `extraWritableDirs` to the confined command; the same extra roots are also available to write/edit. Built-in tool storage is never granted automatically on either Windows backend, but a concrete storage directory can be listed explicitly in `extraWritableDirs`. `read-only` grants no write roots.

The ACL fallback keeps the token at the caller's integrity level. New grants add only path-derived capability-SID allow ACEs: they do **not** lower the token to Low, write Low/Medium labels, add an Everyone `FILE_DELETE_CHILD` deny, or traverse multi-hard-link executables for label exemptions. Its accepted structural limits are:

- **an NTFS hard link aliases the file object**: path-derived ACLs do not make an outside hard-link alias read-only;
- **reads are unconfined**: like every other runner here, a confined process can read everything you can read;
- **deletion is weaker than content-write confinement**: without the old global delete-child deny, a parent directory's ordinary `FILE_DELETE_CHILD` permission can let a confined command delete or replace an object outside the write roots. This downgrade is deliberate; modifying the object's contents outside a grant is still denied. ACL also cannot reliably protect the nested project config directory from shell commands.

**ACL Node pipe limitation.** On Node versions affected by [libuv#5464](https://github.com/libuv/libuv/issues/5464), a grandchild spawned with `stdio: "pipe"` can fail with exactly `EPERM` because libuv's server-end pipe security descriptor does not inherit the restricted token's default DACL. `ignore` and inherited stdio are unaffected; the real ACL test accepts either full success or that exact known `EPERM`, not any other failure. On the verified host, the current pwsh also failed to capture native `cmd.exe` or Node output under ACL with Access denied on its `\\.\pipe\LOCAL\dotnet_*` IPC pipe; direct PowerShell output and Windows PowerShell 5.1 native-output capture worked. MXC uses inherited stdio and passed piped Node plus both PowerShell native-output capture probes on that host.

The confined shell is the **`powershell` tool only**. On Windows, pi-sandbox registers its confined `bash` with `exposure: "hidden"`, which makes it *registered but unreachable*: the model never sees it, and naming it (`defaultTools`, `--tools`, `setActiveTools()`) does not activate it. Keeping the registration is deliberate — extension tools shadow same-named built-ins, so the `bash` name stays occupied by this definition and no unconfined built-in `bash` can be reached on Windows; should a future host change how `hidden` is honored, that definition still refuses every confined call (fail-closed, never spawned). `bash` is never run unconfined here unless you explicitly switch to `danger-full-access`, the only bypass (where it runs bare, as everywhere else).

Known limitation: **`defaultTools` cannot deselect an extension-registered tool** (`-name` entries only remove built-ins, and extension tools are auto-activated unless their definition opts out). pi-sandbox does not ask you to configure around this: on Windows the `bash` name is withdrawn from the model at the definition level (`exposure: "hidden"`), so there is nothing to configure away. If `powershell` is not active (a selection that leaves it out), `/permission` shows `shell: powershell only (not activated)`; `{ "defaultTools": ["+powershell"] }` adds it back. When the activation state cannot be determined at all — the extension ctx is stale after a session swap or reload, or reading the active tool list throws — the status line says `shell: powershell only (activation unknown)` instead of guessing: a bare `shell: powershell only` would read as "activated".

**MXC requirements and fallback.** MXC requires a ProcessContainer host whose SDK probe reports `base-container` with deny-path support (the base-container route targets **Windows 11 24H2+**), plus **Node 24.21+ in the 24.x line, Node 26.8+ in the 26.x line, or Node 27+**. Node 25 and Bun do not use this backend. `@microsoft/mxc-sdk` **1.2.0** is an optional dependency, but unless the package manager omits optional dependencies it is downloaded and installed by default on **every platform** (about 120 MiB), not only on Windows. Non-Windows hosts never load it. On Windows, an absent SDK, native load failure, unsupported Node, missing helper, probe error or probe timeout selects ACL instead of leaving the command unconfined. Platform-specific distribution remains follow-up work; a cross-platform clean-room installation has not been verified. The current implementation and real MXC acceptance were exercised on **Windows 11 build 26300 with Node 26.14.0**. ACL remains the legacy-API fallback for hosts that cannot satisfy those gates; older ACL verification is not evidence that MXC supports those older systems.

After selection, the MXC helper performs its host probe as before and runs `probe(request)` in a separate Node child. The complete request travels over stdin to `mxc-probe.js --request`, never through argv or a temporary file, and that probe is bounded by `probeTimeoutMs`; no additional MXC timeout is imposed on the actual workload. Every TypeScript-built `workspace-write` request carries both `--protected` and `--no-acl-fallback`: even when project settings are absent or untrusted, `.pi` can contain extensions, skills or other settings, so import, host/request-probe, timeout, malformed-output or other preparation failures **never fall back to ACL** and the command is not executed. The helper independently enforces the same rule if either a protected root or the flag is present. Ungated `read-only` calls have no protected root and may use the in-process ACL fallback for pre-spawn failures. Once `spawnWithExtendedOptions` has been attempted, no failure is retried through ACL.

**MXC known limits.** Policy is path-based, so hard-link names are evaluated independently rather than as one protected file identity. For a project config directory that is a junction, the helper denies both its lexical path and resolved target without replacing the junction; that negative case passed on build 26300, but junction and missing-path behavior is not claimed for every Windows build. A volume-root write grant is not recursive, so this backend grants concrete directories rather than relying on volume-root writes. Read-only volume-root enumeration, non-system volumes, UNC/network shares and removable media have not all been exercised; explicit network/removable paths contribute their volume root to the policy, and a slow or incompatible request follows the pre-spawn fallback rule above. MXC does not add network isolation.

PowerShell language mode follows startup constraints rather than a backend capability grant: under `read-only` PowerShell may degrade to ConstrainedLanguage (`Add-Type`/COM/reflection fail) because the session temp dir is not writable; `workspace-write` keeps FullLanguage when the host and backend startup permit it.

**`NUL` is writable in both modes** — an environment property of the device (its DACL grants Everyone read/write/execute), not a capability grant, so it holds regardless of which roots the token was granted. It is reachable only through the device spellings: `cmd`'s `> NUL` and Node's `\\.\NUL`. A *relative* `NUL` is not the device: libuv builds NT paths and does not apply the Win32 device-name mapping, so `writeFileSync('NUL', …)` is an ordinary file named `NUL` in the child's cwd — allowed inside the workspace, denied outside it, exactly like any other name.

**Standing security-descriptor changes and migration.** ACL granting is idempotent but is not revoked automatically. In `workspace-write`, the workspace, session temp dir and explicitly configured extra roots receive standing capability allow ACEs; new grants add no integrity labels or Everyone delete-child deny. MXC does not change host DACLs. A root that cannot be granted (no WRITE_DAC/WRITE_OWNER) makes the ACL command **fail closed**, never run unconfined. The first grant to a large existing tree recursively propagates descriptors and can lengthen that command; later calls use the exact-match fast path.

On the next grant to an old authorization root, ACL removes the exact legacy Everyone delete-child deny. If that same root carries its exact path-derived capability ACE and the exact old inheritable Low label, it also writes an explicit non-inheritable Medium label so inheritance clears old Low labels below it; an unowned or foreign Low label is not used as migration evidence. Explicit labels left on child objects are not claimed to be fully erased by this migration. [`/sandbox-release`](#releasing-the-sandbox-changes-on-a-workspace) remains available on Windows, including when MXC is selected, to remove historical capability/delete-deny ACEs and Low-label residue.

Switching to `read-only` makes ACL capability ACEs inert but does not remove them. The session temp dir is deleted on session shutdown, taking its ACEs with it; `TMP`, `TEMP` and `TMPDIR` point there for every model-issued command (see [Session temp dir](#session-temp-dir)), so the shared `%TEMP%` tree receives no new standing grant. Changes left by earlier releases on `%TEMP%` or tool storage are not all revoked automatically: the next grant migrates an old root as described above, and `/sandbox-release` handles manual historical cleanup.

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
| `workspace-write` (default) | working directory + the session temp dir (`$TMPDIR`) + detected built-in tool storage + the extra roots listed in `extraWritableDirs` writable, everything else read-only. On Windows built-in tool storage is not granted automatically; explicit `extraWritableDirs` roots are writable by confined commands and write/edit on both Windows backends |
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
- **Grant**: the same directory is the temp root of every runner and of the write/edit fence, granted at its real path (bwrap `--bind`, Landlock `--rw`, seatbelt `subpath`, Windows `--temp`). Under `read-only` it exists but is not writable.

## /permission command

- `/permission` — show the current status: mode/source, runner, workspace, `project config:` (`enabled (<path>)`, `not present`, `ignored (project is not trusted)`, or `ignored (<runner> cannot protect <path>)`), and `project dir:` with separate write/edit and shell state. MXC reports `shell: read-only in confined shell (windows-mxc)`; ACL reports `shell: NOT enforced by confined shell (windows-acl); write/edit still denied`. In `read-only` and `danger-full-access` the shell protection text is explicitly inactive. The output also includes the session temp dir as `temp:`, custom roots as `extra writable:`, tool storage (`auto (...)` / `off`, or `not granted on Windows` for either built-in Windows backend), and the PowerShell activation line. Non-workspace modes add `(inactive: <mode>)` to extra-root and tool-storage lines where applicable. Querying status does not create the temp dir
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
| `probeTimeoutMs` | `5000` | backend-selection and MXC request-probe timeout in milliseconds (positive) |
| `toolStorage` | `true` | detect and grant built-in tool storage; `false` disables all profiles, invalid values warn and use the default. Built-in storage is not granted automatically on Windows — a load-time warning says so when it is set to true explicitly; name a concrete directory in `extraWritableDirs` instead |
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

Extra writable roots apply in `workspace-write` mode only, beyond the workspace and the session temp dir. On both Windows backends they are passed to the confined command and allowed by write/edit; built-in tool storage still requires such an explicit entry. Entries must be absolute paths; `~` / `~/` (Win32 `~\`) expand to your home, `~user` is unsupported. Non-absolute, missing, or non-directory entries are warned about at load and ignored one by one. An `extraWritableDirs` value that is not an array of strings is warned about and ignored as a whole, leaving no extra roots; an absent value or `[]` means no extra roots, silently. The list is independent of the core fields: it never changes `mode` or the runner settings, and valid roots still apply if invalid `runnerCommand` / `runnerFailureSignatures` or `probeTimeoutMs` make the core config fall back to defaults. If the host cannot parse the whole `settings.json`, it owns that syntax error and pi-sandbox receives no namespace, so its defaults apply.

### Project config directory protection

In `workspace-write`, pi-sandbox protects `<workspace>/<CONFIG_DIR_NAME>` even though the rest of the workspace is writable. This keeps confined writes away from project extensions, agents, skills, prompts, themes, and the project sandbox settings themselves. The write/edit fence denies the path on every platform, including when it does not exist and when `extraWritableDirs` names it or one of its ancestors. `danger-full-access` and an approved escalation bypass the protection; `read-only` already denies all writes.

Shell-side enforcement depends on the **actually selected** runner:

| Runner | Project dir in confined shell | Project settings layer |
|---|---|---|
| bwrap | read-only bind after all writable mounts | supported |
| seatbelt | trailing SBPL deny for lexical and resolved paths | supported |
| custom bwrap-compatible runner | same bwrap-profile behavior | supported |
| landlock | not enforceable: allow-list rules cannot subtract a child tree | ignored entirely |
| windows-mxc | `deniedPaths` for both lexical and resolved project-dir paths; nested RW grants inside the protected tree are removed | supported |
| windows-acl | no reliable nested deny / parent delete-right boundary | ignored entirely |
| unavailable | no verified process confinement | ignored entirely |

On Linux, if bwrap is unavailable and the chain falls back to landlock, the project namespace is therefore ignored even though bwrap would have supported it. On Windows, only MXC accepts the project layer; ACL ignores it and `/permission` names `windows-acl` in the unsupported message. “Ignored entirely” means none of its values—including `mode`, `runnerCommand`, and `extraWritableDirs`—are validated or applied; global settings remain in effect and a non-empty project namespace produces one warning per cached workspace/key. `/permission` shows whether the project layer is enabled, untrusted, absent, or ignored for the selected runner, and reports the shell protection state.

MXC materializes a missing protected directory, denies its lexical path and realpath, and removes any extra write root equal to or below it. Every `workspace-write` MXC invocation forbids ACL fallback, regardless of whether project settings were accepted, because ACL does not enforce this nested deny and `.pi` can contain executable resources even without a pi-sandbox namespace. Any pre-spawn MXC failure in that mode fails closed. The write/edit fence denies the protected path independently of the selected shell backend.

For a missing project directory, bwrap mounts a read-only tmpfs at that path. This blocks creating it from the confined command; bwrap may leave an empty mountpoint directory in the host workspace. A symlinked project config directory fails closed before spawn. Seatbelt denies both the lexical path and its realpath. MXC creates a missing directory and denies both spellings; a junction is left in place while both its lexical path and target are denied. The protection is path-based: an existing hard link to a file inside the directory can still be modified through an alias where the backend judges only that alias's path. Junction behavior outside the verified Windows build and Seatbelt's real-macOS behavior remain unverified because this repository has no macOS CI.

Config warnings never go straight to the terminal: the config is read before any UI context exists, so warnings are buffered and then delivered by the first session with a UI — in the TUI they show up in the chat as a `Warning: …` line (rather than being painted over by the interface), while `-p` / JSON mode writes them to stderr.

### Built-in tool storage

**Windows grants no built-in tool-storage roots automatically.** Detection, directory creation and the automatic process-side grant are skipped: /permission reports that tool storage is not granted on Windows, and the write/edit fence does not allow a detected store unless its directory is explicitly configured. To let confined commands write a specific store, add that directory to `extraWritableDirs`; otherwise a command that needs to write it fails confined and goes through escalation. A confined pnpm install that must write an unconfigured shared store fails confined and goes through escalation.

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

- New ACL grants keep the token at Medium and add capability ACEs without Low labels or Everyone delete-child denies. The accepted trade-off is weaker parent-directory delete confinement; old Low labels also follow hard links and survive moves, so the next grant migrates exact legacy roots and `/sandbox-release` remains the historical cleanup tool. MXC uses path policy rather than host ACL labels and has its own hard-link, junction, volume-root and network-share limits described above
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
- `src/backends/` — one definition per sandbox mechanism (`bwrap`, `landlock`, `seatbelt`, `windows-mxc`, `windows-acl`, plus the custom runner): argv prefix, availability and probe, denial dialect, failure rules, extra-root capabilities, and the platform-specific commands and skills a backend contributes.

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

The MXC backend adds no `ctx.ui` method and requires no new UI guard. `/permission` and `/sandbox-release` continue to report through the existing best-effort `notify` surface; their behavior is described above and below.

| Method | Guard | Outside TUI (RPC / headless) |
|---|---|---|
| `select` + `input` (escalation approval for `sandbox_permissions` / `file_operation` requests; the `input` step collects an optional denial reason) | `hasUI` picks the channel; `mode` picks the deadline — only `tui` is treated as attended. A subagent session resolves the nearest registered parent channel that still has UI and uses **that parent's** `ctx.mode`, never the child's | Forwarded as `extension_ui_request` with a derived `AbortSignal` and `timeout`. A host that is not `tui` gets a local 300 s deadline per dialog plus a local abort path that races the host promise, so a client that silently drops the request settles as *cancelled* instead of hanging the turn, and anything that arrives after the deadline (including a late `"Allow once"`) is discarded. Only the literal `"Allow once"` grants the escalation (`"Deny"` and cancellation keep their own branches); any other value (`"Allow"`, `null`, an object) fails closed with `nothing was executed`. The deadline only cancels that approval: it never grants it and never records a user denial |
| `notify` (config warnings, `/permission` feedback) | `hasUI` for warnings | Warning routing: `notify` when a UI is available; stderr only when no UI has ever appeared in the process (`pi -p`, JSON); a no-UI subagent session buffers them instead of printing over the parent's TUI |
| `notify` (the `/sandbox-release` summary) | none — best-effort | Fire-and-forget in RPC and headless hosts: the summary may be dropped, but the release itself has already run |

## License

MIT

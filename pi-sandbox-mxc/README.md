# pi-sandbox-mxc

pi coding-agent extension: MXC V1 process sandbox for Windows, Linux and macOS. The default `workspace-write` mode makes the workspace, the session temp directory and explicitly authorized roots writable; MXC confines the shell, while an in-process fence protects `write` / `edit`. If the sole supported MXC backend is unavailable, confined work is refused — there is no bare-shell, ACL or alternate-runner fallback.

This is an independent companion to [`@yandy0725/pi-sandbox`](https://github.com/yandy/pi-packages/tree/main/pi-sandbox). Both use the shared `extensionSettings.pi-sandbox` configuration namespace, but their runtimes are separate. **Do not enable both at the same time.** See [Mutual exclusion with pi-sandbox](#mutual-exclusion-with-pi-sandbox).

## Install

```bash
# From npm
pi install npm:@yandy0725/pi-sandbox-mxc

# Or from a local checkout
cd pi-sandbox-mxc
pi install .
```

Requirements:

- pi >= 1.5.0. pi does not check this peer floor during installation. On an older host the extension can fail to load and pi may fall back to the **unconfined** built-in `bash`, `write` and `edit` tools (and `powershell` on Windows). After installing, run `/permission` and confirm that it reports an MXC backend.
- Node.js 24 or later for the standalone MXC helper and `@microsoft/mxc-sdk@1.2.0` on every backend; Bun is not accepted. Windows inherited stdio additionally requires Node 24.21+ or 26.8+, or a newer supported mainline; Node 25 is not accepted on Windows. The helper is started with the pi process's Node executable; it does not use TypeScript type stripping.
- The platform-specific MXC capabilities listed below. The SDK and the narrow Windows volume-adapter dependency (`koffi`) are installed as regular dependencies; no separate SDK install is needed.
- For Linux open egress, MXC additionally requires `slirp4netns`, iproute2 (`ip`), util-linux (`unshare` with `--map-current-user` / `--keep-caps`, and `nsenter`), nft-backed `iptables` / `ip6tables` with their restore commands, a POSIX `sh`, `sleep`, and the `nf_conntrack` kernel module. These are host tools outside the npm package; the backend probe reports unavailable when its required network toolchain is missing.

## Tools, modes and commands

| Surface | Behavior |
|---|---|
| `bash` | On Linux/macOS it is the confined shell. On Windows it is registered with `exposure: "hidden"`: the model cannot select it, and every confined call is refused before spawn. Only explicit `danger-full-access` runs the original Windows `bash` argv. |
| `powershell` | Registered and overridden on Windows only; confined commands run through MXC. If the host PowerShell definition cannot be initialized, a hidden fail-closed placeholder keeps the name occupied and never runs a command. On POSIX this package does not register a PowerShell override. |
| `write` / `edit` | The host tool definitions are wrapped with the same canonical write fence. In `workspace-write`, writes are limited to the workspace, session temp and allowed extra roots; the project configuration directory is denied to write/edit. `danger-full-access` allows them directly. |
| `read` | Not overridden and not confined. There is no general read isolation: files readable by your user are generally readable by confined commands, except where a backend's `deniedPaths` blocks a path from the confined shell. The `read` tool itself can still inspect individual files under the protected project configuration directory. |
| `/permission` | Without an argument, shows the effective mode and its source, selected MXC backend and enforcement, bounded `MXC detail:` / `MXC warnings:` diagnostics when available, workspace, project-settings/protection state, session temp path, extra roots, project-directory shell protection and Windows shell activation. With `read-only`, `workspace-write` or `danger-full-access`, switches the process-wide override for the parent and all subagent sessions. |

There is no `/sandbox-release` command and no ACL/DACL/integrity-label machinery in this package. It does not perform the standing Windows security-descriptor changes made by `pi-sandbox`'s ACL backend.

### Permission modes

| Mode | Shell | write / edit |
|---|---|---|
| `read-only` | No ordinary write roots. POSIX still requests the host read-only roots: `/` on macOS and the discovered top-level entries except `/dev` and `/proc` on Linux; Windows requests its volume roots read-only. | All ordinary writes denied. |
| `workspace-write` (default) | Workspace + session temp + configured extra roots. The project configuration directory is protected. | The same canonical root set; the project configuration directory remains denied even if an extra root names it or an ancestor. |
| `danger-full-access` | MXC is bypassed and the original shell argv is executed. `TMPDIR` / `TMP` / `TEMP` still point at the session temp directory. | Direct writes, subject only to the normal host tools. |

Precedence for a call is: a one-time approved escalation, then the process-wide `/permission` override, then the effective global/project configuration.

**Scope: model-issued work only.** A `!command` / `!!command` you type yourself, RPC `user_bash`, and any process started outside pi are not handled by this extension. No GPU discovery or device passthrough is provided.

## Platform and backend differences

There is exactly one candidate backend per host and no fallback chain. `/permission` reports `unavailable (fail-closed)` when the helper, SDK, host support or request probe is unusable; confined shell calls then fail before execution. The current backend definitions report `partial` enforcement.

| Host | MXC backend | Requirements and verified scope | Filesystem / network / UI differences |
|---|---|---|---|
| Windows | ProcessContainer (`base-container`) | An MXC-supported Windows build with native PSEC; the synchronous request probe must return `base-container`, confirm `baseContainerSupportsDenyPaths`, and the Node stdio floor must be met. For 0.1.0, package tests, the packed-install probe and real ProcessContainer workload acceptance passed on Windows 11 build 26300 with Node 26.14.0. The real suite covers granted-root writes, outside reads/write denial, existing/missing/junction `.pi` protection, nested RW filtering, Node/PowerShell pipes and exit codes, and helper termination with workload-tree cleanup. | Only `powershell` in confined modes. Fixed/removable volume roots, `SystemDrive` and the drive/UNC roots of policy paths are read-only; only concrete directories are granted write access. Network egress, ingress and host loopback are allowed. UI is enabled with clipboard disabled and input injection forbidden; desktop isolation, `registryRead`, no desktop system control, system settings off and IME off. No automatic cache or store grants. `extraWritableDirs` applies to both confined shell commands and write/edit. |
| Linux | Bubblewrap | SDK target support for x86-64/AArch64, bwrap >= 0.5 and the SDK's required deny-mount capabilities; outbound egress additionally requires the network toolchain listed above and supported proxy enforcement. For 0.1.0, package tests and the real Bubblewrap suite passed on CachyOS (kernel 7.3.9, bwrap 0.13.1, slirp4netns 1.3.8, Node 26.13.1, `@microsoft/mxc-sdk` 1.2.0). The suite covers granted-root writes, outside reads/write denial, existing/missing `.pi` protection, Node pipes and exit codes, egress with host-loopback and inbound denial, and helper termination with workload-tree cleanup. | Readable top-level host entries except `/dev` and `/proc`, and excluding entries whose resolved path is covered by a write grant, form the default read-only baseline while keeping MXC's private device/process mounts usable. Under the default temp layout, host `/tmp` stays read-only apart from explicit grants such as the session-temp subtree. `/`, `/dev` and `/proc` are refused as write roots. **Network is not full allow: egress is allowed, while inbound ingress and host loopback are denied.** This is a deliberate backend limit; an unavailable required network posture fails closed. Bubblewrap forbids nested user namespaces, so some container/browser-sandbox tools need their own adjustment. No extra UI policy is declared. |
| macOS | Seatbelt | macOS 15+ and the SDK's native Seatbelt executable assets, as reported by `getPlatformSupport()`. **Not verified on a real macOS host for 0.1.0.** | `readonlyPaths: ["/"]` plus the same writable-root model as Linux. Egress, ingress and host loopback are allowed. Process-tree cleanup is **best effort**. UI is available with clipboard disabled and input injection forbidden; `nestedPty` is enabled and Keychain access is disabled. |

Additional limits that must not be read as stronger guarantees:

- `deniedPaths` is not a write-only filter. In `workspace-write`, the protected project configuration directory is blocked or hidden from the confined shell in a backend-dependent way; it is not guaranteed to remain a readable read-only directory. In `read-only`, there is no separate `.pi` deny rule, but all ordinary writes are still denied. In both confined modes, confined shell writes and `write` / `edit` writes to that directory are denied, and extra roots cannot override the `write` / `edit` fence. `danger-full-access` bypasses these write restrictions. The unconfined `read` tool can still inspect individual files under `.pi`, so shell hiding is not a confidentiality boundary for that tool.
- Path grants are not file-object isolation. NTFS/POSIX hard-link aliases, host bind aliases, some UNC/network-share layouts, removable media and different OS builds are outside the behavior verified here. A write through an alias may not be preventable by the lexical path policy.
- Windows requires absolute drive or UNC policy paths and can fail closed when volume enumeration or a share root cannot be established. Do not assume every mapped, substituted or network drive behaves like a local fixed volume.
- Localized denial messages may not match the English signatures used for annotations and the denial fast path. Enforcement is independent of message classification; a missing `[sandbox: …]` marker is a classification gap, not a confinement failure.
- MXC request validation remains authoritative at launch. Passing the host probe does not guarantee that every later request is accepted.

## Configuration

The namespace is shared with `pi-sandbox`:

```json
{
  "extensionSettings": {
    "pi-sandbox": {
      "mode": "workspace-write",
      "probeTimeoutMs": 5000,
      "mxc": {
        "probeTimeoutMs": 10000
      },
      "extraWritableDirs": []
    }
  }
}
```

| Field | Default | Semantics |
|---|---:|---|
| `mode` | `workspace-write` | `read-only`, `workspace-write` or `danger-full-access`. Invalid values warn and fall back to the default. |
| `probeTimeoutMs` | `5000` | Shared fallback timeout for host/request probes, also read by `pi-sandbox`. MXC uses it when the effective `mxc` object has no own `probeTimeoutMs`. When this root value is consulted, a missing field or JSON `null` silently selects `5000`; every other non-number, non-finite or non-positive value warns and falls back to `5000`. Valid `mode` and extra roots are preserved. |
| `mxc` | unset | MXC-only settings object. `null` or absence means no override; a non-plain-object JSON value (including arrays, strings, numbers and booleans) warns and is ignored as a whole, leaving the root timeout in effect. Unknown keys are reserved for future MXC-specific settings and are currently ignored without warnings. |
| `mxc.probeTimeoutMs` | unset; inherits `probeTimeoutMs` | MXC-specific positive finite millisecond limit. When the effective `mxc` object has this own key, it replaces the root value for MXC. An explicit JSON `null` silently selects `5000` instead of inheriting the root; any other non-number, non-finite or non-positive value warns and selects `5000`. Only the timeout field is affected. |
| `extraWritableDirs` | `[]` | Existing absolute directories. `~`, `~/` and Windows `~\` expand to the home directory; entries are canonicalized and deduplicated. Missing, relative or non-directory entries warn and are ignored individually. A non-array or non-string array is ignored as a whole. |

The example's nested `mxc.probeTimeoutMs: 10000` overrides the shared root value for MXC only; omit it to inherit the root. Timeout resolution is therefore: a valid nested value; the effective root value when the nested key is absent; and the fixed `5000` default for an explicit nested `null` or an invalid nested value. A non-object `mxc` cannot hide or discard `mode`, `extraWritableDirs` or the root timeout. The runtime config stays flat; `mxc` is not exposed as a policy object.

In `workspace-write`, manual extra roots apply to **both** confined shell commands and `write` / `edit`, including on Windows. They never override the project configuration directory protection. A root that contains pi's agent directory, or is contained by it, produces a warning because a confined model might rewrite global settings or extensions; it is retained rather than silently removed.

On Linux, `/`, `/dev` and `/proc` are refused as Bubblewrap write roots, including symlink aliases that resolve to them. The first removes the read-only baseline boundary, and the latter two replace MXC's private device/process mounts; a request containing one fails before the workload starts. Use a narrower directory such as `/dev/shm` when appropriate.

### `runnerCommand` and `runnerFailureSignatures`

These fields belong to `pi-sandbox`'s non-MXC runner protocol. If either field is present with a non-null literal value, pi-sandbox-mxc emits a configuration warning and ignores **both** fields. It does not validate their shape, execute `runnerCommand`, or replace the MXC startup/result-unknown failure rules with `runnerFailureSignatures`. Other shared fields such as `mode`, `probeTimeoutMs` and `extraWritableDirs` still apply. Removing the custom runner fields is optional when switching; they simply have no effect in this package.

### Global and project settings

Global settings are read through the host `SettingsManager.getGlobalSettings()` with `projectTrusted: false`. A trusted project's `extensionSettings.pi-sandbox` layer is accepted only when the selected backend can protect `<workspace>/<CONFIG_DIR_NAME>` (`.pi` by default; `CONFIG_DIR_NAME` comes from the host). All three MXC backend definitions declare this protection; if the backend is unavailable, the entire project namespace is ignored and a warning explains why. An untrusted project layer is ignored. This prevents a project from setting `danger-full-access` for itself.

Global configuration is cached for the extension instance; project configuration is cached by canonical cwd, trust state and backend-protection capability. Restarting pi is the guaranteed way to pick up settings changes; `/reload` is not guaranteed to rebuild these caches. The legacy `sandbox.json` / `sandbox-writable.json` files are not read, and this package never writes `settings.json`.

For an accepted trusted project layer, `mxc` follows the host settings manager's normal object merge with global settings. If the effective `mxc` object has no own `probeTimeoutMs` (for example, a project `mxc` that only adds unknown keys), the global nested value is inherited. If the effective `mxc` object is absent or `null`, the root fallback applies. A project `mxc: null` deliberately removes the global nested object, while `mxc: { "probeTimeoutMs": null }` selects the silent `5000` default. An untrusted or ignored project layer is not read for `mxc` and cannot change the timeout or emit nested warnings.

Project admission is deliberately global-first: the global `probeTimeoutMs` bounds the host probe that decides whether a trusted project layer can be accepted. After an accepted project layer is loaded, an effective `probeTimeoutMs` different from the global value causes one additional host selection with the effective value and the same hooks/platform; shell execution and `/permission` use that final verdict. Equal values reuse the global-first verdict, while unsupported, untrusted and absent project layers do not reselect. This is a probe-only step, not a workload retry. The effective value also reaches the runner policy, so the later Windows request probe still uses it; POSIX has no corresponding request probe.

Field-scoped root and `mxc.probeTimeoutMs` validation applies equally to global settings and an accepted project layer, so an invalid timeout cannot widen `read-only` to `workspace-write`. Any remaining unexpected core loading/validation exception fails closed to `read-only`, not the ordinary `workspace-write` default. Valid extra roots remain attached as configuration values but grant no writes in `read-only`.

### Project configuration directory

In `workspace-write`, `<workspace>/<CONFIG_DIR_NAME>` is denied to `write` / `edit` and included in the MXC protection policy even when it does not exist and when `extraWritableDirs` names it or an ancestor. Before a confined shell launch, the helper creates a missing protected directory and refreshes its resolved path; creation, `lstat` or `realpath` failure aborts the command before workload startup. Both the lexical and resolved targets are retained so a symlink/alias cannot discard the only protected spelling. In `workspace-write`, the confined shell may be denied access or see the directory as empty/hidden depending on the backend; it is not mounted as a readable read-only directory. In `read-only`, there is no separate `.pi` deny rule, but all ordinary writes are denied. In both confined modes, confined shell writes and `write` / `edit` writes to that directory are denied, and extra roots cannot override the `write` / `edit` fence. `danger-full-access` bypasses these write restrictions. The unconfined built-in `read` tool can still inspect individual files under `.pi`.

Configuration warnings are buffered until a usable UI exists. See [UI surface](#ui-surface).

## Session temp and custom directories

Every session gets its own temp root using the distinct `pi-sandbox-mxc` base name; it does not reuse `pi-sandbox` runtime state:

```text
<os.tmpdir()>/pi-sandbox-mxc-<uid>/<session-key>/   Linux, macOS
<os.tmpdir()>/pi-sandbox-mxc/<session-key>/         Windows
```

- The directory is created on the first actual tool call. `/permission` only reports the path and creates nothing. A failed temp preparation blocks the command or file write.
- Every model-issued shell command, in all three modes and on an escalated retry, is launched with `TMPDIR`, `TMP` and `TEMP` initially set to that directory. On Windows, the ProcessContainer backend may rewrite `TEMP` and `TMP` for each call to backend-private storage and may also rewrite `LOCALAPPDATA`. `$env:TMPDIR` is the stable PowerShell pointer to this session's temp root across calls; on POSIX, `$TMPDIR` is the stable value.
- Under `read-only`, the session directory exists but receives no write grant, and there are no ordinary host persistent write grants. This does not mean zero writes are possible everywhere: the backend may provide private ephemeral scratch (such as a per-call Windows AC temp area) that is not a persistent host write grant and is not stable across calls. In `workspace-write`, the session temp root is a write grant and can hold files needed by later calls.
- These environment overrides do not grant writes to the original host temp (`/tmp`, the host's original `$TMPDIR`, or the original Windows temp directory behind `%TEMP%`). In `workspace-write`, a hard-coded host-temp path outside the session root and other write grants is denied unless an `extraWritableDirs` entry or another policy grant covers it; in `read-only`, ordinary writes are denied regardless of extra roots. `danger-full-access` bypasses MXC confinement.
- Use the overridden values: POSIX shells can use `$TMPDIR` or `mktemp`; Windows PowerShell should use `$env:TMPDIR` for files that later calls need. `$env:TEMP` and `$env:TMP` may be valid only for the current call on Windows, so do not rely on them across calls. `$TMPDIR` is an ordinary PowerShell variable rather than the environment variable, and `%TEMP%` is not PowerShell environment-variable syntax. The `write` / `edit` tools do not expand shell variables; use the `temp:` path printed by `/permission` or obtain the path from a shell command.
- **Packaged PowerShell `LOCALAPPDATA` workaround:** WindowsApps/MSIX `pwsh.exe` can see a duplicated `LOCALAPPDATA` in MXC child processes ([microsoft/mxc#1844](https://github.com/microsoft/mxc/issues/1844)). In confined modes only, when the resolved shell is the WindowsApps/MSIX `pwsh.exe` path (including the direct `WindowsApps\pwsh.exe` alias and `WindowsApps\Microsoft.PowerShell*\...\pwsh.exe` package paths) and the pi host has a non-empty original `LOCALAPPDATA`, this package prepends an escaped single-quoted assignment restoring `$env:LOCALAPPDATA` to the host value before the user command. Ordinary unpackaged `pwsh.exe` installations outside those WindowsApps paths, Windows PowerShell `powershell.exe`, and `danger-full-access` are unchanged. This is an environment compatibility workaround, not an additional filesystem grant or security boundary.
- `/reload` retains the directory. Ordinary session shutdown deletes it best effort. Crash leftovers carry a pid marker outside the writable session directory and are swept after the pid is gone or the marker is older than seven days.
- There is no automatic migration or relocation of global caches. The tools instruct the model not to move cache/data directories into the workspace through environment variables or flags unless you explicitly requested it.

No package-manager cache or store, browser download directory, or managed runtime directory is detected, created, or granted automatically. Add each required existing directory to `extraWritableDirs`; manual entries are not created automatically. Global installs, PATH bin/shim directories, user configuration, and credentials remain outside the writable roots unless separately authorized.

## Escalation approval

`bash`, `powershell`, `write` and `edit` accept `sandbox_permissions` (`workspace-write` or `danger-full-access`, including JSON `null` as “no request”) and `justification`. Only a strictly wider request enters approval; same-mode and invalid targets do not.

- **Denial fast path:** a real denial of the same kind in this session (shell command versus file operation) allows one direct approval retry without consuming the proactive budget. The record is consumed once.
- **Proactive requests:** without a matching denial, the request consumes one token from a process-wide bucket shared by the parent and all subagent sessions: capacity 3, one token refilled every five minutes. Deny, cancel and errors do not refund tokens. When empty, no prompt is shown and the call continues at the current mode with a rate-limit note.
- A request with no approval channel fails closed before `notify:request` is emitted and executes nothing; it consumes no proactive token. Child-session approvals can be forwarded to the linked parent UI; without that channel they are refused.
- Only the literal **`Allow once`** grants the request. `Deny`, cancellation, exceptions, unexpected RPC values and deadline expiry all fail closed. Deny may collect an optional reason that is returned to the model.
- For non-TUI hosts, each dialog has a 300-second local deadline and abort path. A client that never answers settles as cancelled rather than hanging the turn; a late answer, including a late `Allow once`, is discarded. TUI dialogs have no default local deadline.
- Starting an approval emits the best-effort `notify:request` event used by notification extensions. Delivery failure does not change the approval decision.

## MXC failure semantics

The extension makes exactly one workload spawn attempt. It never retries after entering `spawnWithExtendedOptions()`, switches backends, or runs the original command bare.

- When host selection or backend preparation fails, the startup error includes the sanitized probe detail when available. `/permission` independently shows `MXC detail:` and up to five deduplicated `MXC warnings:` entries. Each detail or warning is a single line with control characters removed and is capped at 500 characters; only bounded strings cross this diagnostic boundary.
- Before a workload handle is confirmed, helper/SDK/probe failure produces a startup error with exit `127` and a `sandbox-mxc-run:` signature; the command is reported as not reliably started.
- After a handle exists, failure to obtain the terminal result produces a distinct result-unknown error with exit `125` and a `sandbox-mxc-result-unknown:` signature. The command **may have run**; the package does not claim it did not execute.
- Timeout/abort terminates the helper; the backend is responsible for cleaning up the workload process tree. No SDK workload timeout is set; pi's outer timeout and abort remain authoritative. Logs and errors do not serialize the full environment, request or native `MxcError.details`.
- After the workload wait settles, string entries in the MXC process warnings list are relayed on stderr as lines beginning `[sandbox-mxc-warning] `. Each is sanitized to one line and at most 500 characters after the prefix. Empty, whitespace-only or control-only entries and non-strings are skipped; duplicates are removed after sanitization, and only the first five distinct sanitized strings are forwarded in order, with no summary line. These lines remain in the output streamed to the model, but are removed only from the separate stderr copy used for denial/runner-failure classification. They do not count as denials, do not change the workload exit code, and do not turn an otherwise successful command into a sandbox failure. Unreadable warnings or failed diagnostic writes are ignored without changing result handling.

## Mutual exclusion with pi-sandbox

`pi-sandbox-mxc` and `@yandy0725/pi-sandbox` both register the same tool names and the `/permission` command. Running them together is unsupported: extension tools with the same name are not a composition mechanism, and which definition wins is not a sandbox policy. This package does **not** auto-detect or disable the other extension.

To switch:

1. Disable or uninstall one of the two extensions in the agent/package configuration.
2. Enable/install the other and restart pi.
3. Run `/permission` and verify the reported backend, workspace and shell state before relying on it.

The shared `extensionSettings.pi-sandbox` values can stay in place. Permission overrides, denial ledgers, approval brokers, rate limiters, caches and temp directories are not shared between the two runtimes.

## Verification boundary

The repository's unit and integration suites cover all three MXC request policies, path protection, configuration, escalation and helper lifecycle. Platform-gated tests and capability-gated real-backend e2e entry points live under `tests/win32/` and `tests/posix/`. POSIX timeout/abort cases identify helper, workload parent and grandchild processes with unique nonce markers plus start times. Bubblewrap asserts reaping of that identified tree. Seatbelt asserts helper termination and observes the descendants; any original survivor produces an explicit skipped/inconclusive result with a visible reason, never a strong-cleanup pass. Cross-platform request snapshots, typechecking a foreign platform's tests and skipped capability gates are not real-host evidence, and skipped tests are not passes.

The bounded probe diagnostics, workload-warning forwarding/classification and packaged-PowerShell environment workaround are covered by the package's unit/integration suite; no additional real-host acceptance is claimed for them in this revision.

For **0.1.0**, real-host execution is verified on **Windows 11 build 26300 with Node 26.14.0** and **CachyOS kernel 7.3.9 with Node 26.13.1, bwrap 0.13.1 and slirp4netns 1.3.8**. On Windows the ProcessContainer capability probe, real workload acceptance, package tests and real tarball install/load probe passed. On Linux the real Bubblewrap suite passed, including granted-root and read-only modes, outside write denial, `.pi` protection, `/dev/null` and ignored-stdio spawns, egress/loopback/ingress policy, and helper termination with workload-tree cleanup. **macOS has not been verified on a real machine.** Its Seatbelt e2e entry point remains capability-gated and unexecuted on supported hardware. Approval behavior is unit/integration-verified; no real model-driven interactive approval session is claimed.

## Development

```bash
pnpm install
pnpm --filter @yandy0725/pi-sandbox-mxc run typecheck
pnpm --filter @yandy0725/pi-sandbox-mxc run lint
pnpm --filter @yandy0725/pi-sandbox-mxc test

# One test file from the worktree root
pnpm --filter @yandy0725/pi-sandbox-mxc exec vitest run tests/unit/config.test.ts

# Real tarball + isolated agent install + RPC command/tool-source probe
node scripts/check.ts packed-shared pi-sandbox-mxc
```

Operating-system facts come from `@yandy0725/pi-shared/host`; `process.platform` is read only by `src/host.ts`'s `detectHost()`. Mechanism facts and request construction live in `src/backends/` and the standalone `src/runtime/*.js` helpers. The helpers are plain ESM JavaScript with `// @ts-check` because they are launched directly from the packed `node_modules` tree. `tests/architecture.test.ts` guards the platform-branching boundary.

## UI surface

| Method | Guard | Outside TUI (RPC / headless) |
|---|---|---|
| `select` + `input` (approval choice, then optional denial reason) | An available `hasUI` channel is required. The local deadline uses `mode === "tui"`; for a child approval forwarded to a parent session, the **displaying parent's** `mode` is used. | In RPC, requests are forwarded as `extension_ui_request` with `timeout` and a derived abort signal; each dialog also has a 300 s local deadline. A missing/dropped answer settles as cancelled, nothing executes, and late answers are discarded. In print/JSON there is no UI channel, so a request requiring approval fails closed without executing. Only literal `Allow once` grants. |
| `notify` (buffered configuration warnings) | `session_start` checks `hasUI`; a live `ctx.ui.notify` installs the warning sink. `processHasUI()` records that this process has ever had UI. | RPC reports `hasUI === true`, so warnings are forwarded as notifications and may be dropped by the client. In print/JSON, if the process has never had UI, pending warnings are written to stderr; a no-UI child session in a process that already had a TUI leaves them buffered for a later UI session instead of printing over the parent. |
| `notify` (`/permission` status and mode-change feedback) | None in the command handler; it calls `ctx.ui.notify` directly. | Fire-and-forget. RPC may drop the notification; print/JSON may show no status text. A valid mode switch still applies process-wide even if its confirmation is not visible. |
| `notify:request` event (approval announcement) | Gated by an available approval channel; emitted only when the approval dialog actually starts and is not already aborted. | Emitted for direct RPC approvals and child approvals forwarded to a parent UI. A purely headless request with no approval channel fails closed before this event and executes nothing. Notification extensions such as pi-notify may render a delivered event; delivery failure does not change the approval decision. |

## License

MIT

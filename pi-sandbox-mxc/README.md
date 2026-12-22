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
| `write` / `edit` | The host tool definitions are wrapped with the same canonical write fence. In `workspace-write`, writes are limited to the workspace, session temp and allowed extra/tool-storage roots; the project configuration directory is always denied. `danger-full-access` allows them directly. |
| `read` | Not overridden. There is no general read isolation: files readable by your user are generally readable by confined commands, except where a backend's `deniedPaths` also denies access. |
| `/permission` | Without an argument, shows the effective mode and its source, selected MXC backend and enforcement, workspace, project-settings/protection state, session temp path, extra roots, tool-storage state and Windows shell activation. With `read-only`, `workspace-write` or `danger-full-access`, switches the process-wide override for the parent and all subagent sessions. |

There is no `/sandbox-release` command and no ACL/DACL/integrity-label machinery in this package. It does not perform the standing Windows security-descriptor changes made by `pi-sandbox`'s ACL backend.

### Permission modes

| Mode | Shell | write / edit |
|---|---|---|
| `read-only` | No ordinary write roots. POSIX still requests the host read-only roots: `/` on macOS and the discovered top-level entries except `/dev` and `/proc` on Linux; Windows requests its volume roots read-only. | All ordinary writes denied. |
| `workspace-write` (default) | Workspace + session temp + configured extra roots + supported POSIX tool storage. The project configuration directory is protected. | The same canonical root set; the project configuration directory remains denied even if an extra root names it or an ancestor. |
| `danger-full-access` | MXC is bypassed and the original shell argv is executed. `TMPDIR` / `TMP` / `TEMP` still point at the session temp directory. | Direct writes, subject only to the normal host tools. |

Precedence for a call is: a one-time approved escalation, then the process-wide `/permission` override, then the effective global/project configuration.

**Scope: model-issued work only.** A `!command` / `!!command` you type yourself, RPC `user_bash`, and any process started outside pi are not handled by this extension. No GPU discovery or device passthrough is provided.

## Platform and backend differences

There is exactly one candidate backend per host and no fallback chain. `/permission` reports `unavailable (fail-closed)` when the helper, SDK, host support or request probe is unusable; confined shell calls then fail before execution. The current backend definitions report `partial` enforcement.

| Host | MXC backend | Requirements and verified scope | Filesystem / network / UI differences |
|---|---|---|---|
| Windows | ProcessContainer (`base-container`) | An MXC-supported Windows build with native PSEC; the synchronous request probe must return `base-container`, confirm `baseContainerSupportsDenyPaths`, and the Node stdio floor must be met. For 0.1.0, package tests, the packed-install probe and real ProcessContainer workload acceptance passed on Windows 11 build 26300 with Node 26.14.0. The real suite covers granted-root writes, outside reads/write denial, existing/missing/junction `.pi` protection, nested RW filtering, Node/PowerShell pipes and exit codes, and helper termination with workload-tree cleanup. | Only `powershell` in confined modes. Fixed/removable volume roots, `SystemDrive` and the drive/UNC roots of policy paths are read-only; only concrete directories are granted write access. Network egress, ingress and host loopback are allowed. UI is enabled with clipboard disabled and input injection forbidden; desktop isolation, `registryRead`, no desktop system control, system settings off and IME off. No automatic built-in tool storage. `extraWritableDirs` applies to both confined shell commands and write/edit. |
| Linux | Bubblewrap | SDK target support for x86-64/AArch64, bwrap >= 0.5 and the SDK's required deny-mount capabilities; outbound egress additionally requires the network toolchain listed above and supported proxy enforcement. For 0.1.0, package tests and the real Bubblewrap suite passed on CachyOS (kernel 7.3.9, bwrap 0.13.1, slirp4netns 1.3.8, Node 26.13.1, `@microsoft/mxc-sdk` 1.2.0). The suite covers granted-root writes, outside reads/write denial, existing/missing `.pi` protection, Node pipes and exit codes, egress with host-loopback and inbound denial, and helper termination with workload-tree cleanup. | Readable top-level host entries except `/dev` and `/proc`, and excluding entries whose resolved path is covered by a write grant, form the default read-only baseline while keeping MXC's private device/process mounts usable. Under the default temp layout, host `/tmp` stays read-only apart from explicit grants such as the session-temp subtree. `/`, `/dev` and `/proc` are refused as write roots. **Network is not full allow: egress is allowed, while inbound ingress and host loopback are denied.** This is a deliberate backend limit; an unavailable required network posture fails closed. Bubblewrap forbids nested user namespaces, so some container/browser-sandbox tools need their own adjustment. No extra UI policy is declared. |
| macOS | Seatbelt | macOS 15+ and the SDK's native Seatbelt executable assets, as reported by `getPlatformSupport()`. **Not verified on a real macOS host for 0.1.0.** | `readonlyPaths: ["/"]` plus the same writable-root model as Linux. Egress, ingress and host loopback are allowed. Process-tree cleanup is **best effort**. UI is available with clipboard disabled and input injection forbidden; `nestedPty` is enabled and Keychain access is disabled. |

Additional limits that must not be read as stronger guarantees:

- `deniedPaths` is not a write-only filter. On backends that implement it as a path denial, the protected project configuration directory may also become **unreadable** from a confined shell. The write/edit fence denies writes but does not generally block reads.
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
      "toolStorage": true,
      "extraWritableDirs": []
    }
  }
}
```

| Field | Default | Semantics |
|---|---:|---|
| `mode` | `workspace-write` | `read-only`, `workspace-write` or `danger-full-access`. Invalid values warn and fall back to the default. |
| `probeTimeoutMs` | `5000` | Positive finite millisecond limit for host/request probes. A missing field or JSON `null` silently selects `5000`. Every other non-number, non-finite or non-positive value emits a configuration warning and changes only this field to `5000`; valid `mode` and `toolStorage` values are preserved, as are valid extra roots from the same namespace. |
| `toolStorage` | `true` | Enables detection and creation of built-in POSIX tool-storage roots in `workspace-write`. `false` disables all profiles. Windows grants none and warns when `true` is explicitly set. |
| `extraWritableDirs` | `[]` | Existing absolute directories. `~`, `~/` and Windows `~\` expand to the home directory; entries are canonicalized and deduplicated. Missing, relative or non-directory entries warn and are ignored individually. A non-array or non-string array is ignored as a whole. |

In `workspace-write`, manual extra roots apply to **both** confined shell commands and `write` / `edit`, including on Windows. They never override the project configuration directory protection. A root that contains pi's agent directory, or is contained by it, produces a warning because a confined model might rewrite global settings or extensions; it is retained rather than silently removed.

On Linux, `/`, `/dev` and `/proc` are refused as Bubblewrap write roots, including symlink aliases that resolve to them. The first removes the read-only baseline boundary, and the latter two replace MXC's private device/process mounts; a request containing one fails before the workload starts. Use a narrower directory such as `/dev/shm` when appropriate.

### `runnerCommand` and `runnerFailureSignatures`

These fields belong to `pi-sandbox`'s non-MXC runner protocol. If either field is present with a non-null literal value, pi-sandbox-mxc emits a configuration warning and ignores **both** fields. It does not validate their shape, execute `runnerCommand`, or replace the MXC startup/result-unknown failure rules with `runnerFailureSignatures`. Other shared fields such as `mode`, `probeTimeoutMs`, `toolStorage` and `extraWritableDirs` still apply. Removing the custom runner fields is optional when switching; they simply have no effect in this package.

### Global and project settings

Global settings are read through the host `SettingsManager.getGlobalSettings()` with `projectTrusted: false`. A trusted project's `extensionSettings.pi-sandbox` layer is accepted only when the selected backend can protect `<workspace>/<CONFIG_DIR_NAME>` (`.pi` by default; `CONFIG_DIR_NAME` comes from the host). All three MXC backend definitions declare this protection; if the backend is unavailable, the entire project namespace is ignored and a warning explains why. An untrusted project layer is ignored. This prevents a project from setting `danger-full-access` for itself.

Global configuration is cached for the extension instance; project configuration is cached by canonical cwd, trust state and backend-protection capability. Restarting pi is the guaranteed way to pick up settings changes; `/reload` is not guaranteed to rebuild these caches. The legacy `sandbox.json` / `sandbox-writable.json` files are not read, and this package never writes `settings.json`.

Field-scoped probe-timeout fallback applies equally to global settings and an accepted project layer, so an invalid timeout cannot widen `read-only` to `workspace-write`. Any remaining unexpected core loading/validation exception fails closed to `read-only`, not the ordinary `workspace-write` default. Valid extra roots remain attached as configuration values but grant no writes in `read-only`.

### Project configuration directory

In `workspace-write`, `<workspace>/<CONFIG_DIR_NAME>` is denied to `write` / `edit` and included in the MXC protection policy even when it does not exist and when `extraWritableDirs` names it or an ancestor. Before a confined shell launch, the helper creates a missing protected directory and refreshes its resolved path; creation, `lstat` or `realpath` failure aborts the command before workload startup. Both the lexical and resolved targets are retained so a symlink/alias cannot discard the only protected spelling. As noted above, the backend `deniedPaths` rule may also prevent **reading** that directory from the confined shell.

Configuration warnings are buffered until a usable UI exists. See [UI surface](#ui-surface).

## Session temp and built-in tool storage

Every session gets its own temp root using the distinct `pi-sandbox-mxc` base name; it does not reuse `pi-sandbox` runtime state:

```text
<os.tmpdir()>/pi-sandbox-mxc-<uid>/<session-key>/   Linux, macOS
<os.tmpdir()>/pi-sandbox-mxc/<session-key>/         Windows
```

- The directory is created on the first actual tool call. `/permission` only reports the path and creates nothing. A failed temp preparation blocks the command or file write.
- Every model-issued shell command, in all three modes and on an escalated retry, gets `TMPDIR`, `TMP` and `TEMP` pointing at that directory. Under `read-only` the directory exists but is not writable. In the confined modes (`read-only` and `workspace-write`), this override does not grant write access to the original host temp (`/tmp`, the host's original `$TMPDIR`, or the original Windows temp directory behind `%TEMP%`): it only redirects commands to the session temp root and does not make the original host temp itself writable. A hard-coded host-temp path outside the session temp root and other granted writable roots is denied unless an `extraWritableDirs` entry or another policy grant covers it; `danger-full-access` bypasses MXC confinement. Use the overridden values instead: POSIX shells can use `$TMPDIR` or `mktemp`; Windows PowerShell must use `$env:TEMP` or `$env:TMPDIR` (`$TMPDIR` is an ordinary PowerShell variable, and `%TEMP%` is not PowerShell environment-variable syntax).
- `/reload` retains the directory. Ordinary session shutdown deletes it best effort. Crash leftovers carry a pid marker outside the writable session directory and are swept after the pid is gone or the marker is older than seven days.
- There is no automatic migration or relocation of global caches. The tools instruct the model not to move cache/data directories into the workspace through environment variables or flags unless you explicitly requested it.

On Linux and macOS, `workspace-write` can automatically detect and create storage for common tools: pip, uv, npm, Corepack, pnpm, Yarn, Bun, Go, Maven, Gradle, vcpkg and Playwright. Detection uses PATH entries, project wrappers and local environment hints; it does not parse shell commands or manifests. Missing storage roots are created before a real `workspace-write` call; a root that cannot be created or validated is warned about and omitted without disabling unrelated confinement. `read-only`, `danger-full-access` and `/permission` create none. Set `toolStorage: false` to disable all built-in grants.

Global installs and global executables remain outside these grants. Use `extraWritableDirs` for custom stores and for any Windows storage directory; Windows never receives automatic built-in tool-storage write access.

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

- Before a workload handle is confirmed, helper/SDK/probe failure produces a startup error with exit `127` and an `sandbox-mxc-run:` signature; the command is reported as not reliably started.
- After a handle exists, failure to obtain the terminal result produces a distinct result-unknown error with exit `125` and a `sandbox-mxc-result-unknown:` signature. The command **may have run**; the package does not claim it did not execute.
- Timeout/abort terminates the helper; the backend is responsible for cleaning up the workload process tree. No SDK workload timeout is set; pi's outer timeout and abort remain authoritative. Logs and errors do not serialize the full environment, request or native `MxcError.details`.

## Mutual exclusion with pi-sandbox

`pi-sandbox-mxc` and `@yandy0725/pi-sandbox` both register the same tool names and the `/permission` command. Running them together is unsupported: extension tools with the same name are not a composition mechanism, and which definition wins is not a sandbox policy. This package does **not** auto-detect or disable the other extension.

To switch:

1. Disable or uninstall one of the two extensions in the agent/package configuration.
2. Enable/install the other and restart pi.
3. Run `/permission` and verify the reported backend, workspace and shell state before relying on it.

The shared `extensionSettings.pi-sandbox` values can stay in place. Permission overrides, denial ledgers, approval brokers, rate limiters, caches and temp directories are not shared between the two runtimes.

## Verification boundary

The repository's unit and integration suites cover all three MXC request policies, path protection, configuration, escalation and helper lifecycle. Platform-gated tests and capability-gated real-backend e2e entry points live under `tests/win32/` and `tests/posix/`. POSIX timeout/abort cases identify helper, workload parent and grandchild processes with unique nonce markers plus start times. Bubblewrap asserts reaping of that identified tree. Seatbelt asserts helper termination and observes the descendants; any original survivor produces an explicit skipped/inconclusive result with a visible reason, never a strong-cleanup pass. Cross-platform request snapshots, typechecking a foreign platform's tests and skipped capability gates are not real-host evidence, and skipped tests are not passes.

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

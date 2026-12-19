# @yandy0725/pi-shared

Private shared utilities for the pi-packages monorepo.

## Status: private, not installable

This package is **private** (`"private": true`, version `0.0.0`). It is never published to a
registry and cannot be installed on its own — there is no `pi-<name>-v*` release tag for it, no
`publishConfig`, and no `pi` manifest field. Installing it from npm is not a supported path.

The only supported ways to use it are inside this monorepo:

- develop and test inside a full checkout after a root-level `pnpm install`;
- publish it as a **bundled dependency** of a public extension (that extension's tarball then
  ships its own copy of the sources under `node_modules/@yandy0725/pi-shared`).

Other extensions in this repository are published independently and stay installable without this
package being published. Consumers declare the pair

```jsonc
{
  "devDependencies": {
    "@yandy0725/pi-shared": "workspace:*"
  },
  "bundleDependencies": ["@yandy0725/pi-shared"]
}
```

and must never put it in `dependencies` (pnpm refuses a public package depending on a private
workspace package).

Every consumer ships its own copy of these sources, so there is no shared runtime instance and no
version negotiation between extensions. The exported **types and channel names** are the contract;
a consumer's installed version is its own.

## Modules

Exports are explicit subpaths, so importing one module never eagerly loads the others. The
published form stays TypeScript source — Pi loads it through jiti, so there is no build,
bundler, or `dist` step anywhere in this package. No module imports a host-provided package and,
apart from the host adapter's per-platform memoization, none keeps cross-call state.

| Export | Contents |
|--------|----------|
| `@yandy0725/pi-shared/model` | `ModelDescriptor`, `formatModelRef()`, `formatModelList()`, `findBestModelMatch()` |
| `@yandy0725/pi-shared/settings` | `EXTENSION_SETTINGS_ROOT`, `asRecord()`, `settingsSection()`, `SettingParser<T>`, `sanitizeFields()`, `asString()`, `asNonEmptyString()`, `asBoolean()`, `asFiniteNumber()`, `asInteger()`, `asStringArray()` |
| `@yandy0725/pi-shared/config` | `LayeredConfigSource<T>`, `loadLayeredConfig()` |
| `@yandy0725/pi-shared/notify-contract` | `NOTIFY_REQUEST`, `NotifyUrgency`, `NotifyRequest`, `parseNotifyRequest()` |
| `@yandy0725/pi-shared/subagent-contract` | `SUBAGENT_CHILD_SPAWNING`, `SUBAGENT_CHILD_SESSION_CREATED`, `SUBAGENT_CHILD_COMPLETED`, `SUBAGENT_CHILD_DISPOSED`, `SUBAGENT_RECORD_CUSTOM_TYPE`, the event and record types, `parseChildSessionCreatedEvent()`, `parseChildDisposedEvent()`, `parseSubagentRecordData()` |
| `@yandy0725/pi-shared/path-exec` | `PathCandidateOptions`, `enumeratePathCandidates()` |
| `@yandy0725/pi-shared/host` | `Host`, `PathSemantics`, `DirContext`, `DirConventions`, `CommandLaunch`, `ResolveCommandOptions`, `hostFor()`, `detectHost()`, `posixPaths`, `win32Paths`, `terminateTree()`, `quoteWindowsShellArg()`, `buildWindowsCommandLine()` |
| `@yandy0725/pi-shared/dialog` | `DialogCancelReason`, `DialogCallOptions`, `DialogOutcome<T>`, `DialogSettlement`, `createDialogSettlement()` |

### `model`

Pure model-matching helpers with no host runtime imports and no cross-call state.

- `formatModelRef(model)` → `` `${provider}/${id}` ``
- `formatModelList(models)` → one `  provider/id` line per model, sorted by that full ref, joined
  with `\n`; the input array is not mutated
- `findBestModelMatch(query, models)` → best-scoring model, or `undefined` when nothing scores
  ≥ 20 or the query is blank. Scoring: exact id / full ref `100`; id or full ref substring
  `60 + query.length / id.length * 30`; display-name substring `40 + query.length / name.length * 20`;
  every query part present somewhere `20`. Ties keep the first candidate in the input order.

Provider/registry policy stays with the caller: available-model filtering, image-input
filtering, exact `provider/id` lookups, and error wording are not part of this module.

### `settings`

Extraction and field guards for the host-managed `settings.json` snapshot. The consumer obtains the
snapshot from pi and passes it in; this module reads no files, imports no host package, merges no
layers and keeps no cache or other cross-call state.

- `EXTENSION_SETTINGS_ROOT` → `"extensionSettings"`
- `settingsSection(settings, namespace)` → the raw namespace value, or `undefined` when the
  settings/root is not an object or the namespace is absent. A present but malformed namespace is
  returned as-is for package-specific validation.
- `asRecord(value)` → the object itself for non-null, non-array objects, otherwise `undefined`.
- `sanitizeFields(raw, parsers)` → `Partial<T>` with only the declared fields whose parser returned
  a value. Non-record input yields `{}`; unknown source keys are ignored; `undefined` results are
  omitted while valid falsy values such as `""`, `0` and `false` are retained.
- guards: `asString` (empty string accepted), `asNonEmptyString` (blank strings rejected, input
  returned untrimmed), `asBoolean`, `asFiniteNumber(value, { min })`,
  `asInteger(value, { min, max })` (inclusive bounds), and `asStringArray` (every entry must be a
  string).

The guards validate rather than coerce: wrong types, non-finite numbers, out-of-range numbers and
arrays with a non-string entry return `undefined`. Defaults, namespace selection, nested parsing,
error wording, warnings and when to re-read settings stay with the consumer.

### `config`

Read skeleton for the two-layer JSON config every extension keeps: a global file at
`<agentDir>/<filename>` and a project file at `<cwd>/<configDirName>/<filename>`.

- `loadLayeredConfig(source)` → merged `Partial<T>`
- `LayeredConfigSource<T>`: `agentDir`, `cwd`, `configDirName` (required, no default), `filename`,
  `sanitize(raw)`, optional `merge(global, project)`, optional `onInvalid({ layer, path, error })`

Behaviour:

- a missing layer contributes `{}` and does not call `onInvalid`;
- a layer that exists but cannot be read, parsed or sanitized contributes `{}` and reports through
  `onInvalid` when provided;
- the default merge is a shallow spread with project keys winning; supply `merge` for nested,
  field-by-field or per-field-fallback semantics;
- never throws for file/parse/sanitize failures, and keeps no state between calls.

Boundary: the host directories (`getAgentDir()`, `CONFIG_DIR_NAME`), field validation, merge
policy, warning output and caching stay with the caller. This module does not read environment
variables, does not write files, and does not import host packages.

### `notify-contract`

Wire contract for the explicit desktop-notification request published on the `pi.events` bus.

- `NOTIFY_REQUEST` → `"notify:request"`
- `NotifyRequest` → `{ title: string; body?: string; urgency?: NotifyUrgency }`
- `NotifyUrgency` → `"low" | "normal" | "critical"`
- `parseNotifyRequest(data)` → validated request, or `undefined`

The parser returns `undefined` for anything that is not an object with a non-blank string title;
`body` must be a string when present and `urgency` must be one of the three values, otherwise the
payload is rejected. The title is trimmed, unknown fields are dropped, and rendering defaults
(urgency, body) are left to the consumer.

Boundary: rendering, instance decoration, backend delivery and emission timing stay with the
consumers. Third-party extensions may emit the payload by hand; unknown fields are ignored.

### `subagent-contract`

Child-execution lifecycle events and the persisted completion record.

- `SUBAGENT_CHILD_SPAWNING`, `SUBAGENT_CHILD_SESSION_CREATED`, `SUBAGENT_CHILD_COMPLETED`,
  `SUBAGENT_CHILD_DISPOSED` → the four bus topics, with `ChildSpawningEvent`,
  `ChildSessionCreatedEvent`, `ChildCompletedEvent`, `ChildDisposedEvent`
- `SUBAGENT_RECORD_CUSTOM_TYPE` → `"subagents:record"`, with `SubagentRecordData` and
  `SubagentLifetimeUsage`
- `parseChildSessionCreatedEvent(data)` / `parseChildDisposedEvent(data)` → validated event, or
  `undefined` when the payload is not an object with a non-blank string `sessionId`; a
  `parentSessionId` that is not a non-blank string is treated as absent
- `parseSubagentRecordData(data, fallbackStartedAt)` → validated record, or `undefined`

Record parsing rules:

- `id` and `status` must be non-blank strings; they are returned verbatim (no trimming, even with
  surrounding spaces) because callers join ids into paths and compare them as keys;
- `type` defaults to `"unknown"` and `description` to the record id, but only when the value is
  absent or not a string — empty and whitespace-only strings are kept verbatim;
- `startedAt` is kept whenever it is a number (including `NaN`, matching the writer's
  `typeof === "number"` rule) and falls back to `fallbackStartedAt` otherwise; `completedAt`,
  `toolUses` and `lifetimeCost` follow the same rule;
- `lifetimeUsage` is kept only when `input`, `output` and `cacheWrite` are all finite numbers;
- unknown fields are dropped.

Boundary: publishing, fail-closed routing, ancestor chains, the `globalThis` broker, recovery and
report reconstruction stay with their packages. Malformed input yields `undefined` or a documented
default instead of a half-valid cast object.

### `path-exec`

Pure enumeration of the paths a `PATH` lookup would probe. No `fs` calls, no caching, no host
imports, and no accept policy.

- `enumeratePathCandidates(command, options?)` → candidate paths in probe order
- `PathCandidateOptions`: `env`, `platform`, `cwd` (each defaults to the current process)

Rules:

- `PATH` is split on `:` on POSIX and on `;` on Windows; Windows environment variable names are
  matched case-insensitively (`Path` is `PATH`), POSIX names are not;
- Windows expands each candidate with `PATHEXT` (default `.COM;.EXE;.BAT;.CMD`), putting the bare
  command first per directory; a command that already carries an extension (`playwright.cmd`) is
  never stacked with `PATHEXT`;
- an empty entry or an explicitly empty `PATH` means `cwd` itself, and a relative entry resolves
  against `cwd`; on POSIX a missing `PATH` returns no candidates, while on Windows it remains one
  empty entry and therefore probes `cwd`;
- candidates are deduplicated Windows-case-insensitively and POSIX-verbatim;
- an empty `command` returns `[]`.

Boundary: the caller decides whether a candidate is acceptable (`existsSync`, a minimum file size,
an `X_OK` check, an injected predicate) and whether to fall back to a platform package. Callers
that resolve against a root other than `process.cwd()` pass `cwd` explicitly.

### `host`

The operating-system facts, behind one adapter. Generic code reads these fields instead of branching
on the platform: `process.platform` is read only in `detectHost()`, and `process.arch` only where the
adapter is constructed.

- `hostFor(platform)` → the `Host` of that platform, one cached object per platform; every platform
  other than `win32` uses POSIX semantics
- `detectHost()` → the adapter of the running process
- `Host`: `platform`, `arch`, `paths`, `envValue(env, name)`, `dirs`, `uid`, `hasUids`,
  `userTempDir(name)`, `isExecutable(path)`, `spawnDetached`, `treeKill(pid, signal)`,
  `killTree(child, signal)`, `executableName(name)`, `commandSpellings(command, env)`,
  `searchesCwdWhenPathIsUnset`, `pathCandidates(command, { env, cwd })`,
  `resolveCommand(name, options?)`, `launch(file, args)`
- `posixPaths` / `win32Paths`: `PathSemantics` — the `node:path` implementation, the case rule,
  `key(path)` (the comparison key) and `isSameOrUnder(child, root)`
- `terminateTree(child, signal, host?)` → whether the kill command succeeded, with no fallback
- `quoteWindowsShellArg(argument)` / `buildWindowsCommandLine(command, args)` → `cmd.exe` quoting for
  a `shell: true` spawn
- types: `PathSemantics`, `DirContext`, `DirConventions`, `CommandLaunch`, `ResolveCommandOptions`

What the fields hold:

- `paths` — separators, case folding and drive roots, plus the `node:path` implementation itself, so
  no generic file imports `win32` / `posix` on its own;
- `envValue` — one variable, matched case-insensitively on Windows (`pAtH` is `PATH`);
- `dirs` — cache, data, state and user directory conventions: XDG variables (absolute values only),
  `~/Library` on macOS, `LOCALAPPDATA` / `APPDATA` on Windows, plus `listDelimiter` and
  `runtimeRoot`. A convention that exists in one platform family only returns `undefined` on the
  other side, so callers chain the other side's location with `??`;
- `userTempDir` — POSIX separates by uid (`<tmpdir>/<name>-<uid>`), Windows `%TEMP%` is already per
  user; `uid` and `hasUids` report the same distinction;
- `isExecutable` — POSIX checks the file type and the execute bit, Windows only accepts regular
  files;
- `spawnDetached` / `treeKill` / `killTree` — whether a spawn creates its own process group, how a
  tree is force-killed (`process.kill(-pid)`, `taskkill /T /F`), and the fallback to
  `child.kill(signal)` when there is no pid or the kill command fails;
- `commandSpellings` / `pathCandidates` / `resolveCommand` — `PATHEXT` expansion, empty and relative
  `PATH` entries, deduplication, and resolving a name to a concrete executable file;
- `launch` — the spawn shape: a Windows `.cmd` / `.bat` shim goes through `ComSpec` with
  `windowsVerbatimArguments`, everything else is spawned verbatim.

Invariant: `commandSpellings`, `killTree`, `pathCandidates`, `resolveCommand` and `launch` read host
state through `this`. Call them as methods of the host object and never destructure them off it.

Boundary: candidate acceptance (`existsSync`, a minimum file size, an `X_OK` check, an injected
predicate) and whether to fall back to a platform package stay with the caller —
`@yandy0725/pi-shared/path-exec` is one such caller and only delegates to `pathCandidates`. Which
shell may run confined, which backend applies and the session temp layout stay with the consuming
package. A test that needs another platform injects `hostFor(platform)` instead of rewriting
`process.platform`.

### `dialog`

Local settlement of one logical dialog interaction: deadline, external abort, and late host
promises.

- `createDialogSettlement({ signal?, timeout?, unrefTimer? })` → `DialogSettlement`
- `DialogSettlement`: `reason` (`"timeout" | "abort" | undefined`), `timeout`, and
  `run(call)` → `{ status: "answered"; value } | { status: "cancelled"; reason }`

Invariants:

- one settlement owns one derived `AbortController`; sequential `run()` calls share its signal;
- each run arms and cleans up its own deadline and external abort listener, and forwards the same
  signal and `timeout` to the host;
- the first local cancellation reason wins; it is recorded before aborting, so a host rejection
  triggered synchronously by the abort cannot overwrite it, and local settlement becomes visible
  only after the host has been told to close;
- the host promise is subscribed immediately, so a late resolve/reject after local cancellation is
  consumed instead of becoming an answer or an unhandled rejection;
- without a local cancellation, host sync throws and promise rejections are propagated for the
  caller to map;
- a host return of `undefined` is still `{ status: "answered", value: undefined }` — whether that
  means "user cancelled" stays the caller's interpretation;
- an already-aborted external signal or a previous local cancellation skips the host call.

Boundary: the `timeout` value, multi-step ordering, mode/UI guards, error mapping and `details`
wording stay with the caller. The core does not promise ordering between concurrent dialogs of the
same settlement.

## Development

Run from this directory, or with `--filter pi-shared` from the repository root:

```bash
pnpm test        # vitest run
pnpm typecheck   # tsc --noEmit
pnpm lint        # biome lint .
pnpm format      # biome format --write .
```

`pnpm install` must be run at the repository root; this package is not supported outside the
workspace. Packaging and real-load acceptance (every consumer tarball, every export target, command
and tool probes) is covered by `pnpm run check:packed-shared` from the repository root.

## License

MIT

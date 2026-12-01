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

## Modules

Exports are explicit subpaths, so importing one module never eagerly loads the others. The
published form stays TypeScript source — Pi loads it through jiti, so there is no build,
bundler, or `dist` step anywhere in this package.

| Export | Contents |
|--------|----------|
| `@yandy0725/pi-shared/model` | `ModelDescriptor`, `formatModelRef()`, `formatModelList()`, `findBestModelMatch()` |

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

## Development

Run from this directory, or with `--filter pi-shared` from the repository root:

```bash
pnpm test        # vitest run
pnpm typecheck   # tsc --noEmit
pnpm lint        # biome lint .
pnpm format      # biome format --write .
```

`pnpm install` must be run at the repository root; this package is not supported outside the
workspace.

## License

MIT

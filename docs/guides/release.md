# 发布新版本

发布通过 GitHub Actions 自动完成，触发条件是创建 GitHub Release。

下文用 **`<pkg>` 表示包目录名**，即包名前缀一并算在内的完整目录名（`pi-notify`、`pi-ask-user`、`pi-coding-tools`）。tag、workspace 参数、提交信息、`gh release --title` 都用这同一个值，因此 tag 形如 `<pkg>-v<新版本号>`（例：`pi-notify-v0.2.0`）。

`publish.yml` 按 tag 前缀逐字匹配包目录（`pi-notify-v*` → `dir=pi-notify`），前缀写错不会报错，只会在 publish job 里因目录为空而失败。

## Extension Package（有 TS 代码）

```bash
# 在仓库根目录执行（下例的 <pkg> = pi-notify、<新版本号> = 0.2.0）：

# 1. 确保全部通过
pnpm run typecheck && pnpm run lint && pnpm test

# 2. 升级版本号并提交
pnpm --filter <pkg> version <新版本号> --no-git-tag-version
git add <pkg>/package.json pnpm-lock.yaml
git commit -m "<pkg> v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 3. 推送
git push origin main

# 4. 创建 GitHub Release（gh 自动创建 tag，无需手动 git tag）
gh release create <pkg>-v<新版本号> --target $COMMIT \
  --title "<pkg> v<新版本号>" --notes ""
```

## Pure Skills Package（仅 skills 目录，无 TS 代码）

```bash
# 在仓库根目录执行：

# 1. 升级版本号并提交
pnpm --filter <pkg> version <新版本号> --no-git-tag-version
git add <pkg>/package.json pnpm-lock.yaml
git commit -m "<pkg> v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 2. 推送
git push origin main

# 3. 创建 GitHub Release（触发发布）
gh release create <pkg>-v<新版本号> --target $COMMIT \
  --title "<pkg> v<新版本号>" --notes ""
```

创建 Release 后，`.github/workflows/publish.yml` 响应 `release: published` 事件，由 `pnpm/setup@v3`（`require-lockfile: true`）在装好 pnpm + Node 的同时跑 `pnpm install --frozen-lockfile`，随后执行 `pnpm --filter <pkg> publish --provenance --publish-wait-timeout 600000`（OIDC 认证，无需本地 npm token；`id-token: write` 已是 workflow 权限）。如有 `prepublishOnly` 脚本会在 publish 前自动执行。新增包必须同时在上面的 tag 匹配分支里加一条 `case`。

若 OIDC 报 `ENEEDAUTH` / `E404`（token exchange 失败）：在 `pnpm/setup` 之后加回 `actions/setup-node@v7`（`node-version: 24` + `registry-url: https://registry.npmjs.org`），再 re-run 同一个 release 事件的 job。**不要**改用 `npm publish` 包目录：LICENSE 与 `catalog:` 替换都只体现在 `pnpm pack` 的产物里。

发布到：`@yandy0725/<pkg>@<新版本号>`（public access）

## 注意事项

- `pnpm --filter <pkg> version` 在 monorepo 中不会自动 commit/tag（已用 `--no-git-tag-version`），需手动提交；它要求工作树无暂存改动，先提交代码再升版本号
- 必须同时 add `<pkg>/package.json` 和 `pnpm-lock.yaml`（依赖版本走 catalog 时补 `pnpm-workspace.yaml`）
- `gh release create` 会自动创建对应名称的 git tag，**无需手动 `git tag`**
- `--target` 指定 tag 指向的 commit，必须是完整 SHA（缩写会报 `Release.target_commitish is invalid`），且确保 tag 落在版本升级的那个 commit 上
- `pnpm --filter <pkg>` 的 `<pkg>` 是包目录名（不是 npm 包名），可用多次 `--filter` 选多个包
- tag 必须以包目录名开头：`<pkg>-vX.Y.Z`。`vX.Y.Z`、`pi-<去掉前缀的名字>-vX.Y.Z`（例如把 `pi-notify` 写成 `pi-pi-notify`）都无法匹配，publish job 会因目录为空失败
- 发布时 `pnpm publish` 会把仓库根的 `LICENSE` 自动打进 tarball（包内不需要副本，也不需要 prepack/postpack 钩子）；pnpm 同时会把发布期脚本（`prepack` / `postpack` / `prepublishOnly`）从 tarball 的 manifest 里剔掉，这是预期行为

## 发布后验收

publish job 绿不等于 registry 可查：npm 处理新版本期间版本文档返回 404、`dist-tags.latest` 仍是旧值（实测约 60–75 秒）。

publish job 已带 `--publish-wait-timeout 600000`：它会等该版本在 registry 可见（含 tarball 的 `HEAD` 返回 200）才算成功，所以 job 绿就代表 registry 可查。下面的手工 `curl` 作为二次确认仍建议跑一次；如果 job 因等待超时变红，先别重发——上传已被接受，重跑 pnpm 会报版本已存在。

```bash
curl -s -o /tmp/v.json -w '%{http_code}\n' "https://registry.npmjs.org/@yandy0725%2F<pkg>/<新版本号>"
node -p "JSON.parse(require('fs').readFileSync('/tmp/v.json','utf8')).dist.shasum"
curl -s "https://registry.npmjs.org/@yandy0725%2F<pkg>" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8'))['dist-tags'].latest"
```

版本文档返回 200 后，把 `dist.shasum` 与 publish 日志里 `npm notice shasum:` 逐字比对，并确认 `dist-tags.latest` 已翻到新版本。本机 npm 指向镜像源时以 `registry.npmjs.org` 为准。

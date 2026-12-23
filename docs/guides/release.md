# 发布新版本

发布通过 GitHub Actions 自动完成，触发条件是创建 GitHub Release。

下文用 **`<pkg>` 表示包目录名**，即包名前缀一并算在内的完整目录名（`pi-notify`、`pi-ask-user`、`pi-coding-tools`）。tag、workspace 参数、提交信息、`gh release --title` 都用这同一个值，因此 tag 形如 `<pkg>-v<新版本号>`（例：`pi-notify-v0.2.0`）。

`publish.yml` 按 tag 前缀逐字匹配包目录（`pi-notify-v*` → `dir=pi-notify`），前缀写错不会报错，只会在 publish job 里因目录为空而失败。

## Extension Package（有 TS 代码）

```bash
# 在仓库根目录执行（下例的 <pkg> = pi-notify、<新版本号> = 0.2.0）：

# 1. 确保全部通过（版本升级前）
pnpm run typecheck && pnpm run lint && pnpm test

# 2. 升级版本号；复跑受影响包测试后再提交
pnpm --filter <pkg> version <新版本号> --no-git-tag-version
pnpm --filter <pkg> test
git add <pkg>/package.json pnpm-lock.yaml
git commit -m "<pkg> v<新版本号>"
COMMIT=$(git rev-parse HEAD)

# 3. 推送
git push origin main

# 4. 等待该 commit 的 Test workflow 成功（失败则先修复，不要创建 release）
bash scripts/ci/verify-test-run.sh "$COMMIT"

# 5. 创建 GitHub Release（gh 自动创建 tag，无需手动 git tag）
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

# 3. 等待该 commit 的 Test workflow 成功（失败则先修复，不要创建 release）
bash scripts/ci/verify-test-run.sh "$COMMIT"

# 4. 创建 GitHub Release（触发发布）
gh release create <pkg>-v<新版本号> --target $COMMIT \
  --title "<pkg> v<新版本号>" --notes ""
```

创建 Release 后，`.github/workflows/publish.yml` 响应 `release: published` 事件。`publish` 之前有强制的 `verify-test` job：它 checkout tag，按 tag 指向的 commit 等待 `main` 上由 push 触发的 `Test` workflow，要求整体 `conclusion=success`；失败、取消、40 分钟超时，或 10 分钟内找不到 run，都会阻止 `publish`。上面的本地等待步骤调用同一脚本，用于在创建 release/tag 前先发现红灯。若 `verify-test` 已失败，重跑失败的 Test jobs 后可 re-run 发布 workflow 的失败 job；若必须换新 commit 修复，则需先删除该 release/tag 再重建，不要把 tag 移到未通过测试的 commit。

`verify-test` 通过后，由 `pnpm/setup@v3`（`require-lockfile: true`）在装好 pnpm + Node 的同时跑 `pnpm install --frozen-lockfile`，随后执行 `pnpm --filter <pkg> publish --provenance --publish-wait-timeout 600000`（OIDC 认证，无需本地 npm token；`id-token: write` 只授予 publish job）。如有 `prepublishOnly` 脚本会在 publish 前自动执行。新增包必须同时在上面的 tag 匹配分支里加一条 `case`。

若 OIDC 报 `ENEEDAUTH` / `E404`（token exchange 失败）：在 `pnpm/setup` 之后加回 `actions/setup-node@v7`（`node-version: 24` + `registry-url: https://registry.npmjs.org`），再 re-run 同一个 release 事件的 job。**不要**改用 `npm publish` 包目录：LICENSE 与 `catalog:` 替换都只体现在 `pnpm pack` 的产物里。

发布到：`@yandy0725/<pkg>@<新版本号>`（public access）

## 私有共享包 `pi-shared`

`pi-shared`（包名 `@yandy0725/pi-shared`）是 `private: true` 的内部库，**不独立发版**：它没有 release tag，`publish.yml` 的 tag 分支里也没有它，不要添加。

- 共享代码随每个消费方版本进入各自的 tarball（消费方用 `devDependencies: "workspace:*"` + `bundleDependencies` 引入），用户只安装扩展本身，不需要也不应该访问共享包。
- 改共享包等于改所有消费方：共享源码有变化时，每个实际引用它的包都要各发一个新版本，否则用户手里仍是旧副本。消费方名单不单独维护：以各包 `package.json` 中成对声明的 `devDependencies: "workspace:*"` 与 `bundleDependencies` 为准，真实加载探针登记在 `scripts/checks/packed-shared.ts` 的 `CONSUMERS`。
- 发布前必须通过两套检查：
  - `pnpm run check:shared-deps`：消费方的 `devDependencies: workspace:*` 与 `bundleDependencies` 成对存在，且没有把共享包写进普通 `dependencies`。
  - `pnpm run check:packed-shared`：逐个消费方真实 `pnpm pack`，把产物装进隔离的 `PI_CODING_AGENT_DIR`，再用真实 `pi` 进程按 `CONSUMERS` 登记的命令 / 工具探针确认扩展由安装目录加载（有 slash command 的查 `get_commands`，纯工具包通过临时 probe 扩展读 `pi.getAllTools()`）。声明 `os` 限制的包在不兼容平台上改为断言 `pi install` 以预期的 `EBADPLATFORM` 标记被拒绝，不执行安装后的正向探针。

publish job 在 `pnpm publish` 之前自动跑 `node scripts/check.ts packed-shared <包目录>`（非消费方的目录会打印 skip 并成功）；本地发版前也应跑一次 `pnpm run check:shared-deps && pnpm run check:packed-shared`。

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

# CI checks 按 target matrix 执行设计

## 目标

`checks` 的全部步骤统一为 `pnpm --filter "$target" run <script>`，以 `target` matrix 替代 shell `for` 循环。

- `target=.`：根 package，保持现有全仓检查口径。
- `target=<workspace-dir>`：只检查该 workspace；`pi-*` 目录名与 `changes` job 的输出一致。
- 本地根命令 `pnpm run check:*` 继续检查全仓。
- `publish.yml` 现有的 `node scripts/check.ts packed-shared <package-dir>` 调用保持兼容。

非目标：不改变 `changes` 的过滤规则、`test` 的 OS matrix 或发布流程；不把每项检查拆成独立 job；不修改检查规则本身。

## 方案比较

采用 **target 分组 + 检查收窄**：每个 target 一个 matrix job，job 内顺序执行 `typecheck`、`lint` 和五项 `check:*`。这与现有 `test` job 的 target 维度一致，也避免每个检查都重复安装依赖。

`target × check` 全矩阵并行度更高，但 Actions 安装与调度开销更大。只给子包补脚本、底层仍全仓扫描的方案改动最小，却会在多个 target 间重复检查无关文件，不满足按 target 运行的目标。

## 实现约定

### 目标解析

`scripts/check.ts` 为所有子命令提供统一的可选参数 `--target <dir>`：

- 省略时为 `.`，保持全仓行为。
- `--target .` 相对当前工作目录解析：在根目录表示全仓，在子包脚本中表示该子包。
- 也可从根目录传 `--target pi-sandbox` 等 workspace 目录。
- 目标必须位于仓库内且属于 `pnpm-workspace.yaml` 的 `packages`，否则明确报错。

`packed-shared` 原有的位置参数继续保留；CI 的 target 模式不依赖该位置参数。

### 检查范围

| 检查 | 根 target `.` | 子包 target |
| --- | --- | --- |
| `dev-deps` | 根 manifest、catalog 与全部 workspace | 根 manifest/catalog 基准 + 当前 workspace |
| `host-deps` | 全部 workspace | 当前 workspace |
| `license` | 根 LICENSE/manifest 与全部 workspace | 根 LICENSE/manifest 基准 + 当前 workspace |
| `shared-deps` | 全部 workspace | 当前 workspace |
| `packed-shared` | 全部已登记消费方与未登记消费方检查 | 当前 workspace；非消费方按现有语义 skip |

workspace 清单和 catalog 仍从根 `pnpm-workspace.yaml` 读取；只读取被选中 workspace 的 manifest 和源码，不因未选中 workspace 的缺失 manifest 而失败。

### package.json 与 CI

11 个 workspace 均增加同名的 `check:dev-deps`、`check:host-deps`、`check:license`、`check:shared-deps`、`check:packed-shared` 脚本。脚本统一形如：

```json
"check:dev-deps": "node ../../scripts/check.ts dev-deps --target ."
```

根 `package.json` 的现有脚本不变。

`.github/workflows/test.yml` 的 `checks` 使用：

```yaml
strategy:
  matrix:
    target: ${{ fromJson(needs.changes.outputs.targets) }}
```

每个步骤通过 job 级 `TARGET` 环境变量执行：

```sh
pnpm --filter "$TARGET" run typecheck
pnpm --filter "$TARGET" run lint
pnpm --filter "$TARGET" run check:dev-deps
pnpm --filter "$TARGET" run check:host-deps
pnpm --filter "$TARGET" run check:license
pnpm --filter "$TARGET" run check:shared-deps
pnpm --filter "$TARGET" run check:packed-shared
```

移除 `TARGETS`、`jq` 循环和该 job 中直接调用 `node scripts/check.ts` 的写法。

### 防回归与文档

- 为 target 解析/选择和 `shared-deps` 的 target 过滤增加单元测试。
- 增加 workspace manifest 契约测试，要求每个 workspace 都声明五个 target 检查入口。
- 更新 `docs/guides/pi-package-spec.md` 的新增 workspace 清单及检查说明，记录统一脚本与 target 语义；根目录全仓命令保持不变。

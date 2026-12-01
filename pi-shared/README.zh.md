# @yandy0725/pi-shared

pi-packages monorepo 内部的私有共享工具包。

## 状态：私有，不可单独安装

本包是 **私有包**（`"private": true`，版本固定 `0.0.0`），不发布到任何 registry，也不能单独
安装——它没有 `pi-<name>-v*` 发布 tag、没有 `publishConfig`、没有 `pi` 清单字段，从 npm 安装它不是
受支持的路径。

唯一受支持的使用方式都在本 monorepo 内：

- 在完整 checkout 里开发与测试（先在仓库根执行 `pnpm install`）；
- 作为公开扩展的 **bundled dependency** 随其发布（该扩展的 tarball 会在
  `node_modules/@yandy0725/pi-shared` 下自带一份源码）。

本仓库其它扩展仍各自独立发布，不依赖本包是否发布。消费方必须成对声明：

```jsonc
{
  "devDependencies": {
    "@yandy0725/pi-shared": "workspace:*"
  },
  "bundleDependencies": ["@yandy0725/pi-shared"]
}
```

且不得放进普通 `dependencies`（pnpm 拒绝公开包依赖私有 workspace 包）。

## 模块

导出使用显式子路径，import 一个模块不会顺带加载其它模块。发布形态仍是 TypeScript 源码：
Pi 通过 jiti 直接加载，本包没有构建、bundler 或 `dist` 阶段。

| 导出 | 内容 |
|------|------|
| `@yandy0725/pi-shared/model` | `ModelDescriptor`、`formatModelRef()`、`formatModelList()`、`findBestModelMatch()` |

### `model`

纯模型匹配函数：不 import 宿主运行时包，不保存跨调用状态。

- `formatModelRef(model)` → `` `${provider}/${id}` ``
- `formatModelList(models)` → 每个模型一行 `  provider/id`，按该完整引用排序、以 `\n` 连接；
  不修改输入数组
- `findBestModelMatch(query, models)` → 得分最高的模型；无候选达到 20 分或查询为空白时返回
  `undefined`。打分：精确 id / 完整引用 `100`；id 或完整引用包含查询
  `60 + query.length / id.length * 30`；显示名包含查询 `40 + query.length / name.length * 20`；
  查询各分段全部命中 `20`。同分保留输入顺序中的第一项。

provider / registry 相关策略留在调用方：可用模型过滤、图片输入过滤、精确 `provider/id` 回查、
错误文案都不在本模块内。

## 开发

在本目录执行，或在仓库根用 `--filter pi-shared`：

```bash
pnpm test        # vitest run
pnpm typecheck   # tsc --noEmit
pnpm lint        # biome lint .
pnpm format      # biome format --write .
```

`pnpm install` 必须在仓库根执行；本包不支持脱离 workspace 使用。

## License

MIT

# 测试规范

本文档是 monorepo 中所有 pi package 的测试统一规范。

## 目录

- [通用约定](#通用约定)
  - [平台门控](#平台门控)
  - [异步等待](#异步等待)
- [共享模块测试](#共享模块测试)
- [环境隔离](#环境隔离)
  - [文件系统隔离](#文件系统隔离)
  - [环境变量隔离](#环境变量隔离)
  - [`getAgentDir` 隔离](#getagentdir-隔离)
  - [参数注入](#参数注入)
- [检查清单](#检查清单)
- [常见模式参考](#常见模式参考)

---

## 通用约定

### 目录与命名

- 测试文件放在 `tests/`，命名为 `<module>.test.ts`
- 测试框架为 `vitest`

### 配置

每个 Extension package 的 `vitest.config.ts`：

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
```

根 `vitest.config.ts` 使用 `projects` 字段按需覆盖（纯 Skills 包无测试，不用注册）：

```ts
export default defineConfig({
  test: {
    projects: ["pi-ask-user", "pi-coding-tools", /* ... */],
  },
});
```

### 脚本

`package.json` 中的 scripts：

```json
{
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest"
  }
}
```

### 平台门控

平台要求写在**目录**上，不写在用例上：用例上散落的 `it.skipIf(process.platform …)` 漏一条，就会在另一平台的 CI 上变成假红（看起来像产品缺陷，实际是测试自身的平台假设）。需要平台专属目录的包在各自的 `vitest.config.ts` 里写同一段 `platformExclude`：Windows 排除 `tests/posix/**`，其它平台排除 `tests/win32/**`；用例本身不再带平台门控，没有平台专属目录的包不需要这段配置。

```ts
// 平台假设写在目录上：tests/win32 只在 Windows 有意义，tests/posix 只在 POSIX 有意义。
const platformExclude = process.platform === "win32" ? ["tests/posix/**"] : ["tests/win32/**"];

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // 覆盖默认 exclude 时必须保留这两条，否则依赖目录里的测试也会被收进来。
    exclude: ["**/node_modules/**", "**/dist/**", ...platformExclude],
  },
});
```

`test` 的其余选项由各包自定，这段只是必须一致的那一部分（pi-sandbox 另设了 `fileParallelism: false`）。

| 目录 | 放什么 | 平台过滤 |
|---|---|---|
| `tests/` | 跨平台：纯逻辑、注入宿主适配器或依赖的用例（pi-sandbox 的跨平台用例放在它的 `tests/unit/` 下） | 所有平台都跑 |
| `tests/win32/` | 只有 Windows 才有意义：真实 Windows 进程与系统 API、ACL/WinRT 等系统行为、win32 路径 / 分隔符语义、真机 e2e（如 pi-shared、pi-notify） | 非 Windows 上整目录排除 |
| `tests/posix/` | 只有 POSIX 才成立：`symlink`、`chmod` 权限位、可执行位与 `XDG_RUNTIME_DIR` 语义 | Windows 上整目录排除 |
| `tests/fixtures/` | 共享夹具（按各包需要提供进程、脚本、目录链接或平台数据构造器） | — |

规则：一个文件的平台假设必须能由它所在目录单独回答；新增平台相关用例时把文件放进对应目录，而不是加 `skipIf`。全部 `tests/**` 里已没有任何按平台跳过的用例；仅存的 `skipIf` 都只对应与平台无关的环境条件（`process.getuid?.() === 0`、confinement runner 不可用、Bun 运行时）。

反例：平台专属的独立入口不能被跨平台测试文件直接 import 或 spawn；否则另一平台 CI 会在模块解析、进程启动或输出解析阶段失败。这类用例应放进对应平台目录，跨平台文件只测试通用逻辑与注入后的适配器行为。

覆盖另一平台的分支靠**注入适配器**，不靠改写 `process.platform`：向入口注入宿主适配器（`host: hostFor("win32")`、`createSandboxExtension(pi, { host })`），后端链用 `hooks.platform` 覆盖。注入决定的是后端归属与词法路径语义，不改变宿主的真实文件系统：需要另一平台的分支或词法语义的用例放 `tests/`，依赖真实系统行为（ACL、大小写不敏感的文件系统、junction、权限位）的用例放 `tests/win32/`、`tests/posix/`。

不要改写 `process.platform`：它只改变分支，不改变宿主的路径语义，依赖探测结果的断言会在另一平台的 CI 腿上假红。各包的 `tests/architecture.test.ts`（pi-sandbox 在 `tests/unit/architecture.test.ts`）同时守住通用层不读取 `process.platform`、不与平台名或机制名比较（见 `pi-package-spec.md` 的「平台相关代码的落点」）。

### 异步等待

触发异步 handler / 回调后，**断言其副作用前必须等条件成立**，不能用
`await new Promise((r) => setTimeout(r, 0))` 顶替——那是猜时间，被测链里只要有真实 I/O 就会
偶发失败，而且只在并行跑整仓时暴露。

实测（2026-10-24，一次真实的 flake 案例）：成功回调在 `notify` 之前 `await SessionManager.list(cwd)`
（真实磁盘 I/O），测试只等一个 tick。空闲机器上 tick 被 clamp 到 0–4ms，而 `list` 中位 1.4ms、
最长 6.4ms——300 次里 **5 次 tick 先到（1.7%）**；整仓 26 个 vitest worker 并行时余量进一步被吃掉，
于是表现为「包内单跑必绿、`pnpm test` 偶发红」。

```ts
/** 等条件成立（10ms 轮询，默认 2s 封顶，超时抛明确错误）。 */
async function waitFor(condition: () => boolean, description: string, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${description} after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

await waitFor(() => notify.mock.calls.length > 0, "dream completion notify");
expect(notify).toHaveBeenCalledWith("consolidated", "info");
```

- **负向断言**（断言"没被调用"）不要用 `waitFor`：条件本来就不会成立，等满超时再失败。这类断言保留
  `flush()`（或等一个已知时间窗口），并说明为什么这个窗口足够。
- **防止回退**：把被测链里的真实 I/O 依赖固定拖慢到 tick 之上（如
  `vi.spyOn(SessionManager, "list")` 延迟 30ms），这样谁把 `waitFor` 换回 `flush`，用例会**确定性**变红。
- 只有**确实在测时间行为**（debounce、interval、超时）时才用固定 sleep，并注明"为什么是这个值"。
- 轮询间隔不要小于 10ms（`setTimeout(check, 1)` 白烧 CPU）。

---

## 共享模块测试

引用 `@yandy0725/pi-shared/*` 的机制必须有三层证据，缺任一层都不算验收通过。理由：workspace 链接让 `import "@yandy0725/pi-shared/..."` 在开发树里永远解析得到，前两层全绿也可能产出装不起来的包。

| 层 | 位置 | 覆盖什么 |
|---|---|---|
| 共享核心单测 | `pi-shared/tests/<module>.test.ts` | parser / guard / 纯函数的边界：畸形输入、默认值、平台分支、取消竞态。消费方不重复写这些用例 |
| 消费方集成测试 | 各包 `tests/` | 调用方策略仍成立：settings 命名空间提取与默认值、畸形值处理、告警出口、多步 dialog 顺序与错误映射、候选验收谓词。迁移时不得修改既有行为期望来迁就新实现 |
| 真实 tarball 探针 | `node scripts/check.ts packed-shared` | 装出来的包能加载：每个消费方至少一条命令或工具探针，来源路径必须在隔离安装树内 |

具体做法：

- **共享核心单测**：把所有外部性做成注入参数（`settings` 快照、`env` / `platform` / `cwd` / `signal` / `timeout`），不读真实环境或文件。Windows 语义（`Path` 大小写、`PATHEXT`、空条目与相对条目）用 `platform: "win32"` + 构造 `env` 在本地就能跑，不必等 CI。
- **消费方集成测试**：用真实机制入口（settings 快照、`mkdtemp` 目录、fake timer、真实 `AbortController`），断言原有可观测行为不变；明确的行为修正（例如配置来源改为 `extensionSettings.<package-dir>`，或 sandbox 不再读取 project 层）必须有独立用例，不能被旧断言默默吸收。
- **真实探针**：新增或变更消费方必须在 `scripts/checks/packed-shared.ts` 的 `CONSUMERS` 登记命令或工具，未登记会被 `unregisteredConsumers` 直接判失败。纯工具包无法用 `get_commands`，由临时 probe 扩展在同一 `pi` 进程读 `pi.getAllTools()`；两类探针都要求工具/命令来源位于隔离安装树。工具来源 containment 按目标平台 `resolve` / `relative` 判断，Windows 大小写无关，POSIX 反斜杠不作分隔符。
- **新增共享导出**：key 与 target 必须是 `pi-shared/package.json` 中非根、`./` 前缀的显式子路径，target 必须是字符串——发布物校验从 `exports` 派生必需文件，通配符、反斜杠、空/`.`/`..` 段或非字符串形态都会被拒绝。

跨包共用的还有架构守卫：实现是 `scripts/lib/architecture-guard.ts`（`scanPlatformBranching` / `listGenericSources`），单测在 `pi-shared/tests/architecture-guard.test.ts`，各包用它写 `tests/architecture.test.ts`（见 [平台门控](#平台门控)）。

---

## 环境隔离

任何会受配置文件、环境变量、文件系统路径影响的测试，**必须在隔离环境中运行**，不得依赖运行机器的真实状态。

### 文件系统隔离

使用 `mkdtemp` + `tmpdir()` 创建临时目录，`beforeEach` 创建、`afterEach` 清理：

```ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pkg-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
```

同步版本（适用于 `vi.mock` hoisting 场景）：

```ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pkg-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
```

**禁止**使用硬编码路径（如 `/tmp/my-test-dir`）——即使有清理逻辑，并行运行时仍会冲突。

### 环境变量隔离

`process.env` 的修改必须在 `afterEach` 中恢复。

推荐使用 vitest 提供的 `vi.stubEnv()`：

```ts
import { vi } from "vitest";

beforeEach(() => { vi.stubEnv("MY_VAR", "test-value"); });
afterEach(() => { vi.unstubAllEnvs(); });
```

或手动存取原始值：

```ts
let original: string | undefined;
beforeEach(() => {
  original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = tempDir;
});
afterEach(() => {
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
});
```

特别注意 `PI_CODING_AGENT_DIR` —— 它会影响全局 `settings.json` 等宿主 agent 资源的查询路径。详见[下一节](#getagentdir-隔离)。

### `getAgentDir` 隔离

`getAgentDir()` 的实现会读取 `PI_CODING_AGENT_DIR` 环境变量，未设置时回退到 `homedir()/.pi/agent`。测试必须确保它落到隔离路径，三选一：

| 方式 | 示例 | 适用场景 |
|------|------|----------|
| Mock `getAgentDir` | `vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => tempDir }))` | 不关心 `PI_CODING_AGENT_DIR` 环境变量本身的测试 |
| Stub `PI_CODING_AGENT_DIR` | `vi.stubEnv("PI_CODING_AGENT_DIR", tempDir)` | 需要验证 `PI_CODING_AGENT_DIR` 环境变量行为的测试；**跨平台首选** |
| 替换 `HOME` | `process.env.HOME = tempDir` | ⚠️ 仅 POSIX 有效。Windows 上 `os.homedir()` 读 `USERPROFILE` 而非 `HOME`，该方式在 Windows 静默失效（干净 CI runner 上碰巧通过、开发者机器上失败），跨平台测试请改用上面两种方式 |

> **平台注意**：`os.homedir()` 在 Windows 读 `USERPROFILE`，在 POSIX 读 `HOME`。任何依赖 `HOME` 的隔离都必须同时覆盖两个平台的真实读取源，否则 Windows CI 与本地行为会分叉。

三种方式的共同点：`tempDir` 都来自 `mkdtemp(join(tmpdir(), ...))`。

> **注意**：当使用 `vi.mock` mock `getAgentDir` 时，mock 函数是 **hoisting** 的（在 import 之前执行），因此 mock 内无法引用 `beforeEach` 中创建的临时目录变量。需要使用 `vi.hoisted()` 创建一个可变引用，然后在 `beforeEach` 中修改它。

### 配置解析：注入 settings 快照

普通扩展的配置解析函数应接收宿主提供的 settings 快照（`unknown`），用 `@yandy0725/pi-shared/settings` 提取 `extensionSettings.<package-dir>`，而不是接收 `_globalDir` / `_cwd`，也不应硬编码读取 `~/.pi/`、`process.cwd()` 或 `homedir()`。测试直接构造快照，不需要临时配置目录，也不得读取真实 `~/.pi`。

示例：

```ts
// 源码
import { asBoolean, sanitizeFields, settingsSection } from "@yandy0725/pi-shared/settings";

interface MySettings {
  enabled: boolean;
}

const defaults = { enabled: true };

export function resolveConfig(settings: unknown) {
  const parsed = sanitizeFields<MySettings>(settingsSection(settings, "pi-my-ext"), {
    enabled: asBoolean,
  });
  return { enabled: parsed.enabled ?? defaults.enabled };
}

// 测试
it("reads only the extension namespace", () => {
  const cfg = resolveConfig({
    extensionSettings: { "pi-my-ext": { enabled: false } },
  });
  expect(cfg.enabled).toBe(false);
});
```

`getAgentDir` 隔离规则仍然适用于真正验证宿主目录发现的测试（例如 agent 目录扫描）以及 `pi-sandbox` 的 global settings 集成测试：这些用例继续使用上表的 mock / `PI_CODING_AGENT_DIR` 方式，临时目录来自 `mkdtemp(join(tmpdir(), ...))`。`pi-sandbox` 集成测试还必须保持 `projectTrusted: false`，不得让 project settings 影响结果。

---

## 路径断言必须跨平台

`test.yml` 的 `test` job 在 **ubuntu + windows + macos** 三个 runner 上跑同一套测试命令：root/共享文件变更时执行全仓 `pnpm test`，否则按变更包执行 `pnpm --filter <package> run test`。规范要求「所有包默认必须跨平台」（见 `pi-package-spec.md` 的「跨平台：默认要求」），所以任何写死 POSIX 分隔符的断言都会在 Windows 上红。实测踩过的三种形态：

```ts
// ✗ 写死正斜杠：win32 上 join("/g", "memory.json") 得到 "\g\memory.json"
expect(configFiles(ctx)).toEqual(["/g/memory.json", "/proj/.pi/memory.json"]);
// ✓ 期望值与被测实现同源，都经 join() 派生
expect(configFiles(ctx)).toEqual([join("/g", "memory.json"), join("/proj", ".pi", "memory.json")]);

// ✗ 只认正斜杠：win32 上 homedir() 拼出来的是 C:\Users\x\.pi\memory
expect(legacyRoot).toMatch(/[.\/]\.pi[\/]memory$/);
// ✓ 分隔符两种都认
expect(legacyRoot).toMatch(/[./\\]\.pi[./\\]memory$/);

// ✗ 只按 "/" 切：win32 上 relative() 产出 ..\..\a.ts，切不动
expect(v.split("/").pop()).toBe("a.ts:1");
// ✓
expect(v.split(/[/\\]/).pop()).toBe("a.ts:1");
```

macOS 上 `/var` 是 `/private/var` 的符号链接，`require.resolve` 等 API 会返回 canonical 路径。被测函数返回 realpath 时，临时目录夹具先经 `realpathSync.native(mkdtempSync(...))` canonical 化，不要拿 `tmpdir()` 的 symlink 拼写直接做精确相等断言。

macOS 的 bare `mktemp`（无参数时等价于 `mktemp -t tmp`）优先使用 `_CS_DARWIN_USER_TEMP_DIR`，不会因为进程设置了 `TMPDIR` 就落在会话 temp。验证 `$TMPDIR` 可写或跨调用持久化时，给 `mktemp` 显式模板：`mktemp "$TMPDIR/sbx.XXXXXX"`（GNU 与 BSD 均支持）；不要把 bare `mktemp` 当作 `TMPDIR` 生效的探针。

规则：**断言里的路径一律由 `join()` / `dirname()` / `relative()` 派生，不写字面量**；必须写字面量时（正则、分隔符判断）同时接受 `/` 与 `\`。

本地是 POSIX 也能提前验：用 `node:path` 的 `win32` 命名空间复算一遍期望值。

```sh
node -e 'const {win32}=require("node:path"); console.log(win32.join("/g","memory.json"))'   # → \g\memory.json
```

---

## 检查清单

- [ ] 没有直接读写 `~/.pi/`、`process.cwd()/.pi/`、`homedir()` 等真实路径
- [ ] 文件系统操作使用 `tmpdir()` + `mkdtemp()`，且在 `afterEach` 中清理
- [ ] `process.env` 修改有恢复逻辑，或使用 `vi.stubEnv()`
- [ ] `PI_CODING_AGENT_DIR` 被正确处理（stub 或显式注入）
- [ ] `getAgentDir()` 的返回值被隔离（mock / stub `PI_CODING_AGENT_DIR` / 替换 `HOME`，三选一）
- [ ] 不使用硬编码的 `/tmp/xxx` 路径（并行运行会冲突）
- [ ] 被测函数接受路径参数注入（而非硬编码读取真实路径）
- [ ] 异步副作用用 `waitFor` 等条件，不是猜一个 `setTimeout(0)`（见[异步等待](#异步等待)）
- [ ] 负向断言（"没被调用"）没有套用 `waitFor`；确有固定等待处注明了原因
- [ ] 断言里的路径由 `join()` / `dirname()` / `relative()` 派生，没有写死 POSIX 字面量（见[路径断言必须跨平台](#路径断言必须跨平台)）
- [ ] 被测实现返回 realpath 时，临时目录期望路径已 canonical 化（macOS 的 `/var` → `/private/var`）
- [ ] shell 用例需要临时文件落在 `$TMPDIR` 时，给 `mktemp` 显式 `$TMPDIR/...` 模板，不使用 bare `mktemp`
- [ ] 涉及分隔符的正则同时接受 `/` 与 `\`；切分路径用 `/[/\\]/` 而不是 `"/"`
- [ ] 共享机制的核心用例在 `pi-shared/tests/`，消费方只写策略层集成测试，没有复制平台的边界用例
- [ ] 新增或变更的共享消费方已在 `scripts/checks/packed-shared.ts` 登记命令或工具探针，并实跑过 `node scripts/check.ts packed-shared`
- [ ] 不钉宿主 dist 的内部事实（schema 的 `additionalProperties`、`promptGuidelines` 条数、渲染折叠默认值、dist 行号），只钉包内性质（base 的每条 guideline 都在、schema options 与 base 同值、增量渲染 == 从头渲染）——宿主补丁版本就能让这些断言假红

---

## 常见模式参考

以下为项目中各 package 的实测参考文件：

| 模式 | 参考文件 |
|------|----------|
| 文件系统隔离 + 路径注入 | `pi-vision-tools/tests/config.test.ts` |
| 环境变量 stub + 文件系统隔离 | `pi-sandbox/tests/unit/index-smoke.test.ts` |
| Mock `getAgentDir` + 完整 mock | `pi-coding-tools/tests/config.test.ts`、`pi-web-tools/tests/config.test.ts` |
| `vi.stubEnv("PI_CODING_AGENT_DIR")` 隔离 getAgentDir + `mkdtempSync` 双目录（global/project）隔离 | `pi-sandbox/tests/unit/config.test.ts` |
| Stub `PI_CODING_AGENT_DIR` 隔离全局目录（跨平台） | `pi-subagents/tests/config/custom-agents.test.ts` |
| 双目录隔离（globalDir + projectDir）工具函数 | `pi-subagents/tests/helpers/tmp-settings-dirs.ts` |
| 共享核心纯函数单测（注入 `env` / `platform` / `cwd`） | `pi-shared/tests/path-exec.test.ts` |
| 共享配置骨架单测（缺失层 / 损坏 / sanitize 抛错 / 自定义 merge） | `pi-shared/tests/config.test.ts` |
| 平台相关用例的目录隔离与适配器注入 | `pi-shared/tests/host.test.ts`、`pi-shared/tests/win32/`、`pi-shared/tests/posix/` |
| 真实 tarball 命令 / 工具探针 | `scripts/checks/packed-shared.ts` |

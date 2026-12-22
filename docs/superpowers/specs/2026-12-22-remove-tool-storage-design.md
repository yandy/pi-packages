# 移除 pi-sandbox 与 pi-sandbox-mxc 的 toolStorage 设计

## 意图

删除两个沙箱扩展自动检测、创建和放行常见工具存储目录的特性。`workspace-write` 的可写根只剩工作区、会话 temp、后端允许的 `extraWritableDirs`，以及既有策略明确授予的其他路径。

## 目标与非目标

- 删除 `src/tool-storage/` 及其全部单元、POSIX 和集成测试。
- 删除 `SandboxConfig.toolStorage`、默认值、字段校验、忽略告警和 `/permission` 状态行。
- 删除 `_toolStorageRoots` 测试注入、后端 `toolStorage` 能力位、状态文案和 ignored-warning 扩展点。
- 保留 `extraWritableDirs` 的解析、校验、canonical 化、告警、项目层合并和实际授权行为。
- 保留会话 temp、项目配置目录保护、提权和后端选择逻辑。
- 不修改历史设计 specs；当前 README 中英双份不再声称存在自动工具存储授权。
- 不发布新版本，不处理旧版本已经写入磁盘的目录、ACE 或完整性标签。

## 方案取舍

1. **彻底删除（采用）**：同时删除运行时、配置、状态、能力声明和测试接缝。旧设置里的 `toolStorage` 成为未被读取的普通未知字段，不产生专门告警。
2. 保留配置解析或状态空壳：会留下无实际用途的分支与测试，不符合“删除所有逻辑”的要求。
3. 仅把默认值改为 `false`：仍保留完整检测与授权机制，不符合要求。

## 接口清理

`ExtraRootCapability` 只保留 `configuredDirs`；`ALL_EXTRA_ROOTS` 和各后端定义同步删除 `toolStorage` 字段。`extraRootsForCall` 只合并手工配置根，不再需要 workspace root 参数或内置根分支。

`LoadSandboxConfigDeps.platform` 在 pi-sandbox 与 pi-sandbox-mxc 中唯一的剩余消费者是 `toolStorageIgnoredWarning`。删除告警后，该字段及配置加载链路中的 platform 参数一并删除；`getSandboxConfig` 的调用方不再传入它。后端选择、工具上下文和项目治理中的 platform 参数保持不变。

## 验收

- 两个包的 `SandboxConfig` 运行时结果不含 `toolStorage`，旧字段值不会触发专门告警。
- `/permission` 输出不含 `tool storage`，手工 `extra writable` 行保持不变。
- 全仓当前源码、测试和 README 中没有 `toolStorage`、`tool-storage` 或自动工具存储的现行说明；历史 specs 除外。
- 两个包的 typecheck、lint、测试和 pi-sandbox 架构守卫通过；`extraWritableDirs` 与项目配置保护的既有测试不被削弱。

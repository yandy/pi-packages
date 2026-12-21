# 禁止在 Windows 安装 pi-sandbox 设计

日期：2026-12-21

## 目标

在 `pi-sandbox/package.json` 声明 `os: ["!win32"]`，使 Windows 上通过 npm 正常安装本包时以 `EBADPLATFORM` 失败。只阻止 `win32`，不改变其他平台的安装资格；Linux/macOS 的发布、安装与运行行为不变。

## 非目标

- 不修改 `pi-shared` 的 Windows 支持，也不影响其他扩展。
- 不删除 Windows 空实现与警告：强制安装或从开发检出运行时，扩展仍不注册工具/命令，并提示未受沙箱保护。
- 不改变版本号、不发布新版本；版本与发布时间由发布流程决定。
- 不把 pi-sandbox 从 Windows CI 的单元测试中排除。

## 机制事实

- npm 的 `os` 字段按 `process.platform` 匹配；`!win32` 是否定形式。使用否定而不是 `["darwin", "linux"]`，不会顺带阻止其他 POSIX 平台。
- pnpm 在 workspace 根安装时，对当前平台不兼容的 workspace 项目只打印 `Unsupported platform` 警告并成功退出，因此 Windows CI 的依赖安装与 `tests/unit` 仍可运行。
- `pi install` 通过 npm 安装 tarball；Windows 上会以 `EBADPLATFORM` 失败，错误中包含 `wanted {"os":"!win32"}` / `Valid os: !win32`。`pnpm pack` 与 Linux 上的 `pnpm publish` 不受影响。

## 发布物验收

`scripts/checks/packed-shared.ts` 的 Consumer 增加 `expectInstallRejectionOn`：

- pi-sandbox 在 `win32` 上执行与正常路径相同的 `pi install`，要求命令失败且错误同时包含 `EBADPLATFORM` 与 `!win32`。
- 如果安装意外成功，验收失败，提示 `os` 限制可能失效；如果错误是其他原因（不含这两个标记），同样失败。
- 预期拒绝后不执行命令/工具正向探针，因为没有安装树。
- Linux/macOS 继续真实安装 tarball，并执行 `/permission` 正向加载探针。

## 文档

包 README 与根 README 说明：Windows 正常安装被阻止；强制安装或开发检出仍为空实现并警告；未声明 `os` 限制的旧 2.x 版本可安装但不提供沙箱。

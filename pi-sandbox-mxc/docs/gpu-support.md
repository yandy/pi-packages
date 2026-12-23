# GPU 支持现状与上游依赖

## 当前结论

`pi-sandbox-mxc` 不提供 GPU 自动发现或设备透传。限制来自 MXC 各后端当前的设备与服务策略能力，而不是某个配置开关未启用。

在 MXC 提供正式的设备/GPU 策略前，不通过包装或改写 bwrap 参数等非官方 interposition 绕过这些限制。

## 平台约束

### Linux 与 WSL

MXC Bubblewrap 将 `readwritePaths` 映射为普通 `--bind`，将 `readonlyPaths` 映射为 `--ro-bind`。这些挂载带有 `nodev`：GPU 设备节点可以出现在沙箱中，但以读写方式打开会返回 `EACCES`。

在 MXC SDK 1.2.0、bwrap 0.13.1、NVIDIA RTX 5060 环境中的实测结果：

- `/dev/dri`、`/dev/nvidia-caps` 等目录加入 `readwritePaths` 时，MXC 的调用者访问检查可能因目录本身不可写而拒绝启动。
- 即使把目录改为 `readonlyPaths`、把具体设备节点加入 `readwritePaths`，普通 bind 挂载上的设备打开仍返回 `EACCES`。
- 直接对同一批节点使用 bwrap `--dev-bind` 后，`/dev/nvidia0`、`/dev/nvidiactl` 与 `/dev/dri/renderD128` 均可正常打开。

因此，仅扩展 `ContainerRequest.filesystem` 无法对齐 `pi-sandbox` 的 Linux GPU 行为。正式能力需要 MXC 表达设备授权，并生成 `--dev-bind` 或等价的无 `nodev` 挂载；目录发现规则可以沿用 `pi-sandbox` 的 GPU 设备名单。

### Windows

ProcessContainer 的 PSEC 策略面只有文件系统、网络、UI 与 `capabilities`，没有设备接口、显示适配器或 GPU 透传字段。

旧配置示例中出现过 `gpu_acceleration` capability，但没有官方支持说明或真机验收证据。capability 名称能通过 schema 校验，不等于 Windows 或 PSEC 会授予 GPU 访问。Windows 容器文档中的显示适配器设备类与 `--device` 要求也不能直接视为 ProcessContainer 的等价接口。

WSLC 的 `wslc.gpu` 只适用于 WSLC 后端；`pi-sandbox-mxc` 不支持 WSLC，不能用它解决原生 Windows ProcessContainer 的 GPU 需求。

### macOS

稳定版公开 SDK 没有窄范围的 GPU/IOKit 配置。`seatbelt.guiAccess: true` 会同时开放：

- 全部 Mach lookup 与 Mach register；
- 全部 IOKit user-client；
- POSIX 共享内存；
- `/private/tmp` 与 `/private/var/folders` 的文件读写。

其中临时目录写授权会突破当前“仅工作区、会话 temp 与已配置 extra roots 可写”的边界，因此不能把 `guiAccess` 当作不改变安全语义的 GPU 开关。

`profileOverride` 会替换 MXC 生成的完整 profile，使既有文件系统、网络与 UI 策略不再由该 profile 落实，不能作为只追加 GPU 规则的窄扩展点。正式能力需要更细粒度的 IOKit/GPU 规则，或由上游明确提供等价的受限开关。

## 后续接入条件

MXC 上游提供正式设备/GPU 策略后，再按后端机制接入，不把 Linux 的设备节点模型外推到 Windows 或 macOS。

验收要求：

- Linux/WSL：在真实 GPU 上验证设备发现、每次调用重新枚举、`read-only` 与 `workspace-write` 两种模式，以及普通文件写边界和受保护项目目录不变。
- Windows：在受支持的 Windows build 与真实 GPU 上分别验证目标 DirectX/CUDA 工作负载；不能仅凭 capability 或请求 probe 成功宣称 GPU 可用。
- macOS：在真实 GPU/Metal 或目标计算框架上验证，并确认没有额外开放超出设计的 Mach、IOKit、共享内存或临时目录写权限。
- 只有对应平台的真机验收完成后，才能更新该平台的 README 支持声明与平台矩阵。

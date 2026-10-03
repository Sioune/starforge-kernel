# Windows 后台窗口隔离

## 修复范围

旧桥接的计划任务不能直接把 `powershell.exe -WindowStyle Hidden` 作为入口。Windows Terminal 的控制台委派可能忽略窗口隐藏请求。使用 `scripts/background-launcher.cs` 编译出的 GUI-subsystem 启动器读取独立 JSON 配置，以 `UseShellExecute=false`、`CreateNoWindow=true` 运行原守护脚本。原参数、账户、触发器及互斥锁不变。启动器同步等待原进程，转存 stdout/stderr、保留真实退出码；日志上限 5 MiB，并保留上一份。

配置字段：`executable`（原 exe 绝对路径）、`arguments`（原完整参数）、`cwd`、`logDirectory`。计划任务只传配置文件绝对路径。配置位于生产共享目录，不包含供应商密钥。原脚本不修改，也不取消原桥接服务。

Codex SDK 0.154.0 的原生子进程入口遗漏 `windowsHide`。`postinstall` 只对已审核、完整 SHA256 匹配的 SDK 增加这一参数；保持原 executable、参数、环境、stdin/out/err、signal 和 PID。不修改 CLI、模型、账号、沙箱或权限。版本或源码变化时拒绝套用补丁，必须重新审核。发布验证同时检查补丁已安装。

即梦 PowerShell 宿主使用 `start-no-console-process.ps1`，明确禁止创建控制台，直接启动真实子进程，保留现有 Job Object 和真实 PID，不通过额外包装器隐藏身份。用 ArgumentList 传原参数，路径不要再预先加引号。异步回收原始日志字节，避免大输出管道堵塞，关闭输入后仍等待同一进程完成。共享 `start-takeover.ps1` 用幂等、结构匹配的安装脚本同步，未知入口拒绝修改。

## 发布约束

先备份旧任务 XML、共享接管脚本、环境和生产数据。旧桥接只更换后台入口，不重启其已正常运行的桥接服务；停旧守护前核实具体 PID、创建时间和任务命令行。8776 若原先 Ready，只更新未来入口，不擅自启动。

SDK 由 Node 加载后缓存。替换 SDK 文件不能宣称现有服务已生效；须在生成控制器退出后按服务保活手册维护停机、发布和启动。禁止为消除窗口强杀正在执行的供应商进程，禁止重投即梦任务。发布期间三个业务开关关闭，恢复时沿用原值。维护停止标记及定时保活均保留。

测试使用无网络、无付费的本地假 CLI：校验 GUI PE 子系统、真实子进程 `GetConsoleWindow()==0`、中文与空格引号、大输入输出、退出码、SDK JSON 流和 AbortSignal 取消。另执行原接管 Job Object/取消/只回收的真实进程回归。不得将这些测试描述成真实模型生图验收或整个系统永久无弹窗保证。

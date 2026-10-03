# 生产服务保活

服务由 `wscript.exe` 隐藏启动 `scripts/start-production-supervisor.vbs`，同步等待 Node 保活宿主。宿主将 API 放在独立、隐藏的进程组，控制台中断不会直接传给 API。主计划任务登录启动；另一个每分钟的兜底任务运行相同入口，保活宿主被强制结束后仍能恢复。

两入口用共享目录中独立的 `control.sqlite` 事务争抢唯一保活租约。租约校验 PID、系统创建时间和完整命令行，不用业务数据库。API 用唯一宿主标记核验、接回；宿主退出但 API 存活时复用原进程，不创建第二个 API。无法核实身份、多宿主、陌生端口占用时只记录并退避，不强杀其他程序。退出的 API 自动重启，连续失败按指数退避至 30 秒；健康检查失败但进程仍活着时记录异常，不因短暂繁忙强杀在途供应商。

这只恢复服务可用性，不创建业务任务，不复活人工暂停、取消或历史 attention，不清空检查点、不重新提交已有付费任务。已有业务恢复仍遵守原租约、回执与预算。Chrome 和独立任务执行者不属于宿主强杀范围。

## 配置

在仓库外 `C:\Starforge\shared\service-supervisor.json` 设置绝对路径：

```json
{
  "stateDir": "C:\\Starforge\\shared\\service-supervisor",
  "cwd": "C:\\Starforge\\current",
  "node": "C:\\Program Files\\nodejs\\node.exe",
  "powershell": "<已验收 PowerShell 绝对路径>",
  "args": ["--env-file=C:\\Starforge\\shared\\production.env", "C:\\Starforge\\shared\\service-runner.mjs"],
  "port": 8788,
  "healthUrl": "http://127.0.0.1:8788/api/health"
}
```

任务操作：`C:\Windows\System32\wscript.exe //B //Nologo C:\Starforge\current\scripts\start-production-supervisor.vbs "C:\Program Files\nodejs\node.exe" C:\Starforge\shared\service-supervisor.json`。沿用原交互登录用户、权限和触发器，不改沙箱或授予管理员权限。

## 主动停机、发布与启动

**不能再仅用 Stop-ScheduledTask 表示停服**：API 刻意脱离控制台，兜底任务也会在 running 状态补回。

```powershell
& 'C:\Program Files\nodejs\node.exe' C:\Starforge\current\scripts\service-supervisor.mjs C:\Starforge\shared\service-supervisor.json stop
Start-ScheduledTask -TaskName StarforgeKernelProduction
```

`stop` 持久保存维护状态；拉起入口会接回现有宿主或完成停机。核实端口消失后才能切换版本。停止状态下登录、定时任务、宿主重启都不得拉起 API。状态缺失默认停止。必要时运行同一入口完成停止；不得删除控制文件假装停止。

恢复：

```powershell
& 'C:\Program Files\nodejs\node.exe' C:\Starforge\current\scripts\service-supervisor.mjs C:\Starforge\shared\service-supervisor.json start
Start-ScheduledTask -TaskName StarforgeKernelProduction
```

状态查询把末次心跳和 OS 身份作为诊断，不代替实时 `/api/health`。日志 `service-supervisor\supervisor.jsonl` 记录宿主开始、接回、退出回执、恢复、维护停止、健康异常，保活日志超过 5 MiB 轮换；原业务日志不删除。

## 发布验收

先备份任务定义、环境文件、启动文件和一致性业务数据库。按生产发布手册关闭三个业务开关，用隔离真实进程测试 API 被终止后的恢复、宿主被终止后的原 API 接回、双入口、陌生端口、连续失败退避和主动停机。生产关闭开关后核对业务行及平台回执不变，再实测同样生命周期。恢复原开关，不手工续跑任何历史业务。回滚先维护停服，停用兜底任务，恢复旧任务和 current，保留平台回执及生产数据库；不回滚业务数据。

HTTP 异常但存活进程的自动强杀不在本次范围内：需配合业务执行租约与事件循环诊断另行设计，不能把请求超时当作重复启动授权。登录前的恢复受原 Interactive 登录身份限制，不改为 SYSTEM。

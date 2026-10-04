# 凤阙 E07：取消提示词检查点的明确续跑修复

## 故障与原生产证据

2026-10-05（北京时间）只读核对《凤阙九死》E07「十年前的第一封信」：

- episode `eps_KQENXeuc`，parent `pipe_dflrRhch`，原 run `prun_BziV55JS`。
- SH001 `sht_LRk2cXxc` / `spipe_PiCzIPDn` / `job_0_9dRFnX`。
- SH004 `sht_UmD2CtRL` / `spipe_W7fD3DBC` / `job_PLL_E3S6`。
- 两个提示词任务取消时 attempt=0、started_at/remote_task_id/output_json 均为空。
- 原运行整集取消后已明确续跑，但原取消任务仍挂在两个 write-keyframe-prompts 检查点。
- 结果接口正确返回 `CODEX_JOB_CANCELLED`，检查点却没有可用的明确续跑路由，再次停住。
- SH005、SH006 同时还有独立的 `KEYFRAME_ASSET_COVERAGE_BLOCKED`；提示词修复不是整集交付验收。

## 修复边界

只在被接受的整集/精确单镜续跑中核对本镜原 TEXT 提示词：阶段、动作、角色、target、父级、节点和 run 必须相符，任务必须已取消且从未启动、尝试、远程提交或产生结果，并有取消完成时间。通过后只解除该检查点的旧指针，记录原任务 ID 与续跑时间；原取消任务不改写、不重新排队。正常提示词阶段随后针对当前确认输入创建新文字任务，并仍走结构校验及原审核。

新关键帧写作使用持久幂等键，POST 响应丢失或完成后重复请求接回同一任务。视频文字写作使用带原取消任务 ID 的新 workflow，避免重新接回旧取消任务。内容预算、原审核意见、素材和人工选择保留。

GET/结果 POST、后台普通扫描不会因本修复自动解除取消。单镜续跑仍要求原 run/checkpoint/updatedAt，并保留已有范围限制。人工暂停、独立取消镜头、已执行/有结果/身份不符任务不借此恢复；图片和视频任务不适用。恢复期间再次取消仍由原 owner 栅栏拦住迟到新任务。

## 验证与证据边界

- 原取消结果读写接口、整集取消恢复、单镜范围、视频文字回收及本修复的隔离回归通过；涵盖重复请求、返回丢失、执行证据、身份错配和取消竞争。
- 类型检查通过。
- `node scripts/validate-e07-cancelled-prompts.mjs C:/Starforge/shared/data/kernel.sqlite`：生产只读备份，设置独立 KERNEL_DATA_DIR 后才导入 Kernel；禁止供应商网络访问。
- 真实副本 SH001/SH004 精确续跑均只生成一条新 TEXT 排队记录；旧 jobs、全部资产/分镜/资产条目、其他镜头与其他剧集检查点逐行不变。
- 副本证据：`C:\Users\赵元章\AppData\Local\Temp\starforge-e07-prompt-resume-XmuZ6y\evidence.json`。
- 排队与路由验证不等于真实模型输出、生产恢复或无人干预整集交付。未改生产、未运行付费图片/视频生成。

## 发布与实际恢复

当前候选同时含交接中尚未发布的资产 AI 设定前置和母版时间基准修复，不能未说明地混入生产。按照 PRODUCTION_DEPLOYMENT.md / SERVICE_LIVENESS.md 固定候选、完整 release verification、独立 release、数据库/配置/保活/外置脚本备份、关闭三个开关、维护停机和只读验收。

生产应用修复后，只在明确授权下对当前 E07 两个原 attention 节点调用精确单镜续跑；先重新读取 run/checkpoint/updatedAt，禁止复用本文的旧更新时间。保留其他待处理镜、其他剧集和已有平台提交。E07 尚有资产依赖阻断，应单独处理，不能批量恢复历史流水线。

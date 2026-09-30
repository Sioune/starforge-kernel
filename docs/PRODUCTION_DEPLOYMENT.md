# Starforge Kernel 生产发布手册

本手册不依赖 Codex Sites 或其他 Codex 托管机制。生产环境使用固定 Git 提交、Node.js、独立数据目录和独立浏览器 Profile。

## 1. 隔离边界

开发与生产必须分别拥有：

- 代码工作目录；
- `KERNEL_DATA_DIR`，其中包含 SQLite、项目资产和渲染产物；
- 快手、抖音、哔哩哔哩及即梦的浏览器 Profile；小红书不再使用生产浏览器 Profile；
- 环境变量与供应商密钥；
- API/CDP 端口；
- 进程生命周期。

严禁两个环境同时打开同一个 SQLite 文件或 Chrome Profile。开发环境应保持
`KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0`，并使用本地/测试供应商组合。

建议目录：

```text
C:\Starforge\
├─ releases\<git-sha>\
├─ current\
└─ shared\
   ├─ production.env
   ├─ data\
   ├─ browser-profiles\
   ├─ backups\
   └─ logs\
```

`current` 可以是复制出的当前版本，也可以是指向 `releases\<git-sha>` 的 Windows junction。
数据和登录态绝不能位于 `releases` 内。

## 2. 准备生产配置

将 `.env.production.example` 复制到仓库外：

```powershell
Copy-Item .env.production.example C:\Starforge\shared\production.env
```

填入真实路径和密钥。首次启动及每次升级后的验收阶段，必须保持：

```dotenv
KERNEL_BACKGROUND_AUTOMATION_ENABLED=0
KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0
KERNEL_JIMENG_AUTO_TAKEOVER=0
```

全局后台开关会停止生成、渲染、流水线、自动修复、即梦接管和发行队列；发行开关是发行队列的独立二次保险；即梦接管开关单独决定网页视频任务是否允许上传和提交。

生产配置还必须固定 `KERNEL_POWERSHELL_PATH`、`KERNEL_FFMPEG_PATH`、
`KERNEL_FFPROBE_PATH`、`KERNEL_PYTHON_PATH` 的绝对路径。计划任务不会可靠继承交互
终端的 PATH；未固定时，即梦/发行、占位生图视频、视频质检、字幕和总装会分别在运行到
外部程序时失败。`/api/health` 的 `systemTools` 必须全部显示 `available: true`。

生产服务默认监听 `127.0.0.1:8788`。需要局域网访问时，优先通过带访问控制的反向代理；不要直接将 API 端口暴露到公网。

### Codex 文本运行时与桌面默认模型

SDK 内置 CLI 与桌面 CLI 可能版本不同。若当前账号的桌面默认模型被旧 CLI 拒绝，应先用同一账号、模型和严格输出格式验证兼容运行时，再在仓库外配置 `KERNEL_CODEX_TEXT_EXECUTABLE=<codex.exe 的绝对路径>`。也可在对应文本组合显式填写 `codexExecutable`。不要悄悄更换全局模型或其他供应商。

此路径仅影响文本，不改变图像生成与回收。桌面更新后旧路径若被删除，系统会报 `CODEX_RUNTIME_UNAVAILABLE` 并保留原检查点，不静默退回不兼容的 SDK CLI；发布验收须记录实际路径、版本和真实文本验证结果。

### Codex 图像终态与运行时

图像执行独立配置 `KERNEL_CODEX_IMAGE_EXECUTABLE` 或图像组合中的 `codexExecutable`；不能因文本调用成功就认定图像能力已验证，也不继承文本路径。原线程的只读 `thread/read` 允许使用已验证文本 CLI 读取持久化终态，但不会恢复线程或启动生成。

已失败和已中断线程不能继续显示为“仍在生成”。仅当原线程新鲜证据明确为模型配置失败、没有任何工具启动、原输入/参考版本未变、图像运行时已明确修正且仍属当前运行检查点时，可重排同一原任务；保留原模型及供应商。排队不算恢复成功。中断、工具已启动、证据不足或输入改变时，只核对原产物，不自动重复提交。发布验收须包含原任务终态分类、暂停/取消/换稿竞争、回收不重投和同账号同模型的图像运行时实测。

## 3. 构建候选版本

### 真实交付后的子镜收尾

交付终检完成后，仅核对同一运行中遗留的 `running / generate-videos`、无在途任务的子镜。必须证明当前优选视频已进入当前 EDL、总装 QC 通过、母版哈希匹配、对应字幕成片实际存在且未过期，导演必需返工已完成。历史记录每 30 秒最多核对八个父级，不唤醒或重新生成任务。

旧拦截转入收尾审计留档，内容次数、原任务与候选不清空；收尾记录明确不代表新做了内容审核。人工暂停/取消、旧运行、已删除或移出总装的镜头、缺文件、已换优选、在途原任务、过期母版/字幕均不改为完成。三个自动化开关关闭时只读验收原业务不变；恢复原开关后才按真实产物证据修正状态。

### 已挂载草稿与本镜出场证明

旧关键帧「资产覆盖」隔离是依赖缺口，不是图片内容失败。已有合法草稿时回到资产准备；名称尚待核验时先完整清点，再由独立文本回执核对本镜短称与实际挂载 ID。回执通过后的出场证明必须被资产准备消费，不能再次因长名未逐字出现而停住。原生图仍在途只等待原任务；作废、删除和跨剧引用不自动复活。

出场证明只存于本镜，并绑定确认剧情、挂载身份与真实独立成功回执；不登记全剧别名、不批准图片，也不作为持有、释放、坠落的画面证据。改稿、换身份/版本、换剧或回执撤销立即失效；资产准备进度与衍生提示词改写不使有效证明失效。核验使用原不可变请求，不能因其他镜头先完成共享资产准备而误判回执不匹配。

本补丁不新增业务表，但启动时增加 `mounted_story_audit_revision_v1_insert/update/delete` 三个缓存失效触发器。发布前保留数据库快照；关闭三个自动化开关验收原业务行及平台回执不变。不能用批量唤醒历史任务验收，不清空内容修复次数、不重复提交原付费任务。历史副本的检查点路由回放不代表真实模型质量通过或无人干预整集完成。

### 审核规则范围与格式纠错恢复

各产物审核的输出 schema、提示规则及解析范围必须一致；人物身份专项只使用身份规则。结构或规则编号错误是技术错误，不是画面拒绝，也不能据此新增付费生成或假报质量通过。

同一原输入的格式诊断与待核证据需持久传入下一轮复核，进程中断或技术超时后仍保留；输入/参考换版或复核成功后清除。迟到旧执行不得覆盖新输入、人工暂停或取消。旧图片回执中的非阻断机位提醒可归入表现提醒，但须保留原规则与全部证据；真实硬问题、未知规则和缺证据仍不放行。

本补丁无数据库结构迁移；验收先关闭三个自动化开关并核对原业务与即梦回执不变，再恢复原配置。不要为验收批量重审、唤醒历史停点或重复提交已有生成。

### 导演失败检查点与剪辑版本

生产原流水线停在导演审片时，续跑必须保留该检查点；已有完整视频、人工母版或字幕不代表失败审片已经完成。真实上游素材缺失时才退回更早阶段，不重建原运行或清空内容修复预算。

导演审片绑定当前剪辑、原视频文件和已确认分镜剧情。成功记录必须匹配其落档后的结果版本才能幂等接回；人工改剪、剧情调整、原媒体变化或无版本历史记录均须基于当前输入重新审片。自动剪辑自身的变更不触发重复应用。分析期间输入变化只退避重审，旧建议不写入新剪辑。发布验收应覆盖原父级实际恢复，不以隔离历史回答回放替代当前实际评审。

### 导演必需返工与付费任务恢复

导演已要求重生成时，过期关键帧审核应先重审原优选图；技术失败退避，不消耗内容修复次数，不重新生图。原图实际不通过必须保留原视频和未完成返工计划，不能只留下失败提醒便继续宣称交付完成。总装 QC 与交付终检独立检查未完成导演返工；文件可播放不等于剧情已修复。

视频返工按原流水线、运行、导演决定和分镜保存持久幂等键及任务编号。创建回执丢失优先接回原任务；即梦已提交后的回收超时只回收，不再次付费提交。回执须属于原任务和本镜，实际文件就绪后才可优选。人工暂停、取消、换代、改剪或换选不得被迟到结果覆盖。

导演换片或人工改剪后，母版必须属于当前总装和当前 EDL 哈希；仅有旧 `masterRenderId` 或旧任务成功不代表新版已渲染。渲染、字幕生成、字幕烧录与交付终检均核对当前母版；过期则接回新版母版渲染，旧成片保留，不重新付费生成分镜。原在途渲染先等待结束，人工暂停/取消仍须尊重；换版不扣当前内容失败次数。同输入反复推进只能接回同一在途渲染。

旧版 `completed` 且返工失败的记录不由后台批量唤醒。明确续跑时，仅在当前版本的成功导演记录、原优选视频与剪辑、过期 QC 失败原因及未提交证据一致时恢复原返工计划；无法证明是否已付费、输入已变或指令不匹配时保留原产物，不盲目创建新任务。上线验收需包含当前真实原父级、原运行及剪辑保护、暂停/取消/改剪竞争、丢回执和回收超时的防重复验证。

只发布确定的提交或 tag，不直接发布有未提交修改的开发目录：

```powershell
git fetch --tags
git checkout --detach <tag-or-sha>
npm ci
npm run release:verify
```

校验器默认拒绝脏工作区。本地开发过程中如需提前验证尚未提交的候选，可运行
`npm run release:verify -- --allow-dirty`；该选项不得用于正式部署。

检查 `dist/release-manifest.json` 中的提交号。`release:verify` 不运行 smoke，因为 smoke 应指向隔离的开发数据和开发 API：

```powershell
$env:KERNEL_API = "http://127.0.0.1:8787"
npm run smoke
```

## 4. 发布前备份

SQLite 可在服务运行时生成一致性快照：

```powershell
$env:KERNEL_DATA_DIR = "C:\Starforge\shared\data"
npm run backup:db -- C:\Starforge\shared\backups
```

脚本会执行 `PRAGMA integrity_check`，并在时间戳目录中写入 `manifest.json`。

该命令只备份 SQLite。媒体资产和浏览器 Profile 应使用独立文件备份策略。复制浏览器 Profile 前必须关闭对应 Chrome；生产媒体建议使用 `robocopy /MIR` 复制到版本化备份盘，但不要把源和目标写反。

如果数据库由其他工作目录迁入，应先预览并事务化改写持久化的绝对数据路径：

```powershell
npm run data:relocate -- --db C:\Starforge\shared\data\kernel.sqlite `
  --from C:\旧目录\data --to C:\Starforge\shared\data
```

确认命中范围、完成备份并停止应用后，才追加 `--apply`。脚本同时处理普通字符串与 JSON 中转义的 Windows 路径，并在提交后执行完整性检查。

## 5. 切换版本

目前数据库字段会在应用启动时自动补齐，因此同一个生产数据库不能同时运行新旧两个版本。使用短暂停机发布：

1. 保持发行自动化关闭；
2. 停止旧 Starforge 服务；
3. 完成数据库快照；
4. 将 `current` 切换到新 release；
5. 在新 release 中运行 `npm ci` 和 `npm run release:verify`；
6. 以仓库外的生产环境文件启动；
7. 验收后再启用发行自动化。

启动命令：

```powershell
Set-Location C:\Starforge\current
node --env-file=C:\Starforge\shared\production.env src\server.ts
```

如果生产环境文件位于 release 根目录并命名为 `.env.production`，也可以使用
`npm run start:prod`。生产模式未显式设置 `KERNEL_DATA_DIR` 时会拒绝启动，这是防止误用
release 内数据目录的安全护栏。

生产模式会由 API 进程直接托管 `dist/web`，因此无需 Vite 开发服务器。默认入口为
`http://127.0.0.1:8788/`。

## 6. 上线验收

```powershell
Invoke-RestMethod http://127.0.0.1:8788/api/health
npm run distribution:audit -- --platform all
```

同时检查：

- 首页和至少一个剧集、资产、总装页面；
- 生产数据库中的任务数量与最新状态；
- 发行审计没有把不存在的回执判定为成功；
- CDP 端口和浏览器 Profile 均指向生产专用路径；
- 日志里出现“只读审计模式”，且没有发行任务自动启动。
- 小红书旧在途任务已显示为“等待人工发布”，操作区明确显示 `MANUAL ONLY`；
- 对一条小红书任务调用旧的 `queue-prepare` 或 `reconcile-manual` 操作会返回 HTTP 409；
- `distribution:audit -- --platform all` 只审计快手、抖音和哔哩哔哩，不访问小红书。

验收通过后，按需要分别启用生产能力：生成/渲染使用 `KERNEL_BACKGROUND_AUTOMATION_ENABLED=1`；即梦网页视频还必须设置 `KERNEL_JIMENG_AUTO_TAKEOVER=1`；其他平台自动发行另由 `KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=1` 控制。小红书始终保持人工辅助模式。仅修改环境文件不会改变已经运行的进程。

`npm run dev:all` 默认关闭开发端即梦自动接管，并预留开发专用 CDP 端口
`9322/9323` 和 Profile `chrome-profile-dev-a/b`，避免与生产端 `9222/9223`
争用同一浏览器。确需在开发环境联调即梦时，必须显式设置
`KERNEL_JIMENG_AUTO_TAKEOVER=1`；不要把开发端口或 Profile 指向生产配置。

### 当前本机 `C:\Starforge` 的建议切换顺序

当前生产采用 `releases\<git-sha>` + `current` junction + 计划任务
`StarforgeKernelProduction`。开发验收通过后按以下顺序发布：

1. 将开发改动提交，记录候选提交号；不要从脏工作区直接复制。
2. 在候选提交运行 `npm run release:verify`，并在 8787 开发 API 完成人工回归。
3. 保持 `C:\Starforge\shared\production.env` 中后台、即梦接管和发行三个自动化开关为 `0`。
4. 备份 `C:\Starforge\shared\data\kernel.sqlite`，并确认完整性为 `ok`。
   首次从开发目录拆分时，还要停止服务后运行两次数据边界迁移：一次把旧开发数据根目录
   替换为 `C:\Starforge\shared\data`，一次把旧内部 API `8787` 替换为生产 `8788`；两次
   均传入 `--json-root C:\Starforge\shared\data --backup-dir <仓库外备份目录> --apply`。
5. 将候选提交导出/检出到 `C:\Starforge\releases\<git-sha>`，在新 release 执行 `npm ci` 与 `npm run release:verify`。
6. 停止 `StarforgeKernelProduction`，把 `C:\Starforge\current` junction 原子切换到新 release，再启动计划任务。
7. 验证 8788 健康检查、首页与小红书人工辅助流程。启动时只会把旧小红书在途任务迁移为等待人工发布，不会访问小红书。
8. 验收失败时停止任务，把 `current` 切回原 release。首次发布“小红书人工辅助发行”时必须同时恢复发布前数据库快照，因为新版本会把旧小红书在途任务写成旧界面不认识的 `awaiting_manual_publish` 状态；随后再启动旧计划任务。

小红书改造本身不要求开启任何自动化开关，也不需要迁移或登录浏览器 Profile。

## 7. 常驻服务与访问控制

### 流水线切换通道后续跑

“安全扫描并从检查点继续”会使用页面当前选择的文本、图片、视频通道、即梦模型和自动化方式。
旧客户端或内部恢复未传配置时，采用项目最近保存的设置，最后才回退到旧流水线快照。
无效、停用、能力不符或跨运行模式的通道会明确报错，不会静默回退至默认模型。

已优选成果不会因切换配置重做。仅本地尚未执行的视频任务，或尚未接管、上传、提交的即梦任务包，
可标记为 `PIPELINE_CONFIG_SUPERSEDED` 后重新排队；人工取消仍阻止自动重投。
已有接管租约、上传记录或付费提交的任务继续使用原任务的不可变快照回收结果，不能修改模型或重复提交。
这次升级没有数据库结构迁移；上线验收不得为测试配置而擅自恢复用户已取消的流水线。

可使用 WinSW 或 NSSM 把上述 Node 命令注册为 Windows 服务，并将工作目录设为
`C:\Starforge\current`。标准输出和错误输出应写入 `C:\Starforge\shared\logs`。

若需要 HTTPS、域名或多人访问，在 Node 前增加 Caddy/Nginx。反向代理至少要覆盖 `/api/*`、`/ref/*` 和前端页面，并配置 VPN、单点登录或其他访问控制。本项目目前不应裸露在公网。

## 8. 回滚

### 2026-09-29 自动化可靠性版本的额外验收

本版本新增逐镜检查点、恢复问题、文本调用、账号等待队列与执行租约、进程身份、结果回执等持久表。启动时补齐；必须先生成一致性数据库备份。不得在同一数据库上并行运行新旧服务。

- Codex 结果查询：`GET /shots/:id/write-prompt/codex/:jobId`、`GET /asset-items/:id/design-brief/:jobId`、`GET /episodes/:id/resplit/codex/:jobId`、`GET /episodes/:id/mount-assets/codex/:jobId` 改为只读。推进、自动修正、审核与批准使用同路径 `POST`；前后端和内部调用必须作为同一版本发布。
- 启动时异步核对执行者的 PID 和系统启动时间；身份探测不确定时保守保留租约，不因超时直接重叠执行。无执行者的旧关键帧审核只标记技术中断、保留原候选。
- 账号并发由图片/文本作业与直接审核共同仲裁；进入账号队列后按持久 FIFO 分配空槽。取消执行仍等待适配器退出才释放槽位。该并发数不是多剧数，不应为排队盲目调大。
- 外置 `C:\Starforge\shared\jimeng-browser-automation\scripts\chrome-takeover.mjs` 要先备份，使用 `src/providers/jimeng-submission-guard-patch.ts` 的版本匹配补丁增加提交前重新核对。未知脚本版本必须停止补丁。上线前确认没有遗留接管进程，之后执行 `node --check`。回滚同时恢复该备份，且保留平台提交证据。
- 对比升级前后的流水线、jobs、即梦任务及优选产物数量；确认任务中心可见审核与恢复、剧集页可见逐镜进度。不能通过批量续跑历史任务来验收。
- 人工暂停/取消和关键帧分段确认不自动复活。旧 `attention` 不批量续跑；仅 `assembly-qc / ASSEMBLY_QC_FAILED` 可在当前原视频已齐、输入版本改变后接回原运行做真实 QC。没有版本的旧缺片记录只核验一次，同输入再次失败不反复重查。保留原错误至真实 QC 通过，不重投生图/视频，不重置内容次数或改人工排除。每批最多 32 条轮转，受正常总装/媒体资源通道约束。发布先以三个开关关闭验收原业务不变，再开启后台验证原父级自动接回及真实交付；恢复排队不是质量通过或无人干预整集成功。
  其他旧停点只读重评估使用 `node scripts/audit-automation-recovery.mjs --db <生产数据库绝对路径>`，输出是建议处理方向，不代表已通过内容验收。

发生回滚时优先关闭三个自动化开关、停服并保留失败现场。若需恢复数据库快照，应先保存新版本期间的所有平台提交/回收证据，不可让旧数据触发重复付费。

1. 关闭发行自动化并停止服务；
2. 将 `current` 切回上一 release；
3. 重新启动并检查 `/api/health`；
4. 如果新版本已经执行了不兼容的数据迁移，停止服务后恢复发布前数据库快照；
5. 使用 `distribution:audit` 复核平台实况，不因本地回滚而重新提交平台任务。

回滚代码不等于回滚外部平台操作。任何带 `submitClickedAt` 的任务仍应优先只读对账，禁止因发布回滚而盲目重投。

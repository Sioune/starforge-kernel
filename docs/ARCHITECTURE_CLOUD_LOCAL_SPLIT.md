# ADR：星火内核云地拆分（多客户 SaaS）

| 项 | 状态 |
|---|---|
| 产品形态：多客户 SaaS，每家客户一台本机执行节点 | **Accepted**（2026-10-23 锁定） |
| 云地职责边界：控制面在云，执行节点在客户电脑 | **Accepted** |
| 网站化 = 云端控制面 + 本机执行节点 | **Accepted** |
| Phase 0：本决策记录 | **Accepted**（本文） |
| Phase 1：版本化、带节点令牌的 `/api/node/status` | **Implemented**（2026-10-24，内核路由） |
| Phase 2：一条低风险任务领取 / 完成桥 | **Implemented**（2026-10-24，内核路由） |
| Phase 3：薄云端控制面 BFF；云端持有意图队列 | **Implemented**（2026-10-24，见 [控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)） |
| Phase 4：节点轮询客户端；配对后领取并完成 | **Implemented**（2026-10-24，见 [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)） |
| Phase 5：账户会话替换试点控制令牌 | **Implemented**（2026-10-25，见 [账户会话](ARCHITECTURE_CONTROL_AUTH.md)） |
| 控制面复用 `starforge-commercial-next`，还是另做薄 BFF | **Accepted**：先做薄 BFF，只借用桥与安全概念（2026-10-24） |

日期：2026-10-23。基线提交：`d8037c2`（identity-evidence-clarity 发布谱系）。
本文记录云地拆分决策。Phase 1 的节点状态、Phase 2 的本机任务桥、Phase 3 的薄控制面 BFF、Phase 4 的节点轮询客户端和 Phase 5 的账户会话已在内核落地。Phase 3 不接入生产 `8788` 的控制面令牌，也不改 `HOST`、CDP 或 `/ref/*`。Phase 4 只增加出站轮询，不改这套生产布局。Phase 5 在同一条 `/api/v1` 上换成邮箱密码会话；生产 `8788` 仍不打开 `KERNEL_CONTROL_AUTH` 或试点令牌。

相关文档：[薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)、[账户会话](ARCHITECTURE_CONTROL_AUTH.md)、[节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)、[生产发布手册](PRODUCTION_DEPLOYMENT.md)、[服务保活](SERVICE_LIVENESS.md)、[供应商组合架构](供应商组合架构.md)、[按整片声音校准字幕时间](SUBTITLE_SPEECH_TIMING.md)。

## 1. 决策

星火内核的网站化按 **多客户 SaaS** 推进。每家客户在自己的电脑上运行 **一台本地执行节点**。这台节点就是今天的 starforge-kernel：SQLite、媒体文件系统、Codex、即梦浏览器、FFmpeg、发行发布器都留在这台机器上。

云端控制面负责多租户鉴权、租户、合同、门禁、用量账本，以及任务 **意图**、界面和账单。母版和大媒体留在节点。云端只保存元数据，以及可选的小缩略图。

网站化是给客户一个可登录的云端入口，再由认证后的本地桥连到该客户自己的节点。网站化不是把内核进程、数据库或浏览器托管到云上。

## 2. 背景：当前单机拓扑

今天的生产是一台 Windows 机器上的回环服务。开发与生产分开占用代码目录、`KERNEL_DATA_DIR`、浏览器 Profile、密钥、API/CDP 端口和进程生命周期。两套环境不能同时打开同一个 SQLite 或 Chrome Profile。

建议目录（生产发布手册）：

```text
C:\Starforge\
├─ releases\<git-sha>\
├─ current\                 # 当前版本，或指向 releases\<git-sha> 的 junction
└─ shared\
   ├─ production.env
   ├─ data\                 # KERNEL_DATA_DIR：kernel.sqlite、资产、渲染产物
   ├─ browser-profiles\     # 即梦 / 快手 / 抖音 / 哔哩哔哩等登录态
   ├─ backups\
   └─ logs\
```

数据和登录态放在 `releases` 之外。`current` 是运行中的代码；`shared` 跨版本保留。

监听与入口：

| 环境 | 绑定 | 入口 |
|---|---|---|
| 开发 API | 默认端口 8787 | `npm run dev:all`，与前端 4173 分开 |
| 开发前端 | 4173，端口被占用则启动失败 | <http://127.0.0.1:4173> |
| 生产 | `HOST=127.0.0.1`，`PORT=8788` | `KERNEL_SERVE_WEB=1` 时由同一进程提供已构建前端 |
| 健康检查 | 回环 | `http://127.0.0.1:8788/api/health` |

`server.ts` 在未设置 `HOST` 时默认 `127.0.0.1`。生产样例把 `HOST` 与 `PORT` 写成上述值。计划任务 `StarforgeKernelProduction` 的保活配置同样把健康检查指到 `http://127.0.0.1:8788/api/health`，工作目录为 `C:\Starforge\current`。

即梦页面和本机接管脚本回写结果时走 `localKernelApiBaseUrl()`：未设置 `KERNEL_INTERNAL_API_BASE_URL` 时固定为 `http://127.0.0.1:<PORT>`，使开发 8787 与生产 8788 不会互相串写。发行接管脚本通过 `-KernelApi` 使用同一地址。

本机媒体处理（FFmpeg / FFprobe / Python）用跨进程额度账本。同一系统账号下默认是 `LOCALAPPDATA/Starforge/runtime/media-resources.sqlite`；不同账号要显式共享 `KERNEL_MEDIA_RESOURCE_DB`。密钥明文只落在本机 `kernel.sqlite` 的 `provider_profiles.secret_value`，接口不回传原值。

这套拓扑足够支撑单机漫剧生产。它还没有租户、合同、门禁或跨客户的用量账本。那些能力在治理仓 `starforge-commercial-next`，与这个发动机仓分开。

## 3. 目标拓扑

```text
用户浏览器
    │  HTTPS，租户登录
    ▼
云端控制面
    多租户鉴权、租户、合同、门禁、用量账本
    任务意图 / 界面 / 账单
    │  认证后的本地桥：租约、心跳、小 JSON
    │  节点出站维持会话；桥上没有成片字节
    ▼
该客户自己的电脑 · 一台本地执行节点
    = 今天的 starforge-kernel
    SQLite、媒体文件系统、Codex、即梦浏览器、
    FFmpeg、发行发布器
```

每家客户对应自己的节点，节点不执行别的客户的任务，也不挂载别的客户的库和浏览器 Profile。云端保存的是这份节点报上来的元数据：在线与否、能力标志、任务意图的领取与完成、用量计数，以及可选的小缩略图。母版、成片、参考原图和中间渲染留在节点磁盘。

本地桥是节点与控制面之间的窄通道：节点用节点令牌维持租约，按心跳上报小 JSON，并在后续阶段领取 / 完成任务意图。客户访问产品走云端登录，不走 Quick Tunnel，也不把 `8788` 当成公网入口。

## 4. 必须留在本机的能力

下列能力依赖本机磁盘、本机进程、已登录的浏览器或回环回调。Phase 0–2 不把它们搬进控制面。

| 能力 | 留在节点的原因 |
|---|---|
| 大媒体与母版 | 关键帧、视频、总装成片、字幕成片和中间文件在 `KERNEL_DATA_DIR`（生产为 `C:\Starforge\shared\data`）。云端只要元数据，可选再要一张小缩略图。 |
| FFmpeg / FFprobe / Python | 总装渲染、质检、占位成片和参考图压缩都调用本机二进制，并占用本机媒体额度账本。 |
| 即梦浏览器与 CDP | 工作位 A/B 使用本机 Chrome Profile 与 CDP。默认 `KERNEL_JIMENG_CDP_PORT=9222`，B 工作位为该端口 +1。登录态在 Profile 里。 |
| 发行浏览器与 CDP | 快手、抖音、哔哩哔哩各有独立 Profile 和串行队列，经 `-KernelApi` 回写本机内核。小红书当前是人工辅助发行，不启动发布浏览器；样例里的 CDP 端口仍然只属于本机。 |
| Codex 本地智能体 | 文本、图像和即梦 Codex 接管使用本机 CLI、`CODEX_HOME` 和已验证的可执行文件路径。代理也指向本机（例如 `127.0.0.1`）。 |
| 语音运行时 | 字幕声学校准使用本机 Python（`KERNEL_SPEECH_PYTHON_PATH`）和本地 faster-whisper 模型目录（`KERNEL_SPEECH_MODEL_PATH`）。识别不把声音发到外部。 |
| SQLite、密钥、Cookie | 业务库 `kernel.sqlite`、供应商密钥、浏览器 Profile 里的平台 Cookie 和即梦登录态只存在这台电脑。 |
| 回环回调 | 即梦 `result-callback` 与发行接管把结果写回 `localKernelApiBaseUrl()`，默认是 `http://127.0.0.1:<PORT>`。 |

## 5. 仅回环假设（以后再演进）

这些假设今天是对的，网站化之后仍要逐项替换。本文不修改它们。

| 假设 | 今天的事实 | 以后要变成 |
|---|---|---|
| `localKernelApiBaseUrl()` | 默认 `http://127.0.0.1:<PORT>`；未设置 `PORT` 时用 8787；生产 8788。仅当显式设置 `KERNEL_INTERNAL_API_BASE_URL` 时改用该 origin。即梦回调和发行 `-KernelApi` 都依赖它。 | 接管脚本仍回写本机节点。跨机器的只有控制面桥上的小 JSON，不把回调改到公网 URL。 |
| CDP 端口 | 即梦 9222（B 为 +1）、快手 `KERNEL_KUAISHOU_CDP_PORT` 9330、小红书样例 9340、抖音 9350、哔哩哔哩 9360。Chrome 远程调试只给本机接管进程。 | 继续只监听本机。不进入本地桥，不映射到隧道。 |
| `HOST=127.0.0.1` | 生产样例与 `server.ts` 的默认主机都是回环。发布手册要求局域网访问走带访问控制的反向代理。 | 节点 API 默认仍绑定回环。离开本机的路径是认证桥，或带 SSO 的 VPN / Tailscale / 命名隧道。 |
| `/ref/*` 无鉴权图床 | `GET /ref/:file` 刻意不鉴权，供供应商拉取参考图。文件名是不可枚举的随机 base64url，只允许白名单扩展名，拒绝路径穿越，本地保留约 72 小时。`npm run tunnel` 把 Quick Tunnel 地址写回配置；`*.trycloudflare.com` 每次重启会变。 | 这条路径继续只做供应商取图。它不是客户登录入口，也不是节点控制通道。要固定域名用命名隧道，仍然只暴露 `/ref/*` 所需的取图面。 |

## 6. 分阶段

### Phase 0 — 本文件（Accepted）

记下产品形态、云地边界、必须留在本机的清单，以及和 `starforge-commercial-next` 的双轨冻结。不增加路由，不发节点令牌，不改 `HOST`。

### Phase 1 — 节点状态（Implemented）

在本地节点上增加版本化、须持有节点令牌的 `GET /api/node/status` 与 `POST /api/node/status`。

- 节点令牌按「租户 + 这一台节点」签发，与用户网页会话、供应商密钥分开。
- `POST` 刷新租约与心跳，并带上能力标志。
- `GET` 返回同一份状态快照，供本机桥或已认证的控制面读取。
- 能力标志只报告「有没有」：FFmpeg、即梦工作位、发行 Profile、语音模型、磁盘可写等。路径用节点生成的 **不透明路径 ID**。绝对路径、Profile 目录、Cookie 和密钥不出现在 JSON 里。
- 协议带明确版本字段（或等价的版本前缀），避免以后静默改字段。
- 状态体是小 JSON。不上传母版、成片或参考原图。可选的小缩略图若在这一阶段出现，也只作为状态的附属元数据，并单独封顶。
- 默认绑定仍是回环。控制面看到的是桥上保存的那份元数据副本。

实现（2026-10-24）：`GET /api/node/status` 与 `POST /api/node/status` 返回同一份 `protocolVersion: 1` 快照。`POST` 刷新进程内租约（60 秒）并接受能力标志；标志只做形状校验，快照仍以本机观测为准，不回显请求体。令牌是环境变量 `KERNEL_NODE_TOKEN`，表示「这一台节点」的共享密钥，经 `Authorization: Bearer` 提交。按租户签发、与控制面配对的 SaaS 令牌以后再做。可选 `KERNEL_NODE_ID` 只接受短的不透明名字。节点令牌中间件包住 `/api/node/*`，Phase 2 起同样包住 `/api/bridge/*`。未带令牌或令牌错误一律 401，其余 `/api/*`（含 `/api/health`）保持原样。能力标志来自现有开关和运行时：FFmpeg / FFprobe / Python 是否可用、即梦工作位空闲/占用计数、后台与发行自动化开关、小红书固定 `assisted`、语音模型 `unconfigured | missing | present`、数据目录是否可写。响应不包含绝对路径、Profile 目录、Cookie 或密钥。

### Phase 2 — 一条任务桥（Implemented）

在同一条已认证桥上，只打通 **一类** 低风险任务的领取与完成。

- 云端保存任务意图；节点领取后在本机执行。
- 完成回执仍是小 JSON：状态、不透明产物 ID、用量计数。媒体字节留在节点。
- 不在这一阶段开放通用任务执行，也不把现有 `/api/*` 整面向控制面代理。
- 具体先接通哪一类任务，在开工时按「失败了也不会把媒体或密钥送出本机」来选。这是实现顺序，不是产品形态的未决项。

实现（2026-10-24）：任务种类是 `text.analysis.intent`。没有接通费用汇总、Codex、即梦、FFmpeg 或发行。费用汇总会带出供应商标签和金额；真正的文本分析会进入 Codex；其余车道会碰到母版、浏览器或密钥。本阶段用独立表 `bridge_jobs` 做本机夹具队列。意图只有不透明 `subjectRef` 和可选的 `charCount`。完成回执只有不透明产物 ID、计数和错误码。内核在这一阶段不调用模型，不读剧本，也不搬媒体。领取和完成只证明桥协议。形状不对的请求会被拒绝，响应不回显原文。

鉴权复用 `KERNEL_NODE_TOKEN`（`Authorization: Bearer`），没有新增环境变量。协议版本仍是 `protocolVersion: 1`。这张本机表不是多租户队列。Phase 3 起，权威队列在控制面 BFF，节点代理轮询那边；见 [薄控制面](ARCHITECTURE_CONTROL_BFF.md)。

租约 **120 秒**（落在 60 秒到 5 分钟之间）：够本机把夹具意图记成一笔回执，也够短，死掉的领取方不用人工解锁。持有未过期租约的一方用同一个 `claimToken` 再领取，只把 `expiresAt` 再延长 120 秒，不轮换凭证，也不会领走另一条任务。不带凭证的领取会跳过未过期租约，按 `created_at` 取下一条；过期租约回到这条队列。一次最多返回一条。没有可领任务时 `job` 为 `null`。

完成必须带上 `jobId` 和仍有效的 `claimToken`。状态是 `succeeded`、`failed` 或 `cancelled`。`failed` 和 `cancelled` 必须带 `errorCode`；`succeeded` 不能带。同一凭证、同一状态、同一回执的重复完成返回已保存的回执，租约过期也不影响这笔重放。改写已结束任务会被拒绝。

`POST /api/bridge/jobs/fixture` 也在节点令牌后面，只接受这一种类，用来在本机放入夹具意图。它不是客户入口，也不是云端控制面的生产入队，更不会启动生成、渲染或浏览器。未结束（`pending` 与 `claimed`）的任务最多 32 条；结束后不占名额。

#### 夹具入队 `POST /api/bridge/jobs/fixture`

```json
{ "kind": "text.analysis.intent", "intent": { "subjectRef": "ep_example", "charCount": 1200 } }
```

`subjectRef` 和 `charCount` 都可以省略。`subjectRef` 只能是短的不透明名字（字母、数字、`.`、`_`、`-`）。

```json
{
  "protocolVersion": 1,
  "ok": true,
  "job": { "id": "brj_example1", "kind": "text.analysis.intent", "status": "pending" }
}
```

#### 领取 `POST /api/bridge/jobs/claim`

请求可以是空对象。延长租约时带上当前凭证。凭证由节点生成，32 到 64 位，只含字母、数字、`_` 和 `-`。下面示例里的 `claimToken` 短于实际凭证，只标出字段：

```json
{ "claimToken": "opaque-lease-token" }
```

没有任务：

```json
{ "protocolVersion": 1, "ok": true, "job": null }
```

领到一条：

```json
{
  "protocolVersion": 1,
  "ok": true,
  "job": {
    "id": "brj_example1",
    "kind": "text.analysis.intent",
    "status": "claimed",
    "claimToken": "opaque-lease-token",
    "lease": {
      "claimedAt": "2026-10-24T00:00:00.000Z",
      "expiresAt": "2026-10-24T00:02:00.000Z",
      "ttlMs": 120000
    },
    "intent": { "subjectRef": "ep_example", "charCount": 1200 }
  }
}
```

#### 完成 `POST /api/bridge/jobs/complete`

```json
{
  "jobId": "brj_example1",
  "claimToken": "opaque-lease-token",
  "status": "succeeded",
  "result": { "artifactRefs": ["art_example"], "counts": { "units": 1 } }
}
```

失败或取消时 `result.errorCode` 必填，只能是大写字母、数字和下划线：

```json
{
  "jobId": "brj_example1",
  "claimToken": "opaque-lease-token",
  "status": "failed",
  "result": { "errorCode": "ANALYSIS_UNAVAILABLE", "counts": { "units": 0 } }
}
```

```json
{
  "protocolVersion": 1,
  "ok": true,
  "job": {
    "id": "brj_example1",
    "kind": "text.analysis.intent",
    "status": "succeeded",
    "result": { "artifactRefs": ["art_example"], "counts": { "chars": 4, "units": 1 } }
  }
}
```

完成响应不带回 `claimToken` 或 `intent`。凭证只以哈希落在 `bridge_jobs` 里。

形状不对时 HTTP 400，`error.code` 为 `INVALID_BODY`。凭证无效或租约过期时 HTTP 409，`error.code` 为 `CLAIM_INVALID`。改写已结束任务时 HTTP 409，`error.code` 为 `ALREADY_COMPLETE`。队列满时 HTTP 409，`error.code` 为 `QUEUE_FULL`。这些错误体都不回显请求里的路径或原文。缺令牌或令牌错误仍是与 Phase 1 相同的 401。

### Phase 3 — 薄控制面 BFF（Implemented）

云端持有 `text.analysis.intent` 队列，已配对的那一台节点来领取和完成。Phase 2 的本机夹具队列继续做执行器冒烟，不再充当多租户权威。

落地选择是混合方案：先做薄 BFF；只借用 commercial-next 本地桥的配对、协议版本、租约、尝试与回执分离、失败即关闭；不挂载 commercial-next，不把内核整站抬上云。合同、门禁、用量账本、漫剧和媒体字节都不在这一层。

用户入队走 `POST /api/v1/intents`。配对走 `POST /api/v1/nodes/pairings`，节点用一次性配对码换凭证。节点轮询 `POST /api/v1/bridge/intents/claim` 与 `complete`。用户用 `GET /api/v1/intents/:id` 看见完成后的状态。Phase 5 起用户身份是账户会话；试点令牌和 `KERNEL_CONTROL_AUTH` 都留空则这些用户路由关闭。生产 `8788` 保持留空。

形状、表和拒绝码见 [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)。

### Phase 4 — 节点轮询客户端（Implemented）

配对后的那一台节点出站轮询 Phase 3 的控制面，领取并完成 `text.analysis.intent`。客户端不读取本机 `bridge_jobs`，也不使用 `KERNEL_CONTROL_TOKEN` 或 `KERNEL_NODE_TOKEN` 做领取。领取凭证来自一次性配对码换到的节点凭证；服务器只存哈希，节点把凭证写在数据目录 `node-agent/credential.json`（POSIX 上目录 `0700`、文件 `0600`），日志不打印配对码、节点凭证或领取凭证。

默认处理不调用模型：回执是不透明的 `art_fixture` 和计数，形状与 Phase 2 夹具相同。调用方可以换上自己的处理函数。空领取按轮询间隔退避，上限默认 30 秒。租约剩余时间落在续租窗口（默认 30 秒）内时，用当前领取凭证和 `renewEpoch` 续租一次再完成。协议、origin、工作区或会话不一致则停止，不降级、不改打本机夹具队列。

环境变量、失败时的行为和在 `8790` 上的启动步骤见 [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)。

### Phase 5 — 账户会话（Implemented）

试点用的 `KERNEL_CONTROL_TOKEN` 是登录替身。这一阶段换成邮箱和密码：注册时新建租户和用户，签发可撤销的不透明会话，服务端只存 scrypt 密码哈希和会话令牌哈希。入队、配对和读状态从会话推导租户与用户，请求体不能自报。

`KERNEL_CONTROL_AUTH=1` 才打开注册、登录和会话 bearer。未设置时这些路由 401。引导令牌若仍设置，只作为已弃用的冒烟路径，映射到环境里的租户和用户，不写入用户表。节点领取仍只用配对凭证。不改 Phase 2 的 `bridge_jobs`，不做 SSO 或账单。制作工作台不在这一阶段改版；试点账户页见 [控制面登录页](ARCHITECTURE_CONTROL_UI.md)。

表、路由和拒绝码见 [账户会话](ARCHITECTURE_CONTROL_AUTH.md)。

## 7. 安全

客户入口是云端控制面的登录，不是节点端口。

任何要让节点离开本机被访问的路径，优先放在 VPN、Tailscale 或命名隧道后面，并在前面加 SSO。生产发布手册已经要求：需要 HTTPS、域名或多人访问时，在 Node 前加 Caddy/Nginx，并配置 VPN、单点登录或其他访问控制。

即梦 CDP、发行 CDP 和完整内核 API 不暴露到公网。CDP 只给本机接管进程。完整 API 继续默认绑定 `127.0.0.1`。

`/ref/*` 保持现状：只给供应商取参考图，不承载租户登录、任务控制或文件浏览。Quick Tunnel 是这条取图链路的临时地址，不是客户产品入口。命名隧道若用于固定取图域名，范围仍限于供应商需要下载的参考图。

节点令牌泄露的爆炸半径应限制在这一台节点的状态与（Phase 2 起）那一类任务意图。令牌不能读取 SQLite，不能打开 CDP，不能代替供应商密钥。

## 8. 与 commercial-next 的关系

`starforge-commercial-next` 是治理体系（多租户、合同、门禁、账本）。本仓库是发动机（调用模型、产出文件）。README 里的这条分工继续有效。

治理模型和本地桥的思路以后可以回搬或复用。并库仍然 **NO-GO**：

- 不把本仓库的生产库并进 commercial-next；
- 不把客户节点的 SQLite、媒体目录或浏览器 Profile 交给治理仓托管；
- Phase 3 的薄 BFF 不调用治理仓的写接口。

控制面外壳已经选定薄 BFF，见第 10 节和 [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)。上面的并库边界不变。

## 9. 非目标

Phase 0–2 明确不做这些事。Phase 3 和 Phase 4 仍然不做公网裸奔、不用 Quick Tunnel 当客户入口、不托管 GPU 农场、不与 commercial-next 合并生产库。Phase 3 自己的非目标（合同、门禁、账本、漫剧表、把内核抬上云）写在 [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)。Phase 4 也不调用模型，不改生产发布脚本，不撤掉 Phase 2 夹具路由。

- **公网裸奔的完整 API。** 不把 `/api/*` 不加鉴权、不加租户地暴露到互联网。
- **把 Quick Tunnel 当作客户产品入口。** `*.trycloudflare.com` 只服务供应商取图，地址会变，也没有租户登录。
- **托管 GPU 农场。** 不在 Phase 0–2 把 FFmpeg、Codex、即梦或发行浏览器收进云端算力。执行仍在客户自己的节点。
- **与 commercial-next 合并生产库。** 见第 8 节。生产写入仍不指向治理仓。

## 10. 控制面落地（已关闭）

产品形态已经关闭：多客户 SaaS，每家客户一台本地执行节点。控制面怎么落地也在 2026-10-24 关闭。

**先做薄 BFF。** 网站这一侧先用本仓库里的 `/api/v1` 控制面：配对、入队、领取、完成、状态。只借用 commercial-next 本地桥的安全概念，不把那套应用挂成控制面，也不把内核抬上云。合同、门禁和账本以后再接，不在 Phase 3 的表里。

节点侧的 MVP 已在 Phase 4 落地：节点代理轮询控制面 BFF（云端队列），而不是轮询 Phase 2 的本机夹具队列。本机 `KERNEL_NODE_TOKEN` 继续只保护节点状态和本机冒烟桥。控制面领取用的是配对凭证。

生产写入仍不指向治理仓。`8788` 不打开 `KERNEL_CONTROL_AUTH`，也不打开 `KERNEL_CONTROL_TOKEN`。产品登录是 Phase 5 的账户会话，见 [账户会话](ARCHITECTURE_CONTROL_AUTH.md)。试点页面是同一 Vite 应用的 `/control`，见 [控制面登录页](ARCHITECTURE_CONTROL_UI.md)。

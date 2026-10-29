# ADR：薄云端控制面 BFF（Phase 3）

| 项 | 状态 |
|---|---|
| 混合方案：先做薄 BFF，只借用 commercial-next 的桥与安全概念 | **Accepted**（2026-10-24） |
| 不把 `starforge-commercial-next` 挂成控制面，不导入其栈 | **Accepted** |
| 不把内核整站抬上云 | **Accepted** |
| 云端持有 `text.analysis.intent` 队列，已配对节点来领取 | **Implemented**（内核内的控制面模块） |
| Phase 2 本机 `bridge_jobs` 只做执行器冒烟，不是多租户权威 | **Accepted** |
| 试点用户令牌由账户会话替换 | **Implemented**（Phase 5，见 [账户会话](ARCHITECTURE_CONTROL_AUTH.md)） |

日期：2026-10-24。产品形态仍是 [云地拆分](ARCHITECTURE_CLOUD_LOCAL_SPLIT.md)：多客户 SaaS，每家客户一台本地执行节点。本文只关闭「控制面怎么落地」这一项。

## 1. 决策

控制面先做一层 **薄 BFF**，不把 commercial-next 挂上来，也不把星火内核的 SQLite、媒体、Codex、即梦或发行浏览器搬进云。

从 commercial-next 的本地桥只借用这些概念，不复制那 110 张表，不接 Vinext / Cloudflare Sites：

- 短时、一对一的 **配对**：绑定用户、租户和 origin；配对码、节点凭证、领取凭证都只存哈希；可撤销；能力只给 `intent:claim`
- **协议版本**请求头，不对就拒绝，不静默降级
- **领取租约**和由节点凭证派生的领取凭证；续租可重放但不换任务；过期后重新排队
- **逻辑意图、一次尝试、一份回执**分开存放；大媒体留在客户电脑
- origin、会话、工作区不一致就失败关闭；密钥不进控制面库

本阶段的 BFF 挂在现有 Hono 进程上，表在同一份 SQLite 里，模块名叫控制面。这是试点能跑起来的形状。以后可以把这个模块拆到独立进程，JSON 契约不变。它不是商业治理库，也不是生产 `8788` 的写入路径。

## 2. 队列在哪

```text
已登录用户（Phase 5 账户会话；试点令牌已弃用）
    │  POST /api/v1/intents
    ▼
云端控制面 BFF
    control_intents        逻辑意图
    control_intent_attempts 一次领取
    control_intent_outcomes 一份回执
    │  节点出站轮询
    │  POST /api/v1/bridge/intents/claim
    │  POST /api/v1/bridge/intents/complete
    ▼
这一租户已配对的那一台节点
    凭证存在节点上，不回写明文
    本阶段不调用模型，不读剧本，不搬媒体

Phase 2  POST /api/bridge/jobs/fixture|claim|complete
    仍用 KERNEL_NODE_TOKEN，只证明本机执行器能走通领取/完成
    不读取、不写入上面的控制面表
```

节点代理的 MVP 路径是 **轮询控制面**。不要把本机夹具队列当成多租户调度器。本机夹具继续给「这台机器上的桥协议」做冒烟。Phase 4 的客户端是 `src/node-agent/client.ts`，npm script 是 `node:agent`。PowerShell 写 `npm.cmd run node:agent`，见 [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)。

生产轨道 `8788` 不配置 `KERNEL_CONTROL_AUTH`，也不配置控制面令牌，因此 `/api/v1/*` 的用户路由保持关闭。不改 `C:\Starforge\current` 的目录布局。试点仍是 `8790` 上的这份构建。账户会话见 [控制面账户会话](ARCHITECTURE_CONTROL_AUTH.md)。

## 3. 三张记录

| 表 | 是什么 | 不存什么 |
|---|---|---|
| `control_pairings` | 一次配对。open → completed / revoked / expired。完成时写下 `node_id` | 配对码明文、节点凭证明文 |
| `control_intents` | 逻辑意图。`pending` / `claimed` / `succeeded` / `failed` / `cancelled` | 剧本、路径、供应商密钥、漫剧外键 |
| `control_intent_attempts` | 某次领取。租约 120 秒，`renew_epoch` 从 0 起 | 领取凭证明文 |
| `control_intent_outcomes` | 这一条意图的唯一回执，指向产生它的那次尝试 | 媒体字节 |

一个租户同时只有一台 `completed` 且未撤销的节点。第二台要等前一台撤销。未结束的意图（`pending` 与 `claimed`）每个租户最多 32 条。

意图种类只有 `text.analysis.intent`。正文只有不透明 `subjectRef` 和可选 `charCount`。回执只有不透明产物 ID、计数和错误码。形状与 Phase 2 夹具相同，所以执行器不用学两套 JSON；权威队列不是 `bridge_jobs`。

## 4. 谁拿哪把钥匙

| 钥匙 | 环境变量或来源 | 打开 |
|---|---|---|
| 账户会话 | `KERNEL_CONTROL_AUTH=1` 之后，注册或登录签发。只存哈希 | 入队、创建/撤销配对、读状态、`/me` |
| 试点引导（已弃用） | `KERNEL_CONTROL_TOKEN`，外加不透明的 `KERNEL_CONTROL_TENANT_ID`、`KERNEL_CONTROL_USER_ID` | 同上，但不创建用户。不是产品登录 |
| 节点凭证 | 配对完成时发一次，只存哈希 | 领取、完成、续租 |
| 本机节点令牌 | `KERNEL_NODE_TOKEN` | 仅 `/api/node/*` 与 `/api/bridge/*` |

这几把钥匙不通用。请求体里不能自报租户或用户。会话令牌和节点凭证只以哈希落库。试点引导令牌不落库。

Phase 3 的用户令牌是登录替身。Phase 5 用邮箱和密码账户替换它。引导令牌可以留着做冒烟，映射到环境里的租户和用户；生产不要设置。细节见 [账户会话](ARCHITECTURE_CONTROL_AUTH.md)。

## 5. 协议

成功响应带 `protocolVersion: 1`。所有 `/api/v1/*` 响应都带 `X-Starforge-Protocol: 1` 和 `Cache-Control: no-store`。错误体不回显路径、配对码或凭证。

节点桥和配对完成在通过鉴权之后必须带 `X-Starforge-Protocol: 1`。缺省、`0`、`2` 或其他值都是 HTTP 426，`error.code` 为 `PROTOCOL_UPGRADE`，不降级处理。

节点领取和完成还要带三枚必须一致的头，否则 HTTP 403，且不领取、不写回执：

| 头 | 必须等于 |
|---|---|
| `X-Starforge-Origin` | 配对时绑定的 origin（只接受 http/https 的 origin，不接受路径） |
| `X-Starforge-Workspace` | 配对上的租户 ID |
| `X-Starforge-Session` | 配对完成时发给这台节点的 `node.id` |

未带令牌、令牌错误、节点已撤销，一律 HTTP 401，与 Phase 1 相同的 `UNAUTHORIZED`。查询串里的令牌不算数。

### 入队 `POST /api/v1/intents`

`Authorization: Bearer <会话令牌>`，并带协议头。已弃用的试点路径仍接受 `Bearer <KERNEL_CONTROL_TOKEN>`。

```json
{ "kind": "text.analysis.intent", "intent": { "subjectRef": "ep_example", "charCount": 1200 } }
```

```json
{
  "protocolVersion": 1,
  "ok": true,
  "intent": { "id": "cin_example1", "kind": "text.analysis.intent", "status": "pending" }
}
```

### 配对 `POST /api/v1/nodes/pairings`

```json
{ "origin": "http://127.0.0.1:8790", "capabilities": ["intent:claim"] }
```

`capabilities` 可省略，省略时也是 `intent:claim`。别的能力直接拒绝。配对码有效期 **5 分钟**。

```json
{
  "protocolVersion": 1,
  "ok": true,
  "pairing": {
    "id": "cnp_example1",
    "code": "cpc_example",
    "origin": "http://127.0.0.1:8790",
    "expiresAt": "2026-10-24T00:05:00.000Z",
    "ttlMs": 300000,
    "capabilities": ["intent:claim"]
  }
}
```

### 完成配对 `POST /api/v1/nodes/pairing-completions`

节点只拿出配对码和 origin，此时还没有租户 ID 和会话 ID。

```json
{ "code": "cpc_example" }
```

头：`X-Starforge-Protocol: 1`，`X-Starforge-Origin: http://127.0.0.1:8790`。

```json
{
  "protocolVersion": 1,
  "ok": true,
  "node": {
    "id": "cnd_example1",
    "pairingId": "cnp_example1",
    "tenantId": "tenant_pilot",
    "origin": "http://127.0.0.1:8790",
    "credential": "cnk_example",
    "capabilities": ["intent:claim"]
  }
}
```

`credential` 只出现这一次。之后节点用它做 `Authorization: Bearer`。上面示例里的 `code` 和 `credential` 比真实值短，只标出字段；真实配对码是 `cpc_` 加 24 位，节点凭证是 `cnk_` 加 43 位，领取凭证是 43 位。origin 不一致时不签发、不消耗配对码。协议头缺失时也不消耗。码过期、已用或已撤销则拒绝，并作废该码。该租户已有活动节点时不消耗新码，撤销旧节点后可以再完成。

撤销：`POST /api/v1/nodes/pairings/:id/revoke`。重复撤销仍返回 `revoked`。撤销后节点凭证立即 401。

### 领取 `POST /api/v1/bridge/intents/claim`

空对象领取本租户最老的一条。没有可领的意图时 `intent` 为 `null`。领取凭证由 **节点凭证和尝试 ID** 派生（HMAC-SHA256），库里只留哈希。租约 **120 秒**。

```json
{
  "protocolVersion": 1,
  "ok": true,
  "intent": {
    "id": "cin_example1",
    "attemptId": "cat_example1",
    "kind": "text.analysis.intent",
    "status": "claimed",
    "claimToken": "opaque-derived-token",
    "lease": {
      "claimedAt": "2026-10-24T00:00:00.000Z",
      "expiresAt": "2026-10-24T00:02:00.000Z",
      "ttlMs": 120000,
      "renewEpoch": 0
    },
    "intent": { "subjectRef": "ep_example", "charCount": 1200 }
  }
}
```

续租带上当前凭证。`renewEpoch` 可省略：省略时只延长这一条的 `expiresAt`，不轮换凭证，也不领走另一条。带上的 `renewEpoch` 必须等于当前序号，成功后序号加一。用旧序号重放得到 HTTP 409 `RENEW_REPLAY`，租约不变。过期之后旧凭证不能完成；下一次空领取把该意图重新排队，并写成 **新的尝试** 和新凭证。别的租户的意图不可见。

### 完成 `POST /api/v1/bridge/intents/complete`

```json
{
  "intentId": "cin_example1",
  "attemptId": "cat_example1",
  "claimToken": "opaque-derived-token",
  "status": "succeeded",
  "result": { "artifactRefs": ["art_example"], "counts": { "units": 1 } }
}
```

`failed` 与 `cancelled` 必须带 `errorCode`；`succeeded` 不能带。同一凭证、同一状态、同一回执再提交一次，即使租约已过，也返回已保存的回执。改写已结束的回执会被拒绝。完成响应不带回 `claimToken`。

### 状态 `GET /api/v1/intents/:id`

用户令牌读取。租约已过且尚无回执时，逻辑状态显示为 `pending`，最近一次尝试显示为 `expired`。完成后能看到回执。响应不含配对码、节点凭证或领取凭证。

```json
{
  "protocolVersion": 1,
  "ok": true,
  "intent": {
    "id": "cin_example1",
    "kind": "text.analysis.intent",
    "status": "succeeded",
    "intent": { "subjectRef": "ep_example", "charCount": 1200 },
    "attempt": {
      "id": "cat_example1",
      "nodeId": "cnd_example1",
      "status": "completed",
      "lease": { "claimedAt": "2026-10-24T00:00:00.000Z", "expiresAt": "2026-10-24T00:02:00.000Z", "ttlMs": 120000, "renewEpoch": 0 }
    },
    "outcome": {
      "id": "cot_example1",
      "attemptId": "cat_example1",
      "status": "succeeded",
      "result": { "artifactRefs": ["art_example"], "counts": { "units": 1 } }
    }
  }
}
```

形状不对是 HTTP 400 `INVALID_BODY`。凭证或租约不行是 HTTP 409 `CLAIM_INVALID`。改写回执是 HTTP 409 `ALREADY_COMPLETE`。队列满是 HTTP 409 `QUEUE_FULL`。配对码无效是 HTTP 409 `PAIRING_INVALID`。已有节点是 HTTP 409 `NODE_ALREADY_PAIRED`。意图或配对不存在是 HTTP 404 `NOT_FOUND`。

## 6. 失败即关闭

- 协议不是 1：拒绝，不入队，不领取
- origin、工作区、会话任一不一致：拒绝，不领取，不写回执
- 能力不是恰好 `intent:claim`：拒绝
- 客户端在正文里指定租户或用户：拒绝
- 过期租约不能用旧凭证完成；意图回到可领取，新尝试单独成行
- 旧的 `renewEpoch` 不能把租约再延长一次
- 撤销后的凭证不能再领取

## 7. 非目标

这一阶段不做：

- 漫剧、剧集、分镜、`production_contracts`、生成门禁、优选、连续性
- `budget_reservations`、用量账本、账单表
- Vinext、Cloudflare Sites、commercial-next 的整套 schema
- 界面改版、Grok 供应商路径
- 改 `C:\Starforge\current` 的生产发布布局
- 把 Phase 2 本机夹具队列提升为多租户权威
- 在控制面里调用模型或保存媒体字节

与 commercial-next 合并生产库仍然 **NO-GO**。薄 BFF 是控制面外壳的 GO，不是把治理仓接进生产写入的 GO。

## 8. 相关文档

- [云地拆分](ARCHITECTURE_CLOUD_LOCAL_SPLIT.md)（Phase 0–2，以及本决策如何收口第 10 节）
- [账户会话](ARCHITECTURE_CONTROL_AUTH.md)（Phase 5：替换试点用户令牌）
- [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)（Phase 4：配对、领取、续租、完成）
- [生产发布手册](PRODUCTION_DEPLOYMENT.md)
- [服务保活](SERVICE_LIVENESS.md)

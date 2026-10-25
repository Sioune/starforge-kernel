# ADR：控制面账户会话（Phase 5）

| 项 | 状态 |
|---|---|
| 用邮箱 + 密码账户替换试点 `KERNEL_CONTROL_TOKEN` 登录替身 | **Implemented**（2026-10-25） |
| 会话是不透明 bearer，服务端只存哈希，可撤销 | **Implemented** |
| 请求体不能自报租户或用户；身份来自会话 | **Implemented** |
| `KERNEL_CONTROL_TOKEN` 保留为已弃用的试点引导，不是产品登录 | **Accepted** |
| 不做外部 SSO / OIDC，不做账单，不改界面 | **Accepted** |

日期：2026-10-25。产品形态仍是 [云地拆分](ARCHITECTURE_CLOUD_LOCAL_SPLIT.md)。本文只替换 [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md) 上那把试点用户令牌。节点配对、领取和完成的凭证不变。

## 1. 决策

已登录用户走 **账户会话**，不再依赖进程环境里的一把共享令牌。

一个人用邮箱和密码注册。服务器为这个人新建一个租户和一条用户，并签发会话。之后 `POST /api/v1/intents`、`POST /api/v1/nodes/pairings`、撤销配对和 `GET /api/v1/intents/:id` 都认这枚会话。租户 ID 和用户 ID 从会话推导，请求体里写了就被拒绝。

这不是外部 SSO。没有组织邀请、没有密码重置邮件、没有账单。一个注册对应一个新租户。同一租户再加成员以后再做。

节点侧不变。配对完成、领取、续租、完成仍只用配对码和节点凭证。会话打不开 `/api/v1/bridge/*`，也打不开 Phase 2 的 `/api/bridge/*`。

## 2. 两把仍然分开的钥匙

| 钥匙 | 何时有效 | 打开 |
|---|---|---|
| 账户会话 | `KERNEL_CONTROL_AUTH=1`，且 bearer 或 cookie 是未撤销、未过期的会话 | 注册、登录、刷新、退出、`GET /me`、入队、配对、读状态 |
| 试点引导（已弃用） | `KERNEL_CONTROL_TOKEN` 非空，且 `KERNEL_CONTROL_TENANT_ID` / `KERNEL_CONTROL_USER_ID` 是不透明标签 | 入队、配对、读状态、`GET /me`。不创建用户行，不能退出登录 |
| 节点凭证 | 配对完成时发一次 | 领取、完成、续租。不认会话，不认试点令牌 |

两把用户钥匙可以同时配置。带上哪一把，就用哪一把的身份。会话看不到引导身份的意图，反过来也一样。

都没有时，用户路由保持关闭：HTTP 401 `UNAUTHORIZED`。生产 `8788` 不要设置 `KERNEL_CONTROL_AUTH`，也不要设置 `KERNEL_CONTROL_TOKEN`。

`KERNEL_CONTROL_TOKEN` 不能是 `cst_` 开头的会话形状。那种 bearer 只当会话处理。

## 3. 表

启动时执行 `schema.sql`，`CREATE TABLE IF NOT EXISTS` 就是迁移。三张表不引用配对或意图，这样没有用户行的试点引导身份仍然能入队。

| 表 | 存什么 | 不存什么 |
|---|---|---|
| `control_tenants` | 注册时生成的租户 ID | 合同、账本、漫剧 |
| `control_users` | 规范化邮箱、scrypt 哈希、盐、参数串 | 密码明文 |
| `control_sessions` | 会话 ID、用户、租户、令牌哈希、过期时间、撤销时间 | 令牌明文 |

邮箱按 trim + 小写后唯一。密码用 scrypt（N=16384，r=8，p=1，32 字节），盐是 16 字节随机数。参数串写成 `scrypt$N=16384,r=8,p=1,keylen=32`，以后换参数可以拒绝不认识的旧行，而不是静默降级。

会话令牌是 `cst_` 加 43 位。库里只留 SHA-256。TTL **12 小时**。`POST /api/v1/auth/refresh` 撤销当前会话并换一枚新的，TTL 从当时重新算。退出登录写 `revoked_at`。过期或已撤销再使用，都是 401。

日志和错误体不打印密码、会话令牌、密码哈希或盐。

## 4. 路由

成功响应带 `protocolVersion: 1`。`/api/v1/*` 仍带 `X-Starforge-Protocol: 1` 和 `Cache-Control: no-store`。账户路由在 `KERNEL_CONTROL_AUTH=1` 之后才认协议；未打开时直接 401，不创建用户。协议不是 1 则 HTTP 426 `PROTOCOL_UPGRADE`。

`Authorization: Bearer` 优先。没有这个头时，才读 cookie `starforge_session`。头在但令牌不对，不回退到 cookie。

注册和登录成功时同时返回 bearer，并设置：

```text
starforge_session=<cst_…>; HttpOnly; Path=/api/v1; SameSite=Lax; Max-Age=43200
```

本地试点是 HTTP，所以不加 `Secure`。退出登录把同一条 cookie 的 `Max-Age` 置 0。

### 注册 `POST /api/v1/auth/register`

只接受 `email` 和 `password`。多出来的字段（含 `tenantId`、`userId`）是 HTTP 400 `INVALID_BODY`。密码长度 8 到 128，不能含 NUL。邮箱不符合形状同样是 400，响应不回显原文。

```json
{ "email": "ada@example.com", "password": "correct-horse-1" }
```

```json
{
  "protocolVersion": 1,
  "ok": true,
  "account": { "userId": "cus_example1", "tenantId": "ctn_example1", "email": "ada@example.com" },
  "session": { "token": "cst_example", "expiresAt": "2026-10-25T12:00:00.000Z", "ttlMs": 43200000 }
}
```

上面的 `token` 比真实值短，只标字段。重复邮箱是 HTTP 409 `EMAIL_TAKEN`，不新建租户。

### 登录 `POST /api/v1/auth/login`

正文与注册相同。成功时再发一枚会话，旧会话还在，直到它自己过期、刷新或退出。密码不对和邮箱不存在都是 HTTP 401 `UNAUTHORIZED`，响应相同。

### 退出 `POST /api/v1/auth/logout`

要带当前会话。正文可省略，或是空对象。成功：

```json
{ "protocolVersion": 1, "ok": true, "session": { "id": "css_example1", "status": "revoked" } }
```

试点引导令牌没有会话可撤销，返回 401。已经撤销或过期的会话再退出，也是 401。

### 刷新 `POST /api/v1/auth/refresh`

正文可省略。成功形状与登录相同。旧令牌立即失效。

### 当前身份 `GET /api/v1/me`

会话：

```json
{
  "protocolVersion": 1,
  "ok": true,
  "account": { "userId": "cus_example1", "tenantId": "ctn_example1", "email": "ada@example.com", "auth": "session" }
}
```

试点引导令牌也能读，`email` 为 `null`，`auth` 为 `"bootstrap"`。响应不含密码和会话令牌。

### 原有用户路由

`POST /api/v1/intents`、`GET /api/v1/intents/:id`、`POST /api/v1/nodes/pairings`、`POST /api/v1/nodes/pairings/:id/revoke` 接受会话 bearer 或 cookie。身份取自会话。正文形状与 Phase 3 相同，仍然不能自报租户或用户。

缺会话、会话被撤销、会话过期、引导令牌不对，都是与 Phase 3 相同的 401 `UNAUTHORIZED`。

## 5. 失败即关闭

- `KERNEL_CONTROL_AUTH` 不是 `1`，且引导令牌未配置或无效：用户路由 401，不注册，不入队
- 协议不是 1：已通过身份校验之后 426，不入队，不签发新会话
- 正文自报 `tenantId` 或 `userId`：400，不改身份
- 一个租户的意图对另一个租户的节点不可见
- 会话不能领取；节点凭证不能注册或读 `/me` 以外的用户身份

节点领取仍要求配对凭证，以及 origin、工作区、会话三枚头与配对一致。这里的「会话」头是节点 ID，不是账户会话令牌。

## 6. 非目标

- 外部 SSO、OIDC、魔法链接、密码重置邮件
- 一个租户多名用户、角色、邀请
- 账单、合同、门禁、用量账本
- 制作工作台改版、commercial-next、Grok、媒体。试点账户页是单独入口，见 [控制面登录页](ARCHITECTURE_CONTROL_UI.md)
- 改 Phase 2 的 `bridge_jobs`，或让账户会话领取意图

## 7. 相关文档

- [控制面登录页](ARCHITECTURE_CONTROL_UI.md)（同一 Vite 应用里的 `/control`）
- [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)（Phase 3：队列、配对、领取）
- [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)（Phase 4：节点不读这把用户钥匙）
- [云地拆分](ARCHITECTURE_CLOUD_LOCAL_SPLIT.md)

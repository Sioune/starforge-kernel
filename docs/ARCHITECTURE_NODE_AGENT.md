# ADR：节点轮询客户端（Phase 4）

| 项 | 状态 |
|---|---|
| 节点出站轮询 Phase 3 控制面，不轮询本机 `bridge_jobs` | **Implemented**（2026-10-24） |
| 节点凭证只落在数据目录，日志不打印明文 | **Implemented** |
| `text.analysis.intent` 的 MVP 不调用模型 | **Accepted** |

日期：2026-10-24。本文把 [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md) 的节点侧补上。产品形态仍是 [云地拆分](ARCHITECTURE_CLOUD_LOCAL_SPLIT.md)：云端持有队列，一台已配对的本地节点来领取。这里不新增协议，也不改 `C:\Starforge\current` 的目录布局。

## 1. 决策

Phase 3 已经把 `text.analysis.intent` 放在云端表里。本阶段加的是节点上跑的客户端：`src/node-agent/client.ts`，npm script 是 `node:agent`（`node src/node-agent/cli.ts`）。PowerShell 里写 `npm.cmd run node:agent`，避免执行策略拦截 `npm.ps1`。

它做五件事：

1. 用一次性配对码完成配对，或读取已经落盘的节点凭证。
2. `POST /api/v1/bridge/intents/claim`，带协议 v1，以及 origin、工作区、会话三枚头。
3. 领到 `text.analysis.intent` 后跑一个可替换的处理函数。默认实现不调用模型，回执形状与 Phase 2 夹具相同。
4. `POST /api/v1/bridge/intents/complete`，带上领取凭证。
5. 租约进入续租窗口时，用当前领取凭证和 `renewEpoch` 续租，再完成。

空领取（`intent: null`）按间隔退避。协议、origin、工作区或会话对不上就停止。不降级，也不改去领本机 `/api/bridge/jobs`。

## 2. 钥匙

| 钥匙 | 本客户端 |
|---|---|
| `KERNEL_CONTROL_TOKEN` | 不读。Phase 5 起产品登录是账户会话；这把令牌只是已弃用的试点引导 |
| `KERNEL_NODE_TOKEN` | 不读。那只保护 `/api/node/*` 和 `/api/bridge/*` |
| 节点凭证 | 配对完成时出现一次。之后 `Authorization: Bearer` 只用它 |

三把钥匙不通用，和 Phase 3 的约定相同。

## 3. 凭证文件

服务器只存哈希。节点把这一次看到的明文写到数据目录，不写回控制面库，也不写进 `kernel.sqlite`。

默认路径：`$KERNEL_DATA_DIR/node-agent/credential.json`。可用 `KERNEL_NODE_CREDENTIAL_PATH` 指到另一个 `.json` 文件。不能指向 `kernel.sqlite`。未设置数据目录、又没有显式路径时，客户端拒绝启动，避免把凭证写进仓库里的 `data/`。

文件内容是协议版本、`nodeId`、`pairingId`、租户、origin、凭证和能力 `intent:claim`。不含配对码，不含领取凭证。领取凭证只留在内存里，进程退出后靠租约过期重新排队。

POSIX 上目录模式 `0700`、文件模式 `0600`。组或其他人可读则拒绝使用，并且还没有发出领取请求。Windows 上 Node 只能去掉「其他人可写」这一位，文件仍放在既有数据目录里，不调用 `icacls`，也不改生产目录布局。

已有凭证文件时，环境里的配对码被忽略，避免把用过的码再送一遍。文件 origin 必须和 `KERNEL_CONTROL_ORIGIN` 一致，否则失败关闭，不覆盖文件。

## 4. 轮询

成功响应必须带 `X-Starforge-Protocol: 1`、`Cache-Control: no-store`，以及 `protocolVersion: 1`。错误体不带 `protocolVersion`，但响应头仍然必须是 1。对不上就停止。

| 情况 | 行为 |
|---|---|
| `intent: null` | 不调用处理函数。间隔从 `KERNEL_CONTROL_POLL_MS` 起，每次空转翻倍，直到 `KERNEL_CONTROL_BACKOFF_MAX_MS` |
| 领到一条 | 处理，必要时续租，然后完成。成功后间隔回到轮询基线 |
| 剩余租约 ≤ 续租窗口（默认 30 秒）且租约未过 | `claim` 带上 `claimToken` 和当前 `renewEpoch`。成功后期号加一，凭证不轮换 |
| `RENEW_REPLAY` | 租约没被这次请求改掉。凭证仍在、租约未过则照原凭证完成 |
| `CLAIM_INVALID` | 丢掉这一次内存中的领取，退避后继续轮询。不写回执 |
| `401`、`426`、origin / 工作区 / 会话 / 能力不一致、协议对不上、未知任务种类 | 停止。不完成，不改打本机夹具 |
| 处理函数抛错或回执形状不对 | 完成一条 `failed`，`errorCode` 为 `HANDLER_FAILED`。异常文本不进回执，也不进日志 |

默认回执：

```json
{ "artifactRefs": ["art_fixture"], "counts": { "units": 1, "chars": 4 } }
```

`chars` 只有意图里带了 `charCount` 才出现。`art_fixture` 是不透明名字，不是磁盘上的文件。替换处理函数时，回执仍然只能是 Phase 2 那组字段。

## 5. 环境变量

| 变量 | 作用 |
|---|---|
| `KERNEL_CONTROL_BASE_URL` | 控制面 origin，例如 `http://127.0.0.1:8790`。不能带路径、查询或用户名 |
| `KERNEL_CONTROL_ORIGIN` | 配对绑死的 origin，必须和上面的试点入口一致 |
| `KERNEL_CONTROL_PAIRING_CODE` | 一次性配对码。凭证文件已存在时忽略 |
| `KERNEL_DATA_DIR` | 凭证默认写到这里的 `node-agent/credential.json` |
| `KERNEL_NODE_CREDENTIAL_PATH` | 可选，显式凭证文件路径 |
| `KERNEL_CONTROL_POLL_MS` | 轮询基线，默认 `2000`，允许 `200`–`300000` |
| `KERNEL_CONTROL_BACKOFF_MAX_MS` | 空转上限，默认 `30000`，不得小于轮询基线 |
| `KERNEL_CONTROL_RENEW_LEAD_MS` | 剩余租约低于该值就续租，默认 `30000`，最大 `120000` |
| `KERNEL_CONTROL_TIMEOUT_MS` | 单次 HTTP 超时，默认 `10000` |
| `KERNEL_CONTROL_ONCE` | `1` 时只轮询一轮，用于试跑 |

`KERNEL_CONTROL_TOKEN` 和 `KERNEL_NODE_TOKEN` 可以留在同一个进程环境里，这个客户端不读取它们。用户入队和开配对用 [账户会话](ARCHITECTURE_CONTROL_AUTH.md)，不用节点进程里的环境变量。

## 6. 对着本地 8790 跑

生产 `8788` 不要设置 `KERNEL_CONTROL_AUTH` 或 `KERNEL_CONTROL_TOKEN`。下面是试点进程，数据目录用现有的 `KERNEL_DATA_DIR`，不要把代码树搬到 `C:\Starforge\current` 之外的新布局里。

终端 A，控制面。打开账户登录，不设置试点引导令牌：

```powershell
$env:HOST = '127.0.0.1'
$env:PORT = '8790'
$env:KERNEL_DATA_DIR = 'C:\Starforge\pilot\shared\data'
$env:KERNEL_CONTROL_AUTH = '1'
npm start
```

也可以不手写下面的 curl：构建前端后打开 `http://127.0.0.1:8790/control`（试点进程另加 `KERNEL_SERVE_WEB=1`），注册、查看身份，再生成配对码。见 [控制面登录页](ARCHITECTURE_CONTROL_UI.md)。

注册并拿到会话（响应里的 `session.token` 只出现这一次，服务端只存哈希）：

```powershell
curl.exe -s http://127.0.0.1:8790/api/v1/auth/register `
  -H "X-Starforge-Protocol: 1" `
  -H "Content-Type: application/json" `
  -d "{\"email\":\"ada@example.com\",\"password\":\"correct-horse-1\"}"
```

用会话开一个 5 分钟配对码（`capabilities` 可省略）：

```powershell
curl.exe -s http://127.0.0.1:8790/api/v1/nodes/pairings `
  -H "Authorization: Bearer <cst_…>" `
  -H "X-Starforge-Protocol: 1" `
  -H "Content-Type: application/json" `
  -d "{\"origin\":\"http://127.0.0.1:8790\",\"capabilities\":[\"intent:claim\"]}"
```

放入一条意图：

```powershell
curl.exe -s http://127.0.0.1:8790/api/v1/intents `
  -H "Authorization: Bearer <cst_…>" `
  -H "X-Starforge-Protocol: 1" `
  -H "Content-Type: application/json" `
  -d "{\"kind\":\"text.analysis.intent\",\"intent\":{\"subjectRef\":\"ep_example\",\"charCount\":1200}}"
```

已弃用的试点引导仍然可用，但不是产品登录：设置 `KERNEL_CONTROL_TOKEN`、`KERNEL_CONTROL_TENANT_ID`、`KERNEL_CONTROL_USER_ID`，用那把令牌代替上面的会话。它不写入 `control_users`。不要把 `cst_` 会话令牌填进 `KERNEL_CONTROL_TOKEN`。

终端 B，节点。第一次带配对码；凭证写入后可以去掉这行再启动：

```powershell
$env:KERNEL_CONTROL_BASE_URL = 'http://127.0.0.1:8790'
$env:KERNEL_CONTROL_ORIGIN = 'http://127.0.0.1:8790'
$env:KERNEL_DATA_DIR = 'C:\Starforge\pilot\shared\data'
$env:KERNEL_CONTROL_PAIRING_CODE = '<cpc_...>'
npm.cmd run node:agent
```

`npm.cmd` 走 cmd 垫片，不加载 `npm.ps1`，默认 Restricted 执行策略不用改。bash 把 `$env:NAME = 'value'` 写成 `export NAME='value'`，并把 `npm.cmd` 换成 `npm`。控制面页面复制出来的片段与此相同，当次配对码会填进 `KERNEL_CONTROL_PAIRING_CODE`，数据目录用上面的试点路径。

节点不打开 `kernel.sqlite`。用户用 `GET /api/v1/intents/<id>` 能看到 `succeeded` 和 `art_fixture`。日志里只有 `nodeId`、意图 ID 和状态，没有配对码、节点凭证或领取凭证。

只跑一轮：`$env:KERNEL_CONTROL_ONCE = '1'`。

开发端测试（隔离媒体账本，不碰生产库）：

```powershell
node --import ./scripts/test-runtime-isolation.mjs --test src/node-agent/client.test.ts src/control-plane.test.ts src/bridge-jobs.test.ts src/node-status.test.ts
npm run typecheck
```

## 7. 非目标

- 不调用 Grok、Codex 或其他模型，不读剧本，不搬媒体
- 不挂 commercial-next，不做合同、门禁、账本或漫剧表
- 不改界面，不改生产发布脚本，不撤 Phase 2 的 `/api/bridge/jobs/*`
- 不把生产 `8788` 的 `KERNEL_CONTROL_AUTH` 或控制面令牌打开

## 8. 相关文档

- [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)
- [账户会话](ARCHITECTURE_CONTROL_AUTH.md)
- [云地拆分](ARCHITECTURE_CLOUD_LOCAL_SPLIT.md)

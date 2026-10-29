# Grok CLI 个人订阅通路

这条通路让**操作者自己的机器**用 SuperGrok / X Premium+ 订阅调用文本和生图，不购买 xAI API 额度。文本和图像是同一内核里的两条供应商组合，不是单独的 Grok 版本。它是实验性的本机能力，**不是**给多租户 SaaS 客户用的。

SaaS 客户和任何需要稳定计费合同的环境，请继续使用官方密钥通路：[Grok 文本通路](GROK_TEXT_PATHWAY.md)（适配器 `grok-chat`，组合 `text-grok`，环境变量 `XAI_API_KEY`）。官方通路目前仍只有聊天，没有官方生图种子。CLI 文本、CLI 生图和官方聊天互不替换。

## 和官方 API 的区别

| 项 | 官方 `grok-chat` | 个人文本 `grok-cli` | 个人生图 `grok-cli-image` |
|---|---|---|---|
| 种子组合 | `text-grok` | `text-grok-cli` | `image-grok-cli` |
| 默认 | 停用，优先级 40 | 停用，优先级 50 | 停用，优先级 50 |
| 地址 | `https://api.x.ai/v1` | `https://cli-chat-proxy.grok.com/v1` | 同一个 CLI 代理 |
| 请求 | `POST /chat/completions` | `POST /responses` | 无参考图 `POST /images/generations`；有参考图 `POST /images/edits` |
| 凭据 | `XAI_API_KEY` | 本机 `oauth.json`，没有 `secretRef` | **同一份** `oauth.json` |
| 计费 | xAI API 额度 | 操作者自己的订阅；本地估算为 0 | 同上，不代表 xAI 账单 |

只填写 `XAI_API_KEY` 不会启用 CLI 通路，也不会改变现有自动选型。`text-grok-cli` 和 `image-grok-cli` 默认停用；点名会得到 `PROFILE_DISABLED`。文本侧 DeepSeek（10）和 Codex（30）优先于 CLI。图像侧 image2（10）、Gemini（20）和 Codex 内置生图（30）优先于 CLI。启用 CLI 生图后，自动选型仍是 `image-codex-local`（或已配置密钥的 image2），直到试点把功能里的图像组合改成 `image-grok-cli`。

Codex 纯血模式只允许 `codex-image-agent`。Grok CLI 生图和现有 Grok 文本一样，要在 **DeepSeek 模式**里点名。这不会改 Codex 适配器，也不会改 `image-codex-local` 的默认。

## 登录

在运行内核的那台机器上执行：

```bash
npm run grok:login
```

命令会向 `https://auth.x.ai/oauth2/device/code` 申请设备码，并在终端打印：

- 验证地址（优先使用 `verification_uri_complete`）
- 用户码

在浏览器里打开该地址，登录自己的 Grok / X 账号并确认用户码。命令会轮询 `https://auth.x.ai/oauth2/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`）。成功后把访问令牌和刷新令牌写入：

```text
$KERNEL_DATA_DIR/grok-cli/oauth.json
```

未设置 `KERNEL_DATA_DIR` 时，路径是仓库下的 `data/grok-cli/oauth.json`（`data/` 已 gitignore）。文件权限为仅当前用户可读（`0600`）。终端、接口响应和供应商组合配置都**不会**打印令牌。访问令牌过期前会用刷新令牌自动更新。

其他命令：

```bash
npm run grok:login status    # 是否已登录，不打印令牌
npm run grok:login poll      # 只轮询一次已经开始的登录
npm run grok:login logout    # 删除令牌和未完成的设备码
```

### 本机 HTTP 代理

Node 自带的 `fetch` 不读取 Windows 系统代理（WinHTTP / IE）。Clash Verge 把系统代理指到 `127.0.0.1:7890` 时，设备码登录和之后对 `cli-chat-proxy.grok.com` 的请求会失败。终端以前只显示 `TypeError: fetch failed`，连接超时或 `ECONNREFUSED` 在 `error.cause` 里。

在运行登录命令和内核的同一环境里设置 HTTP 代理，例如 Clash 的本地端口：

```powershell
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:HTTP_PROXY = "http://127.0.0.1:7890"
npm run grok:login
```

```bash
HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890 npm run grok:login
```

`HTTPS_PROXY` 优先于 `HTTP_PROXY`，小写的 `https_proxy` / `http_proxy` 同样有效。设置了其中任一变量后，这条通路的 OAuth 和 CLI 代理请求使用 undici 的 `ProxyAgent`，不要求先打开 `NODE_USE_ENV_PROXY`。`npm run grok:login` 另外带上 Node 的 `--use-env-proxy`，作为同一组环境变量的补充。直接执行 `node src/cli/grok-cli-login.ts` 时，只要上述变量已设置，`ProxyAgent` 仍会生效。代理变量和这个开关同时存在时，Node 可能多打一行 EnvHttpProxyAgent 的实验性提示；请求本身仍由 ProxyAgent 发出。

登录失败时，终端会打印完整错误原因链，而不只是 `fetch failed`。瞬时网络错误会自动再试，最多 3 次。

这只影响操作者自己的机器。不要把个人代理、`text-grok-cli` 或 `image-grok-cli` 当成多租户 SaaS 的默认出站方式；客户流量继续走 `text-grok` 与 `XAI_API_KEY`。

内核 API 也提供同等能力，且只接受本机回环访问；带 `Forwarded` 或非回环 `X-Forwarded-For` 的请求会被拒绝：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/profiles/grok-cli-login` | 登录状态 |
| POST | `/api/profiles/grok-cli-login/start` | 开始设备码登录，返回验证地址和用户码 |
| POST | `/api/profiles/grok-cli-login/poll` | 轮询一次；成功后令牌只落盘 |
| DELETE | `/api/profiles/grok-cli-login` | 退出登录 |

这些接口不返回 `device_code`、访问令牌或刷新令牌。

登录完成后，文本和生图共用这一份令牌，不需要第二次 `grok:login`。

1. 打开「供应商组合」，按需启用 `Grok CLI · 个人订阅（实验）`（`text-grok-cli`）和 `Grok CLI · 个人订阅生图（实验）`（`image-grok-cli`）。
2. 确认接入地址仍是 `https://cli-chat-proxy.grok.com/v1`。文本模型种子是 `grok-4.7`；生图模型种子是 `grok-imagine-image`（也可改成 `grok-imagine-image-2.0` 或 `grok-imagine-image-quality`）。
3. 点「测试连接」。这只读模型列表，不生图。CLI 代理可能没有模型列表，这时手动填写模型名即可。
4. 在需要的功能里把组合改成对应 id。停用状态下不会参与自动选型。

要让它成为自动选型的第一条，需要先启用，再把优先级调到当前默认之前，或停用正在命中的组合。已写死组合 id 的项目偏好仍以那个 id 为准。

## 生图

订阅代理接受和官方 Imagine 相同的 JSON，但要用 CLI 主机，这样才会扣订阅额度而不是 API 额度：

- 只有提示词：`POST https://cli-chat-proxy.grok.com/v1/images/generations`
- 有参考图：`POST https://cli-chat-proxy.grok.com/v1/images/edits`
- 字段是 `model`、`prompt`、`aspect_ratio`、`resolution`（`1k` 或 `2k`）、`response_format`
- 一张参考图放在 `image`，两到五张放在 `images`。每张是 `{ "type": "image_url", "url": "data:image/png;base64,..." }`
- 不使用 OpenAI 的 `size`，也不使用 multipart。因此不能改用 `image-openai-compatible`
- 也不走 `/responses` 的 `image_generation` 工具。那条对话工具在部分 Grok 模型上会被去掉，不能当作资产管线的生图通路

参考图字节留在请求 JSON 里，任务执行器不会把它们上传到公网图床。打包上限是 5，和 xAI 多参考图上限一致；人物、场景和道具会先按现有参考图拼版规则压缩，适配器发现超过 5 张会直接失败，不会静默丢掉面部锚点。任务自己的 `aspectRatio` 优先于组合里的默认比例。

返回优先使用 `b64_json`。代理若仍给出 `https://imgen.x.ai/...` 这类临时链接，本机经同一 `HTTPS_PROXY` / `HTTP_PROXY` 下载，只跟随 `*.x.ai` 与 `*.grok.com`，下载请求不附带 OAuth 令牌。

### 试点怎么打开

先登录（上面的 `npm run grok:login`）。需要本机代理时，登录和内核进程都带上 `HTTPS_PROXY` 与 `HTTP_PROXY`。令牌目录由 `KERNEL_DATA_DIR` 决定。

然后启用组合。启用本身不改变自动选型：

```bash
curl -X PATCH "$KERNEL/api/profiles/text-grok-cli" \
  -H "content-type: application/json" -d "{\"enabled\":true}"
curl -X PATCH "$KERNEL/api/profiles/image-grok-cli" \
  -H "content-type: application/json" -d "{\"enabled\":true}"
```

图像工作流要能选到非 Codex 适配器，项目须处于 DeepSeek 模式。切换模式会把文本/图像偏好恢复成该模式的默认值，所以**先切模式，再改偏好**：

```bash
curl -X PATCH "$KERNEL/api/dramas/$DRAMA/automation-mode" \
  -H "content-type: application/json" -d "{\"mode\":\"deepseek\"}"
curl -X PATCH "$KERNEL/api/dramas/$DRAMA/engine-preferences" \
  -H "content-type: application/json" \
  -d "{\"patch\":{
    \"kernel.engine.asset-brief.text\":\"text-grok-cli\",
    \"kernel.engine.asset-mount.text\":\"text-grok-cli\",
    \"kernel.engine.episode-resplit.text\":\"text-grok-cli\",
    \"kernel.engine.keyframe-prompt.text\":\"text-grok-cli\",
    \"kernel.engine.video-prompt.text\":\"text-grok-cli\",
    \"kernel.engine.pipeline.text\":\"text-grok-cli\",
    \"kernel.engine.assembly-director.text\":\"text-grok-cli\",
    \"kernel.engine.asset-candidate.image\":\"image-grok-cli\",
    \"kernel.engine.keyframe.image\":\"image-grok-cli\",
    \"kernel.engine.pipeline.image\":\"image-grok-cli\"
  }}"
```

资产候选、关键帧和流水线生图都读上面三个 image 键。只改其中一个不会让面部锚点和关键帧一起换路。Codex 纯血模式下写入 `image-grok-cli` 会被改回 `image-codex-local`。

准备资产和关键帧任务仍走原来的任务执行器：执行器按组合快照里的适配器调用 `grok-cli-image`，并按 `maxReferences: 5` 拼参考图。Codex 生图的线程回执和限流重试不会套到这条通路上。

## 请求时附带的客户端身份

代理请求使用订阅访问令牌，并带上社区核对过的 Grok CLI 身份头：

- `x-xai-token-auth: xai-grok-cli`
- `x-grok-client-identifier: grok-shell`
- `x-grok-client-version`：种子为 `1.0.46`，可在组合里改 `clientVersion`
- `user-agent`：默认 `grok-shell/<版本号>`，可用 `userAgent` 覆盖
- `x-grok-model-override`：与当前模型 id 相同，便于代理把请求送到对应集群

OAuth 使用公开客户端 `b1a00492-073a-47ea-816f-4c329264a828`，范围包括 `openid profile email offline_access grok-cli:access api:access conversations:read conversations:write`。没有客户端密钥。

令牌只会经 HTTPS 发往 `*.x.ai` 或 `*.grok.com`。其它主机、明文 HTTP、带用户信息的 URL，以及 HTTP 重定向，都不会继续附带令牌。设备码和刷新只发往固定的 `https://auth.x.ai/oauth2/token`。

## 风险

这是**非官方**通路：

- CLI 聊天代理、设备码端点和上述客户端身份头都不是 xAI 对第三方产品公布的稳定 API。服务端可以随时改字段、拒绝伪装成 `grok-shell` 的客户端，或关闭该代理。
- 用订阅登录去调用 CLI 代理，可能不符合 xAI / X 的服务条款。账号、订阅或本机登录态因此失效的风险由操作者自己承担。
- 令牌等同于该订阅在这台机器上的会话。不要把 `oauth.json` 提交进仓库、拷进镜像，或同步到多人共用的目录。
- 不要在多租户 SaaS 上启用 `text-grok-cli` 或 `image-grok-cli`。客户文本流量应走 `text-grok` 与 `XAI_API_KEY`。官方生图种子仍未提供。
- 代理接受的模型 id 可能和官方 API 文档不一致。文本种子是 `grok-4.7`，生图种子是 `grok-imagine-image`。都要按自己的订阅目录修改。
- 本地价格是 0，因为这里不按 API 额度扣费；它不能用来对账。

官方 Chat Completions 适配器 `grok-chat` 保持不变。Codex 内置生图 `image-codex-local` 也保持不变。

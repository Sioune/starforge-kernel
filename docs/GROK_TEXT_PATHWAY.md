# Grok 文本通路

Grok 是供应商组合里的一条可选文本通路，和 Codex、DeepSeek 共用同一套 `provider_profiles` 与适配器注册表。

## 适配器

| 项 | 值 |
|---|---|
| 适配器 id | `grok-chat` |
| 种子组合 id | `text-grok` |
| 能力域 | `text` |
| 默认地址 | `https://api.x.ai/v1` |
| 路径 | `POST /chat/completions` |
| 默认模型 | `grok-4.7` |
| 鉴权 | `Authorization: Bearer <密钥>` |

默认模型取自 xAI 文档（2026-10-10）：聊天场景的公开推荐是 Grok 4.7。接入地址和模型都写在组合的 `config` 里，可以改成其它模型 id，或改成兼容同一请求形状的中转地址。候选模型还包括 `grok-4.6`、`grok-4.5`、`grok-4.3`。「测试连接」会 `GET {baseUrl}/models`，只读、不产生聊天计费。

请求形状与 DeepSeek 文本适配器一致：`messages`、`temperature`、`max_tokens`、`stream: false`。任务若带了结构化输出要求，或组合里把 `responseFormat` 设为 `json_object`，会附带 `response_format: { type: "json_object" }`。

## 密钥

明文不进组合配置。解析顺序与其它组合相同：界面里保存的密钥优先，否则读取 `secretRef` 指向的环境变量。

种子组合的 `secretRef` 是 `XAI_API_KEY`，与 xAI 文档里的变量名一致。可以在组合里改成别的变量名，例如 `GROK_API_KEY`，再在环境里提供同名变量。

```bash
# .env 或进程环境
XAI_API_KEY=
```

空值视为未配置。未配置密钥的组合不参与自动选型。

## 切换，同时保持现有默认

`text-grok` 种子为 **停用**，优先级 **40**。DeepSeek 是 10，Codex 本机智能体是 30。数字越小越优先，停用的组合不进入候选。因此：

- 只填写 `XAI_API_KEY`，或只在界面保存密钥，自动选型不变。
- 已配置 DeepSeek 密钥时，文本自动选型仍是 `text-deepseek`。
- 没有 DeepSeek 密钥时，仍落到 `text-codex-local`（再往后才是本地占位）。
- 在任务里点名 `text-grok` 时，停用状态下会返回 `PROFILE_DISABLED`，不会悄悄改走 Grok。

要用某一项功能走 Grok：

1. 打开「供应商组合」，启用 `Grok · grok-4.7`。
2. 确认接入地址与模型，填写密钥或提供 `XAI_API_KEY`。
3. 点「测试连接」。
4. 在该功能的文本组合下拉里改选 `text-grok`。DeepSeek 模式允许除 Codex 本机智能体以外的文本适配器，所以这里可以直接选 Grok。项目里已经保存的 `text-deepseek` / `text-codex-local` 偏好会继续生效，需要在对应功能里改选。

要让 Grok 成为文本自动选型的第一条：启用 `text-grok`，并把优先级调到当前默认之前（例如 5，排在 DeepSeek 的 10 之前），或停用正在命中的 `text-deepseek` / `text-codex-local`。已写死组合 id 的项目偏好仍以那个 id 为准。

个人本机若要走 SuperGrok / X Premium+ 订阅，而不是 API 额度，那是另一条默认停用的实验通路（`grok-cli` / `text-grok-cli`）。它不读取 `XAI_API_KEY`。多租户客户不要启用。见 [Grok CLI 个人订阅通路](GROK_CLI_PATHWAY.md)。

## 生图

官方密钥通路这次仍只接聊天，没有 `image-grok` 种子。xAI 的图像接口使用 `aspect_ratio`、`resolution`，编辑接口是 JSON 而不是现有 `image-openai-compatible` 的 `size` 加 multipart，所以不能把 `XAI_API_KEY` 直接配进现有生图适配器。

个人订阅生图是另一条默认停用的组合 `image-grok-cli`（适配器 `grok-cli-image`），与 `text-grok-cli` 共用本机 `oauth.json`。见 [Grok CLI 个人订阅通路](GROK_CLI_PATHWAY.md)。

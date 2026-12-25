import { listDeletedProfileIds, listProfiles, upsertProfile } from "./registry.ts";
import type { ProviderProfile } from "./types.ts";

/**
 * 默认组合：每一条都是"接入配置 + 传递模式"的成套定义。
 * 密钥不落库，只存环境变量名（secretRef）。
 *
 * 真实供应商的 priority 小于本地占位，因此配好密钥就会自动走真实供应商；
 * 没配密钥的组合会在选型阶段被跳过，自动回落到本地占位，保证没有密钥也能开发。
 */
export const DEFAULT_PROFILES: (Omit<ProviderProfile, "id"> & { id: string })[] = [
  // ── 文本：DeepSeek ────────────────────────────────────────────────
  {
    id: "text-deepseek",
    label: "DeepSeek · deepseek-chat",
    capability: "text",
    adapter: "deepseek-chat",
    enabled: true,
    priority: 10,
    config: {
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      chatPath: "/chat/completions",
      temperature: 0.7,
      // 推理模型的推理 token 与正文共用这个预算。deepseek-flash 思考一集剧本
      // 就要 6000+ token，4096 会导致正文被挤成空。这里给足余量。
      maxTokens: 32768,
      timeoutMs: 1_200_000,
      systemPrompt: "你是漫剧分镜师。用简洁中文描述画面、镜头运动与光线，不要解释过程。",
    },
    secretRef: "DEEPSEEK_API_KEY",
    transfer: {
      dataClasses: ["prompt"],
      payloadShape: "json-inline",
      retention: { storesInput: false, trainsOnInput: false },
      region: "cn",
      note: "仅外发文本提示词，不传图、不传音频。",
    },
    features: { languages: ["zh-CN"], streaming: false },
    pricing: { unit: "1k-token", microsPerUnit: 2000, currency: "CNY" },
  },
  {
    id: "text-local",
    label: "本地占位 · 文本",
    capability: "text",
    adapter: "local-text",
    enabled: true,
    priority: 900,
    config: {},
    transfer: {
      dataClasses: [],
      payloadShape: "json-inline",
      note: "完全本地，不外发任何内容。",
    },
    features: {},
  },
  {
    id: "text-codex-local",
    label: "Codex · 本机智能体",
    capability: "text",
    adapter: "codex-agent",
    enabled: true,
    priority: 30,
    config: {
      reasoningEffort: "high",
      timeoutMs: 1_200_000,
    },
    transfer: {
      dataClasses: ["prompt"],
      payloadShape: "json-inline",
      note: "任务在本机 Codex 进程中执行，使用当前 Codex 登录态与用量；拆镜任务为只读，不允许修改项目文件或访问网络。",
    },
    features: { localAgent: true, structuredOutput: true },
  },

  // ── 生图：Codex 桌面内置 image_gen（当前 Codex 登录态） ──────────────
  {
    id: "image-codex-local",
    label: "Codex · 内置关键帧生图",
    capability: "image",
    adapter: "codex-image-agent",
    enabled: true,
    priority: 30,
    config: {
      reasoningEffort: "low",
      timeoutMs: 1_200_000,
    },
    transfer: {
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "multipart",
      note: "任务由本机 Codex 智能体调用内置 image_gen；参考图只从本机路径附加，成品从 Codex generated_images 复制回项目资产库。",
    },
    features: {
      localAgent: true,
      builtInImageGeneration: true,
      supportsTextOnly: true,
      supportsMultiReference: true,
      aspectRatios: ["1:1", "2:3", "3:2", "9:16", "16:9", "4:3", "3:4"],
    },
  },

  // ── 生图：image2（第三方 GPTs 中转，OpenAI 兼容） ──────────────────
  {
    id: "image-image2",
    label: "gpt-image-2 · GPTsAPI 中转",
    capability: "image",
    adapter: "gptsapi-image",
    enabled: true,
    priority: 10,
    config: {
      // GPTsAPI 的接入地址不带 /v1，路径自带 /api/v3 前缀
      baseUrl: "https://api.gptsapi.net",
      model: "gpt-image-2",
      resolution: "1K",
      textToImagePath: "/api/v3/openai/{model}/text-to-image",
      imageEditPath: "/api/v3/openai/{model}/image-edit",
      predictionPath: "/api/v3/predictions/{id}/result",
    },
    secretRef: "IMAGE2_API_KEY",
    transfer: {
      // 图生图会把参考图的公网 URL 交给中转方；文本生图只说提示词
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "json-url",
      retention: { storesInput: true, trainsOnInput: false },
      note: "经第三方中转：提示词会外发；图生图时参考图以公网 URL 形式提交给中转方。",
    },
    features: {
      aspectRatios: ["1:1", "2:3", "3:2", "9:16", "16:9", "4:3", "3:4"],
      supportsTextOnly: true,
      resolutions: ["1K", "2K", "4K"],
    },
    pricing: { unit: "image", microsPerUnit: 360_000, currency: "CNY" },
  },
  {
    id: "image-gemini",
    label: "Gemini 3.1 Flash Image · 多参考图合成",
    capability: "image",
    adapter: "gptsapi-image",
    enabled: true,
    priority: 20,
    config: {
      baseUrl: "https://api.gptsapi.net",
      model: "gemini-3.1-flash-image-preview",
      outputFormat: "png",
      referenceField: "images",
      maxReferences: 16,
      textToImagePath: "/api/v3/google/{model}/text-to-image",
      imageEditPath: "/api/v3/google/{model}/image-edit",
      predictionPath: "/api/v3/predictions/{id}/result",
    },
    secretRef: "IMAGE2_API_KEY",
    transfer: {
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "json-url",
      retention: { storesInput: true, trainsOnInput: false },
      note: "经第三方中转：提示词外发；参考图以公网 URL 提交，最多 16 张。",
    },
    features: {
      aspectRatios: ["1:1", "2:3", "3:2", "9:16", "16:9", "4:3", "3:4"],
      supportsTextOnly: true,
      supportsMultiReference: true,
      maxReferences: 16,
    },
    pricing: { unit: "image", microsPerUnit: 720_000, currency: "CNY" },
  },
  {
    id: "image-local",
    label: "本地占位 · 生图",
    capability: "image",
    adapter: "local-image",
    enabled: true,
    priority: 900,
    config: {},
    transfer: {
      dataClasses: [],
      payloadShape: "json-inline",
      note: "完全本地，不外发任何内容。",
    },
    features: { aspectRatios: ["1:1", "2:3", "3:2", "9:16", "16:9", "4:3", "3:4"] },
  },

  // ── 生视频：火山方舟 ──────────────────────────────────────────────
  {
    id: "video-jimeng-browser",
    label: "即梦网页 · 浏览器自动化",
    capability: "video",
    adapter: "jimeng-browser",
    enabled: true,
    priority: 40,
    config: {
      pageUrl: "https://jimeng.jianying.com/ai-tool/generate",
      model: "Seedance 2.0 mini",
      autoConfirmMaxCredits: 300,
      maxReferences: 9,
      faceGridPreprocess: false,
    },
    transfer: {
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "multipart",
      retention: { storesInput: true },
      region: "cn",
      note: "通过本机已登录的即梦网页模拟人工填写提示词、使用文件选择器上传参考图并下载结果；不使用即梦 API 密钥。",
    },
    features: {
      browserAutomation: true,
      aspectRatios: ["3:4", "9:16", "16:9", "1:1", "4:3"],
      durationRange: [2, 15],
      supportsTextOnly: true,
      supportsFirstFrame: true,
      supportsMultiReference: true,
      maxReferences: 9,
    },
  },
  {
    id: "video-jimeng-cli",
    label: "即梦 CLI · Seedance（dreamina-canvas）",
    capability: "video",
    adapter: "dreamina-canvas-cli",
    enabled: true,
    priority: 45,
    config: {
      projectId: "cd51954a-7458-4268-848b-7b8469a41991",
      model: "Seedance 2.6 Flash",
      resolution: "720p",
      creditCeiling: 300,
      maxReferences: 9,
      cliProfile: "default",
      region: "cn",
    },
    transfer: {
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "multipart",
      retention: { storesInput: true },
      region: "cn",
      note: "通过本机已登录的即梦官方 dreamina-canvas CLI 上传参考图并提交 Seedance 视频节点；不模拟网页 DOM。",
    },
    features: {
      cli: true,
      aspectRatios: ["3:4", "9:16", "16:9", "1:1", "4:3"],
      durationRange: [4, 30],
      supportsTextOnly: true,
      supportsMultiReference: true,
      maxReferences: 9,
    },
  },
  {
    id: "video-ark",
    label: "火山方舟 · Seedance 视频生成",
    capability: "video",
    adapter: "volcengine-ark-video",
    enabled: true,
    priority: 10,
    config: {
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: "doubao-seedance-1-0-pro-250528",
      submitPath: "/contents/generations/tasks",
      sendReferenceImage: "true",
    },
    secretRef: "ARK_API_KEY",
    transfer: {
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "json-inline",
      retention: { storesInput: true, trainsOnInput: false },
      region: "cn-beijing",
      note: "参考图以 base64 data URL 内联提交，图像字节会完整进入请求体。",
    },
    features: {
      // 比例按平台与供应商实际支持范围声明；3:4 是默认成片比例
      aspectRatios: ["3:4", "9:16", "16:9", "1:1", "4:3"],
      // 不再用固定时长白名单：时长由分镜规划决定（10–15 秒不等），
      // 声明成列表会把合法请求挡下来。
      durationRange: [2, 30],
      supportsTextOnly: true,
      supportsFirstFrame: true,
    },
    pricing: { unit: "second", microsPerUnit: 1_500_000, currency: "CNY" },
  },
  {
    id: "video-vidu",
    label: "Vidu · Q3 Turbo 视频生成",
    capability: "video",
    adapter: "vidu-video",
    enabled: true,
    priority: 20,
    config: {
      baseUrl: "https://api.vidu.com/ent/v2",
      model: "viduq3-turbo",
      generationMode: "first-frame",
      resolution: "720p",
      audio: "true",
      offPeak: "false",
      maxReferences: 7,
    },
    secretRef: "VIDU_API_KEY",
    transfer: {
      dataClasses: ["prompt", "referenceImage"],
      payloadShape: "json-inline",
      retention: { storesInput: true },
      note: "通过 Vidu 官方 API 提交。默认将本镜关键帧压缩为轻量副本后以 Base64 内联，不依赖公网图床；可切换多参考图模式（最多 7 张）。",
    },
    features: {
      aspectRatios: ["3:4", "9:16", "16:9", "1:1", "4:3"],
      durationRange: [1, 16],
      supportsTextOnly: true,
      supportsFirstFrame: true,
      supportsMultiReference: true,
      maxReferences: 7,
      generatedAudio: true,
    },
  },
  {
    id: "video-local",
    label: "本地占位 · 生视频",
    capability: "video",
    adapter: "local-video",
    enabled: true,
    priority: 900,
    config: {},
    transfer: {
      dataClasses: [],
      payloadShape: "json-inline",
      note: "完全本地，不外发任何内容。",
    },
    features: { aspectRatios: ["3:4", "9:16", "16:9", "1:1", "4:3"], durationRange: [1, 30] },
  },
  // ── 文本：Antigravity 本机智能体（Gemini纯血） ──
  {
    id: "text-antigravity-local",
    label: "Gemini纯血 · 本机智能体",
    capability: "text",
    adapter: "antigravity-agent",
    enabled: true,
    priority: 35,
    config: { model: "pro", timeoutMs: 1_800_000 },
    transfer: { dataClasses: ["prompt"], payloadShape: "json-inline", note: "任务在本机 Antigravity language_server 的 agentapi 会话里执行，复用 Antigravity 当前 Google/Gemini 登录态；不存储第三方 API key。" },
    features: { localAgent: true, structuredOutput: true },
  },
  // ── 生图：Antigravity 内置 generate_image（Nano Banana） ──
  {
    id: "image-antigravity-local",
    label: "Gemini纯血 · 关键帧生图",
    capability: "image",
    adapter: "antigravity-image-agent",
    enabled: true,
    priority: 35,
    config: { model: "pro", timeoutMs: 1_800_000 },
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "json-inline", note: "任务由本机 Antigravity 智能体调用内置 generate_image（Nano Banana）；参考图从本机路径交给 Antigravity 读取。" },
    features: { localAgent: true, builtInImageGeneration: true, supportsTextOnly: true, supportsMultiReference: true, aspectRatios: ["1:1", "2:3", "3:2", "9:16", "16:9", "4:3", "3:4"] },
  },
  // ── 生图：Gemini 桌面 App（Windows UI 自动化，独立生图额度） ──
  {
    id: "image-gemini-app-local",
    label: "Gemini纯血 · Gemini App 生图",
    capability: "image",
    adapter: "gemini-app-image-agent",
    enabled: true,
    priority: 30,
    config: { model: "Neon 高", timeoutMs: 1_800_000, maxReferences: 4 },
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "json-inline", note: "由本机 Windows UI 自动化驱动可见的 Gemini 桌面 App：新对话、发送提示词、下载图片。参考图通过 App 文件选择器上传；不使用第三方 API key。" },
    features: { localAgent: true, builtInImageGeneration: true, supportsTextOnly: true, supportsMultiReference: true, aspectRatios: ["1:1", "2:3", "3:2", "9:16", "16:9", "4:3", "3:4"] },
  },
];

/** 写入缺失的默认组合，不覆盖用户已经修改过的组合。 */
export function seedProfilesIfEmpty(): { seeded: boolean; count: number } {
  const current = listProfiles();
  const existing = new Set(current.map((profile) => profile.id));
  const deleted = new Set(listDeletedProfileIds());
  let created = 0;
  for (const profile of DEFAULT_PROFILES) {
    if (existing.has(profile.id) || deleted.has(profile.id)) continue;
    upsertProfile(profile);
    created += 1;
  }
  // 即梦 Seedance 2.0 mini 的网页图片参考上限按当前平台反馈固定为 9。
  const seededJimeng = listProfiles().find((profile) => profile.id === "video-jimeng-browser" && profile.adapter === "jimeng-browser");
  if (seededJimeng && Number(seededJimeng.features.maxReferences ?? seededJimeng.config.maxReferences ?? 0) !== 9) {
    upsertProfile({
      ...seededJimeng,
      config: { ...seededJimeng.config, maxReferences: 9 },
      features: { ...seededJimeng.features, maxReferences: 9 },
    });
  }
  // 早期 Vidu 组合依赖公网图床。只迁移技术传输声明，保留用户设置的模型、优先级和 Key。
  const vidu = current.find((profile) => profile.id === "video-vidu" && profile.adapter === "vidu-video");
  if (vidu?.transfer.payloadShape === "json-url") {
    upsertProfile({
      ...vidu,
      transfer: {
        ...vidu.transfer,
        payloadShape: "json-inline",
        note: "通过 Vidu 官方 API 提交。默认将本镜关键帧压缩为轻量副本后以 Base64 内联，不依赖公网图床；可切换多参考图模式（最多 7 张）。",
      },
    });
  }
  // Approved retirement: keep the legacy row for audit/read-only history, but
  // never let a fresh install or restart re-offer it as a new-task channel.
  // The CLI Jimeng profile remains untouched and is the supported path.
  if (process.env.KERNEL_JIMENG_BROWSER_RETIRED === "1") {
    const legacy = listProfiles().find(profile => profile.id === "video-jimeng-browser" && profile.adapter === "jimeng-browser");
    if (legacy?.enabled) upsertProfile({ ...legacy, enabled: false });
  }
  return { seeded: created > 0, count: listProfiles().length };
}

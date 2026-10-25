import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { cfg, cfgNumber, fetchOpenAiModelList, joinUrl } from "./shared.ts";

/**
 * Grok 文本适配器。
 *
 * 走 xAI 的 OpenAI 兼容 Chat Completions：
 *   POST {baseUrl}/chat/completions
 *   Authorization: Bearer <secret>
 * 默认地址 https://api.x.ai/v1 ，默认模型 grok-4.7
 * （2026-10-10 的 xAI 文档把 Grok 4.7 作为聊天默认模型）。
 * 请求形状与 DeepSeek 文本适配器一致，便于同一条任务在两条通路间切换。
 * 图像生成的请求字段与现有 OpenAI 兼容生图适配器不同，不在这里实现。
 */
const DEFAULT_BASE_URL = "https://api.x.ai/v1";
const DEFAULT_MODEL = "grok-4.7";

async function run(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", DEFAULT_BASE_URL);
  const model = cfg(ctx.profile, "model", DEFAULT_MODEL);
  const maxTokens = cfgNumber(ctx.profile, "maxTokens", 4096);
  const path = cfg(ctx.profile, "chatPath", "/chat/completions");
  const systemPrompt = String(request.options?.codexSystemPrompt ?? cfg(ctx.profile, "systemPrompt", ""));

  const messages: { role: string; content: string }[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: request.prompt });

  let response: Response;
  try {
    response = await ctx.fetch(joinUrl(baseUrl, path), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctx.secret ?? ""}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: cfgNumber(ctx.profile, "temperature", 0.7),
        max_tokens: maxTokens,
        stream: false,
        ...((cfg(ctx.profile, "responseFormat", "") === "json_object" || Boolean(request.options?.codexOutputSchema))
          ? { response_format: { type: "json_object" } }
          : {}),
      }),
      signal: ctx.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return {
        ok: false,
        error: {
          code: "REQUEST_TIMEOUT",
          message: "请求超过本地等待时限，已被中止。长文本/推理模型可在供应商组合里调大 timeoutMs。",
          retryable: true,
        },
      };
    }
    return {
      ok: false,
      error: { code: "NETWORK_ERROR", message: String(error), retryable: true },
    };
  }

  const text = await response.text();
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: text.slice(0, 600) || `供应商返回 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }

  let parsed: {
    choices?: {
      finish_reason?: string;
      message?: { content?: string; reasoning_content?: string };
    }[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "供应商返回的不是合法 JSON" } };
  }

  const choice = parsed.choices?.[0];
  const content = choice?.message?.content;
  // 即便已有部分正文，length 也不是完整结果，不能把截断的建议交给自动化执行。
  if (choice?.finish_reason === "length") {
    const reasoningTokens = parsed.usage?.completion_tokens_details?.reasoning_tokens;
    return {
      ok: false,
      error: {
        code: "OUTPUT_BUDGET_EXHAUSTED",
        message: `组合「${ctx.profile.label}」调用模型 ${model} 时达到 maxTokens=${maxTokens} 上限，回答被截断。`
          + `本次 completion 共 ${parsed.usage?.completion_tokens ?? "?"} token，推理 token ${reasoningTokens ?? "?"}。`
          + "请在该供应商组合中增加 maxTokens；推理与正文共用输出预算。本次结果未按完整回答采纳。",
      },
    };
  }
  if (typeof content !== "string" || !content.trim()) {
    return { ok: false, error: { code: "EMPTY_COMPLETION", message: "供应商返回了空内容" } };
  }

  return {
    ok: true,
    output: { kind: "text", text: content },
    meta: { model, usage: parsed.usage ?? null },
  };
}

export const grokChatAdapter: ProviderAdapter = {
  id: "grok-chat",
  label: "Grok Chat（xAI · OpenAI 兼容）",
  capability: "text",
  execution: "sync",
  validate(profile) {
    const missing: string[] = [];
    if (!cfg(profile, "baseUrl", DEFAULT_BASE_URL)) missing.push("config.baseUrl");
    if (!cfg(profile, "model", DEFAULT_MODEL)) missing.push("config.model");
    if (!profile.secretRef) missing.push("secretRef（密钥环境变量名）");
    return missing;
  },
  estimate(profile) {
    return {
      micros: profile.pricing?.microsPerUnit ?? 0,
      unit: profile.pricing?.unit ?? "request",
    };
  },
  modelSuggestions: ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3"],
  async testConnection(ctx) {
    return fetchOpenAiModelList(ctx, cfg(ctx.profile, "baseUrl", DEFAULT_BASE_URL), cfg(ctx.profile, "modelsPath", "/models"));
  },
  configFields: [
    { key: "baseUrl", label: "接入地址", placeholder: DEFAULT_BASE_URL, help: "xAI OpenAI 兼容地址，默认 https://api.x.ai/v1，可换成自建中转" },
    { key: "modelsPath", label: "模型列表路径", placeholder: "/models", help: "用于「测试连接」拉取模型下拉" },
    { key: "model", label: "模型", placeholder: DEFAULT_MODEL, help: "公开文档当前聊天默认是 grok-4.7，也可改成模型列表里的其它 id" },
    { key: "temperature", label: "温度", kind: "number" },
    { key: "maxTokens", label: "最大输出 token", kind: "number", help: "推理模型会把推理也算进去，建议 16384 以上" },
    { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "长文本与整集拆镜建议 1200000（20分钟）以上；留空默认 20 分钟" },
    { key: "responseFormat", label: "响应格式", placeholder: "json_object", help: "填 json_object 可要求返回 JSON" },
    { key: "systemPrompt", label: "系统提示词" },
  ],
  run,
};

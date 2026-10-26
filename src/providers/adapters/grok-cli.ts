import type {
  AdapterContext,
  AdapterFail,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import {
  GROK_CLI_DEFAULT_BASE_URL,
  GROK_CLI_DEFAULT_CLIENT_VERSION,
  GrokCliOAuthError,
  assertGrokTokenDestination,
  formatErrorCauseChain,
  grokCliCredentialProblem,
  grokCliFetch,
  grokCliIdentityHeaders,
  grokCliStoreDir,
  resolveGrokCliAccessToken,
} from "../grok-cli-oauth.ts";
import { cfg, cfgNumber, joinUrl } from "./shared.ts";

/**
 * 个人本机 Grok CLI 文本适配器。
 *
 * 走非官方订阅代理的 Responses 形状：
 *   POST {baseUrl}/responses
 * 鉴权是本机 OAuth 令牌库，不是 XAI_API_KEY，也不读取 ctx.secret。
 * 官方按量 API 仍由 grok-chat 负责，两条通路互不影响。
 */
const DEFAULT_MODEL = "grok-4.7";

type ResponsesBody = {
  status?: string;
  output_text?: string;
  incomplete_details?: { reason?: string };
  error?: { message?: string; code?: string } | string;
  output?: {
    type?: string;
    content?: string | { type?: string; text?: string }[];
  }[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    output_tokens_details?: { reasoning_tokens?: number };
  };
};

async function run(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", GROK_CLI_DEFAULT_BASE_URL);
  const model = cfg(ctx.profile, "model", DEFAULT_MODEL);
  const maxTokens = cfgNumber(ctx.profile, "maxTokens", 4096);
  const path = cfg(ctx.profile, "responsesPath", "/responses");
  const storeDir = grokCliStoreDir(ctx.profile.config);
  const systemPrompt = String(request.options?.codexSystemPrompt ?? cfg(ctx.profile, "systemPrompt", ""));
  const wantsJson = cfg(ctx.profile, "responseFormat", "") === "json_object" || Boolean(request.options?.codexOutputSchema);
  const url = joinUrl(baseUrl, path);
  try {
    assertGrokTokenDestination(url);
  } catch (error) {
    return fromOAuthError(error);
  }

  let token: string;
  try {
    token = await resolveGrokCliAccessToken({ fetch: ctx.fetch, signal: ctx.signal, storeDir });
  } catch (error) {
    return fromOAuthError(error);
  }

  const send = (accessToken: string) => postResponses(ctx, url, accessToken, {
    model,
    ...(systemPrompt ? { instructions: systemPrompt } : {}),
    input: [{
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: request.prompt }],
    }],
    temperature: cfgNumber(ctx.profile, "temperature", 0.7),
    max_output_tokens: maxTokens,
    stream: false,
    store: false,
    ...(wantsJson ? { text: { format: { type: "json_object" } } } : {}),
  });

  let response: Response;
  try {
    response = await send(token);
    if (response.status === 401) {
      token = await resolveGrokCliAccessToken({ fetch: ctx.fetch, signal: ctx.signal, storeDir, force: true });
      response = await send(token);
    }
  } catch (error) {
    return fromTransportError(error);
  }
  return readResponses(ctx, response, model, maxTokens, token);
}

async function postResponses(
  ctx: AdapterContext,
  url: string,
  accessToken: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const model = typeof body.model === "string" ? body.model : "";
  return grokCliFetch(ctx.fetch, url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
      ...grokCliIdentityHeaders({
        clientVersion: cfg(ctx.profile, "clientVersion", GROK_CLI_DEFAULT_CLIENT_VERSION),
        userAgent: cfg(ctx.profile, "userAgent", ""),
        model,
      }),
    },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });
}

async function readResponses(
  ctx: AdapterContext,
  response: Response,
  model: string,
  maxTokens: number,
  accessToken: string,
): Promise<AdapterResult<SyncOutput>> {
  const text = redactSecrets(await response.text(), [accessToken]);
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: text || `供应商返回 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }
  let parsed: ResponsesBody;
  try {
    parsed = JSON.parse(text) as ResponsesBody;
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "供应商返回的不是合法 JSON" } };
  }
  if (parsed.error) {
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error.message || "供应商返回错误";
    return { ok: false, error: { code: "UPSTREAM_ERROR", message: message.slice(0, 600) } };
  }
  if (budgetExhausted(parsed)) {
    const reasoningTokens = parsed.usage?.output_tokens_details?.reasoning_tokens;
    return {
      ok: false,
      error: {
        code: "OUTPUT_BUDGET_EXHAUSTED",
        message: `组合「${ctx.profile.label}」调用模型 ${model} 时达到 maxTokens=${maxTokens} 上限，回答被截断。`
          + `本次 output 共 ${parsed.usage?.output_tokens ?? "?"} token，推理 token ${reasoningTokens ?? "?"}。`
          + "请在该供应商组合中增加 maxTokens；推理与正文共用输出预算。本次结果未按完整回答采纳。",
      },
    };
  }
  const content = extractOutputText(parsed);
  if (!content.trim()) {
    return { ok: false, error: { code: "EMPTY_COMPLETION", message: "供应商返回了空内容" } };
  }
  return {
    ok: true,
    output: { kind: "text", text: content },
    meta: { model, usage: parsed.usage ?? null },
  };
}

function redactSecrets(text: string, secrets: string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length >= 8) output = output.split(secret).join("[redacted]");
  }
  return output.slice(0, 600);
}

function budgetExhausted(parsed: ResponsesBody): boolean {
  const reason = parsed.incomplete_details?.reason;
  return parsed.status === "incomplete" && (reason === "max_output_tokens" || reason === "length");
}

function extractOutputText(parsed: ResponsesBody): string {
  if (typeof parsed.output_text === "string") return parsed.output_text;
  const chunks: string[] = [];
  for (const item of parsed.output ?? []) {
    if (item.type && item.type !== "message") continue;
    if (typeof item.content === "string") {
      chunks.push(item.content);
      continue;
    }
    for (const part of item.content ?? []) {
      if (typeof part.text === "string" && (!part.type || part.type === "output_text" || part.type === "text")) {
        chunks.push(part.text);
      }
    }
  }
  return chunks.join("");
}

function fromTransportError(error: unknown): AdapterFail {
  if (error instanceof GrokCliOAuthError) return fromOAuthError(error);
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
  return { ok: false, error: { code: "NETWORK_ERROR", message: formatErrorCauseChain(error).slice(0, 600), retryable: true } };
}

function fromOAuthError(error: unknown): AdapterFail {
  if (error instanceof GrokCliOAuthError) {
    return { ok: false, error: { code: error.code, message: error.message, retryable: error.retryable } };
  }
  return { ok: false, error: { code: "GROK_CLI_LOGIN_FAILED", message: String(error), retryable: true } };
}

export const grokCliAdapter: ProviderAdapter = {
  id: "grok-cli",
  label: "Grok CLI（个人订阅 · 实验）",
  capability: "text",
  execution: "sync",
  validate(profile) {
    const missing: string[] = [];
    const baseUrl = cfg(profile, "baseUrl", GROK_CLI_DEFAULT_BASE_URL);
    if (!baseUrl) missing.push("config.baseUrl");
    else {
      try {
        assertGrokTokenDestination(baseUrl);
      } catch {
        missing.push("config.baseUrl 必须是 https://*.x.ai 或 https://*.grok.com");
      }
    }
    if (!cfg(profile, "model", DEFAULT_MODEL)) missing.push("config.model");
    const problem = grokCliCredentialProblem(grokCliStoreDir(profile.config));
    if (problem) missing.push(problem);
    return missing;
  },
  estimate(profile) {
    return {
      micros: profile.pricing?.microsPerUnit ?? 0,
      unit: profile.pricing?.unit ?? "request",
    };
  },
  modelSuggestions: ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4.3", "grok-composer-2.5-fast"],
  async testConnection(ctx) {
    const baseUrl = cfg(ctx.profile, "baseUrl", GROK_CLI_DEFAULT_BASE_URL);
    const storeDir = grokCliStoreDir(ctx.profile.config);
    const url = joinUrl(baseUrl, cfg(ctx.profile, "modelsPath", "/models"));
    try {
      assertGrokTokenDestination(url);
    } catch (error) {
      return fromOAuthError(error);
    }
    const problem = grokCliCredentialProblem(storeDir);
    if (problem) return { ok: false, error: { code: "GROK_CLI_NOT_LOGGED_IN", message: problem } };
    let token: string;
    try {
      token = await resolveGrokCliAccessToken({ fetch: ctx.fetch, signal: ctx.signal, storeDir });
    } catch (error) {
      return fromOAuthError(error);
    }
    let response: Response;
    try {
      response = await grokCliFetch(ctx.fetch, url, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...grokCliIdentityHeaders({
            clientVersion: cfg(ctx.profile, "clientVersion", GROK_CLI_DEFAULT_CLIENT_VERSION),
            userAgent: cfg(ctx.profile, "userAgent", ""),
          }),
        },
        signal: ctx.signal,
      });
    } catch (error) {
      return fromTransportError(error);
    }
    const text = redactSecrets(await response.text(), [token]);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: { code: "AUTH_FAILED", message: "订阅登录被拒绝。请重新运行 npm run grok:login" } };
    }
    if (response.status === 404 || response.status === 405) {
      return { ok: true, output: { models: [], note: "地址可达，但 CLI 代理不提供模型列表；请手动填写模型名" } };
    }
    if (!response.ok) {
      return { ok: false, error: { code: `HTTP_${response.status}`, message: text.slice(0, 400) || `供应商返回 ${response.status}` } };
    }
    let parsed: { data?: { id?: string }[] };
    try {
      parsed = JSON.parse(text) as { data?: { id?: string }[] };
    } catch {
      return { ok: false, error: { code: "INVALID_JSON", message: "模型列表不是合法 JSON" } };
    }
    const models = (parsed.data ?? [])
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    return { ok: true, output: { models, note: models.length ? undefined : "连接正常，但返回的模型列表为空，请手动填写" } };
  },
  configFields: [
    { key: "baseUrl", label: "接入地址", placeholder: GROK_CLI_DEFAULT_BASE_URL, help: "个人订阅 CLI 代理，默认 https://cli-chat-proxy.grok.com/v1。只接受 https://*.x.ai 与 https://*.grok.com" },
    { key: "responsesPath", label: "Responses 路径", placeholder: "/responses", help: "必须是 Responses 形状，不是 Chat Completions" },
    { key: "modelsPath", label: "模型列表路径", placeholder: "/models", help: "测试连接时使用；CLI 代理可能不提供该接口" },
    { key: "model", label: "模型", placeholder: DEFAULT_MODEL, help: "代理实际开放的模型 id 可能与官方 API 不同，可按测试连接结果修改" },
    { key: "clientVersion", label: "CLI 版本号", placeholder: GROK_CLI_DEFAULT_CLIENT_VERSION, help: "写入 x-grok-client-version。代理拒绝客户端身份时再改成当前 grok-shell 版本" },
    { key: "userAgent", label: "User-Agent", placeholder: "grok-shell/1.0.46", help: "留空则使用 grok-shell/<版本号>" },
    { key: "temperature", label: "温度", kind: "number" },
    { key: "maxTokens", label: "最大输出 token", kind: "number", help: "Responses 字段 max_output_tokens。推理与正文共用预算" },
    { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "长文本与整集拆镜建议 1200000（20分钟）以上；留空默认 20 分钟" },
    { key: "responseFormat", label: "响应格式", placeholder: "json_object", help: "填 json_object 时使用 Responses 的 text.format，而不是 response_format" },
    { key: "systemPrompt", label: "系统提示词" },
  ],
  run,
};

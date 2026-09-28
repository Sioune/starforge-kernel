import { getAdapter } from "../providers/adapters/index.ts";
import { resolveProfile, resolveSecretValue } from "../providers/registry.ts";
import { ASSET_DIR } from "../db.ts";
import type { AdapterContext, ProviderProfile, WorkerRequest } from "../providers/types.ts";

export type InvokeResult =
  | { ok: true; text: string; profileLabel: string }
  | { ok: false; error: { code: string; message: string; retryable?: boolean } };

/**
 * 同步调用一次文本能力，用于"拆镜"这类需要立刻拿到结果的交互。
 * 与任务队列共用同一套组合与选型逻辑，因此换模型不用改调用方。
 */
export async function invokeText(input: {
  prompt: string;
  profileId?: string;
  /** 视觉文本任务的本机图片。当前由支持 local_image 的 Codex 文本适配器读取。 */
  localImagePaths?: string[];
  systemPromptOverride?: string;
  /** 仅由支持它的适配器读取，例如 Codex 的结构化输出 schema。 */
  requestOptions?: Record<string, unknown>;
  /** 临时覆盖组合配置（例如把 maxTokens 调大），不写回数据库 */
  configOverrides?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<InvokeResult> {
  const selection = resolveProfile({ capability: "text", profileId: input.profileId });
  if (!selection.ok) {
    return { ok: false, error: { code: selection.error.code, message: selection.error.message } };
  }
  const overrides: Record<string, unknown> = { ...(input.configOverrides ?? {}) };
  if (input.systemPromptOverride) overrides.systemPrompt = input.systemPromptOverride;
  const profile: ProviderProfile =
    Object.keys(overrides).length > 0
      ? { ...selection.profile, config: { ...selection.profile.config, ...overrides } }
      : selection.profile;

  const adapter = getAdapter(profile.adapter);
  if (!adapter?.run) {
    return { ok: false, error: { code: "ADAPTER_UNAVAILABLE", message: `适配器 ${profile.adapter} 不支持同步文本调用` } };
  }

  // 文本调用不能死守 3 分钟：推理模型处理整集拆镜时，思考 + 长 JSON 输出
  // 很容易超过 180 秒。优先级：调用方显式值 > 组合配置 > 20 分钟默认值。
  const configuredTimeout = Number(profile.config.timeoutMs ?? 0);
  const timeoutMs = input.timeoutMs ?? (
    Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : 20 * 60 * 1000
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const ctx: AdapterContext = {
    profile,
    secret: resolveSecretValue(profile),
    dataDir: ASSET_DIR,
    fetch,
    signal: controller.signal,
    log: () => {},
  };
  const request: WorkerRequest = {
    prompt: input.prompt,
    options: input.requestOptions,
    referenceImages: input.localImagePaths?.map((path, index) => ({
      role: "visual-evidence",
      path,
      title: `视觉证据 ${index + 1}`,
    })),
  };
  try {
    const result = await adapter.run(ctx, request);
    if (!result.ok) {
      return { ok: false, error: { code: result.error.code, message: result.error.message, retryable: result.error.retryable } };
    }
    if (result.output.kind !== "text" || !result.output.text) {
      return { ok: false, error: { code: "NOT_TEXT", message: "该组合没有返回文本" } };
    }
    return { ok: true, text: result.output.text, profileLabel: profile.label };
  } catch (error) {
    return { ok: false, error: { code: "INVOKE_FAILED", message: String(error) } };
  } finally {
    clearTimeout(timer);
  }
}

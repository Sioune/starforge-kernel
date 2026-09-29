import { getAdapter } from "../providers/adapters/index.ts";
import { resolveProfile } from "../providers/registry.ts";
import type { ProviderProfile, WorkerRequest } from "../providers/types.ts";
import { invokeDurableText, type DurableInvokeScope, type DurableInvokeResult } from "./durable-invoke.ts";

export type InvokeResult = DurableInvokeResult;

/**
 * 持久文本调用的 await 兼容入口；记录/账号租约与执行独立于 HTTP 等待者。
 * 不是常规 jobs 队列：旧调用缺少业务目标，由 durable-invoke 保留与恢复。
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
  /** 排队时限与实际模型执行时限分开计算。 */
  queueTimeoutMs?: number;
  /** 业务标识用于可见性与重启后重接；有显式幂等键时也可取回已完成结果。 */
  scope?: DurableInvokeScope;
  /** 中断等待，不取消其他等待者共用的持久执行。 */
  signal?: AbortSignal;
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
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs! > 0 ? input.timeoutMs! : (
    Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : 20 * 60 * 1000
  );
  const request: WorkerRequest = {
    prompt: input.prompt,
    options: { ...input.requestOptions, ...(input.systemPromptOverride ? { codexSystemPrompt: input.systemPromptOverride } : {}) },
    referenceImages: input.localImagePaths?.map((path, index) => ({
      role: "visual-evidence",
      path,
      title: `视觉证据 ${index + 1}`,
    })),
  };
  return invokeDurableText({ profile, request, timeoutMs, queueTimeoutMs: input.queueTimeoutMs, scope: input.scope, signal: input.signal });
}

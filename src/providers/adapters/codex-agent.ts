import { Codex, type ModelReasoningEffort, type UserInput } from "@openai/codex-sdk";
import { ROOT } from "../../db.ts";
import { codexOutputSchemaIssues, codexRunError } from "../codex-output-schema.ts";
import { codexTextRuntimeOptions } from "../codex-text-runtime.ts";
import { codexRuntimeEnv } from "../codex-runtime-env.ts";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";

type CodexRequestOptions = {
  codexOutputSchema?: unknown;
  codexSystemPrompt?: string;
};

const EFFORTS = new Set<ModelReasoningEffort>([
  "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
]);

function configText(ctx: AdapterContext, key: string): string {
  const value = ctx.profile.config[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 通过本机 Codex CLI/SDK 执行只读智能体任务。
 *
 * 这不是 OpenAI 图像或视频 API 的替代品。它只把 Codex 作为本机文本智能体，
 * 让现有任务队列照常保存输入、状态、输出和审计轨迹。
 */
async function run(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const options = (request.options ?? {}) as CodexRequestOptions;
  if (options.codexOutputSchema !== undefined) {
    const issues = codexOutputSchemaIssues(options.codexOutputSchema);
    if (issues.length) return { ok: false, error: {
      code: "CODEX_INVALID_OUTPUT_SCHEMA", retryable: false,
      message: `Codex 输出格式定义无效（程序配置错误，尚未调用模型）：${issues.join("；")}`,
    } };
  }
  const profileSystemPrompt = configText(ctx, "systemPrompt");
  const systemPrompt = options.codexSystemPrompt?.trim() || profileSystemPrompt;
  const model = configText(ctx, "model");
  const rawEffort = configText(ctx, "reasoningEffort");
  const effort = EFFORTS.has(rawEffort as ModelReasoningEffort)
    ? rawEffort as ModelReasoningEffort
    : undefined;
  const textInput = systemPrompt
    ? `# 任务规则\n${systemPrompt}\n\n# 本次任务\n${request.prompt}`
    : request.prompt;
  const localImages = (request.referenceImages ?? [])
    .map((reference) => reference.path?.trim())
    .filter((path): path is string => Boolean(path));
  const input: string | UserInput[] = localImages.length > 0
    ? [
        { type: "text", text: textInput },
        ...localImages.map((path) => ({ type: "local_image" as const, path })),
      ]
    : textInput;

  try {
    const runtime = codexTextRuntimeOptions(ctx.profile.config);
    const codex = new Codex({ ...runtime, env: codexRuntimeEnv() });
    const thread = codex.startThread({
      ...(model ? { model } : {}),
      ...(effort ? { modelReasoningEffort: effort } : {}),
      workingDirectory: ROOT,
      // 拆镜只需要读取项目规则与剧本，禁止智能体直接修改项目文件或调用网络。
      sandboxMode: "read-only",
      approvalPolicy: "never",
      networkAccessEnabled: false,
      webSearchMode: "disabled",
      skipGitRepoCheck: true,
    });
    const turn = await thread.run(input, {
      ...(options.codexOutputSchema ? { outputSchema: options.codexOutputSchema } : {}),
      signal: ctx.signal,
    });
    if (!turn.finalResponse.trim()) {
      return { ok: false, error: { code: "CODEX_EMPTY_RESPONSE", message: "Codex 没有返回可用内容" } };
    }
    return {
      ok: true,
      output: { kind: "text", text: turn.finalResponse },
      meta: {
        codexThreadId: thread.id,
        ...(runtime.codexPathOverride ? { codexExecutable: runtime.codexPathOverride } : {}),
        usage: turn.usage,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: codexRunError(error, ctx.signal.aborted),
    };
  }
}

export const codexAgentAdapter: ProviderAdapter = {
  id: "codex-agent",
  label: "Codex 本机智能体",
  capability: "text",
  execution: "sync",
  validate() {
    // Codex 使用当前桌面/CLI 登录态，不接收也不存储第三方 API 密钥。
    return [];
  },
  modelSuggestions: ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-astra"],
  configFields: [
    { key: "codexExecutable", label: "Codex CLI 绝对路径", help: "留空使用服务配置或 SDK 内置 CLI；仅更换已验证的运行时，不更换模型或供应商" },
    { key: "model", label: "Codex 模型", placeholder: "留空则使用 Codex 默认模型" },
    { key: "reasoningEffort", label: "推理强度", placeholder: "medium / high / xhigh" },
    { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "整集拆镜建议保留 1200000（20 分钟）以上" },
  ],
  run,
};

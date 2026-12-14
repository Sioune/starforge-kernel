import { Codex, type ModelReasoningEffort, type UserInput } from "@openai/codex-sdk";
import { createHash } from "node:crypto";
import { ROOT, get } from "../../db.ts";
import { codexOutputSchemaIssues, codexRunError } from "../codex-output-schema.ts";
import { codexTextRuntimeOptions } from "../codex-text-runtime.ts";
import { codexRuntimeEnv } from "../codex-runtime-env.ts";
import { collectCodexTextExecution, codexTextExecutionIdentity, type CodexTextAttempt } from "../codex-text-execution.ts";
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

  const attempts: CodexTextAttempt[] = [];
  // This records our requested tier, not a claim about the upstream tier used.
  const diagnostics = () => ({ codexServiceTier: "default" as const,
    codexTextExecution: { version: 1, attemptCount: attempts.length, attempts } });
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  try {
    const runtime = codexTextRuntimeOptions(ctx.profile.config), env = codexRuntimeEnv();
    const environmentKey = () => digest(Object.entries(codexRuntimeEnv() ?? process.env).sort(([a], [b]) => a.localeCompare(b)));
    const original = { profile: digest(ctx.profile), request: digest(request), environment: environmentKey() };
    type JobFence = { status: string; attempt: number; capability: string; profile_id: string; target_type: string;
      target_id: string; input_json: string; profile_snapshot_json: string; remote_task_id: string | null; error_json: string | null };
    const currentJob = () => ctx.jobId ? get<JobFence>(`SELECT status,attempt,capability,profile_id,target_type,target_id,
      input_json,profile_snapshot_json,remote_task_id,error_json FROM jobs WHERE id=?`, ctx.jobId) : undefined;
    const job = currentJob();
    const standalone = (() => {
      if (!job || job.status !== "running" || job.capability !== "text" || job.profile_id !== ctx.profile.id
        || job.attempt !== 1 || job.attempt !== ctx.jobAttempt || job.remote_task_id || !/^[\w.:/-]{1,200}$/u.test(model)) return false;
      const stored = JSON.parse(job.input_json) as WorkerRequest;
      return digest(stored) === original.request && digest(JSON.parse(job.profile_snapshot_json)) === original.profile
        && !("pipelineOwner" in (request.options ?? {})) && !("retryOfJobId" in (request.options ?? {}))
        && !("pipelineOwner" in (stored.options ?? {})) && !("retryOfJobId" in (stored.options ?? {}))
        && !("retryOfJobId" in stored);
    })();
    const maximum = standalone ? 3 : 1;
    const identity = { model: /^[\w.:/-]{1,200}$/u.test(model) ? model : null,
      executableMode: runtime.codexPathOverride ? "explicit" as const : "bundled" as const,
      executableKey: digest(runtime.codexPathOverride ?? "sdk-bundled") };
    const unchanged = () => digest(ctx.profile) === original.profile && digest(request) === original.request
      && environmentKey() === original.environment && JSON.stringify(currentJob()) === JSON.stringify(job);
    let originalIdentity: string | null = null, lastFailure: AdapterResult<SyncOutput> | null = null;
    for (let attempt = 1; attempt <= maximum; attempt++) {
      if (ctx.signal.aborted) return { ok: false, error: { ...codexRunError("aborted", true), raw: diagnostics() } };
      // Background text work must not inherit desktop Fast/priority preferences.
      // CLI --config overrides leave the user's global configuration untouched.
      const codex = new Codex({ ...runtime, env, config: { service_tier: "default" } });
      // The pinned SDK's resolved executable covers explicit and bundled modes.
      // If a future SDK hides/changes this field, only the additional reconnect
      // is disabled. The original call still follows the normal SDK contract.
      const executable = (codex as unknown as { exec?: { executablePath?: unknown } }).exec?.executablePath;
      const currentIdentity = standalone ? codexTextExecutionIdentity(executable, process.env, undefined, localImages) : null;
      if (attempt === 1) originalIdentity = currentIdentity;
      else if (!currentIdentity || currentIdentity !== originalIdentity || !unchanged()) return lastFailure!;
      // A fresh thread per execution avoids appending the same prompt to a failed
      // thread. The previous native generator must settle before this loop repeats.
      const events = async function* () {
        const thread = codex.startThread({
          ...(model ? { model } : {}), ...(effort ? { modelReasoningEffort: effort } : {}),
          workingDirectory: ROOT, sandboxMode: "read-only", approvalPolicy: "never",
          networkAccessEnabled: false, webSearchMode: "disabled", skipGitRepoCheck: true,
        });
        const streamed = await thread.runStreamed(input, {
          ...(options.codexOutputSchema ? { outputSchema: options.codexOutputSchema } : {}), signal: ctx.signal,
        });
        yield* streamed.events;
      };
      const turn = await collectCodexTextExecution(events(), { attempt, ...identity }, ctx.signal);
      attempts.push(turn.diagnostic);
      if (turn.diagnostic.status === "succeeded" && turn.response.trim()) return {
        ok: true, output: { kind: "text", text: turn.response }, meta: {
          codexThreadId: turn.diagnostic.threadId,
          ...(runtime.codexPathOverride ? { codexExecutable: runtime.codexPathOverride } : {}),
          usage: turn.usage, ...diagnostics(),
        },
      };
      const failure = codexRunError(turn.error ?? "Codex 流结束但没有完整完成回执", ctx.signal.aborted);
      lastFailure = { ok: false, error: { ...failure, raw: diagnostics(),
        ...(maximum === 3 && attempt === maximum && turn.diagnostic.retryEligible ? {
          message: `Codex 本次任务执行已达 ${attempt} 次，服务仍返回 429；原任务和已有成果已保留，未取得有效响应。`,
        } : {}) } };
      if (attempt < maximum && turn.diagnostic.retryEligible && !ctx.signal.aborted && originalIdentity && unchanged()) continue;
      if (turn.diagnostic.status === "succeeded") return { ok: false, error: {
        code: "CODEX_EMPTY_RESPONSE", message: "Codex 没有返回可用内容", raw: diagnostics(),
      } };
      return lastFailure;
    }
    throw new Error("Codex execution budget exhausted");
  } catch (error) {
    return { ok: false, error: { ...codexRunError(error, ctx.signal.aborted), raw: diagnostics() } };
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
  modelSuggestions: ["gpt-6.3-astra", "gpt-6-astra", "gpt-6.1-terra"],
  configFields: [
    { key: "codexExecutable", label: "Codex CLI 绝对路径", help: "留空使用服务配置或 SDK 内置 CLI；仅更换已验证的运行时，不更换模型或供应商" },
    { key: "model", label: "Codex 模型", placeholder: "留空则使用 Codex 默认模型" },
    { key: "reasoningEffort", label: "推理强度", placeholder: "medium / high / xhigh" },
    { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "整集拆镜建议保留 1200000（20 分钟）以上" },
  ],
  run,
};

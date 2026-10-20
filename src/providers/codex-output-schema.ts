/** Check the strict object contract before starting a local Codex process.
 * Do not silently rewrite optional fields: null/empty values must be designed
 * by the owning workflow, not invented by the transport adapter.
 */
export function codexOutputSchemaIssues(schema: unknown): string[] {
  const issues: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      issues.push(`${path}: schema 必须为对象`);
      return;
    }
    const node = value as Record<string, unknown>;
    const objectType = node.type === "object" || (Array.isArray(node.type) && node.type.includes("object"));
    if (objectType || node.properties !== undefined) {
      if (!node.properties || typeof node.properties !== "object" || Array.isArray(node.properties)) {
        issues.push(`${path}: 缺少 properties 对象`);
      } else {
        const keys = Object.keys(node.properties);
        const required = node.required;
        if (!Array.isArray(required) || required.some(key => typeof key !== "string")) {
          issues.push(`${path}: required 必须是包含所有属性名的数组`);
        } else {
          const missing = keys.filter(key => !required.includes(key));
          const extra = required.filter(key => !keys.includes(key));
          if (missing.length) issues.push(`${path}: required 缺少 ${missing.join(", ")}`);
          if (extra.length) issues.push(`${path}: required 包含未知属性 ${extra.join(", ")}`);
        }
      }
      if (node.additionalProperties !== false) issues.push(`${path}: additionalProperties 必须为 false`);
    }
    for (const group of ["properties", "$defs", "definitions"] as const) {
      const entries = node[group];
      if (entries && typeof entries === "object" && !Array.isArray(entries))
        for (const [key, child] of Object.entries(entries)) visit(child, `${path}.${group}.${key}`);
    }
    if (node.items !== undefined) visit(node.items, `${path}.items`);
    for (const group of ["anyOf", "oneOf", "allOf"] as const)
      if (Array.isArray(node[group])) node[group].forEach((child, index) => visit(child, `${path}.${group}[${index}]`));
  };
  visit(schema, "$");
  return issues;
}

/** Also recognizes the exact legacy error text without rewriting old receipts. */
export function codexConfigurationError(error: unknown): { code: string; retryable: false; message: string } | undefined {
  const message = String(error);
  if ((error as { code?: string } | null)?.code === "CODEX_RUNTIME_UNAVAILABLE" || /Codex (?:文本)?运行时路径无效/iu.test(message))
    return { code: "CODEX_RUNTIME_UNAVAILABLE", retryable: false, message };
  if (/not supported when using Codex with a ChatGPT account|unsupported_model|model_not_found/iu.test(message))
    return { code: "CODEX_MODEL_UNAVAILABLE", retryable: false,
      message: `Codex 当前运行时/账号不支持所选模型。这是运行配置问题，不是资产内容失败；保留原稿和候选，不消耗内容修复次数，也不自动切换供应商。原始错误：${message}` };
  return undefined;
}

/** Current provider errors only. An old reconnect's 429 cannot override a
 * concrete authentication/configuration failure in the final diagnostic. */
export function isCodexRateLimitError(error: { code?: unknown; message?: unknown } | undefined): boolean {
  if (!error) return false;
  const code = typeof error.code === "string" ? error.code : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (["CODEX_MODEL_UNAVAILABLE", "CODEX_RUNTIME_UNAVAILABLE", "CODEX_INVALID_OUTPUT_SCHEMA"].includes(code)
    || codexConfigurationError(message) || /invalid_json_schema/iu.test(message)
    || /\b(?:401|403)\b|unauthorized|forbidden|authentication[ _-]*(?:failed|required)|login required|expired (?:session|token)|invalid (?:api[ _-]*key|authentication)/iu.test(message)) return false;
  if (code === "CODEX_RATE_LIMITED") return true;
  if (code && code !== "CODEX_RUN_FAILED") return false;
  return /\b429\b|\btoo[\s_-]*many[\s_-]*requests\b/iu.test(message);
}

export function codexRunError(error: unknown, timedOut: boolean) {
  const message = String(error);
  const configuration = codexConfigurationError(error);
  if (configuration) return configuration;
  if (/invalid_json_schema/iu.test(message)) return {
    code: "CODEX_INVALID_OUTPUT_SCHEMA", retryable: false,
    message: `Codex 输出格式定义无效（程序配置错误），重复执行不会修复；请修正 schema 后再续跑：${message}`,
  };
  if (!timedOut && isCodexRateLimitError({ code: (error as { code?: unknown } | null)?.code, message })) return {
    code: "CODEX_RATE_LIMITED", retryable: true,
    message: "Codex 上游限流，暂时无法完成此次核验或文本任务；原输入和候选保留，账号冷却后只重试原步骤，不据此重新生图。",
    rateLimit: { nextCheckAt: new Date(Date.now() + 60_000).toISOString() },
  };
  return { code: timedOut ? "CODEX_TIMEOUT" : "CODEX_RUN_FAILED", retryable: true,
    message: timedOut ? "Codex 任务超过本机等待时限，已停止。可在供应商组合中调大等待超时。"
      : `Codex 任务未能启动或执行：${message}` };
}

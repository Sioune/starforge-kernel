import { codexTextDiagnostic } from "./codex-text-execution.ts";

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

export function codexRunError(error: unknown, timedOut: boolean) {
  const message = String(error);
  const configuration = codexConfigurationError(error);
  if (configuration) return configuration;
  if (/invalid_json_schema/iu.test(message)) return {
    code: "CODEX_INVALID_OUTPUT_SCHEMA", retryable: false,
    message: `Codex 输出格式定义无效（程序配置错误），重复执行不会修复；请修正 schema 后再续跑：${message}`,
  };
  // 账号/凭据被拒绝：需要人工检查登录与账号，自动重试只会重复失败。
  if (!timedOut && codexTextDiagnostic(error) === "AUTHENTICATION") return {
    code: "CODEX_RUN_FAILED", retryable: false,
    message: `Codex 登录或账号凭据被拒绝，需要人工检查账号；保留原任务，不自动重复执行：${message}`,
  };
  // 额度用尽：技术性限额，恢复后应自动接续，不应把整条自动化按成需要人工。
  if (!timedOut && codexTextDiagnostic(error) === "QUOTA") return {
    code: "CODEX_RUN_FAILED", retryable: true,
    message: `Codex 本次额度已用尽；保留原任务，将按退避自动重试（额度恢复后自动继续，无需人工）：${message}`,
  };
  if (!timedOut && codexTextDiagnostic(error) === "HTTP_429") return {
    code: "CODEX_RUN_FAILED", retryable: true,
    message: "Codex 请求未获得有效响应（服务返回 429），原任务和已有成果已保留。",
  };
  return { code: timedOut ? "CODEX_TIMEOUT" : "CODEX_RUN_FAILED", retryable: true,
    message: timedOut ? "Codex 任务超过本机等待时限，已停止。可在供应商组合中调大等待超时。"
      : `Codex 任务未能启动或执行：${message}` };
}

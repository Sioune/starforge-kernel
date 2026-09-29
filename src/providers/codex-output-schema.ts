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

export function codexRunError(error: unknown, timedOut: boolean) {
  const message = String(error);
  if (/invalid_json_schema/iu.test(message)) return {
    code: "CODEX_INVALID_OUTPUT_SCHEMA", retryable: false,
    message: `Codex 输出格式定义无效（程序配置错误），重复执行不会修复；请修正 schema 后再续跑：${message}`,
  };
  return { code: timedOut ? "CODEX_TIMEOUT" : "CODEX_RUN_FAILED", retryable: true,
    message: timedOut ? "Codex 任务超过本机等待时限，已停止。可在供应商组合中调大等待超时。"
      : `Codex 任务未能启动或执行：${message}` };
}

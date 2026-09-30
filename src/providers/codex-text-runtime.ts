import { isAbsolute } from "node:path";
import { statSync } from "node:fs";

/** An explicitly validated local CLI may be newer than the SDK's bundled CLI.
 * Never change the model, account or provider to hide a runtime incompatibility. */
export function codexTextRuntimeOptions(config: Record<string, unknown>, env = process.env): { codexPathOverride?: string } {
  const configured = typeof config.codexExecutable === "string" && config.codexExecutable.trim()
    ? config.codexExecutable.trim() : env.KERNEL_CODEX_TEXT_EXECUTABLE?.trim();
  if (!configured) return {};
  let file = false;
  try { file = statSync(configured).isFile(); } catch { /* report configuration, never fall back */ }
  if (!isAbsolute(configured) || !file) throw Object.assign(
    new Error(`Codex 运行时路径无效：${configured}。请配置已验证的 CLI 绝对路径；不会退回旧运行时或更换模型。`),
    { code: "CODEX_RUNTIME_UNAVAILABLE" });
  return { codexPathOverride: configured };
}

/** Image execution has its own explicitly validated runtime; never silently borrow
 * a text executable or change the selected model/account. */
export function codexImageRuntimeOptions(config: Record<string, unknown>, env = process.env): { codexPathOverride?: string } {
  return codexTextRuntimeOptions(config, { ...env, KERNEL_CODEX_TEXT_EXECUTABLE: env.KERNEL_CODEX_IMAGE_EXECUTABLE });
}

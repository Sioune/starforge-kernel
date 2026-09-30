/** Both the SDK JSON stream and app-server thread/read can carry the native
 * image item. Never infer success from a saved path, an agent message or a
 * terminal turn alone; a provider failure always wins over a partial file. */
export function nativeCodexImageEvidence(value: unknown): { completed: boolean; blockedReason?: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.type !== "image_generation" && item.type !== "imageGeneration") return null;
  const failure = item.failure ?? item.error;
  if (item.status === "failed" || (failure !== undefined && failure !== null)) {
    const detail = typeof failure === "string" ? failure : failure && typeof failure === "object" && !Array.isArray(failure)
      ? (failure as Record<string, unknown>).message : undefined;
    return { completed: false, blockedReason: typeof detail === "string" && detail.trim()
      ? detail : "原内置图像工具明确失败，不能把部分图片当成功成果" };
  }
  const hasResult = typeof item.result === "string" && item.result.trim().length > 0;
  const savedPath = item.savedPath ?? item.saved_path;
  const hasSavedPath = typeof savedPath === "string" && savedPath.trim().length > 0;
  return { completed: item.status === "completed" && (hasResult || hasSavedPath) };
}

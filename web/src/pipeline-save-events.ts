/** Polling endpoints do not represent a new save. Successful user writes refresh
 * task-center status immediately; rejected/unknown writes never imply success. */
export function pipelineSaveAffectsStatus(method: string, path: string): boolean {
  if (!["POST", "PATCH", "PUT", "DELETE"].includes(method)) return false;
  if (/\/(?:codex|status|preview)(?:\/|$)/u.test(path)) return false;
  return /^\/api\/(?:shots|asset-items|rejections)\//u.test(path)
    || /^\/api\/episodes\/[^/]+\/pipeline\//u.test(path);
}

export function notifyPipelineSave(method: string, path: string): void {
  if (typeof window !== "undefined" && pipelineSaveAffectsStatus(method, path))
    window.dispatchEvent(new Event("starforge:pipeline-changed"));
}

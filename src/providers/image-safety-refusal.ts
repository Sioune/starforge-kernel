/** Classify an explicit provider response, never the submitted prompt or a missing file alone. */
export function isSelfHarmExecutionImageRefusal(response: string): boolean {
  return response.split(/[。！!\n]/u).some((sentence) =>
    /自伤|自残|行刑/u.test(sentence)
    && /(?:图像|图片|生图).{0,6}安全(?:系统|策略|审核)/u.test(sentence)
    && /(?:被|遭|已被|已遭).{0,12}(?:拦截|拒绝)|(?:安全系统|安全策略|安全审核).{0,8}(?:拦截|拒绝)/u.test(sentence)
    && !/(?:未|没有|并未|不会|不曾).{0,4}(?:被|遭|拦截|拒绝)|未触发/u.test(sentence));
}

export function missingCodexImageError(threadId: string, response: string) {
  const refused = isSelfHarmExecutionImageRefusal(response);
  return {
    code: refused ? "IMAGE_SAFETY_REFUSED" : "CODEX_IMAGE_FILE_MISSING",
    // Keep the complete provider evidence; a refusal near the end must not disappear.
    message: refused
      ? `生图模型明确拒绝自伤或行刑画面，原提示词不得自动重试。Codex 返回：${response}`
      : `Codex 已结束，但没有在 generated_images/${threadId} 找到图片。${response ? ` Codex 返回：${response}` : ""}`,
    retryable: false,
  };
}

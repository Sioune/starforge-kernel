/** Codex CLI emits these transport notices on the existing stream before retrying.
 * They are not turn.failed; closing the iterator here kills that same CLI turn. */
export function codexReconnectNotice(message: string): { attempt: number; total: number } | null {
  const match = /^Reconnecting\.\.\.\s+(\d+)\/(\d+)\s+\([\s\S]+\)$/u.exec(message.trim());
  if (!match) return null;
  const attempt = Number(match[1]), total = Number(match[2]);
  return Number.isSafeInteger(attempt) && Number.isSafeInteger(total) && attempt >= 1 && attempt <= total && total <= 100
    ? { attempt, total } : null;
}

/** Persist bounded diagnostics without credential-bearing headers/query values. */
export function codexDiagnosticMessage(error: unknown): string {
  return String(error).replace(/Bearer\s+[^\s"']+/giu, "Bearer [redacted]")
    .replace(/((?:access_token|api_key|token|authorization)\s*[=:]\s*)[^\s&,"']+/giu, "$1[redacted]")
    .slice(0, 2000);
}

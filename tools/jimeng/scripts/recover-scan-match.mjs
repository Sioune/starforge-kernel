/**
 * 恢复扫描的匹配逻辑（纯函数，便于单测）。
 *
 * 目标：在即梦某个会话里判断"这条已付费记录是不是本任务的视频"。
 * 只用可核对证据：
 * 1) 提示词里的镜头专属标记（场景段标题、参考图编号/名称）出现得越多越可信；
 * 2) 任务提示词与记录文本的最长公共子串越长越可信；
 * 3) 记录必须真的带视频。
 * 不做"看起来差不多"的猜测：分数低于阈值一律返回 null。
 */

export const RECOVER_MATCH_MIN_SCORE = 60;

export function normalizeScanText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .toLowerCase();
}

/** 提取提示词里的镜头专属标记：图N：REF-xx / P-xxx / S-xxx，以及【…】段标题。 */
export function promptMarkers(prompt) {
  const text = String(prompt ?? "");
  const markers = new Set();
  for (const match of text.matchAll(/图(?:片)?\s*\d+\s*[:：]\s*([A-Za-z0-9][A-Za-z0-9\-_]{4,})/gu)) {
    markers.add(normalizeScanText(match[1]));
  }
  for (const match of text.matchAll(/【([^】]{2,24})】/gu)) {
    const value = normalizeScanText(match[1]);
    if (value.length >= 2) markers.add(value);
  }
  return [...markers];
}

function longestCommonSubstringLength(left, right) {
  if (!left || !right) return 0;
  const a = Array.from(left);
  const b = Array.from(right);
  let previous = new Uint16Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Uint16Array(b.length + 1);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        current[j] = previous[j - 1] + 1;
        if (current[j] > best) best = current[j];
      }
    }
    previous = current;
  }
  return best;
}

/** 给一条记录文本打分；recordHasVideo 为 false 时永远不匹配。 */
export function scoreRecordAgainstPrompt(prompt, recordText, { recordHasVideo, minScore = RECOVER_MATCH_MIN_SCORE } = {}) {
  if (!recordHasVideo) return null;
  const record = normalizeScanText(recordText);
  if (record.length < 8) return null;
  const markers = promptMarkers(prompt).filter(marker => marker.length >= 4);
  const matched = markers.filter(marker => record.includes(marker));
  const longestRun = longestCommonSubstringLength(normalizeScanText(prompt), record);
  const markerScore = markers.length ? Math.round((matched.length / markers.length) * 55) : 0;
  const runScore = Math.min(45, Math.round(longestRun * 0.9));
  const score = markerScore + runScore;
  if (score < minScore) return null;
  return {
    score,
    matchedMarkers: matched.length,
    totalMarkers: markers.length,
    longestRun,
    reason: `标记 ${matched.length}/${markers.length}，最长公共片段 ${longestRun} 字`,
  };
}

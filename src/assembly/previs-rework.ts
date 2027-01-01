import { all, fromJson, get } from "../db.ts";
import { getEpisode, getShot, listShots, selectedAssets, type Shot } from "../domain.ts";
import { getAssembly } from "./assembly.ts";
import {
  getEpisodeCausality,
  type CausalityCue,
  type CausalityNode,
} from "../narrative/story-causality.ts";
import { buildEpisodePrevisCanvas, inspectPrevisContinuityRisks } from "../previs/director-previs.ts";
import type { PrevisProtectionZone, PrevisRisk } from "../shared/previs-model.ts";

export type AssemblyPrevisRisk = Omit<PrevisRisk, "kind"> & {
  kind: PrevisRisk["kind"] | "protection";
  shotId?: string;
  clipId?: string;
  assemblyStartMs?: number;
  protected?: boolean;
  jumpHref?: string;
  protectionStatus?: AssemblyProtectionZoneStatus;
  protectionZoneId?: string;
};

export type AssemblyPrevisSuggestion = {
  id: string;
  kind: "continuity-risk" | "causality-gap" | "insert-shot" | "repair-shot" | "keep-protected";
  severity: "info" | "warning" | "error";
  message: string;
  fix: string;
  shotId?: string;
  shotCode?: string;
  clipId?: string;
  assemblyStartMs?: number;
  jumpHref?: string;
  protected?: boolean;
  insertAfterShotCode?: string;
  regenerate?: {
    shotId: string;
    capability: "video";
    requiresExplicitConfirmation: true;
    note: string;
  };
};

export type AssemblyVersionClip = {
  clipId: string;
  shotId: string;
  shotCode: string;
  title: string;
  sourceInMs: number;
  sourceOutMs: number;
  speed: number;
  transitionIn: { type: string; durationMs: number };
  assetId: string;
  effectiveDurationMs: number;
};

export type AssemblyVersionEntry = {
  id: string;
  label: string;
  isCurrent: boolean;
  reason: string;
  status: string;
  createdAt: string;
  clipCount: number;
  totalDurationMs: number;
  clips: AssemblyVersionClip[];
};

export type AssemblyVersionChange = {
  kind: "added" | "removed" | "changed" | "reordered";
  clipId: string;
  shotId: string;
  shotCode: string;
  title: string;
  detail: string;
};

export type AssemblyVersionDiff = {
  fromId: string;
  toId: string;
  fromLabel: string;
  toLabel: string;
  changes: AssemblyVersionChange[];
  summary: { added: number; removed: number; changed: number; reordered: boolean };
};

export type AssemblyProtectionZoneStatus =
  | "preserved"
  | "partially-trimmed"
  | "trimmed"
  | "shot-missing"
  | "shot-excluded";

export type AssemblyPrevisProtectionZone = PrevisProtectionZone & {
  clipId: string;
  shotId: string;
  assemblyStartMs: number;
  assemblyEndMs: number;
  /** 原始预演保护区 id（片段 id 仍保留在 id 字段）。 */
  zoneId: string;
  /** 当前片段里实际保留的源时间区间。 */
  sourceStartMs: number;
  sourceEndMs: number;
  /** 保护区映射到源视频后的完整区间。 */
  zoneSourceStartMs: number;
  zoneSourceEndMs: number;
  status: AssemblyProtectionZoneStatus;
  preserved: boolean;
  trimmed: boolean;
  coverageRatio: number;
  manual: boolean;
  clipStartMs: number;
  clipEndMs: number;
};

export type AssemblyProtectionLoss = {
  id: string;
  zoneId: string;
  shotId: string;
  shotCode: string;
  kind: PrevisProtectionZone["kind"];
  reason: string;
  status: "partially-trimmed" | "trimmed" | "shot-missing" | "shot-excluded";
  zoneSourceStartMs: number;
  zoneSourceEndMs: number;
  missingSourceRanges: Array<{ startMs: number; endMs: number }>;
  preservedSourceRanges: Array<{ startMs: number; endMs: number }>;
  coverageRatio: number;
  manual: boolean;
};

export type AssemblyPrevisReview = {
  assemblyId: string;
  episodeId: string;
  dramaId: string;
  generatedAt: string;
  risks: AssemblyPrevisRisk[];
  suggestions: AssemblyPrevisSuggestion[];
  protectionZones: AssemblyPrevisProtectionZone[];
  /** 保护区被裁或整镜缺失/排除的记录；不会伪装成已完整保留。 */
  protectionLosses: AssemblyProtectionLoss[];
  /** 预演画布里人工勾选保护的镜头编号，自动剪辑必须跳过这些镜头的删改。 */
  manuallyProtectedShotCodes: string[];
  versions: AssemblyVersionEntry[];
  defaultDiff: AssemblyVersionDiff | null;
  safety: {
    noAutomaticSpend: true;
    noConfirmedAssetOverwrite: true;
    edlNonDestructive: true;
    note: string;
  };
};

function parseEdl(raw: string): { clips: Array<Record<string, unknown>>; excludedShotIds: string[] } {
  const parsed = fromJson<Record<string, unknown>>(raw, {});
  return {
    clips: Array.isArray(parsed.clips)
      ? (parsed.clips as unknown[]).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      : [],
    excludedShotIds: Array.isArray(parsed.excludedShotIds)
      ? [...new Set(parsed.excludedShotIds.map(String).filter(Boolean))]
      : [],
  };
}

function safeTransition(value: unknown): { type: string; durationMs: number } {
  const item = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const type = item.type === "fade" ? "fade" : "hard-cut";
  const durationMs = Math.max(0, Number(item.durationMs ?? 0) || 0);
  return { type, durationMs: type === "fade" ? durationMs : 0 };
}

function finiteNumber(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function normalizedSpeed(value: unknown): number {
  return Math.max(0.25, Math.min(4, finiteNumber(value, 1) || 1));
}

function clipSourceIn(row: Record<string, unknown>): number {
  return Math.max(0, finiteNumber(row.sourceInMs, 0));
}

function clipSourceOut(row: Record<string, unknown>): number {
  return Math.max(0, finiteNumber(row.sourceOutMs, 0));
}

function clipEffectiveMs(row: Record<string, unknown>): number {
  const speed = normalizedSpeed(row.speed);
  return Math.max(0, clipSourceOut(row) - clipSourceIn(row)) / speed;
}

function summarizeClips(clips: Array<Record<string, unknown>>): AssemblyVersionClip[] {
  return clips.map((clip, index) => {
    const shotId = String(clip.shotId ?? "");
    const shot = shotId ? getShot(shotId) : undefined;
    const speed = normalizedSpeed(clip.speed);
    return {
      clipId: String(clip.id ?? `clip-${index + 1}`),
      shotId,
      shotCode: shot?.code ?? "已删除分镜",
      title: shot?.title ?? "已删除分镜",
      sourceInMs: clipSourceIn(clip),
      sourceOutMs: clipSourceOut(clip),
      speed,
      transitionIn: safeTransition(clip.transitionIn),
      assetId: String(clip.assetId ?? ""),
      effectiveDurationMs: clipEffectiveMs({ ...clip, speed }),
    };
  });
}

export function listAssemblyVersionEntries(assemblyId: string): AssemblyVersionEntry[] {
  const current = getAssembly(assemblyId);
  if (!current) return [];
  const history = all<{ id: string; title: string; edl_json: string; status: string; reason: string; created_at: string }>(
    `SELECT id,title,edl_json,status,reason,created_at FROM assembly_edl_history
      WHERE assembly_id=? ORDER BY created_at DESC, id DESC LIMIT 30`, assemblyId,
  );
  const entries: AssemblyVersionEntry[] = [];
  const currentClips = summarizeClips(parseEdl(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", assemblyId)?.edl_json ?? "{}").clips);
  entries.push({
    id: "current", label: "当前剪辑", isCurrent: true, reason: "当前 EDL",
    status: current.status, createdAt: current.updatedAt,
    clipCount: currentClips.length,
    totalDurationMs: currentClips.reduce((sum, clip) => sum + clip.effectiveDurationMs, 0),
    clips: currentClips,
  });
  for (const row of history) {
    const clips = summarizeClips(parseEdl(row.edl_json).clips);
    const reason = String(row.reason ?? "").trim();
    entries.push({
      id: row.id,
      label: `历史版本 · ${reason || "手动/自动保存前"}`,
      isCurrent: false, reason,
      status: String(row.status ?? "draft"), createdAt: String(row.created_at ?? ""),
      clipCount: clips.length,
      totalDurationMs: clips.reduce((sum, clip) => sum + clip.effectiveDurationMs, 0),
      clips,
    });
  }
  return entries;
}

export function compareAssemblyVersionDiff(
  versions: AssemblyVersionEntry[],
  fromId: string,
  toId: string,
): AssemblyVersionDiff | null {
  const from = versions.find((version) => version.id === fromId);
  const to = versions.find((version) => version.id === toId);
  if (!from || !to) return null;
  const fromMap = new Map(from.clips.map((clip) => [clip.clipId, clip]));
  const toMap = new Map(to.clips.map((clip) => [clip.clipId, clip]));
  const changes: AssemblyVersionChange[] = [];
  for (const clip of to.clips) {
    const before = fromMap.get(clip.clipId);
    if (!before) {
      changes.push({
        kind: "added", clipId: clip.clipId, shotId: clip.shotId, shotCode: clip.shotCode, title: clip.title,
        detail: `新增片段 ${(clip.effectiveDurationMs / 1000).toFixed(1)} 秒（源 ${(clip.sourceInMs / 1000).toFixed(1)}–${(clip.sourceOutMs / 1000).toFixed(1)}s，${clip.speed}×）`,
      });
      continue;
    }
    const diffs: string[] = [];
    if (before.shotId !== clip.shotId) {
      diffs.push(`替换分镜 ${before.shotCode} → ${clip.shotCode}`);
    }
    if (before.sourceInMs !== clip.sourceInMs || before.sourceOutMs !== clip.sourceOutMs) {
      diffs.push(`源区间 ${(before.sourceInMs / 1000).toFixed(2)}–${(before.sourceOutMs / 1000).toFixed(2)}s → ${(clip.sourceInMs / 1000).toFixed(2)}–${(clip.sourceOutMs / 1000).toFixed(2)}s`);
    }
    if (before.speed !== clip.speed) diffs.push(`有效速度 ${before.speed}× → ${clip.speed}×`);
    if (Math.abs(before.effectiveDurationMs - clip.effectiveDurationMs) > 0.001) {
      diffs.push(`有效时长 ${(before.effectiveDurationMs / 1000).toFixed(2)}s → ${(clip.effectiveDurationMs / 1000).toFixed(2)}s`);
    }
    if (before.assetId !== clip.assetId) diffs.push(`替换/更换了优选视频素材（${before.assetId || "无"} → ${clip.assetId || "无"}）`);
    if (before.transitionIn.type !== clip.transitionIn.type || before.transitionIn.durationMs !== clip.transitionIn.durationMs) {
      diffs.push(`入场转场 ${before.transitionIn.type}/${before.transitionIn.durationMs}ms → ${clip.transitionIn.type}/${clip.transitionIn.durationMs}ms`);
    }
    if (diffs.length) {
      changes.push({
        kind: "changed", clipId: clip.clipId, shotId: clip.shotId, shotCode: clip.shotCode, title: clip.title,
        detail: diffs.join("；"),
      });
    }
  }
  for (const clip of from.clips) {
    if (!toMap.has(clip.clipId)) {
      changes.push({
        kind: "removed", clipId: clip.clipId, shotId: clip.shotId, shotCode: clip.shotCode, title: clip.title,
        detail: `移除片段（原 ${(clip.effectiveDurationMs / 1000).toFixed(1)} 秒）`,
      });
    }
  }
  const fromOrder = from.clips.map((clip) => clip.clipId).filter((id) => toMap.has(id));
  const toOrder = to.clips.map((clip) => clip.clipId).filter((id) => fromMap.has(id));
  const reordered = fromOrder.length === toOrder.length && fromOrder.some((id, index) => id !== toOrder[index]);
  if (reordered) {
    const firstDiff = fromOrder.findIndex((id, index) => id !== toOrder[index]);
    const clip = to.clips.find((item) => item.clipId === toOrder[firstDiff]);
    changes.push({
      kind: "reordered", clipId: clip?.clipId ?? toOrder[firstDiff] ?? "", shotId: clip?.shotId ?? "",
      shotCode: clip?.shotCode ?? "", title: clip?.title ?? "",
      detail: `片段顺序发生变化（例如 ${clip?.shotCode ?? "片段"} 从第 ${fromOrder.indexOf(toOrder[firstDiff]!) + 1} 位移动到第 ${firstDiff + 1} 位）`,
    });
  }
  return {
    fromId, toId, fromLabel: from.label, toLabel: to.label, changes,
    summary: {
      added: changes.filter((item) => item.kind === "added").length,
      removed: changes.filter((item) => item.kind === "removed").length,
      changed: changes.filter((item) => item.kind === "changed").length,
      reordered,
    },
  };
}

type TimelineClip = {
  clip: Record<string, unknown>;
  clipId: string;
  shotId: string;
  startMs: number;
  endMs: number;
  effectiveMs: number;
  sourceInMs: number;
  sourceOutMs: number;
  speed: number;
};

function assemblyClipTimeline(clips: Array<Record<string, unknown>>): TimelineClip[] {
  let cursor = 0;
  return clips.map((clip, index) => {
    const effectiveMs = clipEffectiveMs(clip);
    const sourceInMs = clipSourceIn(clip);
    const sourceOutMs = clipSourceOut(clip);
    const speed = normalizedSpeed(clip.speed);
    const transition = safeTransition(clip.transitionIn);
    // 与真实渲染的 xfade 一致：只对 >=80ms 的溶解做重叠，且重叠不超过前后可用时长。
    const requestedOverlap = transition.type === "fade" ? transition.durationMs : 0;
    let overlap = 0;
    if (requestedOverlap >= 80 && cursor > 0 && effectiveMs > 0) {
      const fade = Math.min(requestedOverlap, cursor / 2, effectiveMs / 2);
      if (fade >= 80) overlap = fade;
    }
    const startMs = Math.max(0, cursor - overlap);
    const endMs = startMs + effectiveMs;
    cursor = endMs;
    return {
      clip, clipId: String(clip.id ?? `clip-${index + 1}`), shotId: String(clip.shotId ?? ""),
      startMs, endMs, effectiveMs, sourceInMs, sourceOutMs, speed,
    };
  });
}

function roundMs(value: number): number {
  return Math.round(value);
}

type SourceRange = { startMs: number; endMs: number };

function mergeSourceRanges(ranges: SourceRange[]): SourceRange[] {
  const sorted = ranges
    .filter((range) => Number.isFinite(range.startMs) && Number.isFinite(range.endMs) && range.endMs > range.startMs)
    .slice()
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: SourceRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (!last || range.startMs > last.endMs + 0.5) {
      merged.push({ ...range });
    } else if (range.endMs > last.endMs) {
      last.endMs = range.endMs;
    }
  }
  return merged;
}

function subtractSourceRanges(full: SourceRange, covered: SourceRange[]): SourceRange[] {
  const merged = mergeSourceRanges(covered);
  const missing: SourceRange[] = [];
  let cursor = full.startMs;
  for (const range of merged) {
    if (range.startMs > cursor + 0.5) missing.push({ startMs: cursor, endMs: Math.min(range.startMs, full.endMs) });
    cursor = Math.max(cursor, range.endMs);
    if (cursor >= full.endMs - 0.5) break;
  }
  if (cursor < full.endMs - 0.5) missing.push({ startMs: cursor, endMs: full.endMs });
  return missing.filter((range) => range.endMs - range.startMs > 0.5);
}

function previsZoneIsActive(
  zone: PrevisProtectionZone,
  plan: ReturnType<typeof getEpisodeCausality>["plan"],
  stale: boolean,
): boolean {
  // 人工保护与表演推导的无声反应保护区始终有效。
  if (zone.id.startsWith("zone:manual:") || zone.id.startsWith("zone:shot:")) return true;
  // 旧派生/已过期因果计划只作参考，不应把每一镜都永久锁死。
  if (plan.derived || stale) return false;
  const rest = zone.id.startsWith("zone:") ? zone.id.slice("zone:".length) : zone.id;
  const node = plan.nodes.find((candidate) => rest.startsWith(`${candidate.id}:${zone.shotCode}:`))
    ?? (() => {
      const marker = `:${zone.shotCode}:`;
      const index = rest.indexOf(marker);
      const nodeId = index >= 0 ? rest.slice(0, index) : rest;
      return plan.nodes.find((candidate) => candidate.id === nodeId);
    })();
  if (node?.derived === true) return false;
  return true;
}

function sourceTimeToAssemblyMs(item: TimelineClip, sourceMs: number): number {
  const offsetMs = Math.max(0, Math.min(item.effectiveMs, (sourceMs - item.sourceInMs) / item.speed));
  return item.startMs + offsetMs;
}

type VisibleCausalityOccurrence = {
  nodeId: string;
  cueIndex: number;
  cue: CausalityCue;
  clipId: string;
  shotId: string;
  shotCode: string;
  assemblyStartMs: number;
  assemblyEndMs: number;
  timelineIndex: number;
};

function causalityCueSourceRange(cue: CausalityCue): { startMs: number; endMs: number; point: boolean } {
  const hasStart = typeof cue.startSec === "number" && Number.isFinite(cue.startSec);
  const hasEnd = typeof cue.endSec === "number" && Number.isFinite(cue.endSec);
  if (!hasStart && !hasEnd) {
    // 未标时间时，证据绑定整镜；只要该镜在 EDL 中保留任一片段即可见。
    return { startMs: 0, endMs: Number.POSITIVE_INFINITY, point: false };
  }
  const startMs = Math.max(0, (hasStart ? cue.startSec! : 0) * 1000);
  if (!hasEnd) return { startMs, endMs: startMs, point: true };
  const endMs = Math.max(0, cue.endSec! * 1000);
  if (endMs <= startMs) return { startMs, endMs: startMs, point: true };
  return { startMs, endMs, point: false };
}

function collectVisibleCausalityOccurrences(
  node: CausalityNode,
  timeline: TimelineClip[],
  shotByCode: Map<string, Shot>,
): VisibleCausalityOccurrence[] {
  const occurrences: VisibleCausalityOccurrence[] = [];
  node.cues.forEach((cue, cueIndex) => {
    const shot = shotByCode.get(cue.shotCode);
    if (!shot) return;
    const range = causalityCueSourceRange(cue);
    timeline.forEach((item, timelineIndex) => {
      if (item.shotId !== shot.id) return;
      if (item.sourceOutMs <= item.sourceInMs || item.effectiveMs <= 0) return;
      if (range.point) {
        const point = range.startMs;
        if (point < item.sourceInMs - 1e-6 || point >= item.sourceOutMs - 1e-6) return;
        const assemblyStartMs = sourceTimeToAssemblyMs(item, point);
        occurrences.push({
          nodeId: node.id, cueIndex, cue, clipId: item.clipId,
          shotId: shot.id, shotCode: shot.code,
          assemblyStartMs, assemblyEndMs: assemblyStartMs, timelineIndex,
        });
        return;
      }
      const overlapStart = Math.max(range.startMs, item.sourceInMs);
      const overlapEnd = Math.min(range.endMs, item.sourceOutMs);
      if (overlapEnd - overlapStart <= 1e-6) return;
      occurrences.push({
        nodeId: node.id, cueIndex, cue, clipId: item.clipId,
        shotId: shot.id, shotCode: shot.code,
        assemblyStartMs: sourceTimeToAssemblyMs(item, overlapStart),
        assemblyEndMs: sourceTimeToAssemblyMs(item, overlapEnd),
        timelineIndex,
      });
    });
  });
  return occurrences;
}

function earliestCausalityOccurrence(
  occurrences: VisibleCausalityOccurrence[],
): VisibleCausalityOccurrence | undefined {
  let best: VisibleCausalityOccurrence | undefined;
  for (const occurrence of occurrences) {
    if (!best
      || occurrence.assemblyStartMs < best.assemblyStartMs
      || (occurrence.assemblyStartMs === best.assemblyStartMs && occurrence.timelineIndex < best.timelineIndex)) {
      best = occurrence;
    }
  }
  return best;
}

function causalityCueTimeLabel(cue: CausalityCue): string {
  if (cue.startSec === undefined && cue.endSec === undefined) return "全镜";
  const start = cue.startSec ?? 0;
  if (cue.endSec === undefined) return `${start}s`;
  return `${start}–${cue.endSec}s`;
}

function describeCausalityNodeEvidence(node: CausalityNode): string {
  if (node.cues.length === 0) return `节点 ${node.id}「${node.summary}」`;
  return node.cues.slice(0, 3).map((cue) => {
    const evidence = (cue.evidence || node.summary).trim();
    return `${cue.shotCode} ${causalityCueTimeLabel(cue)}${evidence ? `（${evidence}）` : ""}`;
  }).join("；");
}

/** 总装相邻切点连续性、剧情关键时段/无声反应保护与补镜建议。 */
export function buildAssemblyPrevisReview(assemblyId: string): AssemblyPrevisReview {
  const assembly = getAssembly(assemblyId);
  if (!assembly) throw Object.assign(new Error("总装不存在"), { code: "ASSEMBLY_NOT_FOUND" });
  const row = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", assemblyId);
  const edl = parseEdl(row?.edl_json ?? "{}");
  const timeline = assemblyClipTimeline(edl.clips);
  const excludedShotIds = new Set(edl.excludedShotIds);
  const episode = getEpisode(assembly.episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const allShots = listShots(episode.id);
  const shotById = new Map(allShots.map((shot) => [shot.id, shot]));
  const shotByCode = new Map(allShots.map((shot) => [shot.code, shot]));
  const clipMetaById = new Map(assembly.clips.map((clip) => [clip.id, clip]));
  const timelineShots = timeline.map((item) => {
    const shot = shotById.get(item.shotId);
    return { ...item, shot, shotCode: shot?.code };
  });

  const canvas = buildEpisodePrevisCanvas(episode.id);
  const causality = getEpisodeCausality(episode.id, { deriveIfMissing: true });
  const previsShotByCode = new Map(canvas.animatic.shots.map((shot) => [shot.shotCode, shot]));
  const manualProtectedCodes = new Set(canvas.manual.protectedShotCodes);
  const manualProtectedCodeList = [...manualProtectedCodes];
  const protectionZones: AssemblyPrevisProtectionZone[] = [];
  const protectionLosses: AssemblyProtectionLoss[] = [];
  const usedZoneIds = new Set<string>();
  const usedLossIds = new Set<string>();
  const uniqueId = (base: string, used: Set<string>): string => {
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) candidate = `${base}:${suffix++}`;
    used.add(candidate);
    return candidate;
  };

  // 将预演保护区按源时间、速度、转场、重复片段分割与真实 EDL 顺序映射到当前总装时间线。
  for (const previsShot of canvas.animatic.shots) {
    const matchedShot = shotById.get(previsShot.shotId) ?? shotByCode.get(previsShot.shotCode);
    const shotId = matchedShot?.id ?? previsShot.shotId;
    const shotCode = matchedShot?.code ?? previsShot.shotCode;
    const activeZones = previsShot.protectionZones.filter((zone) =>
      previsZoneIsActive(zone, causality.plan, causality.stale));
    if (activeZones.length === 0) continue;
    const shotTimeline = timelineShots.filter((item) =>
      item.shotId === shotId || (matchedShot && item.shotCode === shotCode));
    const shotExcluded = excludedShotIds.has(shotId) || Boolean(matchedShot && excludedShotIds.has(matchedShot.id));
    const previsDuration = Math.max(1, finiteNumber(previsShot.durationMs, matchedShot?.durationMs ?? 1) || 1);
    for (const zone of activeZones) {
      const manual = zone.id.startsWith("zone:manual:") || manualProtectedCodes.has(zone.shotCode) || manualProtectedCodes.has(shotCode);
      const localStart = Math.max(0, Math.min(previsDuration, finiteNumber(zone.startMs, previsShot.startMs) - previsShot.startMs));
      const localEnd = Math.max(localStart, Math.min(previsDuration, finiteNumber(zone.endMs, previsShot.startMs + previsDuration) - previsShot.startMs));
      let zoneSourceStartMs = localStart;
      let zoneSourceEndMs = localEnd > localStart ? localEnd : Math.min(previsDuration, localStart + 1);
      if (manual) {
        const shotSourceEnd = shotTimeline.reduce((max, item) => {
          const clipMeta = clipMetaById.get(item.clipId);
          const sourceDuration = finiteNumber(clipMeta?.sourceDurationMs, 0);
          return Math.max(max, item.sourceOutMs, sourceDuration);
        }, Math.max(previsDuration, finiteNumber(matchedShot?.durationMs, previsDuration)));
        zoneSourceStartMs = 0;
        zoneSourceEndMs = Math.max(zoneSourceEndMs, shotSourceEnd);
      }
      const zoneRange: SourceRange = { startMs: zoneSourceStartMs, endMs: zoneSourceEndMs };
      if (zoneRange.endMs <= zoneRange.startMs) continue;

      const makeLoss = (
        status: AssemblyProtectionLoss["status"],
        preserved: SourceRange[],
        missing: SourceRange[],
        coverageRatio: number,
      ) => {
        protectionLosses.push({
          id: uniqueId(`loss:${zone.id}:${shotCode}:${status}`, usedLossIds),
          zoneId: zone.id,
          shotId,
          shotCode,
          kind: zone.kind,
          reason: zone.reason,
          status,
          zoneSourceStartMs: roundMs(zoneSourceStartMs),
          zoneSourceEndMs: roundMs(zoneSourceEndMs),
          missingSourceRanges: missing.map((range) => ({ startMs: roundMs(range.startMs), endMs: roundMs(range.endMs) })),
          preservedSourceRanges: preserved.map((range) => ({ startMs: roundMs(range.startMs), endMs: roundMs(range.endMs) })),
          coverageRatio,
          manual,
        });
      };

      if (shotTimeline.length === 0) {
        const status = shotExcluded ? "shot-excluded" : "shot-missing";
        makeLoss(status, [], [{ startMs: zoneSourceStartMs, endMs: zoneSourceEndMs }], 0);
        continue;
      }

      const coveredRanges: SourceRange[] = [];
      const fragments: Array<{
        item: TimelineClip;
        sourceStartMs: number;
        sourceEndMs: number;
        assemblyStartMs: number;
        assemblyEndMs: number;
      }> = [];
      for (const item of shotTimeline) {
        if (item.sourceOutMs <= item.sourceInMs) continue;
        const overlapStart = Math.max(zoneSourceStartMs, item.sourceInMs);
        const overlapEnd = Math.min(zoneSourceEndMs, item.sourceOutMs);
        if (overlapEnd <= overlapStart) continue;
        const offsetStart = Math.max(0, Math.min(item.effectiveMs, (overlapStart - item.sourceInMs) / item.speed));
        const offsetEnd = Math.max(offsetStart, Math.min(item.effectiveMs, (overlapEnd - item.sourceInMs) / item.speed));
        const assemblyStartMs = roundMs(item.startMs + offsetStart);
        const assemblyEndMs = Math.max(assemblyStartMs + 1, roundMs(item.startMs + offsetEnd));
        coveredRanges.push({ startMs: overlapStart, endMs: overlapEnd });
        fragments.push({ item, sourceStartMs: overlapStart, sourceEndMs: overlapEnd, assemblyStartMs, assemblyEndMs });
      }
      const mergedCovered = mergeSourceRanges(coveredRanges);
      const missing = subtractSourceRanges(zoneRange, mergedCovered);
      const coveredMs = mergedCovered.reduce((sum, range) => sum + (range.endMs - range.startMs), 0);
      const zoneDurationMs = Math.max(1, zoneRange.endMs - zoneRange.startMs);
      const coverageRatio = Math.max(0, Math.min(1, coveredMs / zoneDurationMs));
      const status: AssemblyProtectionZoneStatus = missing.length === 0
        ? "preserved"
        : coveredMs <= 0.5 ? "trimmed" : "partially-trimmed";
      const preserved = status === "preserved";
      for (const fragment of fragments) {
        const fragmentId = uniqueId(`${zone.id}:${fragment.item.clipId}`, usedZoneIds);
        protectionZones.push({
          ...zone,
          id: fragmentId,
          zoneId: zone.id,
          clipId: fragment.item.clipId,
          shotId,
          shotCode,
          assemblyStartMs: fragment.assemblyStartMs,
          assemblyEndMs: fragment.assemblyEndMs,
          sourceStartMs: roundMs(fragment.sourceStartMs),
          sourceEndMs: roundMs(fragment.sourceEndMs),
          zoneSourceStartMs: roundMs(zoneSourceStartMs),
          zoneSourceEndMs: roundMs(zoneSourceEndMs),
          status,
          preserved,
          trimmed: !preserved,
          coverageRatio,
          manual,
          clipStartMs: roundMs(fragment.item.startMs),
          clipEndMs: roundMs(fragment.item.endMs),
        });
      }
      if (!preserved) {
        makeLoss(status, mergedCovered, missing, coverageRatio);
      }
    }
  }
  // 兼容仅由 shotCode 指定的保护（例如分镜被重建后 id 变化）。
  for (const code of manualProtectedCodes) {
    if (protectionZones.some((zone) => zone.shotCode === code) || protectionLosses.some((loss) => loss.shotCode === code)) continue;
    const shot = shotByCode.get(code);
    if (!shot) continue;
    const previsShot = previsShotByCode.get(code);
    const startMs = previsShot?.startMs ?? 0;
    const endMs = previsShot?.endMs ?? roundMs(finiteNumber(shot.durationMs, 1000));
    protectionLosses.push({
      id: uniqueId(`loss:manual:${code}:shot-missing`, usedLossIds),
      zoneId: `manual:${code}`,
      shotId: shot.id,
      shotCode: code,
      kind: "narrative-critical",
      reason: "人工标记的剧情关键/无声反应保护镜",
      status: excludedShotIds.has(shot.id) ? "shot-excluded" : "shot-missing",
      zoneSourceStartMs: startMs,
      zoneSourceEndMs: endMs,
      missingSourceRanges: [{ startMs, endMs }],
      preservedSourceRanges: [],
      coverageRatio: 0,
      manual: true,
    });
  }
  protectionZones.sort((a, b) => a.assemblyStartMs - b.assemblyStartMs || a.id.localeCompare(b.id));
  protectionLosses.sort((a, b) => a.shotCode.localeCompare(b.shotCode) || a.status.localeCompare(b.status) || a.zoneId.localeCompare(b.zoneId));

  const isTimeProtected = (clipId: string | undefined, assemblyStartMs: number | undefined): boolean => {
    if (!clipId || assemblyStartMs === undefined) return false;
    return protectionZones.some((zone) => zone.clipId === clipId
      && assemblyStartMs >= zone.assemblyStartMs - 300 && assemblyStartMs <= zone.assemblyEndMs + 300);
  };

  // 按真实 EDL 顺序、保留重复镜与分段片段检查相邻切点连续性。
  const orderedShots: Shot[] = [];
  for (const item of timelineShots) {
    if (!item.shot) continue;
    orderedShots.push({ ...item.shot, ord: orderedShots.length + 1 });
  }
  const knownCharacters = [
    ...all<{ name: string }>("SELECT DISTINCT entity_name AS name FROM asset_items WHERE drama_id=? AND kind='character'", episode.dramaId).map((row) => row.name),
    ...allShots.flatMap((shot) => shot.focusCharacters ?? []),
  ].filter(Boolean);
  const knownProps = all<{ name: string }>(
    "SELECT DISTINCT entity_name AS name FROM asset_items WHERE drama_id=? AND kind='prop'", episode.dramaId,
  ).map((row) => row.name).filter(Boolean);
  const continuity = orderedShots.length >= 2
    ? inspectPrevisContinuityRisks(orderedShots, {
      characterNames: [...new Set(knownCharacters)],
      propNames: [...new Set(knownProps)],
    })
    : [];
  const risks: AssemblyPrevisRisk[] = [];

  const riskOccurrenceQueues = new Map<string, number[]>();
  const riskTimelineIndex = (risk: PrevisRisk): number | undefined => {
    let queue = riskOccurrenceQueues.get(risk.id);
    if (!queue) {
      const parts = risk.id.split(":");
      const kind = parts[0];
      const indices: number[] = [];
      if ((kind === "character" || kind === "action" || kind === "ambient" || kind === "prop") && parts[1] && parts[2]) {
        for (let index = 1; index < timelineShots.length; index += 1) {
          if (timelineShots[index - 1]?.shotCode === parts[1] && timelineShots[index]?.shotCode === parts[2]) indices.push(index);
        }
      } else {
        const code = kind === "state" && parts[1] ? parts[1] : risk.shotCode;
        if (code) {
          timelineShots.forEach((item, index) => {
            if (item.shotCode === code) indices.push(index);
          });
        }
      }
      queue = indices;
      riskOccurrenceQueues.set(risk.id, queue);
    }
    const next = queue.shift();
    if (next !== undefined) return next;
    return risk.shotCode ? timelineShots.findIndex((item) => item.shotCode === risk.shotCode) : undefined;
  };
  const locateTimelineForShotTime = (shotCode: string | undefined, timeSec: number | undefined) => {
    if (!shotCode) return undefined;
    const candidates = timelineShots.filter((item) => item.shotCode === shotCode);
    if (candidates.length === 0) return undefined;
    if (timeSec === undefined) return candidates[0];
    const sourceMs = timeSec * 1000;
    return candidates.find((item) => sourceMs >= item.sourceInMs - 0.5 && sourceMs <= item.sourceOutMs + 0.5)
      ?? candidates[0];
  };
  for (const risk of continuity) {
    const queuedIndex = riskTimelineIndex(risk);
    const occurrence = queuedIndex !== undefined ? timelineShots[queuedIndex] : undefined;
    const timeItem = risk.timeSec !== undefined
      ? locateTimelineForShotTime(risk.shotCode, risk.timeSec) ?? occurrence
      : occurrence ?? locateTimelineForShotTime(risk.shotCode, undefined);
    const clipInfo = timeItem ?? occurrence;
    const shot = (clipInfo && clipInfo.shot) ?? (risk.shotCode ? shotByCode.get(risk.shotCode) : undefined);
    const clipLocalTime = clipLocalTimeForRisk(clipInfo, risk, shot);
    const protectedRisk = isTimeProtected(clipInfo?.clipId, clipLocalTime);
    risks.push({
      ...risk,
      severity: protectedRisk ? "error" : risk.severity,
      ...(shot ? { shotId: shot.id } : {}),
      ...(clipInfo ? { clipId: clipInfo.clipId, assemblyStartMs: clipLocalTime } : {}),
      protected: protectedRisk,
      ...(shot ? { jumpHref: `#/shot/${shot.id}` } : {}),
    });
  }
  // 剧情因果缺口（对照原剧本/计划）也进入相邻切点审片。
  for (const issue of causality.issues) {
    if (issue.severity !== "error" && issue.code !== "PENDING_REVIEW") continue;
    if (issue.code === "PENDING_REVIEW") {
      risks.push({
        id: `causality-pending:${episode.id}`, kind: "causality",
        severity: "warning", message: issue.message, suggestion: issue.suggestion,
      });
      continue;
    }
    const code = issue.shotCode ?? (issue.nodeId ? causality.plan.nodes.find((node) => node.id === issue.nodeId)?.cues[0]?.shotCode : undefined);
    const clipInfo = locateTimelineForShotTime(code, issue.timeSec);
    const shot = code ? shotByCode.get(code) : undefined;
    const local = clipInfo
      ? issue.timeSec !== undefined ? sourceTimeToAssemblyMs(clipInfo, issue.timeSec * 1000) : clipInfo.startMs
      : undefined;
    const protectedRisk = issue.code === "MISSING_REACTION" || isTimeProtected(clipInfo?.clipId, local);
    risks.push({
      id: `causality:${issue.code}:${issue.nodeId ?? code ?? "episode"}:${issue.message.slice(0, 24)}`,
      code: issue.code,
      kind: "causality", severity: "error",
      message: issue.message, suggestion: issue.suggestion,
      ...(code ? { shotCode: code } : {}),
      ...(issue.timeSec !== undefined ? { timeSec: issue.timeSec } : {}),
      ...(shot ? { shotId: shot.id, jumpHref: `#/shot/${shot.id}` } : {}),
      ...(clipInfo ? { clipId: clipInfo.clipId, assemblyStartMs: local } : {}),
      ...(issue.nodeId ? { nodeId: issue.nodeId, causalityNodeId: issue.nodeId } : {}),
      protected: protectedRisk,
    });
  }

  // 按真实 EDL 中保留的时间重新验证依赖：先果后因或前因被删时，标在仍在的结果镜头上。
  // 派生/陈旧/无计划旧片只作参考，不能据此误报；刻意悬念也不当作因果缺口。
  if (!causality.stale && !causality.derived && !causality.plan.derived) {
    const planNodeById = new Map(causality.plan.nodes.map((node) => [node.id, node]));
    for (const node of causality.plan.nodes) {
      if (node.derived === true || node.kind === "suspense" || node.intentionalSuspense) continue;
      if (node.prerequisites.length === 0) continue;
      const nodeOccurrences = collectVisibleCausalityOccurrences(node, timeline, shotByCode);
      const dependentFirst = earliestCausalityOccurrence(nodeOccurrences);
      if (!dependentFirst) continue;
      for (const prerequisiteId of node.prerequisites) {
        if (prerequisiteId === node.id) continue;
        const prerequisite = planNodeById.get(prerequisiteId);
        if (!prerequisite) continue;
        if (prerequisite.kind === "suspense" || prerequisite.intentionalSuspense) continue;
        const prerequisiteOccurrences = collectVisibleCausalityOccurrences(prerequisite, timeline, shotByCode);
        const prerequisiteFirst = earliestCausalityOccurrence(prerequisiteOccurrences);
        const missingPrerequisite = prerequisiteOccurrences.length === 0;
        const hasEarlierPrerequisite = prerequisiteFirst !== undefined
          && prerequisiteFirst.assemblyStartMs <= dependentFirst.assemblyStartMs + 0.5;
        if (!missingPrerequisite && hasEarlierPrerequisite) continue;

        const code = missingPrerequisite ? "MISSING_PREREQUISITE" : "EFFECT_BEFORE_CAUSE";
        const dependentStart = roundMs(dependentFirst.assemblyStartMs);
        const prerequisiteEvidence = describeCausalityNodeEvidence(prerequisite);
        const prerequisiteDetail = missingPrerequisite
          ? `前置节点 ${prerequisite.id}「${prerequisite.summary}」在当前 EDL 中已无可见片段（对应镜头被删/排除或证据时段被裁掉）`
          : `前置节点 ${prerequisite.id}「${prerequisite.summary}」最早到 ${prerequisiteFirst!.shotCode}（总装 ${roundMs(prerequisiteFirst!.assemblyStartMs)}ms 起）才可见`;
        const message = missingPrerequisite
          ? `先果后因（前因缺失）：结果节点 ${node.id}「${node.summary}」仍在 ${dependentFirst.shotCode}（总装 ${dependentStart}ms 起），但${prerequisiteDetail}。`
          : `先果后因（EDL 实际顺序）：结果节点 ${node.id}「${node.summary}」在 ${dependentFirst.shotCode}（总装 ${dependentStart}ms 起）已出现，但${prerequisiteDetail}。`;
        const suggestion = missingPrerequisite
          ? `请恢复前置节点 ${prerequisite.id}「${prerequisite.summary}」的可见原因片段（计划证据：${prerequisiteEvidence}）到结果镜头 ${dependentFirst.shotCode} 之前，或将结果镜头 ${dependentFirst.shotCode} 移出当前总装；本提示只提示恢复/重排，不会自动改 EDL。`
          : `请将结果镜头 ${dependentFirst.shotCode}（总装 ${dependentStart}ms 起）后移到前置节点 ${prerequisite.id}「${prerequisite.summary}」之后，或恢复前置原因片段（计划证据：${prerequisiteEvidence}）到 ${dependentFirst.shotCode} 之前；本提示不会自动改 EDL。`;
        risks.push({
          id: `causality:${code}:${node.id}:${prerequisite.id}:${dependentFirst.clipId}:${dependentStart}`,
          code,
          kind: "causality",
          severity: "error",
          message,
          suggestion,
          shotCode: dependentFirst.shotCode,
          shotId: dependentFirst.shotId,
          clipId: dependentFirst.clipId,
          assemblyStartMs: dependentStart,
          nodeId: node.id,
          causalityNodeId: node.id,
          jumpHref: `#/shot/${dependentFirst.shotId}`,
          protected: false,
        });
      }
    }
  }

  // 保护区被裁/整镜缺失也是明确风险，不能只显示为已保留。
  for (const loss of protectionLosses) {
    const shot = shotById.get(loss.shotId) ?? shotByCode.get(loss.shotCode);
    const missingText = loss.missingSourceRanges
      .map((range) => `${(range.startMs / 1000).toFixed(2)}–${(range.endMs / 1000).toFixed(2)}s`)
      .join("、") || `${(loss.zoneSourceStartMs / 1000).toFixed(2)}–${(loss.zoneSourceEndMs / 1000).toFixed(2)}s`;
    const zoneText = `${(loss.zoneSourceStartMs / 1000).toFixed(2)}–${(loss.zoneSourceEndMs / 1000).toFixed(2)}s`;
    const message = loss.status === "shot-missing"
      ? `保护区「${loss.reason}」所属分镜 ${loss.shotCode} 整镜已从当前总装缺失，不能视为已保留（原保护区源时间 ${zoneText}）。`
      : loss.status === "shot-excluded"
        ? `保护区「${loss.reason}」所属分镜 ${loss.shotCode} 已从当前总装排除，不能视为已保留（原保护区源时间 ${zoneText}）。`
        : loss.status === "partially-trimmed"
          ? `保护区「${loss.reason}」在 ${loss.shotCode} 已被裁掉 ${missingText}（原保护区源时间 ${zoneText}，当前仅保留 ${Math.round(loss.coverageRatio * 100)}%），不能视为完整保留该剧情关键/无声反应时段。`
          : `保护区「${loss.reason}」在 ${loss.shotCode} 已被整段裁掉（原保护区源时间 ${zoneText}），不能视为已保留该剧情关键/无声反应时段。`;
    const surviving = protectionZones.find((zone) => zone.zoneId === loss.zoneId && zone.shotCode === loss.shotCode);
    risks.push({
      id: `protection-loss:${loss.zoneId}:${loss.shotCode}:${loss.status}`,
      kind: "protection",
      severity: "error",
      message,
      shotCode: loss.shotCode,
      ...(shot ? { shotId: shot.id, jumpHref: `#/shot/${shot.id}` } : { shotId: loss.shotId }),
      ...(surviving ? { clipId: surviving.clipId, assemblyStartMs: surviving.assemblyStartMs } : {}),
      protected: true,
      suggestion: `请人工复核并恢复受保护的剧情关键/无声反应时段（缺失 ${missingText}），或确认该关键事实不再由本镜承担；自动剪辑不会继续删剪、加速或重排受保护区。`,
      protectionStatus: loss.status,
      protectionZoneId: loss.zoneId,
    });
  }

  const suggestions: AssemblyPrevisSuggestion[] = [];
  for (const [index, risk] of risks.entries()) {
    if (risk.kind === "stale" || risk.severity === "info" && risk.kind === "causality") continue;
    if (!risk.shotId && !risk.shotCode) {
      suggestions.push({
        id: `suggestion:${index}:${risk.id}`, kind: risk.kind === "causality" ? "causality-gap" : "repair-shot",
        severity: risk.severity, message: risk.message,
        fix: risk.suggestion ?? "请对照原剧本和因果计划处理。",
      });
      continue;
    }
    if (risk.kind === "protection") {
      suggestions.push({
        id: `suggestion:${index}:${risk.id}`,
        kind: "keep-protected",
        severity: "error", message: risk.message,
        fix: risk.suggestion ?? "请人工复核保护区缺失/被裁情况；禁止用修剪、加速或重排继续跳过关键事实与无声反应。",
        ...(risk.shotId ? { shotId: risk.shotId } : {}),
        ...(risk.shotCode ? { shotCode: risk.shotCode } : {}),
        ...(risk.clipId ? { clipId: risk.clipId } : {}),
        ...(risk.assemblyStartMs !== undefined ? { assemblyStartMs: risk.assemblyStartMs } : {}),
        ...(risk.jumpHref ? { jumpHref: risk.jumpHref } : {}),
        protected: true,
        ...(risk.shotId ? {
          regenerate: {
            shotId: risk.shotId, capability: "video" as const, requiresExplicitConfirmation: true as const,
            note: "仅提供人工确认后的单镜修复入口；不会自动提交付费生成或覆写已确认素材。",
          },
        } : {}),
      });
      continue;
    }
    const isMissingReaction = risk.kind === "causality"
      && (risk.code === "MISSING_REACTION" || (!risk.code && /反应/.test(risk.message)));
    if (risk.protected || isMissingReaction) {
      suggestions.push({
        id: `suggestion:${index}:${risk.id}`,
        kind: isMissingReaction ? "insert-shot" : "keep-protected",
        severity: "error", message: risk.message,
        fix: isMissingReaction
          ? `在 ${risk.shotCode ?? "该镜"} 之后补一个可见反应镜头或同镜反应表演，再切入下一镜；不要用修剪/加速跳过反应。${risk.suggestion ? ` ${risk.suggestion}` : ""}`
          : `该时段是剧情关键/无声反应保护区，禁止用修剪、加速或删除解决：${risk.suggestion ?? risk.message}`,
        ...(risk.shotId ? { shotId: risk.shotId } : {}),
        ...(risk.shotCode ? { shotCode: risk.shotCode } : {}),
        ...(risk.clipId ? { clipId: risk.clipId } : {}),
        ...(risk.assemblyStartMs !== undefined ? { assemblyStartMs: risk.assemblyStartMs } : {}),
        ...(risk.jumpHref ? { jumpHref: risk.jumpHref } : {}),
        protected: true,
        ...(isMissingReaction ? { insertAfterShotCode: risk.shotCode } : {}),
        ...(risk.shotId ? {
          regenerate: {
            shotId: risk.shotId, capability: "video" as const, requiresExplicitConfirmation: true as const,
            note: "仅提供单镜修复入口；不会自动提交付费生成，也不会覆写已确认素材。",
          },
        } : {}),
      });
      continue;
    }
    suggestions.push({
      id: `suggestion:${index}:${risk.id}`,
      kind: risk.kind === "causality" ? "causality-gap" : "repair-shot",
      severity: risk.severity, message: risk.message,
      fix: risk.suggestion ?? "进入单镜工作台检查并局部重生成受影响镜头；已有优选素材保持不动直到人工确认。",
      ...(risk.shotId ? { shotId: risk.shotId } : {}),
      ...(risk.shotCode ? { shotCode: risk.shotCode } : {}),
      ...(risk.clipId ? { clipId: risk.clipId } : {}),
      ...(risk.assemblyStartMs !== undefined ? { assemblyStartMs: risk.assemblyStartMs } : {}),
      ...(risk.jumpHref ? { jumpHref: risk.jumpHref } : {}),
      ...(risk.shotId ? { regenerate: {
        shotId: risk.shotId, capability: "video" as const, requiresExplicitConfirmation: true as const,
        note: "仅提供单镜修复入口；不会自动提交付费生成，也不会覆写已确认素材。",
      } } : {}),
    });
  }

  const versions = listAssemblyVersionEntries(assemblyId);
  const latestHistory = versions.find((version) => !version.isCurrent);
  const defaultDiff = latestHistory ? compareAssemblyVersionDiff(versions, latestHistory.id, "current") : null;
  return {
    assemblyId, episodeId: episode.id, dramaId: episode.dramaId,
    generatedAt: new Date().toISOString(),
    risks, suggestions, protectionZones, protectionLosses,
    manuallyProtectedShotCodes: manualProtectedCodeList,
    versions, defaultDiff,
    safety: {
      noAutomaticSpend: true,
      noConfirmedAssetOverwrite: true,
      edlNonDestructive: true,
      note: "本页只做连续性检查、保护区按源时间/速度/转场映射、补镜建议、单镜修复跳转和版本对比；不会自动发起付费生成，也不会覆写已确认优选素材或当前 EDL。",
    },
  };
}

function clipLocalTimeForRisk(
  clipInfo: TimelineClip | undefined,
  risk: PrevisRisk,
  shot: Shot | undefined,
): number | undefined {
  if (!clipInfo) return undefined;
  if (risk.timeSec === undefined) return clipInfo.startMs;
  const sourceMs = risk.timeSec * 1000;
  if (sourceMs >= clipInfo.sourceInMs - 0.5 && sourceMs <= clipInfo.sourceOutMs + 0.5) {
    return sourceTimeToAssemblyMs(clipInfo, sourceMs);
  }
  // 若风险时间落在同镜其他分段上，尽量保守地映射到该分段边界。
  const shotDurationMs = Math.max(1, shot?.durationMs ?? 1);
  const ratio = Math.max(0, Math.min(1, sourceMs / shotDurationMs));
  return clipInfo.startMs + clipInfo.effectiveMs * ratio;
}

/** 单镜修复准备：只返回修复要求、跳转与保护提示，不创建任务、不改素材。 */
export function prepareLocalShotRepair(
  assemblyId: string,
  shotId: string,
  instructions?: string,
): {
  assemblyId: string;
  shotId: string;
  shotCode: string;
  title: string;
  instructions: string;
  protected: boolean;
  currentVideoAssetId: string | null;
  currentKeyframeAssetId: string | null;
  existingPrompt: string;
  href: string;
  requiresExplicitConfirmation: true;
  willSpend: false;
  willOverwriteConfirmedAsset: false;
  note: string;
} {
  const assembly = getAssembly(assemblyId);
  if (!assembly) throw Object.assign(new Error("总装不存在"), { code: "ASSEMBLY_NOT_FOUND" });
  const shot = getShot(shotId);
  if (!shot) throw Object.assign(new Error("分镜不存在"), { code: "SHOT_NOT_FOUND" });
  if (shot.episodeId !== assembly.episodeId) {
    throw Object.assign(new Error("该分镜不属于当前总装所在剧集"), { code: "SHOT_NOT_IN_ASSEMBLY" });
  }
  const review = buildAssemblyPrevisReview(assemblyId);
  const protectedShot = review.protectionZones.some((zone) => zone.shotId === shotId)
    || review.protectionLosses.some((loss) => loss.shotId === shotId)
    || review.manuallyProtectedShotCodes.includes(shot.code);
  const video = selectedAssets(shotId, "video");
  const image = selectedAssets(shotId, "image");
  const clean = (instructions ?? "").trim().slice(0, 1200);
  const protectionNote = protectedShot
    ? "该镜包含剧情关键时段或无声反应保护区：修复时优先补足可见反应与因果证据，不要用删减/加速跳过反应。"
    : "该镜不在自动保护区内；仍保留现有优选素材，只有你明确确认后才生成并选择新素材。";
  return {
    assemblyId, shotId, shotCode: shot.code, title: shot.title,
    instructions: clean || `请检查 ${shot.code} 与相邻切点的衔接，补足缺失的因果/人物/道具/动作/环境音证据。`,
    protected: protectedShot,
    currentVideoAssetId: video?.id ?? null,
    currentKeyframeAssetId: image?.id ?? null,
    existingPrompt: shot.videoPrompt || shot.prompt,
    href: `#/shot/${shot.id}`,
    requiresExplicitConfirmation: true,
    willSpend: false,
    willOverwriteConfirmedAsset: false,
    note: `${protectionNote} 本接口仅准备修复计划；实际生成需在单镜工作台明确确认，复用现有局部生成能力，不擅自触发付费或覆写确认素材。`,
  };
}

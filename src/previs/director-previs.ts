import { createHash } from "node:crypto";
import { all, fromJson, get, nowIso, run, toJson } from "../db.ts";
import { getDrama, getEpisode, getShot, listShots, selectedAssets, type Episode, type Shot } from "../domain.ts";
import { getEpisodeCausality, type StoryCausalityPlan } from "../narrative/story-causality.ts";
import { panelsFromKeyframePrompt } from "../shots/keyframe-panels.ts";
import {
  buildPanelSegments, totalAnimaticDuration,
} from "../shared/previs-playback.ts";
import type {
  PrevisAnimatic, PrevisAnimaticShot, PrevisCanvas, PrevisCanvasEdge, PrevisCanvasNode,
  PrevisEdgeKind, PrevisKeyframePanel, PrevisManualState, PrevisProtectionZone, PrevisRisk,
  PrevisSfxCue, PrevisSpeechCue,
} from "../shared/previs-model.ts";

function emptyManual(): PrevisManualState {
  return {
    edges: [], evidence: {}, nodeNotes: {}, positions: {}, sfxCues: [],
    referenceAudioLabel: null, protectedShotCodes: [],
  };
}

function normalizeManual(raw: unknown): PrevisManualState {
  const source = raw && typeof raw === "object" ? raw as Partial<PrevisManualState> : {};
  const manual = emptyManual();
  manual.edges = Array.isArray(source.edges) ? source.edges.flatMap((edge, index) => {
    if (!edge || typeof edge !== "object") return [];
    const item = edge as Partial<PrevisManualState["edges"][number]>;
    if (!item.from || !item.to || typeof item.from !== "string" || typeof item.to !== "string") return [];
    return [{
      id: typeof item.id === "string" && item.id ? item.id : `manual-edge-${index + 1}`,
      from: item.from, to: item.to,
      label: String(item.label ?? "人工关系"),
      evidence: String(item.evidence ?? ""),
      note: String(item.note ?? ""),
      createdAt: typeof item.createdAt === "string" ? item.createdAt : nowIso(),
    }];
  }) : [];
  manual.evidence = source.evidence && typeof source.evidence === "object"
    ? Object.fromEntries(Object.entries(source.evidence)
      .filter(([, value]) => typeof value === "string" && value.trim().length > 0)) : {};
  manual.nodeNotes = source.nodeNotes && typeof source.nodeNotes === "object"
    ? Object.fromEntries(Object.entries(source.nodeNotes)
      .filter(([, value]) => typeof value === "string" && value.trim().length > 0)) : {};
  manual.positions = source.positions && typeof source.positions === "object"
    ? Object.fromEntries(Object.entries(source.positions).flatMap(([key, value]) => {
      const position = value as { x?: unknown; y?: unknown } | null;
      return position && Number.isFinite(Number(position.x)) && Number.isFinite(Number(position.y))
        ? [[key, { x: Number(position.x), y: Number(position.y) }]] : [];
    })) : {};
  manual.sfxCues = Array.isArray(source.sfxCues) ? source.sfxCues.flatMap((cue, index) => {
    if (!cue || typeof cue !== "object") return [];
    const item = cue as Partial<PrevisManualState["sfxCues"][number]>;
    if (typeof item.shotCode !== "string" || !item.shotCode.trim() || !String(item.label ?? "").trim()) return [];
    const startRaw = Number(item.startMs ?? 0);
    const endRaw = Number(item.endMs ?? (Number.isFinite(startRaw) ? startRaw + 500 : 0));
    return [{
      id: typeof item.id === "string" && item.id ? item.id : `manual-sfx-${index + 1}`,
      label: String(item.label).trim(), shotCode: item.shotCode.trim(),
      startMs: Number.isFinite(startRaw) ? Math.round(startRaw) : Number.NaN,
      endMs: Number.isFinite(endRaw) ? Math.round(endRaw) : Number.NaN,
    }];
  }) : [];
  manual.referenceAudioLabel = typeof source.referenceAudioLabel === "string" && source.referenceAudioLabel.trim()
    ? source.referenceAudioLabel.trim() : null;
  manual.protectedShotCodes = Array.isArray(source.protectedShotCodes)
    ? [...new Set(source.protectedShotCodes.map((code) => String(code ?? "").trim()).filter(Boolean))] : [];
  return manual;
}

function specOf(shot: Shot): Record<string, unknown> {
  return fromJson<Record<string, unknown>>(shot.specJson, {});
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item ?? "")).filter(Boolean) : [];
}

function shotText(shot: Shot): string {
  const spec = specOf(shot);
  const beats = Array.isArray(spec.beats)
    ? spec.beats.map((beat) => String((beat as Record<string, unknown>)?.action ?? "")).join(" ") : "";
  const dialogue = Array.isArray(spec.dialogue)
    ? spec.dialogue.map((item) => {
      const row = item as Record<string, unknown>;
      return `${String(row?.speaker ?? "")}：${String(row?.line ?? "")}`;
    }).join(" ") : "";
  const narration = Array.isArray(spec.narration)
    ? spec.narration.map((item) => String((item as Record<string, unknown>)?.line ?? "")).join(" ") : "";
  return [
    shot.title, String(spec.logline ?? ""), String(spec.firstFrame ?? ""), beats,
    String(spec.performance ?? ""), String(spec.camera ?? ""), String(spec.lastFrame ?? ""),
    dialogue, narration,
  ].join(" ");
}

/** 相邻切点的连续性/状态检查：人物、道具、动作、环境音与突然出现的结果状态。 */
export function inspectPrevisContinuityRisks(
  shots: Shot[],
  options: { characterNames?: string[]; propNames?: string[] } = {},
): PrevisRisk[] {
  const risks: PrevisRisk[] = [];
  const sorted = shots.slice().sort((a, b) => a.ord - b.ord);
  const characterNames = options.characterNames ?? [];
  const propNames = options.propNames ?? [];
  const mention = (text: string, names: string[]) => names.filter((name) => name && text.includes(name));

  const bloodTokens = ["血痕", "血迹", "血污", "伤口", "淤青"];
  const causePattern = /(刺中|刺入|刺杀|剑刺|划伤|割伤|砍伤|被打|撞击|摔倒|流血|出血|受伤|中剑|被刺|泼酒)/u;
  const seenText: string[] = [];

  for (let index = 0; index < sorted.length; index += 1) {
    const shot = sorted[index]!;
    const spec = specOf(shot);
    const firstFrame = String(spec.firstFrame ?? "");
    const lastFrame = String(spec.lastFrame ?? "");
    const performance = String(spec.performance ?? "");
    const camera = String(spec.camera ?? "");
    const beats = Array.isArray(spec.beats) ? spec.beats as Array<Record<string, unknown>> : [];
    const fullText = shotText(shot);

    // 1) 无缘由的状态突变：例如泼酒后、刺剑前突然出现血痕。
    const earlierText = seenText.join("\n");
    const earlierCause = causePattern.test(earlierText);
    const earlierState = bloodTokens.some((token) => earlierText.includes(token));
    for (const token of bloodTokens) {
      const inFirstFrame = firstFrame.includes(token);
      const beatIndex = beats.findIndex((beat) => String(beat.action ?? "").includes(token));
      const inLastFrame = lastFrame.includes(token);
      if (!inFirstFrame && beatIndex < 0 && !inLastFrame) continue;
      let established = earlierCause || earlierState;
      const firstFrameCause = causePattern.test(firstFrame);
      if (inFirstFrame && firstFrameCause) established = true;
      if (beatIndex >= 0) {
        if (firstFrameCause) established = true;
        const priorBeatText = beats.slice(0, beatIndex)
          .map((beat) => String(beat.action ?? "")).join(" ");
        if (causePattern.test(priorBeatText)) established = true;
      } else if (!inFirstFrame && (firstFrameCause || causePattern.test(performance + " " + camera))) {
        established = true;
      }
      if (!established) {
        const startSec = inFirstFrame ? 0
          : beatIndex >= 0 ? Number(beats[beatIndex]?.startSec ?? 0) : Math.max(0, shot.durationMs / 1000 - 1);
        risks.push({
          id: `state:${shot.code}:${token}`,
          kind: "state-anomaly", severity: "error",
          message: `${shot.code} 在第 ${startSec} 秒无故出现「${token}」：此前没有受伤/泼酒等原因或前镜状态承接。`,
          shotCode: shot.code, timeSec: startSec,
          suggestion: "补一个造成该状态的镜头/动作，或删除提前出现的状态痕迹。",
        });
      }
    }

    if (index > 0) {
      const previous = sorted[index - 1]!;
      const previousSpec = specOf(previous);
      const prevLast = String(previousSpec.lastFrame ?? "");
      const nextFirst = firstFrame;
      const isExplicitBreak = /(空镜|无人|新场景|切至|转场|另一处)/u.test(nextFirst)
        || previousSpec.sceneBreak === true || spec.sceneBreak === true;
      // 2) 人物承接。
      const prevCharacters = [...new Set([
        ...mention(prevLast, characterNames),
        ...((Array.isArray(previousSpec.focusCharacters) ? previousSpec.focusCharacters : []) as string[])
          .filter((name) => prevLast.includes(name)),
      ])];
      if (!isExplicitBreak && prevLast && nextFirst && prevCharacters.length > 0) {
        const nextCharacters = mention(nextFirst + " " + textList(spec.focusCharacters).join(" "), [...prevCharacters, ...characterNames]);
        if (nextCharacters.length === 0) {
          risks.push({
            id: `character:${previous.code}:${shot.code}`,
            kind: "character", severity: "warning",
            message: `${previous.code} 尾帧人物（${prevCharacters.join("、")}）在 ${shot.code} 首帧没有出现或承接。`,
            shotCode: shot.code,
            suggestion: "确认切镜是否换了人物；若连续动作，请在首帧写清同一人物的位置与姿态。",
          });
        }
      }
      // 3) 道具承接。
      const prevProps = mention(prevLast, propNames);
      if (!isExplicitBreak && prevProps.length > 0) {
        const nextText = `${nextFirst} ${beats.map((beat) => String(beat.action ?? "")).join(" ")} ${lastFrame}`;
        const missingProps = prevProps.filter((prop) => !nextText.includes(prop));
        for (const prop of missingProps) {
          risks.push({
            id: `prop:${previous.code}:${shot.code}:${prop}`,
            kind: "prop", severity: "warning",
            message: `${previous.code} 末段道具「${prop}」在 ${shot.code} 没有交接或去向。`,
            shotCode: shot.code,
            suggestion: "补充道具交接/消失动作，或在分镜中说明它已被收起/放下。",
          });
        }
      }
      // 4) 动作状态承接。
      const actionTokens = ["举起", "握着", "拔出", "跪着", "按住", "举起", "伸手", "退下", "转身"];
      const prevActions = actionTokens.filter((token) => prevLast.includes(token));
      if (!isExplicitBreak && prevActions.length > 0 && nextFirst) {
        const continued = prevActions.some((token) => nextFirst.includes(token))
          || /(保持|仍|继续|缓慢|同一)/u.test(nextFirst);
        if (!continued) {
          risks.push({
            id: `action:${previous.code}:${shot.code}`,
            kind: "action", severity: "warning",
            message: `${previous.code} 尾帧动作状态（${prevActions.join("、")}）未在 ${shot.code} 首帧承接。`,
            shotCode: shot.code,
            suggestion: "在海报式切镜外，补齐起止动作或明确切入新动作的触发。",
          });
        }
      }
      // 5) 环境音/环境声承接。
      const ambienceTokens = ["雨声", "暴雨", "雷声", "风声", "鼓声", "脚步声", "水声", "火声", "钟声", "蝉鸣", "马蹄声", "刀剑声"];
      const prevAmbience = String(previousSpec.ambientAudio ?? "") + " " + shotText(previous);
      const nextAmbience = String(spec.ambientAudio ?? "") + " " + shotText(shot);
      const activeAmbience = ambienceTokens.filter((token) => prevAmbience.includes(token));
      if (!isExplicitBreak && activeAmbience.length > 0 && !/(静|无声|寂静)/u.test(nextAmbience)) {
        const lost = activeAmbience.filter((token) => !nextAmbience.includes(token));
        if (lost.length > 0) {
          risks.push({
            id: `ambient:${previous.code}:${shot.code}`,
            kind: "ambient-audio", severity: "info",
            message: `${previous.code} 的环境音（${lost.join("、")}）在 ${shot.code} 没有说明延续或变化。`,
            shotCode: shot.code,
            suggestion: "在声音/动作描述中保留环境音，或明确声音止于切点。",
          });
        }
      }
    }
    seenText.push(`${firstFrame}\n${beats.map((beat) => String(beat.action ?? "")).join("\n")}\n${lastFrame}`);
  }
  return risks;
}

type ManualRow = {
  episode_id: string;
  drama_id: string;
  manual_json: string;
  source_hash: string;
  shots_hash: string;
  revision: number;
  updated_at: string;
};

function readManualRow(episodeId: string): ManualRow | undefined {
  return get<ManualRow>("SELECT * FROM episode_previs_manuals WHERE episode_id=?", episodeId);
}

function writeManualRow(episodeId: string, dramaId: string, manual: PrevisManualState, sourceHash: string, shotsHash: string) {
  const existing = readManualRow(episodeId);
  const now = nowIso();
  if (existing) {
    run(
      `UPDATE episode_previs_manuals SET manual_json=?, source_hash=?, shots_hash=?, drama_id=?, revision=revision+1, updated_at=?
        WHERE episode_id=?`,
      toJson(manual), sourceHash, shotsHash, dramaId, now, episodeId,
    );
  } else {
    run(
      `INSERT INTO episode_previs_manuals (episode_id, drama_id, manual_json, source_hash, shots_hash, revision, updated_at)
       VALUES (?,?,?,?,?,1,?)`,
      episodeId, dramaId, toJson(manual), sourceHash, shotsHash, now,
    );
  }
}

function assetUrl(assetId: string): string {
  return `/api/assets/${encodeURIComponent(assetId)}/file`;
}

function parseDialogue(value: unknown): Array<{ speaker: string; line: string; startSec: number; endSec: number }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const item = raw as Record<string, unknown>;
    const line = String(item?.line ?? "").trim();
    if (!line) return [];
    const startSec = Math.max(0, Number(item.startSec ?? 0) || 0);
    const endSec = Math.max(startSec + 0.1, Number(item.endSec ?? startSec + 1) || startSec + 1);
    return [{ speaker: String(item.speaker ?? "角色").trim() || "角色", line, startSec, endSec }];
  });
}

function parseNarration(value: unknown): Array<{ line: string; startSec: number; endSec: number }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const item = raw as Record<string, unknown>;
    const line = String(item?.line ?? "").trim();
    if (!line) return [];
    const startSec = Math.max(0, Number(item.startSec ?? 0) || 0);
    const endSec = Math.max(startSec + 0.1, Number(item.endSec ?? startSec + 1) || startSec + 1);
    return [{ line, startSec, endSec }];
  });
}

export function buildEpisodePrevisCanvas(episodeId: string): PrevisCanvas {
  const episode = getEpisode(episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const shots = listShots(episodeId).sort((a, b) => a.ord - b.ord);
  const causality = getEpisodeCausality(episodeId, { deriveIfMissing: true });
  const plan = causality.plan;
  const manualRow = readManualRow(episodeId);
  const manual = normalizeManual(manualRow ? fromJson<unknown>(manualRow.manual_json, {}) : {});
  const staleReasons: string[] = [];
  if (manualRow) {
    if (manualRow.source_hash !== causality.sourceHash) staleReasons.push("原始剧本/梗概已变化，画布人工编辑需要复核");
    if (manualRow.shots_hash !== causality.shotsHash) staleReasons.push("分镜已变化，画布人工关系可能指向旧节点");
    if (manualRow.drama_id !== episode.dramaId) staleReasons.push("项目归属不一致");
  }
  const stale = staleReasons.length > 0;
  // 画布人工编辑绑定到保存时的原剧本与分镜指纹。过期后不自动套用到新分镜/新编号，
  // 保留在 manual 中供复核；重新保存（确认复核）或清空重建后才重新生效。
  const appliedManual = stale ? emptyManual() : manual;
  const planGrounded = !causality.stale && !plan.derived;
  const groundedNode = (nodeId: string | undefined): boolean => {
    if (!nodeId || !planGrounded) return false;
    const node = plan.nodes.find((item) => item.id === nodeId);
    return Boolean(node) && node!.derived !== true;
  };

  const knownCharacters = all<{ name: string }>(
    "SELECT DISTINCT entity_name AS name FROM asset_items WHERE drama_id=? AND kind='character'", episode.dramaId,
  ).map((row) => row.name);
  const knownProps = all<{ name: string }>(
    "SELECT DISTINCT entity_name AS name FROM asset_items WHERE drama_id=? AND kind='prop'", episode.dramaId,
  ).map((row) => row.name);

  const risks: PrevisRisk[] = [];
  for (const issue of causality.issues) {
    const protectedIssue = issue.code === "MISSING_REACTION" && groundedNode(issue.nodeId);
    risks.push({
      id: `causality:${issue.code}:${issue.nodeId ?? issue.shotCode ?? "episode"}:${issue.message.slice(0, 20)}`,
      code: issue.code,
      kind: "causality", severity: issue.severity === "error" ? "error" : "warning",
      message: issue.message,
      ...(issue.shotCode ? { shotCode: issue.shotCode } : {}),
      ...(issue.timeSec !== undefined ? { timeSec: issue.timeSec } : {}),
      ...(issue.nodeId ? { nodeId: `cz:${issue.nodeId}`, causalityNodeId: issue.nodeId } : {}),
      ...(issue.suggestion ? { suggestion: issue.suggestion } : {}),
      protected: protectedIssue,
    });
  }
  risks.push(...inspectPrevisContinuityRisks(shots, { characterNames: knownCharacters, propNames: knownProps }));
  for (const shot of shots) {
    if (!selectedAssets(shot.id, "image")) {
      risks.push({
        id: `missing-keyframe:${shot.code}`, kind: "missing-keyframe", severity: "warning",
        message: `${shot.code} 尚未优选关键帧，Animatic 将明确提示占位而不是假装有画面。`,
        shotCode: shot.code, suggestion: "补齐并优选关键帧后即可整集预演。",
      });
    }
  }

  const nodes: PrevisCanvasNode[] = [];
  const edges: PrevisCanvasEdge[] = [];
  const shotIdByCode = new Map(shots.map((shot) => [shot.code, shot.id]));
  const shotCodeById = new Map(shots.map((shot) => [shot.id, shot.code]));

  const scenes: Array<{ id: string; order: number; title: string; summary: string; sourceQuote?: string; shotCodes: string[] }> = plan.scenes.length > 0 ? plan.scenes : (shots.length > 0 ? [{
    id: "scene-all", order: 1, title: "全部镜头", summary: "尚未划分场次", sourceQuote: "", shotCodes: shots.map((shot) => shot.code),
  }] : []);
  scenes.forEach((scene, index) => {
    nodes.push({
      id: `scene:${scene.id}`, type: "scene", label: scene.title || `场次 ${index + 1}`,
      sublabel: scene.summary, x: 40, y: 80 + index * 190, width: 190, height: 110,
      sceneId: scene.id, status: "ok",
      detail: { sourceQuote: scene.sourceQuote ?? "", shotCodes: scene.shotCodes },
    });
    for (const code of scene.shotCodes) {
      if (!shotIdByCode.has(code)) continue;
      edges.push({ id: `scene-shot:${scene.id}:${code}`, from: `scene:${scene.id}`, to: `shot:${code}`, kind: "scene-shot", label: "场次包含" });
    }
  });

  const shotStart = new Map<string, number>();
  const shotEnd = new Map<string, number>();
  let cursorMs = 0;
  const animaticShots: PrevisAnimaticShot[] = [];
  const protectionZones: PrevisProtectionZone[] = [];
  const allSfxCues: PrevisSfxCue[] = [];
  let hasSpeech = false;
  const SHOT_X = 300;
  const ASSET_X = 880;
  const SHOT_HEIGHT = 120;
  const ASSET_HEIGHT = 70;
  const ASSET_GAP = 14;
  const SHOT_GAP = 32;
  let shotColumnY = 80;

  for (let index = 0; index < shots.length; index += 1) {
    const shot = shots[index]!;
    const spec = specOf(shot);
    const startMs = cursorMs;
    const durationMs = Math.max(0, Math.round(shot.durationMs));
    const endMs = startMs + durationMs;
    cursorMs = endMs;
    shotStart.set(shot.code, startMs);
    shotEnd.set(shot.code, endMs);
    const image = selectedAssets(shot.id, "image");
    const video = selectedAssets(shot.id, "video");
    const configuredPanels: PrevisKeyframePanel[] = (shot.keyframePanels ?? []).map((panel) => ({
      role: panel.role, position: panel.position, description: panel.description,
    }));
    // 四格规划优先；只有未记录分格时才从关键帧提示词还原已确认的 2×2 四格。
    // 其余单幅/单格/不完整分格一律保留原图完整展示，禁止盲切。
    const parsedPanels: PrevisKeyframePanel[] = configuredPanels.length === 0
      ? (panelsFromKeyframePrompt(shot.keyframePrompt) ?? []).map((panel) => ({
        role: panel.role, position: panel.position, description: panel.description,
      }))
      : [];
    const panels = configuredPanels.length > 0 ? configuredPanels : parsedPanels;
    const fourPanel = panels.length === 4;
    const panelSegments = buildPanelSegments(durationMs, panels);
    const dialogue: PrevisSpeechCue[] = parseDialogue(spec.dialogue).map((cue, cueIndex) => ({
      id: `${shot.code}:dialogue:${cueIndex + 1}`, kind: "dialogue" as const,
      speaker: cue.speaker, text: cue.line, shotCode: shot.code, shotId: shot.id,
      localStartMs: Math.round(cue.startSec * 1000), localEndMs: Math.round(cue.endSec * 1000),
      startMs: startMs + Math.round(cue.startSec * 1000), endMs: startMs + Math.round(cue.endSec * 1000),
    }));
    const narration: PrevisSpeechCue[] = parseNarration(spec.narration).map((cue, cueIndex) => ({
      id: `${shot.code}:narration:${cueIndex + 1}`, kind: "narration" as const,
      speaker: "旁白", text: cue.line, shotCode: shot.code, shotId: shot.id,
      localStartMs: Math.round(cue.startSec * 1000), localEndMs: Math.round(cue.endSec * 1000),
      startMs: startMs + Math.round(cue.startSec * 1000), endMs: startMs + Math.round(cue.endSec * 1000),
    }));
    if (dialogue.length + narration.length > 0) hasSpeech = true;
    const subtitles: PrevisSpeechCue[] = [...dialogue, ...narration].map((cue) => ({
      ...cue, kind: "subtitle" as const,
    }));

    const specSfx: PrevisSfxCue[] = [];
    if (Array.isArray(spec.sfx)) {
      for (const raw of spec.sfx) {
        const item = raw as Record<string, unknown>;
        const label = String(item.label ?? item.name ?? "").trim();
        if (!label) continue;
        const localStart = Math.max(0, Math.round(Number(item.startSec ?? 0) * 1000));
        const localEnd = Math.max(localStart + 1, Math.round(Number(item.endSec ?? (Number(item.startSec ?? 0) + 0.4)) * 1000));
        specSfx.push({ id: `${shot.code}:spec-sfx:${specSfx.length + 1}`, label, shotCode: shot.code,
          startMs: startMs + localStart, endMs: startMs + localEnd, source: "spec" });
      }
    }
    const beats = Array.isArray(spec.beats) ? spec.beats as Array<Record<string, unknown>> : [];
    for (const beat of beats) {
      const action = String(beat.action ?? "");
      const match = /(雷声|雨声|风声|鼓声|脚步声|杯碎|碎裂|剑鸣|倒酒|泼酒|关门声|钟声)/u.exec(action);
      if (!match) continue;
      const localStart = Math.max(0, Math.round(Number(beat.startSec ?? 0) * 1000));
      const localEnd = Math.max(localStart + 1, Math.round(Number(beat.endSec ?? (Number(beat.startSec ?? 0) + 1)) * 1000));
      specSfx.push({ id: `${shot.code}:beat-sfx:${specSfx.length + 1}`, label: match[1]!, shotCode: shot.code,
        startMs: startMs + localStart, endMs: startMs + localEnd, source: "spec" });
    }
    const manualSfx: PrevisSfxCue[] = appliedManual.sfxCues
      .filter((cue) => cue.shotCode === shot.code)
      .flatMap((cue) => {
        const localStart = Math.round(cue.startMs);
        const localEnd = Math.round(cue.endMs);
        if (!Number.isFinite(localStart) || !Number.isFinite(localEnd)) return [];
        if (localStart < 0 || localEnd <= localStart || localEnd > durationMs) return [];
        return [{
          id: `manual:${cue.id}`, label: cue.label, shotCode: shot.code,
          startMs: startMs + localStart, endMs: startMs + localEnd, source: "manual" as const,
        }];
      });
    const sfx = [...specSfx, ...manualSfx].filter((cue) => cue.startMs < endMs);
    allSfxCues.push(...sfx);

    const shotWarnings: string[] = [];
    if (!image) shotWarnings.push(`${shot.code} 缺少优选关键帧（不能假装已预演画面）`);
    if (!video) shotWarnings.push(`${shot.code} 尚无成片视频，Animatic 以关键帧分格/原图依次预演`);
    if (panels.length > 1 && !fourPanel) {
      shotWarnings.push(`${shot.code} 分格数量为 ${panels.length}，不是完整 2×2 四格；Animatic 保留原图完整展示，不盲切。`);
    }
    animaticShots.push({
      shotId: shot.id, shotCode: shot.code, title: shot.title, ord: shot.ord,
      sceneId: plan.scenes.find((scene) => scene.shotCodes.includes(shot.code))?.id ?? null,
      startMs, endMs, durationMs,
      keyframeAssetId: image?.id ?? null, keyframeUrl: image ? assetUrl(image.id) : null,
      hasKeyframe: Boolean(image), hasVideo: Boolean(video), videoAssetId: video?.id ?? null,
      panels, panelSegments, dialogue, narration, subtitles,
      protectionZones: [], silentReactionProtected: false, warnings: shotWarnings,
    });

    const refs = all<{ id: string; role: string; name: string; kind: string; item_id: string }>(
      `SELECT r.id AS id, r.role AS role, i.entity_name AS name, i.kind AS kind, i.id AS item_id
         FROM shot_asset_refs r JOIN asset_items i ON i.id=r.item_id WHERE r.shot_id=? ORDER BY r.role, i.entity_name LIMIT 4`,
      shot.id,
    );
    const assetEntries: Array<{ node: PrevisCanvasNode; edge: PrevisCanvasEdge }> = [];
    if (image) {
      const id = `asset:${shot.code}:keyframe`;
      assetEntries.push({
        node: {
          id, type: "asset", label: `${shot.code} 关键帧`, sublabel: image.kind, x: ASSET_X, y: 0,
          width: 190, height: ASSET_HEIGHT, shotCode: shot.code, assetId: image.id, refId: image.id, status: "ok",
        },
        edge: { id: `shot-asset:${shot.code}:keyframe`, from: `shot:${shot.code}`, to: id, kind: "shot-asset", label: "优选关键帧" },
      });
    }
    if (video) {
      const id = `asset:${shot.code}:video`;
      assetEntries.push({
        node: {
          id, type: "asset", label: `${shot.code} 成片视频`, sublabel: video.kind, x: ASSET_X, y: 0,
          width: 190, height: ASSET_HEIGHT, shotCode: shot.code, assetId: video.id, refId: video.id, status: "ok",
        },
        edge: { id: `shot-asset:${shot.code}:video`, from: `shot:${shot.code}`, to: id, kind: "shot-asset", label: "优选视频" },
      });
    }
    for (const ref of refs) {
      const id = `asset:${shot.code}:ref:${ref.id}`;
      assetEntries.push({
        node: {
          id, type: "asset", label: ref.name, sublabel: `${ref.kind} · ${ref.role}`, x: ASSET_X, y: 0,
          width: 190, height: ASSET_HEIGHT, shotCode: shot.code, refId: ref.id, status: "ok", detail: { itemId: ref.item_id },
        },
        edge: { id: `shot-asset:${shot.code}:${ref.id}`, from: `shot:${shot.code}`, to: id, kind: "shot-asset", label: ref.role },
      });
    }
    const shotY = shotColumnY;
    const assetBlockHeight = assetEntries.length > 0
      ? assetEntries.length * ASSET_HEIGHT + (assetEntries.length - 1) * ASSET_GAP
      : 0;
    const blockHeight = Math.max(SHOT_HEIGHT, assetBlockHeight);
    nodes.push({
      id: `shot:${shot.code}`, type: "shot", label: `${shot.code} ${shot.title}`,
      sublabel: `${Math.round(durationMs / 1000)} 秒 · ${fourPanel ? "四格" : "单幅"}`,
      x: SHOT_X, y: shotY, width: 220, height: SHOT_HEIGHT,
      shotCode: shot.code, status: image ? "ok" : "warning",
      detail: { shotId: shot.id, durationMs, hasKeyframe: Boolean(image), hasVideo: Boolean(video) },
    });
    assetEntries.forEach((entry, assetRow) => {
      entry.node.y = shotY + assetRow * (ASSET_HEIGHT + ASSET_GAP);
      nodes.push(entry.node);
      edges.push(entry.edge);
    });
    shotColumnY = shotY + blockHeight + SHOT_GAP;
  }

  const totalMs = totalAnimaticDuration({ shots: animaticShots });
  nodes.push({
    id: "timeline:main", type: "timeline", label: "整集时间线 / Animatic",
    sublabel: `${Math.round(totalMs / 100) / 10} 秒 · ${shots.length} 镜`,
    x: 1140, y: 80, width: 220, height: 110, status: shots.length ? "ok" : "missing",
    detail: { totalMs },
  });
  for (const shot of animaticShots) {
    edges.push({
      id: `timeline-shot:${shot.shotCode}`, from: "timeline:main", to: `shot:${shot.shotCode}`,
      kind: "timeline-shot", label: `${(shot.startMs / 1000).toFixed(1)}–${(shot.endMs / 1000).toFixed(1)}s`,
    });
  }

  // 因果节点与依赖/证据边。
  plan.nodes.forEach((node, index) => {
    const nodeIssues = risks.filter((risk) => risk.causalityNodeId === node.id);
    const status: PrevisCanvasNode["status"] = nodeIssues.some((risk) => risk.severity === "error") ? "error"
      : nodeIssues.length > 0 ? "warning" : "ok";
    const originalEvidence = node.cues.map((cue) => `${cue.shotCode}${cue.startSec !== undefined ? ` ${cue.startSec}-${cue.endSec ?? ""}s` : ""}：${cue.evidence}`).join("；");
    const nodeId = `cz:${node.id}`;
    const manualEvidenceRaw = appliedManual.evidence[nodeId] ?? appliedManual.evidence[node.id];
    const manualEvidence = typeof manualEvidenceRaw === "string" ? manualEvidenceRaw.trim() : "";
    // 手工补充只作为画布核对记录叠加显示，不改写因果计划/原剧本引文，也不能冒充已发生的声画事实。
    const effectiveEvidence = manualEvidence || originalEvidence;
    const note = appliedManual.nodeNotes[nodeId] ?? appliedManual.nodeNotes[node.id] ?? "";
    nodes.push({
      id: nodeId, type: "causality",
      label: `[${causalityKindLabel(node.kind)}] ${node.summary}`,
      sublabel: node.sourceQuote ? `原剧本：${node.sourceQuote.slice(0, 28)}` : node.derived ? "自动派生 · 待核对" : "无原剧本引文",
      x: 570, y: 80 + index * 120, width: 260, height: 100,
      causalityNodeId: node.id, status,
      detail: {
        kind: node.kind, character: node.character ?? "", cues: node.cues,
        prerequisites: node.prerequisites, intentionalSuspense: Boolean(node.intentionalSuspense),
        suspenseReason: node.suspenseReason ?? "", derived: Boolean(node.derived),
        verification: node.verification ?? "confirmed",
        sourceQuote: node.sourceQuote ?? "",
        sourceQuoteOrigin: node.sourceQuote ? "original-script" : "none",
        evidence: effectiveEvidence,
        autoEvidence: originalEvidence,
        manualEvidence,
        evidenceSource: manualEvidence ? "manual-supplement" : "auto-plan",
        note,
      },
    });
    for (const cue of node.cues) {
      if (!shotIdByCode.has(cue.shotCode)) continue;
      edges.push({
        id: `shot-causality:${node.id}:${cue.shotCode}:${cue.startSec ?? 0}`,
        from: `shot:${cue.shotCode}`, to: nodeId, kind: "shot-causality",
        label: cue.startSec !== undefined ? `${cue.startSec}–${cue.endSec ?? ""}s` : "证据",
        evidence: cue.evidence,
        status: nodeIssues.some((risk) => risk.severity === "error") ? "error" : undefined,
      });
    }
    for (const prerequisite of node.prerequisites) {
      if (!plan.nodes.some((candidate) => candidate.id === prerequisite)) continue;
      edges.push({
        id: `causality-dependency:${prerequisite}:${node.id}`,
        from: `cz:${prerequisite}`, to: nodeId, kind: "causality-dependency", label: "前置因果",
      });
    }
  });

  // 保护区：剧情关键时段 + 无声反应保护区。
  // 旧分镜自动派生/已过期的因果计划不能整片自动锁定；仅对已核对且非派生、有具体证据的节点建保护区。
  if (planGrounded) {
    for (const node of plan.nodes) {
      if (node.derived === true) continue;
      if (!["decision", "reaction", "outcome", "trigger"].includes(node.kind)) continue;
      if (node.intentionalSuspense || node.kind === "suspense") continue;
      for (const cue of node.cues) {
        if (!shotIdByCode.has(cue.shotCode)) continue;
        if (!cue.evidence || !cue.evidence.trim()) continue;
        const startMs = shotStart.get(cue.shotCode) ?? 0;
        const endMs = shotEnd.get(cue.shotCode) ?? startMs;
        const localStart = Math.max(0, Math.round((cue.startSec ?? 0) * 1000));
        const localEnd = Math.min(endMs - startMs, Math.round((cue.endSec ?? (cue.startSec ?? 0) + 2) * 1000));
        const zoneStart = startMs + Math.min(localStart, Math.max(0, endMs - startMs - 1));
        const zoneEnd = Math.max(zoneStart + 1, startMs + Math.max(localEnd, Math.min(endMs - startMs, localStart + 1000)));
        const shot = animaticShots.find((item) => item.shotCode === cue.shotCode);
        if (!shot) continue;
        const speechOverlap = [...shot.dialogue, ...shot.narration].some((speech) =>
          Math.max(speech.startMs, zoneStart) < Math.min(speech.endMs, zoneEnd));
        const kind = node.kind === "reaction" && !speechOverlap ? "silent-reaction" as const : "narrative-critical" as const;
        const zone: PrevisProtectionZone = {
          id: `zone:${node.id}:${cue.shotCode}:${Math.round(zoneStart)}`,
          kind, shotCode: cue.shotCode, startMs: zoneStart, endMs: Math.min(endMs, zoneEnd),
          reason: kind === "silent-reaction"
            ? `无声反应保护区：${node.summary}`
            : `剧情关键时段：${node.summary}`,
        };
        protectionZones.push(zone);
        shot.protectionZones.push(zone);
        if (kind === "silent-reaction") shot.silentReactionProtected = true;
      }
    }
  }
  // 无语音且有表演反应的镜头也列为无声反应保护区（若尚未覆盖）。
  for (const shot of animaticShots) {
    if (shot.protectionZones.some((zone) => zone.kind === "silent-reaction")) continue;
    const source = shots.find((item) => item.code === shot.shotCode);
    if (!source) continue;
    const spec = specOf(source);
    const reactionPattern = /(沉默|无声|握紧|垂眼|停顿|凝视|颤抖|退下|放弃|隐忍|压抑|僵住)/u;
    const text = `${String(spec.performance ?? "")} ${String(spec.lastFrame ?? "")} ${(Array.isArray(spec.beats) ? spec.beats : []).map((beat) => String((beat as Record<string, unknown>)?.action ?? "")).join(" ")}`;
    if (shot.dialogue.length + shot.narration.length === 0 && reactionPattern.test(text)) {
      const zone: PrevisProtectionZone = {
        id: `zone:shot:${shot.shotCode}`, kind: "silent-reaction", shotCode: shot.shotCode,
        startMs: Math.max(shot.startMs, shot.endMs - Math.min(3000, Math.max(1200, shot.durationMs))),
        endMs: shot.endMs, reason: "无声反应保护区：该镜无台词/旁白，以可见表演交代人物反应",
      };
      protectionZones.push(zone);
      shot.protectionZones.push(zone);
      shot.silentReactionProtected = true;
    }
  }
  for (const code of appliedManual.protectedShotCodes) {
    const shot = animaticShots.find((item) => item.shotCode === code);
    if (!shot) continue;
    const zone: PrevisProtectionZone = {
      id: `zone:manual:${code}`, kind: "narrative-critical", shotCode: code,
      startMs: shot.startMs, endMs: shot.endMs, reason: "人工标记的剧情关键/无声反应保护镜",
    };
    protectionZones.push(zone);
    shot.protectionZones.push(zone);
  }
  protectionZones.sort((a, b) => a.startMs - b.startMs);
  for (const shot of animaticShots) shot.protectionZones.sort((a, b) => a.startMs - b.startMs);

  // 场景时间范围。
  const animaticScenes = scenes.map((scene) => {
    const ranges = scene.shotCodes.flatMap((code) => {
      const start = shotStart.get(code), end = shotEnd.get(code);
      return start !== undefined && end !== undefined ? [{ start, end }] : [];
    });
    return {
      id: scene.id, title: scene.title,
      startMs: ranges.length ? Math.min(...ranges.map((range) => range.start)) : 0,
      endMs: ranges.length ? Math.max(...ranges.map((range) => range.end)) : 0,
      shotCodes: scene.shotCodes,
    };
  });

  const animaticWarnings: string[] = [];
  const missingKeyframes = animaticShots.filter((shot) => !shot.hasKeyframe);
  if (missingKeyframes.length > 0) {
    animaticWarnings.push(`${missingKeyframes.length} 个镜头缺少优选关键帧：${missingKeyframes.map((shot) => shot.shotCode).join("、")}；对应时段显示明确占位提示。`);
  }
  if (hasSpeech && !appliedManual.referenceAudioLabel) {
    animaticWarnings.push("尚未加载人工参考音轨：对白/旁白默认以字幕和可选浏览器本地临时语音播放，不会发起付费配音。");
  }
  if (shots.length === 0) animaticWarnings.push("本集还没有分镜，无法生成整集 Animatic。");

  const animatic: PrevisAnimatic = {
    episodeId,
    durationMs: totalMs,
    shots: animaticShots,
    scenes: animaticScenes,
    sfxCues: allSfxCues,
    protectionZones,
    audio: {
      referenceLabel: appliedManual.referenceAudioLabel,
      hasNarrationOrDialogue: hasSpeech,
      localSpeechRecommended: hasSpeech && !appliedManual.referenceAudioLabel,
    },
    warnings: animaticWarnings,
  };

  // 人工关系边：只接受当前存在的节点，旧引用显式标为风险。
  const nodeIds = new Set(nodes.map((node) => node.id));
  for (const edge of appliedManual.edges) {
    const valid = nodeIds.has(edge.from) && nodeIds.has(edge.to);
    if (!valid) {
      risks.push({
        id: `manual-link-invalid:${edge.id}`, kind: "manual-link", severity: "warning",
        message: `人工关系「${edge.label}」引用的节点已不存在（${edge.from} → ${edge.to}），未接入当前画布。`,
        suggestion: "删除或重新绑定这条人工关系。",
      });
      continue;
    }
    edges.push({
      id: `manual:${edge.id}`, from: edge.from, to: edge.to, kind: "manual",
      label: edge.label, evidence: edge.evidence, note: edge.note, manual: true,
      status: edge.evidence.trim() ? "ok" : "warning",
    });
  }
  if (stale) {
    risks.push({
      id: "canvas-stale", kind: "stale", severity: "warning",
      message: `画布人工编辑已过期：${staleReasons.join("；")}。自动连线已按最新内容重建，旧人工关系/证据/保护/音效未自动套用到当前镜头。`,
      suggestion: "逐条复核后重新保存以确认复核，或删除过期条目/清空后重新建立。",
    });
  }
  for (const [nodeId, position] of Object.entries(appliedManual.positions)) {
    const node = nodes.find((item) => item.id === nodeId);
    if (node) { node.x = position.x; node.y = position.y; }
  }
  for (const node of nodes) {
    const note = appliedManual.nodeNotes[node.id]
      ?? (node.causalityNodeId ? appliedManual.nodeNotes[node.causalityNodeId] : undefined);
    if (note && node.detail) node.detail = { ...node.detail, note };
    else if (note) node.detail = { note };
  }

  return {
    episodeId, dramaId: episode.dramaId, generatedAt: nowIso(),
    stale, staleReasons, nodes, edges, risks, manual, animatic,
    causalityStatus: causality.status,
    sourceHash: causality.sourceHash, shotsHash: causality.shotsHash,
  };
}

function causalityKindLabel(kind: string): string {
  const labels: Record<string, string> = {
    goal: "目标", obstacle: "阻碍", trigger: "触发", decision: "决定", reaction: "反应",
    outcome: "结果", fact: "事实", suspense: "有意悬念",
  };
  return labels[kind] ?? kind;
}

/** 保存画布人工编辑（关系、证据、备注、位置、音效标记、参考音轨标签）。 */
export function saveEpisodePrevisManual(
  episodeId: string,
  patch: Partial<PrevisManualState>,
): PrevisCanvas {
  const episode = getEpisode(episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const current = buildEpisodePrevisCanvas(episodeId);
  const existing = normalizeManual(readManualRow(episodeId) ? fromJson<unknown>(readManualRow(episodeId)!.manual_json, {}) : {});
  const merged = normalizeManual({ ...existing, ...patch });
  const patchKeys = new Set(Object.keys(patch ?? {}));
  const nodeIds = new Set(current.nodes.map((node) => node.id));
  const causalityKeys = new Set<string>();
  for (const node of current.nodes) {
    if (node.type === "causality" && node.causalityNodeId) {
      causalityKeys.add(node.id);
      causalityKeys.add(node.causalityNodeId);
    }
  }
  const noteKeys = new Set([...nodeIds, ...causalityKeys]);
  const shots = listShots(episodeId);
  const durationByCode = new Map(shots.map((shot) => [shot.code, Math.max(0, Math.round(shot.durationMs))]));
  const strict = {
    edges: patchKeys.has("edges"),
    sfxCues: patchKeys.has("sfxCues"),
    evidence: patchKeys.has("evidence"),
    nodeNotes: patchKeys.has("nodeNotes"),
    positions: patchKeys.has("positions"),
    protectedShotCodes: patchKeys.has("protectedShotCodes"),
  };
  const existingEdgeById = new Map(existing.edges.map((edge) => [edge.id, edge]));
  const existingSfxById = new Map(existing.sfxCues.map((cue) => [cue.id, cue]));
  const existingProtected = new Set(existing.protectedShotCodes);
  const validEdges: PrevisManualState["edges"] = [];
  for (const edge of merged.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      const prior = existingEdgeById.get(edge.id);
      const unchangedStale = Boolean(prior) && JSON.stringify(prior) === JSON.stringify(edge);
      if (strict.edges && !unchangedStale) {
        throw Object.assign(new Error(`人工关系引用了不存在的节点：${edge.from} → ${edge.to}`), { code: "PREVIS_EDGE_NODE_MISSING" });
      }
      continue;
    }
    if (edge.from === edge.to) {
      const prior = existingEdgeById.get(edge.id);
      const unchangedStale = Boolean(prior) && JSON.stringify(prior) === JSON.stringify(edge);
      if (strict.edges && !unchangedStale) {
        throw Object.assign(new Error("人工关系不能连接到自身"), { code: "PREVIS_EDGE_SELF_LOOP" });
      }
      continue;
    }
    validEdges.push(edge);
  }
  const validSfx: PrevisManualState["sfxCues"] = [];
  for (const cue of merged.sfxCues) {
    const duration = durationByCode.get(cue.shotCode);
    const prior = existingSfxById.get(cue.id);
    const unchangedStale = Boolean(prior) && JSON.stringify(prior) === JSON.stringify(cue);
    if (duration === undefined) {
      if (strict.sfxCues && !unchangedStale) {
        throw Object.assign(new Error(`音效标记引用了不存在的分镜 ${cue.shotCode}`), { code: "PREVIS_SFX_SHOT_MISSING" });
      }
      continue;
    }
    const timeValid = Number.isFinite(cue.startMs) && Number.isFinite(cue.endMs)
      && cue.startMs >= 0 && cue.endMs > cue.startMs && cue.endMs <= duration;
    if (!timeValid) {
      if (strict.sfxCues && !unchangedStale) {
        throw Object.assign(
          new Error(`音效标记「${cue.label}」时间越界或无效：${cue.startMs}–${cue.endMs}ms（${cue.shotCode} 允许 0–${duration}ms 且结束必须晚于开始）`),
          { code: "PREVIS_SFX_TIME_INVALID" },
        );
      }
      continue;
    }
    validSfx.push(cue);
  }
  const validProtected: string[] = [];
  for (const code of merged.protectedShotCodes) {
    if (!durationByCode.has(code)) {
      if (strict.protectedShotCodes && !existingProtected.has(code)) {
        throw Object.assign(new Error(`保护区引用了不存在的分镜 ${code}`), { code: "PREVIS_PROTECTION_SHOT_MISSING" });
      }
      continue;
    }
    validProtected.push(code);
  }
  const validEvidence: PrevisManualState["evidence"] = {};
  for (const [key, value] of Object.entries(merged.evidence)) {
    if (!causalityKeys.has(key)) {
      if (strict.evidence && existing.evidence[key] !== value) {
        throw Object.assign(new Error(`节点证据引用了不存在的因果节点：${key}`), { code: "PREVIS_EVIDENCE_NODE_MISSING" });
      }
      continue;
    }
    validEvidence[key] = value;
  }
  const validNotes: PrevisManualState["nodeNotes"] = {};
  for (const [key, value] of Object.entries(merged.nodeNotes)) {
    if (!noteKeys.has(key)) {
      if (strict.nodeNotes && existing.nodeNotes[key] !== value) {
        throw Object.assign(new Error(`节点备注引用了不存在的节点：${key}`), { code: "PREVIS_NOTE_NODE_MISSING" });
      }
      continue;
    }
    validNotes[key] = value;
  }
  const validPositions: PrevisManualState["positions"] = {};
  for (const [key, value] of Object.entries(merged.positions)) {
    if (!nodeIds.has(key)) {
      const prior = existing.positions[key];
      const unchangedStale = Boolean(prior) && prior!.x === value.x && prior!.y === value.y;
      if (strict.positions && !unchangedStale) {
        throw Object.assign(new Error(`节点位置引用了不存在的节点：${key}`), { code: "PREVIS_POSITION_NODE_MISSING" });
      }
      continue;
    }
    validPositions[key] = value;
  }
  const cleaned: PrevisManualState = {
    ...merged,
    edges: validEdges,
    sfxCues: validSfx,
    protectedShotCodes: validProtected,
    evidence: validEvidence,
    nodeNotes: validNotes,
    positions: validPositions,
  };
  // 保存即视为对当前原剧本/分镜指纹的明确复核确认；写回后旧人工编辑重新绑定到当前镜头。
  writeManualRow(episodeId, episode.dramaId, cleaned, current.sourceHash, current.shotsHash);
  return buildEpisodePrevisCanvas(episodeId);
}

export function previsCanvasHash(canvas: PrevisCanvas): string {
  return createHash("sha256").update(JSON.stringify({ nodes: canvas.nodes.length, edges: canvas.edges, manual: canvas.manual })).digest("hex");
}

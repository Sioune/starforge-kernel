import type {
  PrevisAnimatic, PrevisAnimaticPanelSegment, PrevisAnimaticShot, PrevisKeyframePanel,
} from "./previs-model.ts";

const CROPS: PrevisAnimaticPanelSegment["crop"][] = ["top-left", "top-right", "bottom-left", "bottom-right"];
const DEFAULT_ROLES = ["First", "过渡1", "过渡2", "Last"];
const DEFAULT_POSITIONS = ["左上", "右上", "左下", "右下"];

const POSITION_ORDER: Record<string, number> = {
  左上: 0, 右上: 1, 左下: 2, 右下: 3,
  "top-left": 0, "top-right": 1, "bottom-left": 2, "bottom-right": 3,
};
const POSITION_CROP: Record<string, PrevisAnimaticPanelSegment["crop"]> = {
  左上: "top-left", 右上: "top-right", 左下: "bottom-left", 右下: "bottom-right",
  "top-left": "top-left", "top-right": "top-right", "bottom-left": "bottom-left", "bottom-right": "bottom-right",
};
const ROLE_CROP: Record<string, PrevisAnimaticPanelSegment["crop"]> = {
  first: "top-left", 首帧: "top-left",
  "过渡1": "top-right", transition1: "top-right", "transition-1": "top-right",
  "过渡2": "bottom-left", transition2: "bottom-left", "transition-2": "bottom-left",
  last: "bottom-right", 尾帧: "bottom-right",
};

function panelOrder(role: string, position = ""): number {
  const normalizedPosition = position.trim().toLowerCase();
  if (normalizedPosition in POSITION_ORDER) return POSITION_ORDER[normalizedPosition]!;
  const normalized = role.trim().toLowerCase();
  if (normalized === "first" || normalized === "首帧") return 0;
  if (normalized === "过渡1" || normalized === "transition1" || normalized === "transition-1") return 1;
  if (normalized === "过渡2" || normalized === "transition2" || normalized === "transition-2") return 2;
  if (normalized === "last" || normalized === "尾帧") return 3;
  return 5;
}

function cropForPanel(panel: PrevisKeyframePanel, fallbackIndex: number): PrevisAnimaticPanelSegment["crop"] {
  const position = panel.position.trim().toLowerCase();
  if (position in POSITION_CROP) return POSITION_CROP[position]!;
  const role = panel.role.trim().toLowerCase();
  if (role in ROLE_CROP) return ROLE_CROP[role]!;
  return CROPS[fallbackIndex % CROPS.length]!;
}

/**
 * 四格按真实位置（左上→右上→左下→右下）与时间顺序依次展示，而不是整张总图长期静止。
 * 只有明确为 2×2 四格时才切分；单幅/单格/未确认分格保留完整原图，返回仅 1 段 crop="full"，
 * 避免把单张关键帧盲切成四块。调用方可用 panelSegments.length 判断是否四格。
 */
export function buildPanelSegments(
  durationMs: number,
  panels: PrevisKeyframePanel[],
): PrevisAnimaticPanelSegment[] {
  const safeDuration = Math.max(1, Math.round(durationMs));
  if (panels.length !== 4) {
    const only = panels.length === 1 ? panels[0]! : undefined;
    return [{
      startMs: 0,
      endMs: safeDuration,
      panelIndex: 0,
      role: only?.role?.trim() || "Full",
      position: only?.position?.trim() || "全幅",
      crop: "full",
    }];
  }
  const ordered = panels.slice(0, 4).map((panel, index) => ({ panel, index }))
    .sort((a, b) => {
      const order = panelOrder(a.panel.role, a.panel.position) - panelOrder(b.panel.role, b.panel.position);
      return order !== 0 ? order : a.index - b.index;
    })
    .map(({ panel }) => panel);
  const count = ordered.length;
  return ordered.map((panel, index) => {
    const startMs = Math.round(safeDuration * index / count);
    const endMs = index === count - 1 ? safeDuration : Math.round(safeDuration * (index + 1) / count);
    return {
      startMs,
      endMs: Math.min(safeDuration, Math.max(startMs + 1, endMs)),
      panelIndex: index,
      role: panel.role?.trim() || DEFAULT_ROLES[index] || `面板${index + 1}`,
      position: panel.position?.trim() || DEFAULT_POSITIONS[index] || "",
      crop: cropForPanel(panel, index),
    };
  });
}

export function totalAnimaticDuration(animatic: Pick<PrevisAnimatic, "shots">): number {
  return animatic.shots.reduce((sum, shot) => sum + Math.max(0, shot.durationMs), 0);
}

export function shotAtTime<T extends { startMs: number; endMs: number }>(shots: T[], timeMs: number): T | null {
  if (shots.length === 0) return null;
  const total = shots.reduce((max, shot) => Math.max(max, shot.endMs), 0);
  const clamped = Math.max(0, Math.min(total, Math.round(timeMs)));
  return shots.find((shot) => clamped >= shot.startMs && clamped < shot.endMs)
    ?? shots[shots.length - 1] ?? null;
}

export function activePanelAt(shot: Pick<PrevisAnimaticShot, "panelSegments" | "startMs" | "endMs">, globalTimeMs: number): PrevisAnimaticPanelSegment | null {
  const segments = shot.panelSegments;
  if (segments.length === 0) return null;
  const local = Math.max(0, Math.round(globalTimeMs) - shot.startMs);
  return segments.find((segment) => local >= segment.startMs && local < segment.endMs)
    ?? segments[segments.length - 1] ?? null;
}

/** 按当前播放时间返回当前镜、四格面板片段、字幕与应触发的语音/音效提示。 */
export function resolveAnimaticFrame(animatic: PrevisAnimatic, timeMs: number): {
  timeMs: number;
  shot: PrevisAnimaticShot | null;
  panel: PrevisAnimaticPanelSegment | null;
  activeSubtitles: Array<{ speaker?: string; text: string }>;
  activeSfx: string[];
  activeSpeech: { id: string; kind: "dialogue" | "narration"; speaker?: string; text: string } | null;
  missingMedia: string[];
} {
  const shot = shotAtTime(animatic.shots, timeMs);
  if (!shot) {
    return { timeMs: 0, shot: null, panel: null, activeSubtitles: [], activeSfx: [], activeSpeech: null,
      missingMedia: animatic.warnings };
  }
  const panel = activePanelAt(shot, timeMs);
  const activeSubtitles = shot.subtitles
    .filter((cue) => timeMs >= cue.startMs && timeMs < cue.endMs)
    .map((cue) => ({ ...(cue.speaker ? { speaker: cue.speaker } : {}), text: cue.text }));
  const activeSfx = animatic.sfxCues
    .filter((cue) => timeMs >= cue.startMs && timeMs < cue.endMs)
    .map((cue) => cue.label);
  const speech = [...shot.dialogue, ...shot.narration]
    .find((cue) => timeMs >= cue.startMs && timeMs < cue.endMs);
  const missingMedia: string[] = [];
  if (!shot.hasKeyframe) missingMedia.push(`${shot.shotCode} 缺少优选关键帧`);
  if (!shot.hasVideo) missingMedia.push(`${shot.shotCode} 尚无成片视频，当前以关键帧预演`);
  if (shot.dialogue.length > 0 || shot.narration.length > 0) {
    if (!animatic.audio.referenceLabel) missingMedia.push("未加载人工参考音轨，可启用浏览器本地临时语音或选择本地音频文件");
  }
  return {
    timeMs: Math.max(0, Math.min(animatic.durationMs, Math.round(timeMs))),
    shot,
    panel,
    activeSubtitles,
    activeSfx,
    activeSpeech: speech ? {
      id: speech.id,
      kind: speech.kind === "narration" ? "narration" : "dialogue",
      ...(speech.speaker ? { speaker: speech.speaker } : {}),
      text: speech.text,
    } : null,
    missingMedia,
  };
}

/** 播放时防止把被保护的反应区压缩或跳过；返回当前所在保护区。 */
export function protectionZoneAt(animatic: PrevisAnimatic, timeMs: number): PrevisAnimatic["protectionZones"][number] | null {
  return animatic.protectionZones.find((zone) => timeMs >= zone.startMs && timeMs < zone.endMs) ?? null;
}

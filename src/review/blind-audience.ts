import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ASSET_DIR, all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { getEpisode, getAsset, listShots, selectedAssets, type Asset, type Shot } from "../domain.ts";
import { invokeText } from "../engine/invoke.ts";
import { getProfile } from "../providers/registry.ts";
import { getEpisodeCausality, type CausalityNode, type StoryCausalityPlan } from "../narrative/story-causality.ts";
import { buildEpisodePrevisCanvas } from "../previs/director-previs.ts";
import { buildPanelSegments } from "../shared/previs-playback.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";
import { assemblyRenderInputVersion } from "../assembly/render-input-version.ts";

/**
 * 独立观众盲审：
 * 第一步只给新上下文按顺序的可见画面与可听内容，绝不携带原剧本、分镜标题/提示词、
 * 剧情预期或前文；第二步才拿原剧本/因果事实对照复述，区分有意留白与漏戏。
 */
export type BlindReviewMode = "previs" | "final";

export type BlindVisibleSegment = {
  order: number;
  startMs: number;
  endMs: number;
  hasFrame: boolean;
  frameLabel: string;
  /** 正式片模式下的可见片段标记；不含分镜标题、提示词或剧情描述。 */
  kind: "keyframe-panel" | "video-clip";
};

export type BlindAudibleCue = {
  order: number;
  kind: "dialogue" | "narration" | "subtitle" | "sfx";
  speaker?: string;
  text: string;
  startMs: number;
  endMs: number;
};

/** 返回给模型/导出物的盲审材料：绝不包含原剧本、分镜标题/提示词、剧情预期或前文。 */
export type BlindAudiencePacket = {
  mode: BlindReviewMode;
  totalDurationMs: number;
  visible: BlindVisibleSegment[];
  audible: BlindAudibleCue[];
  caveat: string;
};

export type BlindRetellingInput = {
  sequenceSummary: string;
  motives: Array<{ character: string; motive: string; timeMs?: number }>;
  confusions: Array<{ description: string; timeMs?: number }>;
};

export type BlindComparisonIssue = {
  kind: "missing-beat" | "unintentional-ambiguity" | "intentional-ambiguity" | "motive-unclear";
  timeMs: number | null;
  shotCode?: string;
  nodeId?: string;
  description: string;
  fix: string;
  intentional?: boolean;
};

export type BlindComparison = {
  comparedAt: string;
  basis: "deterministic-comparison";
  caveat: string;
  understandingScore: number;
  understoodFacts: Array<{ nodeId: string; summary: string; timeMs: number | null; shotCode?: string }>;
  missedFacts: Array<{ nodeId: string; summary: string; timeMs: number | null; shotCode?: string }>;
  issues: BlindComparisonIssue[];
  intentionalAmbiguities: BlindComparisonIssue[];
  observedMotives: BlindRetellingInput["motives"];
  /** 明确标记：第二步只是字词/时间初筛，不是语义理解证明。 */
  screeningOnly?: boolean;
  /** 缺资料、抽样、无音频等初筛限制。 */
  limitations?: string[];
};

export type BlindAudienceReview = {
  id: string;
  episodeId: string;
  dramaId: string;
  mode: BlindReviewMode;
  status: "draft" | "awaiting-retelling" | "retelling" | "compared" | "stale";
  packet: BlindAudiencePacket;
  retelling: BlindRetellingInput | null;
  comparison: BlindComparison | null;
  inputHash: string;
  plotHash: string;
  reviewedVisual: boolean;
  degradedReason: string | null;
  profileLabel: string | null;
  stale: boolean;
  staleReasons: string[];
  createdAt: string;
  updatedAt: string;
};

export type BlindExportFrame = {
  label: string;
  mime: "image/jpeg";
  bytes: number;
  base64: string;
  dataUrl: string;
};

export type BlindAudienceExport = {
  packet: BlindAudiencePacket;
  manualForm: { sequenceSummary: string; motives: string; confusions: string };
  instructions: string;
  frames: BlindExportFrame[];
  missingFrames: string[];
  stale: boolean;
  staleReasons: string[];
  degradedReason: string | null;
};

type BlindReviewRow = {
  id: string; episode_id: string; drama_id: string; mode: string; status: string;
  packet_json: string; mapping_json: string; retelling_json: string | null;
  comparison_json: string | null; input_hash: string; plot_hash: string;
  reviewed_visual: number; degraded_reason: string | null; profile_label: string | null;
  created_at: string; updated_at: string;
};

type FrameCrop = "top-left" | "top-right" | "bottom-left" | "bottom-right" | "whole";

type MappingSegment = {
  shotId: string;
  shotCode: string;
  startMs: number;
  endMs: number;
  assetId: string | null;
  frameLabel: string;
  /** 匿名临时帧路径（仅内部映射/导出读取文件时使用，绝不进入提示词或导出 JSON）。 */
  path?: string | null;
  /** 仅在本次构建/抽帧过程中使用的源素材路径；落库前会剥离。 */
  sourcePath?: string | null;
  crop?: FrameCrop;
  /** 正式片抽帧时间：最终成片为总装全局时间，逐镜兜底为本段素材相对时间。 */
  sampleTimeMs?: number;
  mediaKind?: "image" | "video" | "final-render";
  missingReason?: string | null;
};

type Mapping = {
  strategy?: "previs-panels" | "final-render" | "selected-videos";
  segments: MappingSegment[];
  framePaths: Array<{ label: string; path: string; bytes?: number }>;
  shots: Array<{ id: string; code: string; title: string; startMs: number; endMs: number }>;
  audioNote?: string | null;
};

type BuildResult = {
  packet: BlindAudiencePacket;
  mapping: Mapping;
  inputHash: string;
  plotHash: string;
  strategy: "previs-panels" | "final-render" | "selected-videos";
  baseLimitation: string | null;
  audioMode: "previs" | "final-render" | "selected-videos";
  audioSourcePath: string | null;
  renderIdentity: { assemblyId: string; renderId: string; edlHash: string; edlJson: string } | null;
};

const BLIND_STEP1_SYSTEM_PROMPT = [
  "你是一名第一次观看这部短片的普通观众。你只能看到按顺序给出的画面，并听到或看到字幕中的对白/旁白。",
  "你不知道原剧本、分镜标题、提示词、剧情预期或前文；不要猜测你没看到的内容，也不要用任何先验设定补剧情。",
  "请按顺序复述你实际看到的画面与听到的内容，并说明：",
  "1) 每个主要人物想做什么、为什么这样做（动机）；",
  "2) 哪些时刻你看不懂、感到突兀或不知道人物为何改变主意，给出大致时间（毫秒）；",
  "3) 你理解到的因果链。",
  "只输出符合 schema 的 JSON；sequenceSummary 写复述，motives 写人物动机与时间，confusions 写困惑点与时间。",
].join("\n");

const BLIND_RETELLING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sequenceSummary", "motives", "confusions"],
  properties: {
    sequenceSummary: { type: "string" },
    motives: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["character", "motive", "timeMs"],
        properties: { character: { type: "string" }, motive: { type: "string" }, timeMs: { type: "number" } },
      },
    },
    confusions: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["description", "timeMs"],
        properties: { description: { type: "string" }, timeMs: { type: "number" } },
      },
    },
  },
} as const;

const CROP_ORDER: Exclude<FrameCrop, "whole">[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

const CROP_FILTERS: Record<Exclude<FrameCrop, "whole">, string> = {
  "top-left": "crop=iw/2:ih/2:0:0",
  "top-right": "crop=iw/2:ih/2:iw/2:0",
  "bottom-left": "crop=iw/2:ih/2:0:ih/2",
  "bottom-right": "crop=iw/2:ih/2:iw/2:ih/2",
};

const POSITION_CROPS: Record<string, Exclude<FrameCrop, "whole">> = {
  "左上": "top-left", "left-top": "top-left", "top-left": "top-left",
  "右上": "top-right", "right-top": "top-right", "top-right": "top-right",
  "左下": "bottom-left", "left-bottom": "bottom-left", "bottom-left": "bottom-left",
  "右下": "bottom-right", "right-bottom": "bottom-right", "bottom-right": "bottom-right",
};

const ROLE_CROPS: Record<string, Exclude<FrameCrop, "whole">> = {
  "first": "top-left", "首帧": "top-left", "起始画面": "top-left", "起幅": "top-left",
  "过渡1": "top-right", "过渡状态1": "top-right", "transition1": "top-right", "transition-1": "top-right",
  "过渡2": "bottom-left", "过渡状态2": "bottom-left", "transition2": "bottom-left", "transition-2": "bottom-left",
  "last": "bottom-right", "尾帧": "bottom-right", "结束画面": "bottom-right", "落幅": "bottom-right",
};

function asString(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

function specOf(shot: Shot): Record<string, unknown> {
  return fromJson<Record<string, unknown>>(shot.specJson, {});
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function fileState(path: string | null | undefined): { readable: boolean; size: number; mtimeMs: number } {
  if (!path) return { readable: false, size: 0, mtimeMs: 0 };
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size <= 0) return { readable: false, size: 0, mtimeMs: 0 };
    const fd = openSync(path, "r");
    closeSync(fd);
    return { readable: true, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  } catch {
    return { readable: false, size: 0, mtimeMs: 0 };
  }
}

function frameReadable(path: string | null | undefined): boolean {
  return fileState(path).readable;
}

function shotSnapshot(shot: Shot) {
  return {
    id: shot.id, code: shot.code, title: shot.title, ord: shot.ord, durationMs: Math.round(shot.durationMs),
    prompt: shot.prompt, negativePrompt: shot.negativePrompt, keyframePrompt: shot.keyframePrompt,
    keyframePanels: shot.keyframePanels, videoPrompt: shot.videoPrompt, videoPromptModel: shot.videoPromptModel,
    focusCharacters: shot.focusCharacters, cognitionTasks: shot.cognitionTasks, specJson: shot.specJson,
    updatedAt: shot.updatedAt,
  };
}

function assetSnapshot(asset: Asset | undefined) {
  if (!asset) return null;
  return {
    id: asset.id, kind: asset.kind, mime: asset.mime, sha256: asset.sha256, bytes: asset.bytes,
    width: asset.width, height: asset.height, durationMs: asset.durationMs,
    file: fileState(asset.path),
  };
}

function normalizeRetelling(raw: unknown): BlindRetellingInput {
  if (typeof raw === "string") {
    return { sequenceSummary: raw.trim(), motives: [], confusions: [] };
  }
  const source = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const motives = Array.isArray(source.motives) ? source.motives.flatMap((item) => {
    const row = item as Record<string, unknown>;
    const motive = asString(row.motive);
    if (!motive) return [];
    const timeMs = numberOrUndefined(row.timeMs);
    return [{ character: asString(row.character) || "未说明", motive, ...(timeMs !== undefined ? { timeMs } : {}) }];
  }) : [];
  const confusions = Array.isArray(source.confusions) ? source.confusions.flatMap((item) => {
    const row = item as Record<string, unknown>;
    const description = asString(row.description);
    if (!description) return [];
    const timeMs = numberOrUndefined(row.timeMs);
    return [{ description, ...(timeMs !== undefined ? { timeMs } : {}) }];
  }) : [];
  return {
    sequenceSummary: asString(source.sequenceSummary ?? source.summary ?? source.text),
    motives, confusions,
  };
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fence?.[1] ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(candidate.slice(start, end + 1)); }
  catch { return null; }
}

/** 第一步只接受严格符合 schema 的结构化复述；普通文本不能当作已看完画面。 */
function parseStructuredRetelling(text: string): { ok: true; retelling: BlindRetellingInput } | { ok: false } {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  const source = parsed as Record<string, unknown>;
  if (typeof source.sequenceSummary !== "string" || !source.sequenceSummary.trim()) return { ok: false };
  if (!Array.isArray(source.motives) || !Array.isArray(source.confusions)) return { ok: false };
  const retelling = normalizeRetelling(source);
  return retelling.sequenceSummary ? { ok: true, retelling } : { ok: false };
}

function normalizedPanelCrop(panel: { role?: string; position?: string }): Exclude<FrameCrop, "whole"> | null {
  const position = String(panel.position ?? "").trim().toLowerCase();
  if (POSITION_CROPS[position]) return POSITION_CROPS[position]!;
  const role = String(panel.role ?? "").trim().toLowerCase();
  return ROLE_CROPS[role] ?? null;
}

/**
 * 严格按实际 2×2 四格布局排序：
 * 优先使用每格声明的实际位置（左上/右上/左下/右下），其次按角色（First/过渡1/过渡2/Last）；
 * 只有确认是完整四格时才裁格；不足四格或版式不完整按单幅图整幅一次处理，避免整图重复四次。
 */
function orderedFourGrid(
  panels: Array<{ role: string; position: string }>,
): Array<{ crop: Exclude<FrameCrop, "whole">; role: string; position: string }> | null {
  if (panels.length !== 4) return null;
  const byPosition = new Map<Exclude<FrameCrop, "whole">, { role: string; position: string }>();
  for (const panel of panels) {
    const position = String(panel.position ?? "").trim().toLowerCase();
    const crop = POSITION_CROPS[position];
    if (crop && !byPosition.has(crop)) byPosition.set(crop, { role: panel.role, position: panel.position });
  }
  if (byPosition.size === 4) {
    return CROP_ORDER.map((crop) => ({ crop, ...byPosition.get(crop)! }));
  }
  const byRole = new Map<Exclude<FrameCrop, "whole">, { role: string; position: string }>();
  for (const panel of panels) {
    const role = String(panel.role ?? "").trim().toLowerCase();
    const crop = ROLE_CROPS[role];
    if (crop && !byRole.has(crop)) byRole.set(crop, { role: panel.role, position: panel.position });
  }
  if (byRole.size === 4) {
    return CROP_ORDER.map((crop) => ({ crop, ...byRole.get(crop)! }));
  }
  // 旧数据没有位置/角色标记：按既有 2×2 标准布局顺序（左上→右上→左下→右下）处理。
  return panels.map((panel, index) => ({ crop: CROP_ORDER[index]!, role: panel.role, position: panel.position }));
}

function clipEffectiveDurationMs(clip: { sourceInMs?: number; sourceOutMs?: number; speed?: number }): number {
  const sourceIn = Math.max(0, Number(clip.sourceInMs ?? 0) || 0);
  const sourceOut = Math.max(sourceIn, Number(clip.sourceOutMs ?? 0) || 0);
  const speed = Number(clip.speed ?? 1);
  const safeSpeed = Number.isFinite(speed) ? Math.max(0.25, Math.min(4, speed)) : 1;
  return Math.max(0, (sourceOut - sourceIn) / safeSpeed);
}

type FinalRenderChoice =
  | { ok: true; assemblyId: string; renderId: string; outputPath: string; edlJson: string; edlHash: string; clips: Array<Record<string, unknown>> }
  | { ok: false; reason: string };

function resolveFinalRender(episodeId: string, episodeAssemblyComplete: boolean): FinalRenderChoice {
  const assembly = get<{ id: string; status: string; edl_json: string }>(
    "SELECT id,status,edl_json FROM assemblies WHERE episode_id=? ORDER BY created_at DESC, id DESC LIMIT 1", episodeId,
  );
  if (!assembly) return { ok: false, reason: "本集尚无总装记录" };
  const edlJson = assembly.edl_json ?? "{}";
  const edlHash = createHash("sha256").update(edlJson).digest("hex");
  const edl = fromJson<{ clips?: Array<Record<string, unknown>> }>(edlJson, {});
  const clips = Array.isArray(edl.clips) ? edl.clips : [];
  if (clips.length === 0) return { ok: false, reason: "总装时间线没有可抽样的片段" };
  const renders = all<{
    id: string; output_path: string | null; source_edl_hash: string; source_input_version: string;
  }>(
    "SELECT id,output_path,source_edl_hash,source_input_version FROM assembly_renders WHERE assembly_id=? AND status='succeeded' ORDER BY created_at DESC, id DESC",
    assembly.id,
  );
  if (renders.length === 0) return { ok: false, reason: "总装尚无成功的已渲染成片" };
  let currentVersion: string | null = null;
  try { currentVersion = assemblyRenderInputVersion(assembly.id) ?? null; } catch { currentVersion = null; }
  let sawExisting = false;
  let sawCurrentEdl = false;
  let sawCurrentInput = false;
  for (const render of renders) {
    if (!render.output_path || !frameReadable(render.output_path)) continue;
    sawExisting = true;
    if (render.source_edl_hash && render.source_edl_hash !== edlHash) continue;
    sawCurrentEdl = true;
    if (render.source_input_version && currentVersion && render.source_input_version !== currentVersion) continue;
    sawCurrentInput = true;
    // 历史回执可能没有版本指纹；只有总装仍标记为已渲染/成片完整时才接受，避免把旧成片冒充当前成片。
    if ((!render.source_edl_hash || !render.source_input_version) && assembly.status !== "rendered" && !episodeAssemblyComplete) continue;
    return {
      ok: true, assemblyId: assembly.id, renderId: render.id, outputPath: render.output_path,
      edlJson, edlHash, clips,
    };
  }
  if (!sawExisting) return { ok: false, reason: "最终成片文件不存在或无法读取" };
  if (!sawCurrentEdl) return { ok: false, reason: "最终成片与当前总装 EDL 不一致（剪辑/重排后旧成片不可当作当前成片）" };
  if (!sawCurrentInput) return { ok: false, reason: "最终成片对应的素材版本已变化，旧成片不可当作当前成片" };
  return { ok: false, reason: "最终成片已过期，当前不可用" };
}

function buildPrevisMaterial(episodeId: string): {
  packet: BlindAudiencePacket; mapping: Mapping;
} {
  const canvas = buildEpisodePrevisCanvas(episodeId);
  const animatic = canvas.animatic;
  const shots = listShots(episodeId).sort((a, b) => a.ord - b.ord);
  const shotsById = new Map(shots.map((shot) => [shot.id, shot]));
  const visible: BlindVisibleSegment[] = [];
  const audible: BlindAudibleCue[] = [];
  const mapping: Mapping = { strategy: "previs-panels", segments: [], framePaths: [], shots: [] };
  let order = 0;
  for (const animaticShot of animatic.shots) {
    const shot = shotsById.get(animaticShot.shotId);
    const image = selectedAssets(animaticShot.shotId, "image");
    const imageReadable = Boolean(image && frameReadable(image.path));
    const panels = (animaticShot.panels ?? []).map((panel) => ({
      role: panel.role, position: panel.position, description: "",
    }));
    const previewSegments = animaticShot.panelSegments?.length
      ? animaticShot.panelSegments
      : buildPanelSegments(animaticShot.durationMs, panels);
    const layout = orderedFourGrid(panels);
    const shotId = animaticShot.shotId;
    const shotCode = animaticShot.shotCode;
    if (image && layout) {
      for (let index = 0; index < CROP_ORDER.length; index += 1) {
        const slot = previewSegments[index];
        const slotStart = slot ? Math.max(0, Math.round(slot.startMs)) : Math.round(animaticShot.durationMs * index / 4);
        const slotEnd = slot ? Math.max(slotStart + 1, Math.round(slot.endMs)) : Math.round(animaticShot.durationMs * (index + 1) / 4);
        const startMs = animaticShot.startMs + slotStart;
        const endMs = Math.max(startMs + 1, Math.min(animaticShot.endMs, animaticShot.startMs + slotEnd));
        const label = `F${String(visible.length + 1).padStart(2, "0")}`;
        order += 1;
        visible.push({
          order, startMs, endMs, hasFrame: imageReadable, frameLabel: label, kind: "keyframe-panel",
        });
        mapping.segments.push({
          shotId, shotCode, startMs, endMs, assetId: image.id, frameLabel: label,
          path: null, sourcePath: image.path, crop: layout[index]!.crop, mediaKind: "image",
        });
      }
    } else if (image) {
      // 单幅图（或无法确认完整 2×2 四格版式）：整幅只呈现一次，不把原图重复四份。
      const label = `F${String(visible.length + 1).padStart(2, "0")}`;
      order += 1;
      const startMs = animaticShot.startMs;
      const endMs = Math.max(startMs + 1, animaticShot.endMs);
      visible.push({
        order, startMs, endMs, hasFrame: imageReadable, frameLabel: label, kind: "keyframe-panel",
      });
      mapping.segments.push({
        shotId, shotCode, startMs, endMs, assetId: image.id, frameLabel: label,
        path: null, sourcePath: image.path, crop: "whole", mediaKind: "image",
      });
    } else {
      // 缺少关键帧时保留预演时间线占位，明确 hasFrame=false，不伪造画面。
      for (const slot of previewSegments) {
        const startMs = animaticShot.startMs + Math.max(0, Math.round(slot.startMs));
        const endMs = Math.max(startMs + 1, Math.min(animaticShot.endMs, animaticShot.startMs + Math.round(slot.endMs)));
        const label = `F${String(visible.length + 1).padStart(2, "0")}`;
        order += 1;
        visible.push({
          order, startMs, endMs, hasFrame: false, frameLabel: label, kind: "keyframe-panel",
        });
        const crop: FrameCrop = slot.crop === "full" ? "whole" : slot.crop;
        mapping.segments.push({
          shotId, shotCode, startMs, endMs, assetId: null, frameLabel: label,
          path: null, sourcePath: null, crop, mediaKind: "image",
        });
      }
    }
    // 预演模式只复用预演屏幕实际显示的字幕文本与时间：
    // 不加入音效脚本、策划标注、说话人提示或四格描述。
    for (const cue of animaticShot.subtitles ?? []) {
      const text = asString(cue.text);
      if (!text) continue;
      const startMs = Math.max(animaticShot.startMs, Math.min(animaticShot.endMs - 1, Math.round(cue.startMs)));
      const endMs = Math.max(startMs + 1, Math.min(animaticShot.endMs, Math.round(cue.endMs)));
      order += 1;
      audible.push({ order, kind: "subtitle", text, startMs, endMs });
    }
    mapping.shots.push({
      id: shotId, code: shotCode, title: shot?.title ?? "",
      startMs: animaticShot.startMs, endMs: animaticShot.endMs,
    });
  }
  const packet: BlindAudiencePacket = {
    mode: "previs",
    totalDurationMs: Math.max(0, Math.round(animatic.durationMs)),
    visible,
    audible,
    caveat: "预演模式：只复用预演时间线中屏幕实际显示的字幕文本与时间（不加入策划备注、音效提示、说话人标注或面板说明，也不含分镜标题/提示词/原剧本）；画面为按实际四格布局匿名裁切重编码的临时帧（单幅图按整幅一次呈现），缺帧不会回退使用原图并会明确列出。预演材料没有真实音频/配音，仅字幕文本与时间，不声称已看完整成片。",
  };
  return { packet, mapping };
}

function buildFinalMaterial(episodeId: string, episode: { assemblyComplete: boolean }): {
  packet: BlindAudiencePacket;
  mapping: Mapping;
  strategy: "final-render" | "selected-videos";
  baseLimitation: string | null;
  audioSourcePath: string | null;
  renderIdentity: { assemblyId: string; renderId: string; edlHash: string; edlJson: string } | null;
} {
  const shots = listShots(episodeId).sort((a, b) => a.ord - b.ord);
  const shotsById = new Map(shots.map((shot) => [shot.id, shot]));
  const finalChoice = resolveFinalRender(episodeId, episode.assemblyComplete);
  const visible: BlindVisibleSegment[] = [];
  const mapping: Mapping = { segments: [], framePaths: [], shots: [] };
  let order = 0;
  if (finalChoice.ok) {
    mapping.strategy = "final-render";
    let currentDurationMs = 0;
    let processed = 0;
    const assembledShots = new Map<string, { id: string; code: string; title: string; startMs: number; endMs: number }>();
    for (const raw of finalChoice.clips) {
      const clip = raw as {
        shotId?: unknown; assetId?: unknown; sourceInMs?: unknown; sourceOutMs?: unknown;
        speed?: unknown; transitionIn?: { type?: unknown; durationMs?: unknown };
      };
      const shotId = asString(clip.shotId);
      if (!shotId) continue;
      const shot = shotsById.get(shotId);
      const durationMs = clipEffectiveDurationMs({
        sourceInMs: Number(clip.sourceInMs ?? 0) || 0,
        sourceOutMs: Number(clip.sourceOutMs ?? 0) || 0,
        speed: Number(clip.speed ?? 1) || 1,
      });
      const safeDurationMs = Math.max(1, durationMs);
      let startMs = 0;
      if (processed > 0) {
        const transition = clip.transitionIn ?? {};
        const requested = transition.type === "fade" ? Math.max(0, Number(transition.durationMs ?? 0) || 0) : 0;
        const fade = Math.min(requested, currentDurationMs / 2, safeDurationMs / 2);
        startMs = fade >= 80 ? currentDurationMs - fade : currentDurationMs;
      }
      const endMs = startMs + safeDurationMs;
      currentDurationMs = endMs;
      processed += 1;
      order += 1;
      const label = `C${String(order).padStart(2, "0")}`;
      const roundedStart = Math.max(0, Math.round(startMs));
      const roundedEnd = Math.max(roundedStart + 1, Math.round(endMs));
      const totalMs = Math.max(1, Math.round(currentDurationMs));
      const sampleTimeMs = Math.max(0, Math.min(Math.round((roundedStart + roundedEnd) / 2), Math.max(0, totalMs - 1)));
      const shotCode = shot?.code ?? "未知分镜";
      visible.push({
        order, startMs: roundedStart, endMs: roundedEnd, hasFrame: frameReadable(finalChoice.outputPath),
        frameLabel: label, kind: "video-clip",
      });
      mapping.segments.push({
        shotId, shotCode, startMs: roundedStart, endMs: roundedEnd,
        assetId: typeof clip.assetId === "string" ? clip.assetId : null,
        frameLabel: label, path: null, sourcePath: finalChoice.outputPath,
        crop: "whole", sampleTimeMs, mediaKind: "final-render",
      });
      const existing = assembledShots.get(shotId);
      if (existing) {
        existing.startMs = Math.min(existing.startMs, roundedStart);
        existing.endMs = Math.max(existing.endMs, roundedEnd);
      } else {
        assembledShots.set(shotId, {
          id: shotId, code: shotCode, title: shot?.title ?? "", startMs: roundedStart, endMs: roundedEnd,
        });
      }
    }
    mapping.shots = [...assembledShots.values()];
    const packet: BlindAudiencePacket = {
      mode: "final",
      totalDurationMs: Math.max(0, Math.round(currentDurationMs)),
      visible,
      audible: [],
      caveat: "正式片模式：已使用本集当前可用的最终已渲染成片，按真实总装时间线抽取匿名临时静帧；未提供原剧本、分镜标题/提示词、spec 台词/声音/说明或人物姓名。抽样静帧不等同于连续观看成片。",
    };
    return {
      packet, mapping, strategy: "final-render", baseLimitation: null,
      audioSourcePath: finalChoice.outputPath,
      renderIdentity: {
        assemblyId: finalChoice.assemblyId, renderId: finalChoice.renderId,
        edlHash: finalChoice.edlHash, edlJson: finalChoice.edlJson,
      },
    };
  }
  // 没有可用最终成片：具体如实降级为逐镜选中视频抽帧（本段素材相对时间，不按整集时间）。
  mapping.strategy = "selected-videos";
  let cursor = 0;
  for (const shot of shots) {
    const durationMs = Math.max(0, Math.round(shot.durationMs));
    const startMs = cursor;
    const endMs = cursor + durationMs;
    cursor = endMs;
    order += 1;
    const label = `C${String(order).padStart(2, "0")}`;
    const video = selectedAssets(shot.id, "video");
    const readable = Boolean(video && frameReadable(video.path));
    const sourceDurationMs = Number.isFinite(Number(video?.durationMs)) && Number(video?.durationMs) > 0
      ? Number(video!.durationMs) : Math.max(1, durationMs);
    const localMidpoint = Math.round((durationMs > 0 ? durationMs : sourceDurationMs) / 2);
    const sampleTimeMs = Math.max(0, Math.min(localMidpoint, Math.max(0, Math.round(sourceDurationMs) - 1)));
    visible.push({
      order, startMs, endMs: Math.max(startMs + 1, endMs), hasFrame: readable,
      frameLabel: label, kind: "video-clip",
    });
    mapping.segments.push({
      shotId: shot.id, shotCode: shot.code, startMs, endMs: Math.max(startMs + 1, endMs),
      assetId: video?.id ?? null, frameLabel: label, path: null,
      sourcePath: video?.path ?? null, crop: "whole", sampleTimeMs, mediaKind: "video",
    });
    mapping.shots.push({ id: shot.id, code: shot.code, title: shot.title, startMs, endMs });
  }
  const reason = finalChoice.ok ? "最终成片不可用" : finalChoice.reason;
  const packet: BlindAudiencePacket = {
    mode: "final",
    totalDurationMs: cursor,
    visible,
    audible: [],
    caveat: `正式片模式：未使用最终已渲染成片（${reason}），当前仅为逐镜选中视频抽帧，按本段素材相对时间取样，不等同于总装成片、也不按真实总装时间线；未提供原剧本、分镜标题/提示词、spec 台词/声音/说明或人物姓名。抽样静帧不等同于连续观看成片。`,
  };
  return {
    packet, mapping, strategy: "selected-videos",
    baseLimitation: `正式片未使用最终已渲染成片（${reason}），当前仅为逐镜选中视频抽帧，不等同于总装成片；没有真实音频。`,
    audioSourcePath: null,
    renderIdentity: null,
  };
}

function buildPacketAndMapping(episodeId: string, mode: BlindReviewMode): BuildResult {
  const episode = getEpisode(episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const shots = listShots(episodeId).sort((a, b) => a.ord - b.ord);
  const shotSnapshots = shots.map(shotSnapshot);
  let packet: BlindAudiencePacket;
  let mapping: Mapping;
  let strategy: BuildResult["strategy"];
  let baseLimitation: string | null;
  let audioSourcePath: string | null;
  let renderIdentity: BuildResult["renderIdentity"] = null;
  if (mode === "previs") {
    const built = buildPrevisMaterial(episodeId);
    packet = built.packet;
    mapping = built.mapping;
    strategy = "previs-panels";
    baseLimitation = null;
    audioSourcePath = null;
  } else {
    const built = buildFinalMaterial(episodeId, episode);
    packet = built.packet;
    mapping = built.mapping;
    strategy = built.strategy;
    baseLimitation = built.baseLimitation;
    audioSourcePath = built.audioSourcePath;
    renderIdentity = built.renderIdentity;
  }
  const segmentAssetIds = [...new Set(mapping.segments.map((segment) => segment.assetId).filter((id): id is string => Boolean(id)))];
  const assetSnapshots = segmentAssetIds.map((assetId) => ({ assetId, snapshot: assetSnapshot(getAsset(assetId)) }));
  let finalRenderSnapshot: unknown = null;
  if (mode === "final") {
    const selectedVideoSnapshots = [...new Set(mapping.segments.map((segment) => segment.shotId))]
      .map((shotId) => ({ shotId, selectedVideo: assetSnapshot(selectedAssets(shotId, "video")) }));
    finalRenderSnapshot = {
      strategy,
      renderIdentity,
      segments: mapping.segments.map((segment) => [segment.frameLabel, segment.shotId, segment.startMs, segment.endMs, segment.sampleTimeMs ?? null]),
      audioSource: audioSourcePath ? fileState(audioSourcePath) : null,
      selectedVideos: selectedVideoSnapshots,
    };
  }
  const inputPayload = {
    version: 2,
    mode,
    strategy,
    totalDurationMs: packet.totalDurationMs,
    visible: packet.visible.map((item) => [item.order, item.startMs, item.endMs, item.frameLabel, item.kind, item.hasFrame]),
    audible: packet.audible.map((item) => [item.order, item.kind, item.text, item.startMs, item.endMs]),
    segments: mapping.segments.map((item) => [
      item.frameLabel, item.shotId, item.shotCode, item.startMs, item.endMs,
      item.assetId, item.crop ?? null, item.sampleTimeMs ?? null, item.mediaKind ?? null,
    ]),
    shots: shotSnapshots,
    assets: assetSnapshots,
    finalRender: finalRenderSnapshot,
  };
  const inputHash = hashJson(inputPayload);
  const causality = getEpisodeCausality(episodeId, { deriveIfMissing: false });
  const plotPayload = {
    version: 2,
    sourceScript: episode.sourceScript,
    synopsis: episode.synopsis,
    shots: shotSnapshots,
    causality: {
      status: causality.status, derived: causality.derived, stale: causality.stale,
      sourceHash: causality.sourceHash, shotsHash: causality.shotsHash,
      plan: causality.plan, revision: causality.revision, updatedAt: causality.updatedAt,
    },
  };
  const plotHash = hashJson(plotPayload);
  return {
    packet, mapping, inputHash, plotHash, strategy, baseLimitation, audioSourcePath,
    audioMode: mode === "previs" ? "previs" : strategy === "final-render" ? "final-render" : "selected-videos",
    renderIdentity,
  };
}

function sanitizeMappingForStorage(mapping: Mapping): Mapping {
  return {
    strategy: mapping.strategy,
    framePaths: (mapping.framePaths ?? []).map((frame) => ({
      label: frame.label, path: frame.path, ...(frame.bytes !== undefined ? { bytes: frame.bytes } : {}),
    })),
    shots: mapping.shots.map((shot) => ({ ...shot })),
    segments: mapping.segments.map((segment) => ({
      shotId: segment.shotId, shotCode: segment.shotCode, startMs: segment.startMs, endMs: segment.endMs,
      assetId: segment.assetId, frameLabel: segment.frameLabel,
      path: segment.path ?? null,
      ...(segment.crop ? { crop: segment.crop } : {}),
      ...(segment.sampleTimeMs !== undefined ? { sampleTimeMs: segment.sampleTimeMs } : {}),
      ...(segment.mediaKind ? { mediaKind: segment.mediaKind } : {}),
      ...(segment.missingReason ? { missingReason: segment.missingReason } : {}),
    })),
    ...(mapping.audioNote ? { audioNote: mapping.audioNote } : {}),
  };
}

function storedFrameProblem(mapping: Mapping, packet: BlindAudiencePacket): string | null {
  const readableLabels = new Set<string>();
  for (const frame of mapping.framePaths ?? []) {
    if (!frame.path || !frameReadable(frame.path)) {
      return `盲审匿名帧无法读取或已丢失（${frame.label}），原盲审材料失效`;
    }
    readableLabels.add(frame.label);
  }
  for (const segment of mapping.segments ?? []) {
    if (segment.path && !frameReadable(segment.path)) {
      return `盲审匿名帧无法读取或已丢失（${segment.frameLabel}），原盲审材料失效`;
    }
    if (segment.path) readableLabels.add(segment.frameLabel);
  }
  for (const visible of packet.visible ?? []) {
    if (visible.hasFrame && !readableLabels.has(visible.frameLabel)) {
      return `盲审匿名帧无法读取或已丢失（${visible.frameLabel}），原盲审材料失效`;
    }
  }
  return null;
}

function rowById(reviewId: string): BlindReviewRow | undefined {
  return get<BlindReviewRow>("SELECT * FROM blind_audience_reviews WHERE id=?", reviewId);
}

function viewFromRow(row: BlindReviewRow): BlindAudienceReview {
  const episode = getEpisode(row.episode_id);
  const packet = fromJson<BlindAudiencePacket>(row.packet_json, {
    mode: row.mode === "final" ? "final" : "previs", totalDurationMs: 0, visible: [], audible: [], caveat: "",
  });
  let stale = false;
  const staleReasons: string[] = [];
  if (!episode) {
    stale = true; staleReasons.push("剧集已不存在");
  } else {
    try {
      const mode: BlindReviewMode = row.mode === "final" ? "final" : "previs";
      const current = buildPacketAndMapping(row.episode_id, mode);
      if (current.inputHash !== row.input_hash) {
        stale = true;
        staleReasons.push("按顺序的可见画面或可听内容已变化（素材替换、分镜修改/重排、成片可用性变化或原素材不可读），原盲审复述失效，需要重新盲审");
      }
      if (current.plotHash !== row.plot_hash) {
        stale = true;
        staleReasons.push("原剧本、分镜内容或剧情因果事实已变化，第二步比对依据失效，需要重新比对或重新盲审");
      }
      const mapping = fromJson<Mapping>(row.mapping_json, { segments: [], framePaths: [], shots: [] });
      const frameProblem = storedFrameProblem(mapping, packet);
      if (frameProblem) {
        stale = true; staleReasons.push(frameProblem);
      }
    } catch {
      stale = true; staleReasons.push("无法读取当前剧集内容");
    }
  }
  const baseStatus = row.status as BlindAudienceReview["status"];
  return {
    id: row.id,
    episodeId: row.episode_id,
    dramaId: row.drama_id,
    mode: row.mode === "final" ? "final" : "previs",
    status: stale ? "stale" : baseStatus,
    packet,
    retelling: fromJson<BlindRetellingInput | null>(row.retelling_json, null),
    comparison: fromJson<BlindComparison | null>(row.comparison_json, null),
    inputHash: row.input_hash,
    plotHash: row.plot_hash,
    reviewedVisual: row.reviewed_visual === 1,
    degradedReason: row.degraded_reason,
    profileLabel: row.profile_label,
    stale, staleReasons,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getBlindAudienceReview(reviewId: string): BlindAudienceReview | null {
  const row = rowById(reviewId);
  return row ? viewFromRow(row) : null;
}

export function listEpisodeBlindReviews(episodeId: string, mode?: BlindReviewMode): BlindAudienceReview[] {
  const rows = mode
    ? all<BlindReviewRow>("SELECT * FROM blind_audience_reviews WHERE episode_id=? AND mode=? ORDER BY created_at DESC, id DESC LIMIT 20", episodeId, mode)
    : all<BlindReviewRow>("SELECT * FROM blind_audience_reviews WHERE episode_id=? ORDER BY created_at DESC, id DESC LIMIT 20", episodeId);
  return rows.map(viewFromRow);
}

async function extractPrevisFrame(sourcePath: string, crop: FrameCrop, outputPath: string): Promise<boolean> {
  const filter = crop === "whole" ? null : CROP_FILTERS[crop];
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-i", sourcePath,
    ...(filter ? ["-vf", filter] : []),
    "-frames:v", "1",
    "-map_metadata", "-1", "-map_chapters", "-1",
    "-an", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2", "-y", outputPath,
  ];
  try {
    await captureObservedProcess(FFMPEG_EXECUTABLE, args, { timeoutMs: 45_000 });
    return frameReadable(outputPath);
  } catch {
    return false;
  }
}

async function extractVideoFrame(sourcePath: string, timeMs: number, outputPath: string): Promise<boolean> {
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-ss", (Math.max(0, timeMs) / 1000).toFixed(3),
    "-i", sourcePath,
    "-map", "0:v:0",
    "-frames:v", "1",
    "-map_metadata", "-1", "-map_chapters", "-1",
    "-an", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2", "-y", outputPath,
  ];
  try {
    await captureObservedProcess(FFMPEG_EXECUTABLE, args, { timeoutMs: 45_000 });
    return frameReadable(outputPath);
  } catch {
    return false;
  }
}

async function materializeAnonymousFrames(
  reviewId: string,
  mode: BlindReviewMode,
  mapping: Mapping,
  packet: BlindAudiencePacket,
  built: BuildResult,
): Promise<{ missingFrames: string[]; frameCount: number }> {
  const directory = join(ASSET_DIR, "blind-review", reviewId);
  mapping.framePaths = [];
  const missingFrames: string[] = [];
  for (const segment of mapping.segments) {
    const target = join(directory, `${segment.frameLabel}.jpg`);
    let generated = false;
    if (segment.sourcePath && frameReadable(segment.sourcePath)) {
      mkdirSync(directory, { recursive: true });
      rmSync(target, { force: true });
      generated = mode === "previs"
        ? await extractPrevisFrame(segment.sourcePath, segment.crop ?? (segment.mediaKind === "image" ? "whole" : "whole"), target)
        : await extractVideoFrame(segment.sourcePath, segment.sampleTimeMs ?? 0, target);
      if (generated && !frameReadable(target)) generated = false;
    }
    const visible = packet.visible.find((item) => item.frameLabel === segment.frameLabel);
    if (generated) {
      const stat = statSync(target);
      segment.path = target;
      segment.missingReason = null;
      mapping.framePaths.push({ label: segment.frameLabel, path: target, bytes: stat.size });
      if (visible) visible.hasFrame = true;
    } else {
      rmSync(target, { force: true });
      segment.path = null;
      segment.missingReason = segment.sourcePath ? "匿名裁格/抽帧重编码失败" : "缺少可读源素材";
      if (visible) visible.hasFrame = false;
      missingFrames.push(segment.frameLabel);
    }
  }
  const audioNote = built.audioMode === "previs"
    ? "预演材料没有真实音频/配音，仅包含屏幕字幕文本与时间。"
    : built.audioMode === "final-render"
      ? "本盲审材料没有真实音频（未抽取或转写任何音轨，不含任何台词、声音或人物姓名；即使最终成片含音轨也未提供真实音频），仅提供按总装时间线抽取的静帧。"
      : "没有真实音频：当前仅逐镜静帧抽样，未提供真实音频（即使所选视频含音轨也未附加或转写）。";
  packet.caveat = `${packet.caveat} ${audioNote}`.trim();
  mapping.audioNote = audioNote;
  return { missingFrames, frameCount: mapping.framePaths.length };
}

/**
 * 只接受可证实隔离的新上下文通道：
 * deepseek-chat 适配器只发送 systemPromptOverride + 本次提示词 + 本地匿名帧转成 data URL 的图片；
 * 不携带历史/项目/源码上下文，也没有工具可读取本机文件。
 * 本机智能体（codex-agent / antigravity-agent）可能读取工作区/源码或项目上下文，不能证实隔离，拒绝自动发送。
 */
type VisualChannel =
  | { ok: true; profileId: string; label: string }
  | { ok: false; message: string };

function visualChannel(profileId: string | undefined): VisualChannel {
  const requested = profileId?.trim();
  if (!requested) {
    return {
      ok: false,
      message: "未明确指定盲审视觉通道：不会自动选择或调用任何模型；请人工填写复述，或明确选择可证实隔离的直连视觉组合后重新发起。",
    };
  }
  const profile = getProfile(requested);
  if (!profile) {
    return { ok: false, message: `指定的盲审视觉通道不存在（${requested}）；未调用模型，请改选有效通道或人工填写复述。` };
  }
  if (!profile.enabled) {
    return { ok: false, message: `指定的盲审视觉通道「${profile.label}」已停用；未调用模型，请启用或改选通道，或人工填写复述。` };
  }
  if (profile.capability !== "text") {
    return { ok: false, message: `指定的盲审通道「${profile.label}」不是文本视觉通道；未调用模型，请改选通道或人工填写复述。` };
  }
  if (profile.adapter !== "deepseek-chat") {
    return {
      ok: false,
      message: `指定的盲审通道「${profile.label}」不是可证实隔离的新上下文（该适配器属于本机智能体/非直连视觉通道，可能读取工作区源码、项目上下文或通过本机工具访问文件）；已拒绝自动发送，未调用模型，请人工填写复述或改选可发送匿名图片数据的直连视觉文本组合。`,
    };
  }
  return { ok: true, profileId: profile.id, label: profile.label };
}

function pushUniqueNote(notes: string[], note: string | null | undefined) {
  const clean = asString(note);
  if (clean && !notes.includes(clean)) notes.push(clean);
}

/**
 * 创建一次全新上下文的盲审。runStep1=true 时尝试调用所选隔离视觉通道；没有隔离视觉能力或
 * 无可用匿名帧时不伪造“已看全片”，而是进入 awaiting-retelling 并说明降级原因。
 * 仅在显式 runStep1 且显式 profileId 时调用模型。
 */
export async function createBlindAudienceReview(
  episodeId: string,
  options: { mode?: BlindReviewMode; runStep1?: boolean; profileId?: string } = {},
): Promise<BlindAudienceReview> {
  const episode = getEpisode(episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const mode: BlindReviewMode = options.mode === "final" ? "final" : "previs";
  const built = buildPacketAndMapping(episodeId, mode);
  const id = newId("bar");
  const now = nowIso();
  let status: BlindAudienceReview["status"] = "awaiting-retelling";
  const notes: string[] = [];
  let reviewedVisual = false;
  let profileLabel: string | null = null;
  let retelling: BlindRetellingInput | null = null;
  let comparison: BlindComparison | null = null;
  const mapping: Mapping = structuredClone(built.mapping);
  const packet: BlindAudiencePacket = structuredClone(built.packet);

  pushUniqueNote(notes, built.baseLimitation);
  const materialized = await materializeAnonymousFrames(id, mode, mapping, packet, built);
  if (materialized.missingFrames.length > 0) {
    const shown = materialized.missingFrames.slice(0, 8).join("、");
    const suffix = materialized.missingFrames.length > 8 ? ` 等 ${materialized.missingFrames.length} 段` : "";
    notes.push(`有 ${materialized.missingFrames.length} 个可见片段缺少可用的匿名画面帧（${shown}${suffix}）；失败时未回退使用原图或原视频，不声称已看全片。`);
  }

  if (options.runStep1) {
    const channel = visualChannel(options.profileId);
    if (!channel.ok) {
      status = "awaiting-retelling";
      notes.push(channel.message);
    } else {
      profileLabel = channel.label;
      if (materialized.frameCount === 0) {
        status = "awaiting-retelling";
        notes.push("没有任何可用的匿名画面帧，未调用视觉通道（无图不会假装已审）；请人工填写复述。");
      } else {
        const orderedSegments = mapping.segments.map((segment) => ({
          segment,
          path: segment.path && frameReadable(segment.path) ? segment.path : null,
        }));
        const present = orderedSegments.filter((item) => item.path);
        const missingLabels = orderedSegments.filter((item) => !item.path).map((item) => item.segment.frameLabel);
        const localImagePaths = present.map((item) => item.path!);
        const framesInOrder = present.map((item) => ({
          frame: item.segment.frameLabel,
          startMs: item.segment.startMs,
          endMs: item.segment.endMs,
        }));
        const prompt = JSON.stringify({
          instruction: "只能依据按顺序附上的匿名画面帧与下列可听/字幕内容复述。缺失的帧会明确列出，不要填补未看到的内容；不要猜测人物姓名或原剧本。",
          timelineTotalMs: packet.totalDurationMs,
          framesInOrder,
          missingFrames: missingLabels,
          audibleContent: packet.audible,
          caveat: packet.caveat,
        });
        // 最小 scope：不自动绑定 episode/shot 目标，避免混入流水线或落库 scope 污染。
        const invoked = await invokeText({
          profileId: channel.profileId,
          scope: { taskRole: "blind-audience-step1" },
          prompt,
          systemPromptOverride: BLIND_STEP1_SYSTEM_PROMPT,
          localImagePaths,
          requestOptions: { codexOutputSchema: BLIND_RETELLING_SCHEMA },
          timeoutMs: 10 * 60 * 1000,
        });
        if (!invoked.ok) {
          status = "awaiting-retelling";
          notes.push(`视觉通道调用失败（${invoked.error.code}：${invoked.error.message}）；请人工填写复述再比对，不会声称已看全片。`);
        } else {
          const parsed = parseStructuredRetelling(invoked.text);
          if (!parsed.ok) {
            status = "awaiting-retelling";
            notes.push("视觉通道返回了非结构化文本或缺少 schema 字段，未将其当作已完成盲审；请人工填写复述或明确重试，不会假装已审。");
          } else {
            retelling = parsed.retelling;
            status = retelling.sequenceSummary ? "retelling" : "awaiting-retelling";
            reviewedVisual = Boolean(retelling.sequenceSummary) && localImagePaths.length > 0;
          }
        }
      }
    }
  }

  run(
    `INSERT INTO blind_audience_reviews
      (id, episode_id, drama_id, mode, status, packet_json, mapping_json, retelling_json, comparison_json,
       input_hash, plot_hash, reviewed_visual, degraded_reason, profile_label, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, episodeId, episode.dramaId, mode, status, toJson(packet), toJson(sanitizeMappingForStorage(mapping)),
    retelling ? toJson(retelling) : null, comparison ? toJson(comparison) : null,
    built.inputHash, built.plotHash, reviewedVisual ? 1 : 0, notes.length ? notes.join(" ") : null, profileLabel, now, now,
  );
  return getBlindAudienceReview(id)!;
}

/** 人工填入/修改第一步复述；已失效（内容变化）的盲审拒绝继续比对，必须重新发起。 */
export function submitBlindRetelling(reviewId: string, retelling: unknown): BlindAudienceReview {
  const row = rowById(reviewId);
  if (!row) throw Object.assign(new Error("盲审记录不存在"), { code: "BLIND_REVIEW_NOT_FOUND" });
  const view = viewFromRow(row);
  if (view.stale) {
    throw Object.assign(
      new Error(`盲审已失效：${view.staleReasons.join("；")}。请重新发起盲审。`),
      { code: "BLIND_REVIEW_STALE" },
    );
  }
  const normalized = normalizeRetelling(retelling);
  if (!normalized.sequenceSummary && normalized.motives.length === 0 && normalized.confusions.length === 0) {
    throw Object.assign(new Error("复述内容为空"), { code: "BLIND_RETELLING_REQUIRED" });
  }
  run(
    "UPDATE blind_audience_reviews SET retelling_json=?, comparison_json=NULL, status='retelling', updated_at=? WHERE id=?",
    toJson(normalized), nowIso(), reviewId,
  );
  return getBlindAudienceReview(reviewId)!;
}

function tokens(text: string): Set<string> {
  const cleaned = text.replace(/[\s，,。．.!！？?：:；;、「」『』“”"'（）()【】\[\]《》—\-…]/gu, "");
  const out = new Set<string>();
  for (let index = 0; index < cleaned.length - 1; index += 1) {
    out.add(cleaned.slice(index, index + 2));
  }
  if (cleaned.length === 1) out.add(cleaned);
  return out;
}

function coverage(reference: string, candidate: string): number {
  const ref = tokens(reference);
  if (ref.size === 0) return 0;
  const cand = tokens(candidate);
  let hit = 0;
  for (const token of ref) if (cand.has(token)) hit += 1;
  return hit / ref.size;
}

function cueGlobalTime(mapping: Mapping, shotCode: string, localSec: number): number | null {
  const shot = mapping.shots.find((item) => item.code === shotCode);
  if (!shot) return null;
  return shot.startMs + Math.max(0, Math.round(localSec * 1000));
}

function nodeTimes(mapping: Mapping, node: CausalityNode): { timeMs: number | null; shotCode?: string } {
  const cue = node.cues[0];
  if (!cue) return { timeMs: null };
  return {
    timeMs: cueGlobalTime(mapping, cue.shotCode, cue.startSec ?? 0),
    shotCode: cue.shotCode,
  };
}

function nodeSourceText(node: CausalityNode): string {
  return [node.summary, node.sourceQuote ?? "", ...node.cues.map((cue) => cue.evidence)].join(" ");
}

function isIntentionalSuspense(node: CausalityNode): boolean {
  return node.kind === "suspense" || node.intentionalSuspense === true;
}

function findSuspenseForConfusion(
  plan: StoryCausalityPlan,
  mapping: Mapping,
  description: string,
  timeMs: number | undefined,
): CausalityNode | null {
  const suspenses = plan.nodes.filter(isIntentionalSuspense);
  if (suspenses.length === 0) return null;
  for (const node of suspenses) {
    const text = nodeSourceText(node);
    const reason = `${node.suspenseReason ?? ""} ${node.summary}`;
    if (timeMs !== undefined) {
      const matchesCue = node.cues.some((cue) => {
        const shot = mapping.shots.find((item) => item.code === cue.shotCode);
        if (!shot) return false;
        const start = shot.startMs + Math.round((cue.startSec ?? 0) * 1000);
        const end = shot.startMs + Math.round((cue.endSec ?? (cue.startSec ?? 0) + 3) * 1000);
        return timeMs >= start - 1000 && timeMs <= end + 1000;
      });
      if (matchesCue) return node;
    }
    if (coverage(text, description) >= 0.12 || coverage(description, text) >= 0.12
      || coverage(reason, description) >= 0.12 || coverage(description, reason) >= 0.12) return node;
  }
  return null;
}

/** 第二步：用原剧本/因果事实对照复述。只做确定性字词/时间初筛，不把字词匹配当语义证明；缺资料谨慎；有意悬念不标漏戏。 */
export function compareBlindAudienceReview(reviewId: string): BlindAudienceReview {
  const row = rowById(reviewId);
  if (!row) throw Object.assign(new Error("盲审记录不存在"), { code: "BLIND_REVIEW_NOT_FOUND" });
  const view = viewFromRow(row);
  if (view.stale) {
    throw Object.assign(
      new Error(`盲审已失效：${view.staleReasons.join("；")}。请重新发起盲审。`),
      { code: "BLIND_REVIEW_STALE" },
    );
  }
  if (!view.retelling) {
    throw Object.assign(new Error("还没有观众复述，不能进行第二步比对"), { code: "BLIND_RETELLING_REQUIRED" });
  }
  const retelling = view.retelling;
  const mapping = fromJson<Mapping>(row.mapping_json, { segments: [], framePaths: [], shots: [] });
  const episode = getEpisode(row.episode_id)!;
  // 不自动派生因果计划，避免自动生成内容污染第二步比对依据。
  const causality = getEpisodeCausality(row.episode_id, { deriveIfMissing: false });
  const plan = causality.plan;
  const planAuthoritative = causality.status === "confirmed" && !causality.stale
    && !causality.derived && !plan.derived && !plan.needsReview;
  const scriptAvailable = episode.sourceScript.trim().length > 0;
  const materialsComplete = planAuthoritative && scriptAvailable;
  const limitations: string[] = [];
  if (!scriptAvailable) limitations.push("缺少原剧本，无法逐条核对原始剧情与台词");
  if (!planAuthoritative) limitations.push("剧情因果计划未确认、为自动派生/待核对或已失效，不能把字词初筛结果当作事实依据");
  if (view.mode === "final") limitations.push("正式片材料可能仅为抽样静帧或逐镜抽帧且不含真实音频，结论只覆盖已提供材料");
  if (!view.reviewedVisual) limitations.push("第一步为人工填写或降级复述，未由系统视觉通道观看按顺序画面");
  if (view.degradedReason) limitations.push(`第一步存在限制：${view.degradedReason}`);

  const retellingText = [
    retelling.sequenceSummary,
    ...retelling.motives.map((item) => `${item.character} ${item.motive}`),
    ...retelling.confusions.map((item) => item.description),
  ].join("\n");

  const understoodFacts: BlindComparison["understoodFacts"] = [];
  const missedFacts: BlindComparison["missedFacts"] = [];
  const issues: BlindComparisonIssue[] = [];
  const intentionalAmbiguities: BlindComparisonIssue[] = [];
  const essentialNodes = plan.nodes.filter((node) => node.summary && !isIntentionalSuspense(node));

  // 因果计划本身的硬缺口只在计划已确认、非自动派生时作为问题；缺资料时不拿派生结果硬判漏戏。
  if (materialsComplete) {
    for (const issue of causality.issues) {
      if (issue.severity !== "error") continue;
      const node = issue.nodeId ? plan.nodes.find((item) => item.id === issue.nodeId) : undefined;
      if (node && isIntentionalSuspense(node)) continue;
      const located = node ? nodeTimes(mapping, node) : { timeMs: null as number | null };
      const shotCode = issue.shotCode ?? located.shotCode;
      const timeMs = issue.timeSec !== undefined && issue.shotCode
        ? cueGlobalTime(mapping, issue.shotCode, issue.timeSec) ?? located.timeMs
        : located.timeMs;
      const description = `原剧本/已确认因果审查发现硬缺口（对照事实，不是从复述推断）：${issue.message}`;
      if (issues.some((item) => item.nodeId === issue.nodeId && item.kind === "missing-beat" && item.description === description)) continue;
      issues.push({
        kind: "missing-beat", timeMs,
        ...(shotCode ? { shotCode } : {}),
        ...(issue.nodeId ? { nodeId: issue.nodeId } : {}),
        description,
        fix: issue.suggestion ?? "补足对应镜头、人物反应或因果依据。",
      });
    }
  }

  if (materialsComplete) {
    for (const node of essentialNodes) {
      const source = nodeSourceText(node);
      const score = Math.max(coverage(source, retellingText), coverage(node.summary, retellingText));
      const located = nodeTimes(mapping, node);
      if (score >= 0.28) {
        understoodFacts.push({ nodeId: node.id, summary: node.summary, timeMs: located.timeMs, ...(located.shotCode ? { shotCode: located.shotCode } : {}) });
      } else {
        missedFacts.push({ nodeId: node.id, summary: node.summary, timeMs: located.timeMs, ...(located.shotCode ? { shotCode: located.shotCode } : {}) });
        const label = node.kind === "reaction" ? "人物反应" : node.kind === "decision" ? "人物决定" : node.kind === "goal" ? "人物目标" : "剧情事实";
        issues.push({
          kind: "missing-beat",
          timeMs: located.timeMs,
          ...(located.shotCode ? { shotCode: located.shotCode } : {}),
          nodeId: node.id,
          description: `初筛：复述与${label}「${node.summary}」字词重合很低（仅为字面初筛，不是语义理解证明），存在漏戏或表述差异风险，请人工复读确认。`,
          fix: node.kind === "reaction"
            ? "人工复核是否已通过表情/停顿/道具等可见反应表达；若确实缺失，补足人物可见反应镜头。"
            : "人工复核复述是否用不同措辞表达了同一含义；若确实缺失，在对应时间补充可见动作、道具或台词证据。",
        });
      }
    }

    // 人物动机：字词初筛未对应到已确认节点时仅提示人工复核，不宣称语义错误。
    for (const motive of retelling.motives) {
      const related = plan.nodes.filter((node) => !isIntentionalSuspense(node)
        && ["goal", "decision", "obstacle", "trigger"].includes(node.kind)
        && (!node.character || !motive.character || node.character === motive.character || motive.character === "未说明"));
      const matched = related.some((node) => coverage(nodeSourceText(node), `${motive.motive} ${retellingText}`) >= 0.2
        || coverage(`${motive.motive}`, nodeSourceText(node)) >= 0.25);
      if (!matched && motive.motive) {
        const timeMs = motive.timeMs ?? null;
        const shot = timeMs !== null ? mapping.shots.find((item) => timeMs >= item.startMs && timeMs < item.endMs) : undefined;
        issues.push({
          kind: "motive-unclear", timeMs, ...(shot ? { shotCode: shot.code } : {}),
          description: `初筛：观众把「${motive.character}」的动机理解为「${motive.motive}」，字词初筛未与已确认因果节点对应（不是语义证明），可能动机不清，请人工复核。`,
          fix: "人工对照该时间点动作/台词；若确实缺少依据，用角色自然台词或可见动作补清其目标、阻碍与决定原因。",
        });
      }
    }
  }

  for (const confusion of retelling.confusions) {
    const intentional = findSuspenseForConfusion(plan, mapping, confusion.description, confusion.timeMs);
    if (intentional) {
      const located = nodeTimes(mapping, intentional);
      const item: BlindComparisonIssue = {
        kind: "intentional-ambiguity",
        timeMs: confusion.timeMs ?? located.timeMs,
        ...(located.shotCode ? { shotCode: located.shotCode } : {}),
        nodeId: intentional.id,
        description: `观众困惑「${confusion.description}」，但因果计划将此处标为有意留白：${intentional.summary}。有意悬念不作为漏戏处理。`,
        fix: intentional.suspenseReason || "这是刻意保留的悬念，不要补戏解释；确认后续集数或后段有回收即可。",
        intentional: true,
      };
      issues.push(item);
      intentionalAmbiguities.push(item);
      continue;
    }
    const timeMs = confusion.timeMs ?? null;
    const shot = timeMs !== null ? mapping.shots.find((item) => timeMs >= item.startMs && timeMs < item.endMs) : undefined;
  const overlappingMissed = materialsComplete ? essentialNodes.find((node) => {
      if (!node.cues.length) return false;
      return node.cues.some((cue) => {
        const cueShot = mapping.shots.find((item) => item.code === cue.shotCode);
        if (!cueShot) return false;
        const start = cueShot.startMs + Math.round((cue.startSec ?? 0) * 1000);
        const end = cueShot.startMs + Math.round((cue.endSec ?? (cue.startSec ?? 0) + 2) * 1000);
        return timeMs === null || (timeMs >= start - 1000 && timeMs <= end + 1000);
      });
    }) ?? essentialNodes.find((node) => coverage(nodeSourceText(node), retellingText) < 0.28) : undefined;
    issues.push({
      kind: "unintentional-ambiguity",
      timeMs,
      ...(shot ? { shotCode: shot.code } : {}),
      ...(overlappingMissed ? { nodeId: overlappingMissed.id } : {}),
      description: materialsComplete
        ? `观众在第 ${timeMs !== null ? `${(timeMs / 1000).toFixed(1)} 秒` : "未知时间"}感到困惑：「${confusion.description}」，时间/字词初筛未命中已标记的有意留白（不是语义证明）。`
        : `观众在第 ${timeMs !== null ? `${(timeMs / 1000).toFixed(1)} 秒` : "未知时间"}感到困惑：「${confusion.description}」；资料不完整，无法确认是否为有意留白，请人工复核。`,
      fix: overlappingMissed
        ? `人工复核是否缺少「${overlappingMissed.summary}」的可见因果/反应或台词证据。`
        : "人工复核该时间点是否缺少触发原因、人物决定依据或可见反应；若确为有意留白，请在因果计划中明确标记。",
    });
  }

  const totalEssential = understoodFacts.length + missedFacts.length;
  const understandingScore = planAuthoritative && totalEssential > 0
    ? Math.round((understoodFacts.length / totalEssential) * 100) : 0;
  const caveat = [
    "第二步仅基于原剧本/已确认因果事实与观众复述做确定性的字词重合、时间定位初筛，不构成语义理解证明；字词未命中不能单独证明漏戏，所有 missing-beat/motive-unclear 都是待人工复核的初筛风险。",
    view.reviewedVisual ? "第一步由视觉通道查看按顺序提供的匿名画面/抽样帧。" : "第一步为人工填写或降级复述，未由系统视觉通道观看全片。",
    view.mode === "final" ? "正式片材料可能为抽样静帧/逐镜抽帧且不含真实音频，不等同于连续看完全片。" : "预演模式只包含预演屏幕字幕与按四格布局呈现的匿名帧，不等同于连续成片。",
    materialsComplete
      ? `原剧本与已确认因果计划可用。${limitations.length ? `限制：${limitations.join("；")}。` : ""}`
      : `资料不完整（${limitations.join("；")}），以下结果仅为低置信度初筛，缺失部分不判定漏戏。`,
  ].join(" ");
  const comparison: BlindComparison = {
    comparedAt: nowIso(),
    basis: "deterministic-comparison",
    caveat,
    understandingScore,
    understoodFacts, missedFacts, issues, intentionalAmbiguities,
    observedMotives: retelling.motives,
    screeningOnly: true,
    limitations,
  };
  run(
    "UPDATE blind_audience_reviews SET comparison_json=?, status='compared', updated_at=? WHERE id=?",
    toJson(comparison), nowIso(), reviewId,
  );
  return getBlindAudienceReview(reviewId)!;
}

function exportFramesFromMapping(mapping: Mapping): BlindExportFrame[] {
  const frames: BlindExportFrame[] = [];
  for (const frame of mapping.framePaths ?? []) {
    if (!frame.path || !frameReadable(frame.path)) continue;
    try {
      const bytes = readFileSync(frame.path);
      if (bytes.length === 0) continue;
      const base64 = bytes.toString("base64");
      frames.push({
        label: frame.label, mime: "image/jpeg", bytes: bytes.length, base64,
        dataUrl: `data:image/jpeg;base64,${base64}`,
      });
    } catch { /* 无法读取的帧不导出；packet 中 hasFrame/missingFrames 已如实标记 */ }
  }
  return frames;
}

/** 导出盲审材料（仅按顺序的可见/可听内容、匿名内嵌帧与填写模板；不含剧本、标题、提示词或绝对路径）。 */
export function exportBlindAudiencePacket(reviewId: string): BlindAudienceExport | null {
  const review = getBlindAudienceReview(reviewId);
  if (!review) return null;
  const row = rowById(reviewId)!;
  const mapping = fromJson<Mapping>(row.mapping_json, { segments: [], framePaths: [], shots: [] });
  const frames = exportFramesFromMapping(mapping);
  const exportedLabels = new Set(frames.map((frame) => frame.label));
  const missingFrames = review.packet.visible
    .filter((segment) => !segment.hasFrame || !exportedLabels.has(segment.frameLabel))
    .map((segment) => segment.frameLabel);
  return {
    packet: review.packet,
    manualForm: {
      sequenceSummary: "按顺序复述你看到的画面与听到的内容……",
      motives: "角色|动机|时间(毫秒，可选)",
      confusions: "时间(毫秒，可选)|哪里看不懂",
    },
    instructions: "请只根据 packet 中按顺序的可见画面与可听内容（以及匿名内嵌帧）填写复述，不要参考原剧本、分镜标题或提示词；填写后将结果提交到人工复述再比对。",
    frames,
    missingFrames,
    stale: review.stale,
    staleReasons: review.staleReasons,
    degradedReason: review.degradedReason,
  };
}

/**
 * 供 API 协调会话可选接入的异步内嵌帧导出入口：
 * 返回与同步导出相同的匿名材料（包含 base64/dataUrl 匿名帧，不含绝对路径/原文件名）。
 */
export async function exportBlindAudiencePacketWithFrames(reviewId: string): Promise<BlindAudienceExport | null> {
  return exportBlindAudiencePacket(reviewId);
}

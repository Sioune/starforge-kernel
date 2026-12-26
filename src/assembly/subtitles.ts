import { createHash } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import { existsSync, mkdirSync, statSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { all, db, fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { getEpisode, getShot } from "../domain.ts";
import type { ResplitShot, ShotDialogue, ShotNarration } from "../import/shot-resplit.ts";
import type { AssemblyClip } from "./assembly.ts";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess, runObservedProcess } from "../runtime/process-watchdog.ts";
import { captureMediaQueueOwner, reconcileMediaQueueOwners, settleMediaQueueControl, withQueuedMediaWork } from "../runtime/media-queue-owner.ts";
import { resolveMergeInputs } from "./recap.ts";
import { assemblyRenderInputVersion, mediaInputFileVersion } from "./render-input-version.ts";
import { assertAssemblyStreamCoverage } from "./render-coverage.ts";
import { CHARACTER_LABEL_STYLE_IDS, listCharacterLabels, type CharacterLabelAnchor, type CharacterLabelStyleId } from "./character-labels.ts";
import { assemblyDeliveryMode, acceptedUpscaleUpload, receiptFileCurrent, writeUpscaleState, readUpscaleState, upscaleUploadFeature, type UpscaleReceipt } from "./upscale-state.ts";
import { ASSEMBLY_VIDEO_POLICY, losslessVideoArgs, sourcePreservingCanvas, sourcePreservingPixelFormat } from "./video-quality.ts";
import { subtitleCanvasScale } from "./subtitle-layout.ts";
import { ANCIENT_CHARACTER_THEMES, ancientCharacterCard, ancientCharacterPhase, isAncientCharacterStyle } from "../shared/character-label-style.ts";
import { mergeCharacterLabelCues } from "../shared/character-label-cues.ts";
import { segmentSubtitleCues, stripTrailingPunctuation } from "./subtitle-segmentation.ts";
import { audioCopyCompatible, losslessAudioArgs, writeMediaConcat, type AudioStream } from "./audio-quality.ts";
import { compatiblePlaybackVideo } from "./feature-download.ts";
import { renderUpscaledFinal, UPSCALE_FINAL_POLICY } from "./upscale-final-render.ts";
import { assemblyBgmSettings, upscaleSoundtrackPlan, assertUpscaleSoundtrackPlan } from "./upscale-soundtrack.ts";
import { assertMediaWorkCurrent } from "../runtime/media-work.ts";
import { ensureSpeechAlignment, hasSavedManualSubtitleTiming, queueSpeechAlignment, retainSpeechAlignmentForCharacterUpdate, speechAlignmentStatus, subtitleBurnAlignmentGate, subtitleCuesHash } from "./speech-alignment.ts";
import { assemblyStatusMemo, withAssemblyStatusReads } from "./status-read-context.ts";

export type AssemblySubtitleStatus = "draft" | "queued" | "running" | "succeeded" | "failed" | "paused" | "cancelled";
export type AssemblySubtitleCueKind = "dialogue" | "narration" | "character";

export type AssemblySubtitleCue = {
  id: string;
  kind: AssemblySubtitleCueKind;
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
  shotId: string;
  shotCode: string;
  /** character 专用：九宫格锚点（方案 A）。 */
  anchor?: CharacterLabelAnchor;
  /** character 专用：样式 id。 */
  styleId?: CharacterLabelStyleId;
  /** character 专用：淡入/淡出时长（毫秒）。 */
  fadeMs?: number;
  /** Stable label identity; old tracks are matched by speaker until first application. */
  characterLabelId?: string;
};

export type AssemblySubtitleStyle = {
  fontName: string;
  fontSize: number;
  primaryColor: string;
  narrationColor: string;
  outlineColor: string;
  outlineWidth: number;
  marginBottom: number;
  maxCharsPerLine: number;
  showSpeaker: boolean;
  /** New renders wrap to the actual canvas; absent on immutable historical receipts. */
  fitToCanvas?: boolean;
};

type AssemblyRow = {
  id: string;
  episode_id: string;
  edl_json: string;
  canvas_width: number;
  canvas_height: number;
};

type RenderRow = {
  id: string;
  assembly_id: string;
  status: string;
  output_path: string | null;
  duration_ms: number | null;
  source_edl_hash: string;
  source_input_version: string;
  created_at: string;
};

type SubtitleRow = {
  id: string;
  assembly_id: string;
  source_render_id: string | null;
  source_edl_hash: string;
  source_input_version: string;
  alignment_mode: string;
  status: AssemblySubtitleStatus;
  progress: number | null;
  priority: number;
  prioritized_at: string | null;
  cues_json: string;
  style_json: string;
  srt_path: string | null;
  ass_path: string | null;
  output_path: string | null;
  error_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type AssemblyEdl = { version: 1; clips: AssemblyClip[] };

function edlHash(edlJson: string): string {
  return createHash("sha256").update(edlJson).digest("hex");
}

export function defaultSubtitleStyle(canvasHeight = 1112): AssemblySubtitleStyle {
  const scale = subtitleCanvasScale(canvasHeight);
  return {
    fontName: "Microsoft YaHei",
    fontSize: Math.round(46 * scale),
    primaryColor: "#FFFFFF",
    narrationColor: "#FFE0B2",
    outlineColor: "#11151A",
    outlineWidth: Math.max(2, Math.round(3 * scale)),
    marginBottom: Math.round(116 * scale),
    maxCharsPerLine: 16,
    showSpeaker: false,
    fitToCanvas: true,
  };
}

function normalizeHex(value: unknown, fallback: string): string {
  const text = String(value ?? "").trim().toUpperCase();
  return /^#[0-9A-F]{6}$/.test(text) ? text : fallback;
}

function normalizeStyle(value: Partial<AssemblySubtitleStyle> | null | undefined, canvasHeight = 1112): AssemblySubtitleStyle {
  const fallback = defaultSubtitleStyle(canvasHeight);
  return {
    fontName: String(value?.fontName ?? fallback.fontName).trim().slice(0, 80) || fallback.fontName,
    fontSize: Math.max(18, Math.min(96, Math.round(Number(value?.fontSize ?? fallback.fontSize)))),
    primaryColor: normalizeHex(value?.primaryColor, fallback.primaryColor),
    narrationColor: normalizeHex(value?.narrationColor, fallback.narrationColor),
    outlineColor: normalizeHex(value?.outlineColor, fallback.outlineColor),
    outlineWidth: Math.max(0, Math.min(8, Number(value?.outlineWidth ?? fallback.outlineWidth))),
    marginBottom: Math.max(20, Math.min(500, Math.round(Number(value?.marginBottom ?? fallback.marginBottom)))),
    maxCharsPerLine: Math.max(8, Math.min(30, Math.round(Number(value?.maxCharsPerLine ?? fallback.maxCharsPerLine)))),
    showSpeaker: value?.showSpeaker === true,
    ...(value?.fitToCanvas === true ? { fitToCanvas: true } : {}),
  };
}

function clipSpeed(clip: AssemblyClip): number {
  const value = Number(clip.speed ?? 1);
  return Number.isFinite(value) ? Math.max(0.25, Math.min(4, value)) : 1;
}

function clipDurationMs(clip: AssemblyClip): number {
  return Math.max(0, clip.sourceOutMs - clip.sourceInMs) / clipSpeed(clip);
}

function mappedCue(
  raw: ShotDialogue | ShotNarration,
  kind: AssemblySubtitleCueKind,
  clip: AssemblyClip,
  clipStartMs: number,
  shotId: string,
  shotCode: string,
): AssemblySubtitleCue | null {
  const rawStart = Math.round(Number(raw.startSec) * 1000);
  const rawEnd = Math.round(Number(raw.endSec) * 1000);
  const sourceStart = Math.max(rawStart, clip.sourceInMs);
  const sourceEnd = Math.min(rawEnd, clip.sourceOutMs);
  if (!Number.isFinite(sourceStart) || !Number.isFinite(sourceEnd) || sourceEnd <= sourceStart) return null;
  const speed = clipSpeed(clip);
  const startMs = Math.max(0, Math.round(clipStartMs + (sourceStart - clip.sourceInMs) / speed));
  const endMs = Math.max(startMs + 300, Math.round(clipStartMs + (sourceEnd - clip.sourceInMs) / speed));
  const speaker = kind === "dialogue" ? String((raw as ShotDialogue).speaker ?? "").trim() : "旁白";
  const text = String(raw.line ?? "").trim();
  if (!text) return null;
  return { id: newId("sub"), kind, speaker, text, startMs, endMs, shotId, shotCode };
}

/**
 * 一个分镜里实际出现的角色名。
 *
 * 早期导入的剧集 focusCharacters 可能为空，但分镜已经挂载了角色资产、对白里也有说话人；
 * 三路合并后再用人物标注白名单过滤，才不会漏掉“首次出场”的角色（例如 E04 的石砾）。
 */
function shotCharacterNames(shot: { id: string; focusCharacters?: string[]; specJson?: string }): string[] {
  const names = new Set<string>();
  for (const raw of shot.focusCharacters ?? []) {
    const name = String(raw ?? "").trim();
    if (name) names.add(name);
  }
  for (const row of all<{ entity_name: string | null }>(
    `SELECT ai.entity_name FROM shot_asset_refs r JOIN asset_items ai ON ai.id=r.item_id
      WHERE r.shot_id=? AND ai.kind='character'`,
    shot.id,
  )) {
    const name = String(row.entity_name ?? "").trim();
    if (name) names.add(name);
  }
  try {
    const spec = JSON.parse(shot.specJson || "{}") as { dialogue?: { speaker?: string }[] };
    for (const line of spec.dialogue ?? []) {
      const name = String(line?.speaker ?? "").trim();
      if (name) names.add(name);
    }
  } catch { /* 历史脏数据忽略 */ }
  return [...names];
}

function buildStructuredCues(row: AssemblyRow, segmentOptions?: { maxChars?: number; singleCueExtra?: number }): AssemblySubtitleCue[] {
  const edl = fromJson<AssemblyEdl>(row.edl_json, { version: 1, clips: [] });
  const cues: AssemblySubtitleCue[] = [];
  let cursorMs = 0;
  let previousDurationMs = 0;
  // 人物标注：按 EDL 播放顺序判断“本集首次出场”，只有配置过标注的角色才会上名片。
  const episode = getEpisode(row.episode_id);
  const labelByName = new Map(
    (episode ? listCharacterLabels(episode.dramaId) : [])
      .filter((label) => label.enabled && label.characterName.trim())
      .map((label) => [label.characterName, label] as const),
  );
  const introduced = new Set<string>();
  const anchorAvailable = new Map<CharacterLabelAnchor, number>();

  edl.clips.forEach((clip, index) => {
    const durationMs = clipDurationMs(clip);
    const requestedFade = index > 0 && clip.transitionIn?.type === "fade" ? Math.max(0, clip.transitionIn.durationMs) : 0;
    const fadeMs = Math.min(requestedFade, previousDurationMs / 2, durationMs / 2);
    const clipStartMs = Math.max(0, cursorMs - fadeMs);
    const shot = getShot(clip.shotId);
    if (shot) {
      for (const name of shotCharacterNames(shot)) {
        if (!name || introduced.has(name)) continue;
        const label = labelByName.get(name);
        if (!label) continue;
        const startMs = Math.max(clipStartMs + 220, anchorAvailable.get(label.anchor) ?? 0);
        const endMs = Math.min(startMs + label.holdMs, clipStartMs + durationMs - 120);
        if (endMs - startMs < 800) continue;
        introduced.add(name);
        anchorAvailable.set(label.anchor, endMs + 120);
        cues.push({
          id: newId("sub"),
          kind: "character",
          characterLabelId: label.id,
          speaker: label.characterName,
          text: label.subtitle,
          startMs,
          endMs,
          shotId: shot.id,
          shotCode: shot.code,
          anchor: label.anchor,
          styleId: label.styleId,
          fadeMs: label.fadeMs,
        });
      }
    }
    if (shot && clip.audioEnabled !== false) {
      const spec = fromJson<Partial<ResplitShot>>(shot.specJson, {});
      for (const dialogue of spec.dialogue ?? []) {
        const cue = mappedCue(dialogue, "dialogue", clip, clipStartMs, shot.id, shot.code);
        if (cue) cues.push(cue);
      }
      for (const narration of spec.narration ?? []) {
        const cue = mappedCue(narration, "narration", clip, clipStartMs, shot.id, shot.code);
        if (cue) cues.push(cue);
      }
    }
    cursorMs = clipStartMs + durationMs;
    previousDurationMs = durationMs;
  });

  // 自动生成时统一做断句/长度/时间轴处理：过长的对白或旁白拆成多段，人物名片不动。
  return segmentSubtitleCues(cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs), segmentOptions);
}

function normalizeCues(input: AssemblySubtitleCue[]): AssemblySubtitleCue[] {
  return input
    .map((cue) => ({
      id: String(cue.id || newId("sub")),
      kind: cue.kind === "narration"
        ? "narration" as const
        : cue.kind === "character"
          ? "character" as const
          : "dialogue" as const,
      speaker: String(cue.speaker ?? "").trim().slice(0, 80),
      text: String(cue.text ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
      startMs: Math.max(0, Math.round(Number(cue.startMs))),
      endMs: Math.max(0, Math.round(Number(cue.endMs))),
      shotId: String(cue.shotId ?? ""),
      shotCode: String(cue.shotCode ?? "").trim().slice(0, 40),
      ...(cue.kind === "character"
        ? {
            anchor: cue.anchor,
            styleId: cue.styleId,
            fadeMs: Math.max(0, Math.min(2000, Math.round(Number(cue.fadeMs ?? 400)))),
            ...(cue.characterLabelId ? { characterLabelId: String(cue.characterLabelId) } : {}),
          }
        : {}),
    }))
    .filter((cue) => (cue.text || (cue.kind === "character" && cue.speaker)) && Number.isFinite(cue.startMs) && Number.isFinite(cue.endMs) && cue.endMs >= cue.startMs + 100)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
    .reduce<AssemblySubtitleCue[]>((result, cue) => {
      // 同屏两条字幕是硬错误，但"首尾相接"是合法的（上一句结束=下一句开始）。
      if (cue.kind === "character") { result.push(cue); return result; }
      const previous = result[result.length - 1];
      if (!previous || previous.kind === "character" || cue.startMs >= previous.endMs) {
        result.push(cue);
        return result;
      }
      const shortened = cue.startMs - SUBTITLE_GAP_MS;
      if (shortened - previous.startMs >= SUBTITLE_MIN_MS) {
        // 优先收短上一条（下一条往往已对到语音起点）。
        previous.endMs = shortened;
        result.push(cue);
        return result;
      }
      // 上一条无法再收短时，把当前条整体后移，保持各自时长。
      const duration = Math.max(SUBTITLE_MIN_MS, cue.endMs - cue.startMs);
      const start = previous.endMs + SUBTITLE_GAP_MS;
      result.push({ ...cue, startMs: start, endMs: start + duration });
      return result;
    }, []);
}

/** 相邻字幕之间至少留出的间隔（毫秒），避免同屏叠两条。 */
const SUBTITLE_GAP_MS = 40;
/** 单条字幕允许被收短到的最小时长（毫秒）。 */
const SUBTITLE_MIN_MS = 500;

function wrapSubtitle(text: string, maxChars: number, keepAll = false): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  const lines: string[] = [];
  let rest = compact;
  while (rest.length > maxChars && (keepAll || lines.length < 2)) {
    const window = rest.slice(0, keepAll ? maxChars : maxChars + 1);
    let cut = -1;
    for (let index = window.length - 1; index >= Math.floor(maxChars * 0.58); index -= 1) {
      if (/[，。！？；：、,.!?;:\s]/u.test(window[index])) { cut = index + 1; break; }
    }
    // 没有标点可断时，按"两行尽量均衡"来断，别把第二行切成 1~2 个字
    // （例如「…这里是垃 / 圾场」），只要两行都至少有 3 个字。
    if (cut < 1) {
      const balanced = Math.ceil(rest.length / 2);
      const maxCut = Math.min(maxChars, rest.length - 3);
      cut = rest.length <= maxChars + 3 && rest.length - maxChars < 3
        ? Math.max(3, Math.min(maxCut, balanced))
        : maxChars;
    }
    if (cut < 1) cut = maxChars;
    lines.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) lines.push(rest);
  return (keepAll ? lines : lines.slice(0, 2)).join("\n");
}

function srtTime(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

function assTime(ms: number): string {
  const safe = Math.max(0, Math.round(ms / 10));
  const hours = Math.floor(safe / 360_000);
  const minutes = Math.floor((safe % 360_000) / 6000);
  const seconds = Math.floor((safe % 6000) / 100);
  const centis = safe % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

function assColor(hex: string): string {
  const [, rr, gg, bb] = /^#([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})$/i.exec(hex) ?? ["", "FF", "FF", "FF"];
  return `&H00${bb}${gg}${rr}`.toUpperCase();
}

function assEscape(text: string): string {
  return text.replace(/[{}]/g, "").replace(/\n/g, "\\N");
}

/** 人物标注的可选样式；每种对应一条独立 ASS Style（底框或描边两条路线）。 */
const CHARACTER_LABEL_ASS_STYLES: Record<CharacterLabelStyleId, {
  fontSize: number; nameSize: number; subSize: number;
  primary: string; outline: string; back: string;
  borderStyle: number; outlineWidth: number; shadow: number;
}> = {
  "card-dark": { fontSize: 44, nameSize: 46, subSize: 32, primary: "#FFFFFF", outline: "#000000", back: "&H66000000", borderStyle: 3, outlineWidth: 6, shadow: 0 },
  "clean-white": { fontSize: 44, nameSize: 46, subSize: 32, primary: "#FFFFFF", outline: "#0A0A0A", back: "&H80000000", borderStyle: 1, outlineWidth: 3, shadow: 1 },
  "gold-title": { fontSize: 44, nameSize: 50, subSize: 30, primary: "#F2D18C", outline: "#3B2A12", back: "&H80000000", borderStyle: 1, outlineWidth: 3, shadow: 1 },
  "tech-cyan": { fontSize: 44, nameSize: 46, subSize: 30, primary: "#9CEBFF", outline: "#06242E", back: "&H70000000", borderStyle: 3, outlineWidth: 6, shadow: 0 },
  "ink-scroll": { fontSize: 44, nameSize: 52, subSize: 30, primary: "#28231F", outline: "#F1E3C8", back: "&HFF000000", borderStyle: 1, outlineWidth: 0, shadow: 0 },
  "imperial-gold": { fontSize: 44, nameSize: 50, subSize: 30, primary: "#F0D59A", outline: "#191B1C", back: "&HFF000000", borderStyle: 1, outlineWidth: 0, shadow: 0 },
};

const CHARACTER_ANCHOR_ALIGN: Record<CharacterLabelAnchor, number> = {
  "top-left": 7, "top-center": 8, "top-right": 9,
  "middle-left": 4, "middle-center": 5, "middle-right": 6,
  "bottom-left": 1, "bottom-center": 2, "bottom-right": 3,
};

function characterStyleName(styleId: CharacterLabelStyleId): string {
  return `Character-${styleId}`;
}

function characterStyleLine(styleId: CharacterLabelStyleId, style: AssemblySubtitleStyle, width: number, height: number): string {
  const preset = CHARACTER_LABEL_ASS_STYLES[styleId];
  const scale = Math.min(width / 832, height / 1112);
  return [
    "Style: " + characterStyleName(styleId),
    isAncientCharacterStyle(styleId) ? ANCIENT_CHARACTER_THEMES[styleId].nameFont : style.fontName,
    Math.max(12, Math.round(preset.fontSize * scale)),
    assColor(preset.primary),
    assColor(preset.primary),
    assColor(preset.outline),
    preset.back,
    "-1,0,0,0,100,100,0,0",
    String(preset.borderStyle),
    String(preset.outlineWidth ? Math.max(1, Math.round(preset.outlineWidth * scale)) : 0),
    String(Math.round(preset.shadow * scale)),
    "2,48,48,64,1",
  ].join(",");
}

function sanitizeAssText(text: string): string {
  return String(text ?? "").replace(/[{}]/g, "").replace(/\r?\n/g, " ").trim();
}

function characterAnchorPoint(anchor: CharacterLabelAnchor, width: number, height: number): { x: number; y: number } {
  const columnRatio = anchor.endsWith("left") ? 0.08 : anchor.endsWith("right") ? 0.92 : 0.5;
  const rowRatio = anchor.startsWith("top") ? 0.16 : anchor.startsWith("middle") ? 0.5 : 0.74;
  return { x: Math.round(width * columnRatio), y: Math.round(height * rowRatio) };
}

function characterDialogue(cue: AssemblySubtitleCue, width: number, height: number): string {
  const styleId = cue.styleId ?? "card-dark";
  const preset = CHARACTER_LABEL_ASS_STYLES[styleId] ?? CHARACTER_LABEL_ASS_STYLES["card-dark"];
  const anchor = cue.anchor ?? "bottom-left";
  const { x, y } = characterAnchorPoint(anchor, width, height);
  const fade = Math.max(0, Math.min(2000, Math.round(Number(cue.fadeMs ?? 400))));
  const override = `{\\an${CHARACTER_ANCHOR_ALIGN[anchor]}\\pos(${x},${y})\\fad(${fade},${fade})}`;
  const name = sanitizeAssText(cue.speaker);
  const subtitle = sanitizeAssText(cue.text);
  const scale = Math.min(width / 832, height / 1112);
  const nameSize = Math.max(12, Math.round(preset.nameSize * scale));
  const subSize = Math.max(10, Math.round(preset.subSize * scale));
  const availableWidth = Math.max(1, width * 0.84 - 2 * preset.outlineWidth * scale);
  const wrappedName = assEscape(wrapSubtitle(name, Math.max(1, Math.floor(availableWidth / nameSize)), true));
  const wrappedSubtitle = assEscape(wrapSubtitle(subtitle, Math.max(1, Math.floor(availableWidth / subSize)), true));
  const text = `{\\fs${nameSize}}${wrappedName}${subtitle ? `\\N{\\fs${subSize}}${wrappedSubtitle}` : ""}`;
  return `Dialogue: 0,${assTime(cue.startMs)},${assTime(cue.endMs)},${characterStyleName(styleId)},,0,0,0,,${override}${text}`;
}

function ancientCharacterDialogues(cue: AssemblySubtitleCue, width: number, height: number): string[] {
  if (!isAncientCharacterStyle(cue.styleId)) return [characterDialogue(cue, width, height)];
  const styleId = cue.styleId, layout = ancientCharacterCard(styleId, cue.speaker, cue.text, width, height);
  const anchor = cue.anchor ?? "bottom-left", point = characterAnchorPoint(anchor, width, height);
  const x = Math.round(point.x - (anchor.endsWith("right") ? layout.width : anchor.endsWith("center") ? layout.width / 2 : 0));
  const y = Math.round(point.y - (anchor.startsWith("bottom") ? layout.height : anchor.startsWith("middle") ? layout.height / 2 : 0));
  const fade = Math.round(ancientCharacterPhase(cue.startMs, cue.endMs, cue.fadeMs ?? 400, cue.startMs).fade);
  const clip = fade ? `\\clip(${x},${y},${x},${y + layout.height})\\t(0,${fade},\\clip(${x},${y},${x + layout.width},${y + layout.height}))` : "";
  const event = (layer: number, override: string, text: string) =>
    `Dialogue: ${layer},${assTime(cue.startMs)},${assTime(cue.endMs)},${characterStyleName(styleId)},,0,0,0,,{\\an7\\fad(${fade},${fade})\\bord0\\shad0${override}}${text}`;
  const color = (value: string) => assColor(value).replace("&H00", "&H") + "&";
  const output = layout.shapes.map(shape => {
    const alpha = Math.round((1 - shape.opacity) * 255).toString(16).padStart(2, "0").toUpperCase();
    const minX = Math.min(...shape.points.map(point => point[0])), minY = Math.min(...shape.points.map(point => point[1]));
    const points = shape.points.map(([px, py], index) => `${index === 0 ? "m" : "l"} ${Math.round(px - minX)} ${Math.round(py - minY)}`).join(" ");
    return event(0, `\\pos(${Math.round(x + minX)},${Math.round(y + minY)})\\1c${color(shape.color)}\\1a&H${alpha}&\\p1${styleId === "ink-scroll" || shape.trim ? clip : ""}`, points);
  });
  for (const line of layout.lines) output.push(event(1,
    `\\pos(${Math.round(x + line.x)},${Math.round(y + line.y)})\\fn${line.font}\\fs${line.size}\\b${line.bold ? 1 : 0}\\1c${color(line.color)}\\1a&H00&${styleId === "ink-scroll" ? clip : ""}`,
    line.text));
  return output;
}

/** 每行最多能放几个字：画布宽度、左右留白、描边和字号共同决定。 */
export function subtitleLineLimit(style: AssemblySubtitleStyle, canvasWidth?: number): number {
  return style.fitToCanvas !== false && canvasWidth
    ? Math.max(6, Math.min(style.maxCharsPerLine, Math.floor((canvasWidth - 96 - 2 * (style.outlineWidth + 1)) / style.fontSize)))
    : style.maxCharsPerLine;
}

function subtitleText(cue: AssemblySubtitleCue, style: AssemblySubtitleStyle, canvasWidth?: number): string {
  const prefix = style.showSpeaker && cue.kind === "dialogue" && cue.speaker ? `${cue.speaker}：` : "";
  // A full-width glyph may occupy the font size. Reserve both ASS margins,
  // outline and shadow; the user's line count is an upper bound, not permission to clip.
    const limit = subtitleLineLimit(style, canvasWidth);
  // 每条字幕结尾不显示标点（手动/历史字幕也一并遵守）。
  const body = cue.kind === "character" ? cue.text : stripTrailingPunctuation(cue.text);
  return wrapSubtitle(`${prefix}${body}`, limit, style.fitToCanvas === true);
}

function writeSidecars(row: SubtitleRow, assembly: AssemblyRow, cues: AssemblySubtitleCue[], style: AssemblySubtitleStyle, attemptId?: string): { srtPath: string; assPath: string } {
  const episode = getEpisode(assembly.episode_id);
  if (!episode) throw new Error("字幕所属剧集不存在");
  const directory = join(projectAssetDir(episode.dramaId), "assembly", assembly.id, "subtitles", attemptId ? `${row.id}-${attemptId}` : row.id);
  mkdirSync(directory, { recursive: true });
  const srtPath = join(directory, "subtitles.srt");
  const assPath = join(directory, "subtitles.ass");
  const srt = cues.filter((cue) => cue.kind !== "character").map((cue, index) => [
    String(index + 1),
    `${srtTime(cue.startMs)} --> ${srtTime(cue.endMs)}`,
    subtitleText(cue, style, assembly.canvas_width),
  ].join("\r\n")).join("\r\n\r\n") + (cues.length ? "\r\n" : "");
  const ass = subtitleAss(assembly, cues, style);
  writeFileSync(srtPath, `\uFEFF${srt}`, "utf8");
  writeFileSync(assPath, `\uFEFF${ass}`, "utf8");
  return { srtPath, assPath };
}

function subtitleAss(assembly: AssemblyRow, cues: AssemblySubtitleCue[], style: AssemblySubtitleStyle): string {
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${assembly.canvas_width}`,
    `PlayResY: ${assembly.canvas_height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Dialogue,${style.fontName},${style.fontSize},${assColor(style.primaryColor)},${assColor(style.primaryColor)},${assColor(style.outlineColor)},&H70000000,-1,0,0,0,100,100,0,0,1,${style.outlineWidth},1,2,48,48,${style.marginBottom},1`,
    `Style: Narration,${style.fontName},${style.fontSize},${assColor(style.narrationColor)},${assColor(style.narrationColor)},${assColor(style.outlineColor)},&H70000000,-1,0,0,0,100,100,0,0,1,${style.outlineWidth},1,2,48,48,${style.marginBottom},1`,
    ...CHARACTER_LABEL_STYLE_IDS.map((styleId) => characterStyleLine(styleId, style, assembly.canvas_width, assembly.canvas_height)),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...cues.flatMap((cue) => cue.kind === "character"
      ? ancientCharacterDialogues(cue, assembly.canvas_width, assembly.canvas_height)
      : [`Dialogue: 0,${assTime(cue.startMs)},${assTime(cue.endMs)},${cue.kind === "narration" ? "Narration" : "Dialogue"},${assEscape(cue.speaker)},0,0,0,,${assEscape(subtitleText(cue, style, assembly.canvas_width))}`]),
    "",
  ].join("\r\n");
}

/** Effective burn inputs only: progress, timestamps, cue IDs and saving identical
 * text must not purchase another automatic retry budget. No sidecars are written. */
export function assemblySubtitleFeatureInputVersion(assemblyId: string, sourceRenderId?: string): string | undefined {
  return assemblyStatusMemo(`subtitle-feature:${assemblyId}:${sourceRenderId ?? "current"}`, () => {
  const assembly = get<AssemblyRow & { fps: number }>("SELECT * FROM assemblies WHERE id=?", assemblyId);
  const track = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?", assemblyId);
  if (!assembly || !track) return undefined;
  const sourceId=sourceRenderId ?? track.source_render_id;
  const source = sourceId
    ? get<RenderRow>("SELECT * FROM assembly_renders WHERE id=? AND assembly_id=?", sourceId, assemblyId)
    : undefined;
  const file = mediaInputFileVersion;
  const merge = resolveMergeInputs(assemblyId, assembly.episode_id, getEpisode(assembly.episode_id)?.ord ?? 1,
    assemblyDeliveryMode(assemblyId) === "upscale" ? "feature" : "all");
  return createHash("sha256").update(toJson({
    assemblyId, videoPolicy: ASSEMBLY_VIDEO_POLICY, edl: assembly.edl_json, fps: assembly.fps,
    ...(assemblyDeliveryMode(assemblyId) === "upscale" ? { deliveryMode: "upscale", masterVersion: assemblyRenderInputVersion(assemblyId) } : {}),
    source: { id: source?.id, edl: source?.source_edl_hash, duration: source?.duration_ms, file: file(source?.output_path) },
    ass: subtitleAss(assembly, normalizeCues(fromJson<AssemblySubtitleCue[]>(track.cues_json, [])),
      normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(track.style_json, {}), assembly.canvas_height)),
    merge: { lead: merge.lead, tail: merge.tail, bgm: merge.bgmPath ? {
      path: merge.bgmPath, volume: merge.bgmVolumeDb, ducking: merge.bgmDucking,
      fadeIn: merge.bgmFadeInSec, fadeOut: merge.bgmFadeOutSec,
    } : null },
    files: [file(merge.lead?.path), file(merge.tail?.path), file(merge.bgmPath)],
  })).digest("hex");
  });
}

/** The download contract covers the saved edit, subtitle contents/style and
 * soundtrack. Packaging toggles and returned 720P files are separate inputs. */
export function assemblyFeatureContentVersion(assemblyId: string): string | undefined {
  return assemblyStatusMemo(`feature-content:${assemblyId}`, () => {
  const assembly=get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?",assemblyId);
  if(!assembly)return undefined;
  const track=get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  const cues=track ? normalizeCues(fromJson<AssemblySubtitleCue[]>(track.cues_json,[])) : buildStructuredCues(assembly);
  const style=track ? normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(track.style_json,{}),assembly.canvas_height) : defaultSubtitleStyle(assembly.canvas_height);
  return createHash("sha256").update(toJson({policy:"current-feature-export-v1",master:assemblyRenderInputVersion(assemblyId),
    ass:subtitleAss(assembly,cues,style)})).digest("hex");
  });
}

export function assemblyFeatureExportVersion(assemblyId: string): string | undefined {
  return assemblyStatusMemo(`feature-export:${assemblyId}`, () => {
  const content=assemblyFeatureContentVersion(assemblyId);
  return content ? createHash("sha256").update(toJson({content,bgm:assemblyBgmSettings(assemblyId)})).digest("hex") : undefined;
  });
}

export function assemblySubtitleRenderInputVersion(assemblyId: string, policy = UPSCALE_FINAL_POLICY): string | undefined {
  return assemblyStatusMemo(`subtitle-render:${assemblyId}:${policy}`, () => {
  const upload = acceptedUpscaleUpload(assemblyId);
  if (!upload) return assemblySubtitleFeatureInputVersion(assemblyId);
  const assembly = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", assemblyId)!;
  const merge = resolveMergeInputs(assemblyId, assembly.episode_id, getEpisode(assembly.episode_id)?.ord ?? 1, "packaging");
  const feature = upscaleUploadFeature(assemblyId);
  const edit=upscaleSoundtrackPlan(assemblyId);
  return createHash("sha256").update(toJson({ phase: "upscaled-final", policy, assemblyId, upload,
    soundtrack: edit ?? (upload.hasAudio === true ? null : { feature, file: mediaInputFileVersion(feature?.path) }),
    merge: {lead:merge.lead,tail:merge.tail},
    files: [mediaInputFileVersion(merge.lead?.path), mediaInputFileVersion(merge.tail?.path)] })).digest("hex");
  });
}

/** Preserve provable, already-delivered v3 exports without rewriting receipts. */
function subtitleRenderInputCurrent(row: SubtitleRow): boolean {
  if (!row.source_input_version) return false;
  if (row.source_input_version === assemblySubtitleRenderInputVersion(row.assembly_id)) return true;
  const priorPolicy="returned-feature-bitstream-copy-v3";
  if (row.status==="succeeded" && row.source_input_version===assemblySubtitleRenderInputVersion(row.assembly_id,priorPolicy)) return true;
  const upload=acceptedUpscaleUpload(row.assembly_id),feature=upscaleUploadFeature(row.assembly_id);
  const assembly=get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?",row.assembly_id);
  if (!upload || !feature || !assembly || row.status!=="succeeded" || upscaleSoundtrackPlan(row.assembly_id)) return false;
  const merge=resolveMergeInputs(assembly.id,assembly.episode_id,getEpisode(assembly.episode_id)?.ord ?? 1,"packaging");
  return [priorPolicy,UPSCALE_FINAL_POLICY].some(policy=>row.source_input_version===createHash("sha256").update(toJson({phase:"upscaled-final",policy,
    featureVersion:feature.inputVersion,upload,feature,merge,
    files:[mediaInputFileVersion(merge.lead?.path),mediaInputFileVersion(merge.tail?.path)]})).digest("hex"));
}

function subtitleMergeInputs(assemblyId: string, episodeId: string, ord: number) {
  const phase = assemblyDeliveryMode(assemblyId) !== "upscale" ? "all"
    : acceptedUpscaleUpload(assemblyId) ? "packaging" : "feature";
  return resolveMergeInputs(assemblyId, episodeId, ord, phase);
}

function publicTrack(row: SubtitleRow, assembly?: AssemblyRow) {
  const uploadedBody = acceptedUpscaleUpload(row.assembly_id);
  const currentAssembly = assembly ?? get<AssemblyRow>("SELECT id, episode_id, edl_json, canvas_width, canvas_height FROM assemblies WHERE id=?", row.assembly_id);
  const cues = normalizeCues(fromJson<AssemblySubtitleCue[]>(row.cues_json, []));
  const style = normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(row.style_json, {}), currentAssembly?.canvas_height ?? 1112);
  const currentEdlHash = currentAssembly ? edlHash(currentAssembly.edl_json) : "";
  const sourceRender = row.source_render_id ? resolveSourceRender(row.assembly_id, row.source_render_id) : undefined;
  const latestCurrentRender = currentAssembly ? resolveSourceRender(row.assembly_id, undefined, currentEdlHash) : undefined;
  const sourceRenderMatches = Boolean(
    sourceRender
    && sourceRender.output_path
    && existsSync(sourceRender.output_path)
    && sourceRender.source_edl_hash === currentEdlHash,
  );
  const currentRenderAvailable = Boolean(
    latestCurrentRender?.output_path && existsSync(latestCurrentRender.output_path),
  );
  const timelineStale = currentAssembly ? row.source_edl_hash !== currentEdlHash : true;
  const sourceRenderRepairable = !sourceRenderMatches && currentRenderAvailable;
  let renderInputCurrent = false;
  let featureInputVersion: string | undefined;
  try { renderInputCurrent = subtitleRenderInputCurrent(row); }
  catch { /* Invalid/missing packaging is stale, never a successful delivery. GET stays read-only. */ }
  try { featureInputVersion = assemblySubtitleFeatureInputVersion(row.assembly_id); } catch { /* Missing BGM remains repairable. */ }
  const alignment=speechAlignmentStatus(row.assembly_id);
  return {
    id: row.id,
    assemblyId: row.assembly_id,
    outputRole: assemblyDeliveryMode(row.assembly_id) !== "upscale" || uploadedBody ? "final" as const
      : row.source_input_version === featureInputVersion ? "feature" as const : "final" as const,
    sourceRenderId: row.source_render_id,
    alignmentMode: row.alignment_mode === "speech-aligned" && alignment?.status === "succeeded" ? "speech-aligned" : "structured",
    alignment,
    status: row.status,
    progress: row.progress,
    pinned: row.status === "queued" && row.priority > 0,
    prioritizedAt: row.prioritized_at,
    cues,
    style,
    // 字幕时间轴和被烧录的无字幕母版都必须来自当前 EDL。过去只检查前者，
    // 会出现“预览正确，但字幕被烧进旧版成片”的隐蔽错配。
    stale: uploadedBody ? false : timelineStale || !currentRenderAvailable,
    renderStale: !renderInputCurrent,
    sourceRenderCurrent: sourceRenderMatches,
    sourceRenderRepairable: !uploadedBody && sourceRenderRepairable,
    files: {
      srt: Boolean(row.srt_path && existsSync(row.srt_path)),
      ass: Boolean(row.ass_path && existsSync(row.ass_path)),
      // 旧母版上烧出的文件不能继续作为当前版本下载。
      video: Boolean(row.status === "succeeded" && renderInputCurrent && (uploadedBody || sourceRenderMatches) && row.output_path && existsSync(row.output_path)),
    },
    fileName: row.output_path ? basename(row.output_path) : null,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function getAssemblySubtitleTrack(assemblyId: string) {
  return withAssemblyStatusReads(() => assemblyStatusMemo(`track:${assemblyId}`, () => {
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?", assemblyId);
  return row ? publicTrack(row) : null;
  }));
}

export function getAssemblySubtitleTrackById(id: string) {
  return withAssemblyStatusReads(() => {
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", id);
  return row ? { row, track: publicTrack(row) } : null;
  });
}

export function prioritizeQueuedAssemblySubtitle(id: string, pinned: boolean) {
  const before = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", id);
  if (!before) return { ok: false as const, reason: "not_found" as const };
  if (before.status !== "queued") return { ok: false as const, reason: "not_queued" as const, track: publicTrack(before) };
  const changed = run(
    "UPDATE assembly_subtitle_tracks SET priority=?, prioritized_at=? WHERE id=? AND status='queued'",
    pinned ? 1 : 0, pinned ? nowIso() : null, id,
  );
  const after = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", id)!;
  if (Number(changed.changes) !== 1) return { ok: false as const, reason: "not_queued" as const, track: publicTrack(after) };
  return { ok: true as const, track: publicTrack(after) };
}

export function listAssemblySubtitleFeed(limit = 50, dramaId?: string, summary = false) {
  const rows = all<SubtitleRow & {
    drama_id: string;
    assembly_title: string;
    drama_title: string;
    episode_code: string;
    episode_title: string;
  }>(
    `SELECT ${summary ? "st.id,st.assembly_id,st.source_render_id,st.alignment_mode,st.status,st.progress,st.priority,st.prioritized_at,st.error_json,st.created_at,st.updated_at,st.started_at,st.finished_at,CASE WHEN json_valid(st.cues_json) THEN json_array_length(st.cues_json) ELSE 0 END AS cue_count" : "st.*"}, a.title AS assembly_title, d.id AS drama_id, d.title AS drama_title,
            e.code AS episode_code, e.title AS episode_title
       FROM assembly_subtitle_tracks st
       JOIN assemblies a ON a.id=st.assembly_id
       JOIN episodes e ON e.id=a.episode_id
       JOIN dramas d ON d.id=e.drama_id
      ${dramaId ? "WHERE d.id=?" : ""}
      ORDER BY CASE WHEN st.status='queued' AND st.priority>0 THEN 0 WHEN st.status='running' THEN 1 ELSE 2 END,
               st.prioritized_at DESC, st.updated_at DESC
      LIMIT ?`,
    ...(dramaId ? [dramaId] : []), Math.max(1, Math.min(500, limit)),
  );
  return rows.map((row) => ({
    ...(summary ? {
      id: row.id, assemblyId: row.assembly_id, sourceRenderId: row.source_render_id,
      alignmentMode: row.alignment_mode, status: row.status, progress: row.progress,
      pinned: row.status === "queued" && row.priority > 0, prioritizedAt: row.prioritized_at,
      cueCount: Number("cue_count" in row ? row.cue_count : 0),
      error: fromJson(row.error_json, null), createdAt: row.created_at, updatedAt: row.updated_at,
      startedAt: row.started_at, finishedAt: row.finished_at, view: "summary" as const,
    } : publicTrack(row)),
    dramaId: row.drama_id,
    assemblyTitle: row.assembly_title,
    dramaTitle: row.drama_title,
    episodeCode: row.episode_code,
    episodeTitle: row.episode_title,
  }));
}

function resolveSourceRender(assemblyId: string, renderId?: string, requiredEdlHash?: string): RenderRow | undefined {
  const version = assemblyRenderInputVersion(assemblyId);
  if (!version) return undefined;
  if (renderId) {
    const render = get<RenderRow>(
      "SELECT * FROM assembly_renders WHERE id=? AND assembly_id=? AND status='succeeded' AND source_input_version=?",
      renderId, assemblyId, version,
    );
    return render && (!requiredEdlHash || render.source_edl_hash === requiredEdlHash) ? render : undefined;
  }
  return requiredEdlHash
    ? get<RenderRow>(
      "SELECT * FROM assembly_renders WHERE assembly_id=? AND status='succeeded' AND source_edl_hash=? AND source_input_version=? ORDER BY created_at DESC LIMIT 1",
      assemblyId, requiredEdlHash, version,
    )
    : get<RenderRow>(
      "SELECT * FROM assembly_renders WHERE assembly_id=? AND status='succeeded' AND source_input_version=? ORDER BY created_at DESC LIMIT 1",
      assemblyId, version,
    );
}

export function generateAssemblySubtitles(assemblyId: string, renderId?: string, preserveExisting = false) {
  const assembly = get<AssemblyRow>("SELECT id, episode_id, edl_json, canvas_width, canvas_height FROM assemblies WHERE id=?", assemblyId);
  if (!assembly) return { ok: false as const, error: "总装不存在" };
  const currentEdlHash = edlHash(assembly.edl_json);
  const sourceRender = resolveSourceRender(assemblyId, renderId, currentEdlHash);
  if (!sourceRender?.output_path || !existsSync(sourceRender.output_path)) {
    return {
      ok: false as const,
      error: "当前剪辑版本还没有对应的无字幕母版。请先完成本版总装渲染，再生成字幕底稿，系统不会使用旧版成片。",
    };
  }
  const existing = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?", assemblyId);
  if (existing?.status === "running" || existing?.status === "queued" || existing?.status === "paused" || existing?.status === "cancelled")
    return {ok:false as const,error:"字幕任务正在执行或已暂停；保留原任务和字幕"};
  const id = existing?.id ?? newId("str");
  const now = nowIso();
  const style = existing ? { ...normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(existing.style_json, {}), assembly.canvas_height), fitToCanvas: true } : defaultSubtitleStyle(assembly.canvas_height);
  const cues = preserveExisting && existing
    ? fromJson<AssemblySubtitleCue[]>(existing.cues_json, [])
    : buildStructuredCues(assembly);
  if (existing) {
    run(
      `UPDATE assembly_subtitle_tracks
          SET source_render_id=?, source_edl_hash=?, alignment_mode=?, status='draft', progress=NULL,
              cues_json=?, style_json=?, output_path=NULL, error_json=NULL, updated_at=?, started_at=NULL, finished_at=NULL
        WHERE id=?`,
      sourceRender.id, currentEdlHash, preserveExisting && hasSavedManualSubtitleTiming(assemblyId) ? "manual" : "structured", toJson(cues), toJson(style), now, id,
    );
  } else {
    run(
      `INSERT INTO assembly_subtitle_tracks
         (id, assembly_id, source_render_id, source_edl_hash, alignment_mode, status, cues_json, style_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'structured', 'draft', ?, ?, ?, ?)`,
      id, assemblyId, sourceRender.id, currentEdlHash, toJson(cues), toJson(style), now, now,
    );
  }
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", id)!;
  const paths = writeSidecars(row, assembly, cues, style);
  run("UPDATE assembly_subtitle_tracks SET srt_path=?, ass_path=? WHERE id=?", paths.srtPath, paths.assPath, id);
  queueSpeechAlignment(assemblyId, sourceRender.id);
  return { ok: true as const, track: getAssemblySubtitleTrack(assemblyId)! };
}

/** Render completion seeds once; subsequent renders keep authored text and splits. */
export function prepareRenderedAssemblySubtitles(assemblyId:string,renderId:string) {
  // Uploaded subtitles are already baked into the frozen body. A separate new
  // low-resolution export must not erase its successful final receipt.
  if(acceptedUpscaleUpload(assemblyId))return;
  const existing=get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(existing?.source_render_id===renderId) {
    queueSpeechAlignment(assemblyId,renderId);return;
  }
  const result=generateAssemblySubtitles(assemblyId,renderId,true);
  if(!result.ok)throw new Error(result.error);
}

export function alignAssemblySubtitles(assemblyId:string) {
  const source=resolveSourceRender(assemblyId);
  if(!source)return {ok:false as const,error:"请先完成当前版本的无字幕总装"};
  const row=get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(row?.status==="running")return {ok:false as const,error:"字幕正在烧录，请完成后再校准"};
  if(!row || row.source_render_id!==source.id) {
    const generated=generateAssemblySubtitles(assemblyId,source.id,true);
    if(!generated.ok)return generated;
  }
  run("UPDATE assembly_subtitle_tracks SET alignment_mode='structured' WHERE assembly_id=? AND alignment_mode='manual'",assemblyId);
  const queued=queueSpeechAlignment(assemblyId,source.id,true);
  if(!queued.ok)return queued;
  return {ok:true as const,track:getAssemblySubtitleTrack(assemblyId)!};
}

/** Commit only to the exact saved cue snapshot; styles and character labels survive. */
export function applySpeechAlignedSubtitles(assemblyId:string,renderId:string,expectedHash:string,cues:unknown[],matched:boolean):boolean {
  const row=get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  const assembly=get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?",assemblyId);
  if(!row || !assembly || row.status==="running" || row.alignment_mode==="manual" || row.source_render_id!==renderId || subtitleCuesHash(row.cues_json)!==expectedHash
    || !resolveSourceRender(assemblyId,renderId))return false;
  const aligned=normalizeCues(cues as AssemblySubtitleCue[]);
  const style=normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(row.style_json,{}),assembly.canvas_height);
  const paths=writeSidecars(row,assembly,aligned,style);
  run(`UPDATE assembly_subtitle_tracks SET cues_json=?,alignment_mode=?,srt_path=?,ass_path=?,updated_at=? WHERE id=? AND cues_json=?`,
    toJson(aligned),matched?"speech-aligned":"structured",paths.srtPath,paths.assPath,nowIso(),row.id,row.cues_json);
  // An already queued burn waits for alignment; bind it to the newly calibrated cues.
  if(row.status==="queued")run("UPDATE assembly_subtitle_tracks SET source_input_version=? WHERE id=? AND status='queued'",
    assemblySubtitleRenderInputVersion(assemblyId),row.id);
  return true;
}

/**
 * 只刷新人物文字与样式，已有字幕（包括人物名片）的时间由作者决定。
 * 标注配置改动后走这里，避免“改一个标注就把整条字幕轨重算”。
 */
export function syncCharacterLabelCues(assemblyId: string) {
  const assembly = get<AssemblyRow>("SELECT id, episode_id, edl_json, canvas_width, canvas_height FROM assemblies WHERE id=?", assemblyId);
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?", assemblyId);
  if (!assembly || !row) return { ok: false as const, error: "请先生成字幕底稿" };
  if (row.status === "queued" || row.status === "running") return { ok: false as const, error: "字幕版正在渲染，暂时不能修改" };
  const existing = fromJson<AssemblySubtitleCue[]>(row.cues_json, []);
  const rebuilt = buildStructuredCues(assembly).filter((cue) => cue.kind === "character");
  const cues = mergeCharacterLabelCues(existing, rebuilt);
  const style = normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(row.style_json, {}), assembly.canvas_height);
  const paths = writeSidecars(row, assembly, cues, style);
  run(
    `UPDATE assembly_subtitle_tracks SET cues_json=?, srt_path=?, ass_path=?, output_path=NULL, status='draft', error_json=NULL, updated_at=? WHERE id=?`,
    toJson(cues), paths.srtPath, paths.assPath, nowIso(), row.id,
  );
  retainSpeechAlignmentForCharacterUpdate(assemblyId, row.cues_json, toJson(cues));
  return { ok: true as const, added: rebuilt.length, track: getAssemblySubtitleTrack(assemblyId)! };
}

export function saveAssemblySubtitles(
  assemblyId: string,
  input: { cues?: AssemblySubtitleCue[]; style?: Partial<AssemblySubtitleStyle> },
) {
  const assembly = get<AssemblyRow>("SELECT id, episode_id, edl_json, canvas_width, canvas_height FROM assemblies WHERE id=?", assemblyId);
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?", assemblyId);
  if (!assembly || !row) return { ok: false as const, error: "请先生成字幕底稿" };
  if (row.status === "queued" || row.status === "running") return { ok: false as const, error: "字幕版正在渲染，暂时不能修改" };
  const cues = input.cues ? normalizeCues(input.cues) : normalizeCues(fromJson<AssemblySubtitleCue[]>(row.cues_json, []));
  const style = { ...normalizeStyle(input.style ?? fromJson<Partial<AssemblySubtitleStyle>>(row.style_json, {}), assembly.canvas_height), fitToCanvas: true };
  const currentEdlHash = edlHash(assembly.edl_json);
  // 保存人工调整后的字幕时，字幕轴以当前 EDL 为准，并自动绑定当前版本可用的无字幕母版。
  // 否则会出现“字幕已保存，但仍绑定旧母版，渲染按钮永久禁用”的死锁。
  const currentSource = resolveSourceRender(assemblyId, undefined, currentEdlHash);
  const paths = writeSidecars(row, assembly, cues, style);
  run(
    `UPDATE assembly_subtitle_tracks
        SET source_render_id=?, source_edl_hash=?, alignment_mode=?, status='draft', progress=NULL, cues_json=?, style_json=?,
            srt_path=?, ass_path=?, output_path=NULL, error_json=NULL, updated_at=?, started_at=NULL, finished_at=NULL
      WHERE id=?`,
    currentSource?.id ?? null,
    currentEdlHash,
    input.cues && subtitleCuesHash(toJson(cues)) !== subtitleCuesHash(row.cues_json) ? "manual" : row.alignment_mode,
    toJson(cues),
    toJson(style),
    paths.srtPath,
    paths.assPath,
    nowIso(),
    row.id,
  );
  return { ok: true as const, track: getAssemblySubtitleTrack(assemblyId)! };
}

export function queueAssemblySubtitleRender(assemblyId: string) {
  const owner = captureMediaQueueOwner();
  reconcileMediaQueueOwners("subtitle-render");
  const assembly = get<AssemblyRow>("SELECT id, episode_id, edl_json, canvas_width, canvas_height FROM assemblies WHERE id=?", assemblyId);
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?", assemblyId);
  if (!assembly || !row) return { ok: false as const, error: "请先生成字幕底稿" };
  if (row.status === "queued" || row.status === "running" || row.status === "paused") return { ok: true as const, track: publicTrack(row, assembly) };
  if (acceptedUpscaleUpload(assemblyId)) {
    let inputVersion: string | undefined;
    try { assertUpscaleSoundtrackPlan(assemblyId,acceptedUpscaleUpload(assemblyId)!.durationMs); inputVersion=assemblySubtitleRenderInputVersion(assemblyId); }
    catch(error) {return {ok:false as const,error:error instanceof Error ? error.message : String(error)};}
    run("UPDATE assembly_subtitle_tracks SET status='queued',progress=0,output_path=NULL,error_json=NULL,updated_at=?,started_at=NULL,finished_at=NULL,business_owner_json=?,source_input_version=? WHERE id=?",
      nowIso(),owner,inputVersion,row.id);
    return {ok:true as const,track:getAssemblySubtitleTrack(assemblyId)!};
  }
  const currentEdlHash = edlHash(assembly.edl_json);
  const cues = normalizeCues(fromJson<AssemblySubtitleCue[]>(row.cues_json, []));
  if (cues.length === 0) return { ok: false as const, error: "字幕轨中没有可渲染字幕" };
  // 保留用户已经人工调好的字幕时间轴，并在烧录时绑定最新的当前版母版。
  // EDL 哈希只负责选择正确母版，不再强制覆盖或重新生成字幕底稿。
  const boundSource = row.source_render_id
    ? resolveSourceRender(assemblyId, row.source_render_id, currentEdlHash)
    : undefined;
  const source = boundSource ?? resolveSourceRender(assemblyId, undefined, currentEdlHash);
  if (!source?.output_path || !existsSync(source.output_path)) {
    return { ok: false as const, error: "当前剪辑版本没有可用的无字幕母版，请先渲染本版总装；旧版母版不会再被用于字幕导出。" };
  }
  try {
    const ord=get<{ord:number}>("SELECT ord FROM episodes WHERE id=?",assembly.episode_id)?.ord ?? 1;
    subtitleMergeInputs(assemblyId,assembly.episode_id,ord);
  } catch(error) { return {ok:false as const,error:error instanceof Error ? error.message : String(error)}; }
  if (row.source_render_id !== source.id || row.source_edl_hash !== currentEdlHash) {
    run(
      "UPDATE assembly_subtitle_tracks SET source_render_id=?, source_edl_hash=?, output_path=NULL, updated_at=? WHERE id=?",
      source.id, currentEdlHash, nowIso(), row.id,
    );
  }
  run(
    "UPDATE assembly_subtitle_tracks SET status='queued', progress=0, output_path=NULL, error_json=NULL, updated_at=?, started_at=NULL, finished_at=NULL,business_owner_json=?,source_input_version=? WHERE id=?",
    nowIso(), owner, assemblySubtitleRenderInputVersion(assemblyId), row.id,
  );
  return { ok: true as const, track: getAssemblySubtitleTrack(assemblyId)! };
}

/** Returned video already contains the finished body and burned subtitles.
 * Only packaging and the actual media files belong to this execution. */
async function packageUploadedBody(row: SubtitleRow,assembly: AssemblyRow,upload: UpscaleReceipt): Promise<void> {
  const ord=getEpisode(assembly.episode_id)?.ord ?? 1;
  const merge=resolveMergeInputs(assembly.id,assembly.episode_id,ord,"packaging");
  const feature=upscaleUploadFeature(assembly.id);
  const soundtrack=assertUpscaleSoundtrackPlan(assembly.id,upload.durationMs);
  const attemptId=newId("package");
  const outputPath=join(dirname(upload.path),`${basename(upload.path,extname(upload.path))}_正式成片_${row.id}_${attemptId}.mp4`);
  let outputDurationMs=upload.durationMs+(merge.lead?.durationMs ?? 0)+(merge.tail?.durationMs ?? 0),lastUpdate=0;
  const onOutput=(chunk:string)=>{
    for(const line of chunk.split(/\r?\n/)){
      const match=/^out_time_us=(\d+)/.exec(line.trim());
      if(!match || Date.now()-lastUpdate<900)continue;
      lastUpdate=Date.now();
      run("UPDATE assembly_subtitle_tracks SET progress=?,updated_at=? WHERE id=? AND status='running' AND started_at=?",
        Math.min(.94,Number(match[1])/1000/outputDurationMs*.94),nowIso(),row.id,row.started_at);
    }
  };
  const result=await renderUpscaledFinal({uploadPath:upload.path,featureAudioPath:feature?.path ?? upload.path,
    soundtrackEdit:soundtrack?{sourcePath:soundtrack.source!.path,bgm:soundtrack.bgm.enabled
      ?{path:soundtrack.bgm.path!,volumeDb:soundtrack.bgm.volumeDb,ducking:soundtrack.bgm.ducking}:null}:undefined,
    lead:merge.lead,tail:merge.tail,outputPath,onOutput,audioCodec:"aac"});
  outputDurationMs=result.durationMs;
  if(!existsSync(outputPath) || statSync(outputPath).size<1024)throw new Error("正式成片输出为空");
  const metadata=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v","error","-show_streams","-show_format","-of","json",outputPath],{timeoutMs:30_000})).stdout);
  const video=metadata.streams?.find((s:{codec_type:string})=>s.codec_type==="video"),
    audio=metadata.streams?.find((s:{codec_type:string})=>s.codec_type==="audio");
  const durationMs=Math.round(Number(metadata.format?.duration)*1000);
  if(video?.width!==upload.width || video?.height!==upload.height || !audio || audio.codec_name!=="aac" || !Number.isFinite(durationMs)
    || Math.abs(durationMs-outputDurationMs)>1500)throw new Error("正式成片画幅、音轨或时长异常");
  const rate=String(video.avg_frame_rate || video.r_frame_rate || "24/1").split("/").map(Number);
  const fps=rate.length===2 && rate[1]>0 ? rate[0]/rate[1] : 24;
  assertAssemblyStreamCoverage({videoDurationMs:Number(video.duration)*1000,audioDurationMs:Number(audio.duration)*1000},
    outputDurationMs,Number.isFinite(fps)&&fps>0?fps:24,1+Number(Boolean(merge.lead))+Number(Boolean(merge.tail)));
  await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-i",outputPath,"-map","0:v:0","-map","0:a?","-f","null",
    process.platform==="win32"?"NUL":"/dev/null"],{timeoutMs:240_000});
  if(row.source_input_version!==assemblySubtitleRenderInputVersion(assembly.id))
    throw new Error("ASSEMBLY_INPUT_CHANGED：回传正片、BGM或所选片头片尾已变化，未覆盖新一轮结果");
  const completed=run("UPDATE assembly_subtitle_tracks SET status='succeeded',progress=1,output_path=?,error_json=NULL,updated_at=?,finished_at=? WHERE id=? AND status='running' AND started_at=?",
    outputPath,nowIso(),nowIso(),row.id,row.started_at);
  if(Number(completed.changes)!==1)throw new Error("SUBTITLE_ATTEMPT_CHANGED：正式总装执行权已变化，不覆盖新一轮结果");
}

async function burnSubtitleTrack(row: SubtitleRow, featureExport?: { progress: (phase:string,progress?:number)=>void }): Promise<void> {
  const inputVersion=()=>featureExport ? assemblySubtitleFeatureInputVersion(row.assembly_id,row.source_render_id ?? undefined)
    : assemblySubtitleRenderInputVersion(row.assembly_id);
  if (!row.source_input_version || row.source_input_version !== inputVersion())
    throw new Error("ASSEMBLY_INPUT_CHANGED：字幕排队后实际输入已变化，请按当前输入重新排队；不改绑旧执行");
  const assembly = get<AssemblyRow>("SELECT id, episode_id, edl_json, canvas_width, canvas_height FROM assemblies WHERE id=?", row.assembly_id);
  if (!assembly) throw new Error("总装不存在");
  const uploadedBody = !featureExport && acceptedUpscaleUpload(assembly.id);
  if (uploadedBody) { await packageUploadedBody(row,assembly,uploadedBody); return; }
  const alignmentGate = subtitleBurnAlignmentGate(assembly.id);
  if (alignmentGate !== "ready") {
    const speechAlignment = speechAlignmentStatus(assembly.id);
    throw new Error(alignmentGate === "waiting"
      ? `SPEECH_ALIGNMENT_IN_PROGRESS：按声音时间校准仍在执行（${speechAlignment?.status ?? "running"}），请等待完成；未开始烧录`
      : `SPEECH_ALIGNMENT_NOT_CERTIFIED：按声音时间校准未全部通过（${speechAlignment?.status ?? "unknown"}），已停止烧录，请重新校准或人工确认；“人工时间轴”或已人工保存的时间轴仍可导出`);
  }
  const currentEdlHash = edlHash(assembly.edl_json);
  if (row.source_edl_hash !== currentEdlHash) throw new Error("字幕入队后总装剪辑发生变化，已停止烧录；请重新生成字幕底稿");
  const source = row.source_render_id
    ? resolveSourceRender(row.assembly_id, row.source_render_id, currentEdlHash)
    : undefined;
  if (!source?.output_path || !existsSync(source.output_path)) {
    throw new Error("字幕绑定的无字幕母版不是当前剪辑版本，已停止烧录");
  }
  const cues = normalizeCues(fromJson<AssemblySubtitleCue[]>(row.cues_json, []));
  const style = normalizeStyle(fromJson<Partial<AssemblySubtitleStyle>>(row.style_json, {}), assembly.canvas_height);
  const attemptId = newId("burn");
  const paths = writeSidecars(row, assembly, cues, style, attemptId);
  const outputExt = extname(source.output_path) || ".mp4";
  const stem = basename(source.output_path, outputExt);
  const outputPath = join(dirname(source.output_path), `${stem}_${assemblyDeliveryMode(assembly.id) === "upscale" ? "480P待超分正片" : "字幕版"}_${row.id}_${attemptId}${outputExt}`);
  const totalDurationMs = Math.max(1, source.duration_ms ?? cues.reduce((max, cue) => Math.max(max, cue.endMs), 0));
  // 片头 / 片尾 / 正片 BGM 与字幕在【同一次 ffmpeg】里合成：
  // 只有一个子进程，避免多次 spawn 在 Windows 上互相干扰。
  const fps = get<{ fps: number }>("SELECT fps FROM assemblies WHERE id=?", assembly.id)?.fps ?? 24;
  const episodeOrd = Number(get<{ ord: number }>("SELECT ord FROM episodes WHERE id=?", assembly.episode_id)?.ord ?? 1);
  const merge = featureExport ? resolveMergeInputs(assembly.id,assembly.episode_id,episodeOrd,"feature")
    : subtitleMergeInputs(assembly.id, assembly.episode_id, episodeOrd);
  const outputDurationMs = totalDurationMs + (merge.lead?.durationMs ?? 0) + (merge.tail?.durationMs ?? 0);
  const inputs: string[] = [];
  const filters: string[] = [];
  const videoSegs: string[] = [];
  const audioSegs: string[] = [];
  let inputIndex = 0;
  const segmentPaths = [merge.lead?.path, source.output_path, merge.tail?.path].filter((p): p is string => Boolean(p));
  const sourceAudios: (AudioStream | undefined)[] = [];
  const sourceVideos = [];
  for (const path of segmentPaths) {
    const metadata = JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
      ["-v", "error", "-show_streams", "-show_data_hash", "sha256", "-of", "json", path], { timeoutMs: 30_000 })).stdout);
    const video = metadata.streams?.find((s: { codec_type: string }) => s.codec_type === "video");
    if (!video?.width || !video.height) throw new Error("总装片段缺少有效画幅");
    sourceVideos.push(video as { width: number; height: number; pix_fmt?: string });
    sourceAudios.push(metadata.streams?.find((s: { codec_type: string }) => s.codec_type === "audio"));
  }
  const { width, height } = sourcePreservingCanvas(assembly.canvas_width, assembly.canvas_height, sourceVideos);
  const pixelFormat = sourcePreservingPixelFormat(sourceVideos.map(v => v.pix_fmt));
  // The direct-delivery subtitle file is the finished, user-facing MP4.
  // FLAC is great for the internal upscale master, but Windows Media Player
  // and several mobile players cannot decode it. Deliver AAC-LC when this
  // file is final; keep the lossless master for the upscale route only.
  const deliveryAudioAsAac = !featureExport && assemblyDeliveryMode(assembly.id) !== "upscale";
  const sourceAudioAlreadyAac = sourceAudios.every((audio) => audio?.codec_name === "aac" && audio.profile === "LC");
  const copyAudio = !merge.bgmPath && audioCopyCompatible(sourceAudios)
    && (!deliveryAudioAsAac || sourceAudioAlreadyAac);
  const addSegment = (segmentPath: string, withSubtitles: boolean, originalAudio?: string) => {
    inputs.push("-i", segmentPath);
    const i = inputIndex++;
    const sub = withSubtitles ? `,ass=${basename(paths.assPath)}` : "";
    const timing = originalAudio ? `,tpad=stop_mode=clone:stop=-1,trim=duration=${(totalDurationMs / 1000).toFixed(3)},setpts=PTS-STARTPTS` : "";
    filters.push(`[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=${pixelFormat}${timing}${sub}[v${i}]`);
    let audioIndex = i;
    if (originalAudio) { inputs.push("-i", originalAudio); audioIndex = inputIndex++; }
    if (!copyAudio) filters.push(`[${audioIndex}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
    videoSegs.push(`[v${i}]`);
    audioSegs.push(`[a${i}]`);
  };
  if (merge.lead) addSegment(merge.lead.path, false);
  const featureAudioIndex = inputIndex;
  addSegment(source.output_path, true);
  if (merge.tail) addSegment(merge.tail.path, false);
  filters.push(`${videoSegs.join("")}concat=n=${videoSegs.length}:v=1:a=0[vcat]`);
  let audioLabel = "acat";
  if (merge.bgmPath) {
    inputs.push("-stream_loop", "-1", "-i", merge.bgmPath);
    const b = inputIndex++;
    const totalSec = totalDurationMs / 1000;
    const fadeOutStart = Math.max(0, totalSec - merge.bgmFadeOutSec);
    filters.push(`[${b}:a]atrim=duration=${totalSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,volume=${merge.bgmVolumeDb}dB,afade=t=in:st=0:d=${merge.bgmFadeInSec},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${merge.bgmFadeOutSec}[bgm]`);
    if (merge.bgmDucking) {
      filters.push(`[a${featureAudioIndex}]asplit=2[voice][sc]`);
      filters.push("[bgm][sc]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=300[bgmduck]");
    } else {
      filters.push(`[a${featureAudioIndex}]anull[voice]`);
      filters.push("[bgm]anull[bgmduck]");
    }
    filters.push("[voice][bgmduck]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[aout]");
    audioSegs[featureAudioIndex] = "[aout]";
  }
  if (!copyAudio) filters.push(`${audioSegs.join("")}concat=n=${audioSegs.length}:v=0:a=1[acat]`);
  const audioConcatPath = paths.assPath + ".audio.ffconcat";
  if (copyAudio) {
    if (segmentPaths.length === 1) audioLabel = "0:a:0";
    else {
      writeMediaConcat(audioConcatPath, segmentPaths.map((path, i) => ({ path,
        durationMs: i === 0 && merge.lead ? merge.lead.durationMs : i === segmentPaths.length - 1 && merge.tail ? merge.tail.durationMs : totalDurationMs })));
      audioLabel = `${inputIndex}:a:0`;
      inputs.push("-f", "concat", "-safe", "0", "-auto_convert", "0", "-i", audioConcatPath);
    }
  }
  const args = [
    "-hide_banner", "-nostdin", "-y", ...inputs,
    "-filter_complex", filters.join(";"),
    "-map", "[vcat]", "-map", copyAudio ? audioLabel : `[${audioLabel}]`,
    ...losslessVideoArgs(pixelFormat),
    ...(copyAudio ? ["-c:a", "copy"]
      : deliveryAudioAsAac ? ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", "320k"]
        : losslessAudioArgs()), "-movflags", "+faststart",
    "-progress", "pipe:1", "-nostats", outputPath,
  ];
  let featurePublished=false;
  try {
  let lastUpdate = 0;
  const onOutput = (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      const match = /^out_time_us=(\d+)/.exec(line.trim());
      if (!match || Date.now() - lastUpdate < 900) continue;
      lastUpdate = Date.now();
      const fraction=Math.min(0.94, Number(match[1]) / 1000 / outputDurationMs * 0.94);
      if(featureExport)featureExport.progress("合成当前字幕、对白与BGM正片",.2+fraction*.7);
      else run("UPDATE assembly_subtitle_tracks SET progress=?, updated_at=? WHERE id=? AND status='running' AND started_at=?",fraction, nowIso(), row.id, row.started_at);
    }
  };
  try {
    await runObservedProcess(FFMPEG_EXECUTABLE, args, { cwd: dirname(paths.assPath), timeoutMs: 60 * 60_000,
      idleTimeoutMs: 2 * 60_000, onOutput });
  } finally { if (existsSync(audioConcatPath)) unlinkSync(audioConcatPath); }
  if (!existsSync(outputPath) || statSync(outputPath).size < 1024) throw new Error("字幕版成片输出为空");
  const probe = await captureObservedProcess(FFPROBE_EXECUTABLE, [
    "-v", "error", "-show_streams", "-show_format", "-of", "json", outputPath,
  ], { timeoutMs: 30_000 });
  const metadata = JSON.parse(probe.stdout || "{}") as {
    streams?: { codec_type?: string; codec_name?: string; profile?: string; width?: number; height?: number; duration?: string }[];
    format?: { duration?: string };
  };
  const video = metadata.streams?.find((stream) => stream.codec_type === "video");
  const audio = metadata.streams?.find((stream) => stream.codec_type === "audio");
  const durationMs = Math.round(Number(metadata.format?.duration ?? 0) * 1000);
  if (!video?.width || !video.height || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error("字幕版成片缺少有效的视频流或时长");
  }
  if (video.width !== width || video.height !== height) {
    throw new Error(`字幕版成片画幅 ${video.width}×${video.height} 与总装 ${assembly.canvas_width}×${assembly.canvas_height} 不一致`);
  }
  if (Math.abs(durationMs - outputDurationMs) > 1_500) {
    throw new Error(`成片时长 ${durationMs}ms 与预期 ${outputDurationMs}ms（母版 + 片头片尾）不一致`);
  }
  if (!audio) throw new Error("字幕版成片缺少音轨");
  if (deliveryAudioAsAac && audio.codec_name !== "aac") {
    throw new Error(`字幕版成片的最终播放音轨不是 AAC（实际 ${audio.codec_name || "未知"}），拒绝交付不兼容文件`);
  }
  // Burning an existing master preserves the frame/AAC boundaries of its
  // original edit. Do not shrink the master's per-clip allowance to one body
  // segment. An externally returned upscale is a single new input instead.
  const bodyClipCount = Math.max(1, fromJson<Partial<AssemblyEdl>>(assembly.edl_json, {}).clips?.length ?? 0);
  const coverageClipCount = bodyClipCount + Number(Boolean(merge.lead)) + Number(Boolean(merge.tail));
  assertAssemblyStreamCoverage({videoDurationMs:Number(video.duration)*1000,audioDurationMs:Number(audio.duration)*1000},
    outputDurationMs,fps,coverageClipCount);
  if(featureExport)featureExport.progress("完整解码检查待超分正片",.95);
  else run("UPDATE assembly_subtitle_tracks SET progress=0.96,updated_at=? WHERE id=? AND status='running' AND started_at=?", nowIso(), row.id, row.started_at);
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-v", "error", "-i", outputPath,
    "-map", "0:v:0", "-map", "0:a?", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null",
  ], { timeoutMs: 240_000 });
  const currentAssembly = get<AssemblyRow>("SELECT id,episode_id,edl_json,canvas_width,canvas_height FROM assemblies WHERE id=?", row.assembly_id);
  const currentTrack = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", row.id);
  if (row.source_input_version !== inputVersion()
    || currentAssembly?.edl_json !== assembly.edl_json || currentAssembly.canvas_width !== assembly.canvas_width
    || currentAssembly.canvas_height !== assembly.canvas_height || currentTrack?.cues_json !== row.cues_json
    || currentTrack.style_json !== row.style_json || (!featureExport && currentTrack.source_render_id !== row.source_render_id)
    || JSON.stringify(featureExport ? resolveMergeInputs(assembly.id,assembly.episode_id,episodeOrd,"feature")
      : subtitleMergeInputs(assembly.id, assembly.episode_id, episodeOrd)) !== JSON.stringify(merge))
    throw new Error("ASSEMBLY_INPUT_CHANGED：字幕合成期间剪辑、字幕或包装配置已变化；不覆盖新版人工成果");
  assertMediaWorkCurrent();
  const feature={ id: attemptId, inputVersion: row.source_input_version, path: outputPath,
    file: mediaInputFileVersion(outputPath), width, height, durationMs, createdAt: nowIso(),
    exportVersion:assemblyFeatureExportVersion(assembly.id),contentVersion:assemblyFeatureContentVersion(assembly.id),
    soundtrack:{source:{renderId:source.id,path:source.output_path!,file:mediaInputFileVersion(source.output_path),durationMs:source.duration_ms!},bgm:assemblyBgmSettings(assembly.id)} };
  if(featureExport){
    const state=readUpscaleState(assembly.id),uploadFeature=upscaleUploadFeature(assembly.id);
    writeUpscaleState(assembly.id,{...state,feature,...(state.upload ? {uploadFeature} : {})});
    featurePublished=true;
    return;
  }
  db.exec("SAVEPOINT complete_subtitle_delivery");
  try {
  const completed = run(
    `UPDATE assembly_subtitle_tracks
        SET status='succeeded', progress=1, srt_path=?, ass_path=?, output_path=?, error_json=NULL, updated_at=?, finished_at=?
      WHERE id=? AND status='running' AND started_at=?`,
    paths.srtPath, paths.assPath, outputPath, nowIso(), nowIso(), row.id, row.started_at,
  );
  if (Number(completed.changes) !== 1) throw new Error("SUBTITLE_ATTEMPT_CHANGED：字幕执行权已变化，不覆盖新一轮结果");
  if (assemblyDeliveryMode(assembly.id) === "upscale") writeUpscaleState(assembly.id, {feature});
  db.exec("RELEASE complete_subtitle_delivery");
  } catch(error) {db.exec("ROLLBACK TO complete_subtitle_delivery; RELEASE complete_subtitle_delivery");throw error;}
  } finally {if(featureExport && !featurePublished && existsSync(outputPath))unlinkSync(outputPath);}
}

/** Render a new pre-upscale body even if a returned body already exists.
 * A virtual execution row keeps manual cues and the existing final receipt intact. */
export async function renderAssemblyFeatureExport(id:string,sourceRenderId:string,progress:(phase:string,progress?:number)=>void) {
  if(!get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",id)){
    const generated=generateAssemblySubtitles(id,sourceRenderId);
    if(!generated.ok)throw new Error(generated.error);
  }
  progress("按整片声音校准字幕时间");
  if(!acceptedUpscaleUpload(id))await ensureSpeechAlignment(id,sourceRenderId);
  const track=get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",id)!;
  const assembly=get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?",id)!;
  await burnSubtitleTrack({...track,source_render_id:sourceRenderId,source_edl_hash:edlHash(assembly.edl_json),
    source_input_version:assemblySubtitleFeatureInputVersion(id,sourceRenderId)!},{progress});
}

export async function tickAssemblySubtitleRender(): Promise<{ did: boolean; trackId?: string; status?: AssemblySubtitleStatus }> {
  reconcileMediaQueueOwners("subtitle-render");
  // Returned 720P already has its subtitles. Packaging never waits for a new
  // calibration of the separate low-resolution source.
  const packaging=all<{assembly_id:string}>(`SELECT s.assembly_id FROM assembly_subtitle_tracks s JOIN assemblies a ON a.id=s.assembly_id
    WHERE s.status='queued' AND a.delivery_mode='upscale'`).filter(s=>acceptedUpscaleUpload(s.assembly_id)).map(s=>s.assembly_id);
  const queued = get<SubtitleRow>(
    `SELECT * FROM assembly_subtitle_tracks WHERE status='queued'
      AND (${packaging.length?`assembly_id IN (${packaging.map(()=>"?").join(",")})`:"0"} OR NOT EXISTS
        (SELECT 1 FROM assembly_subtitle_alignments s WHERE s.assembly_id=assembly_subtitle_tracks.assembly_id
        AND s.render_id=assembly_subtitle_tracks.source_render_id AND s.status IN ('queued','running')))
      AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
        AND m.kind='subtitle-render' AND m.target_id=assembly_subtitle_tracks.assembly_id)
      ORDER BY priority DESC,
               CASE WHEN priority > 0 THEN prioritized_at END DESC,
               updated_at ASC LIMIT 1`,
    ...packaging,
  );
  if (!queued) return { did: false };
  const startedAt = nowIso();
  try {
    const rendered = await withQueuedMediaWork("subtitle-render", queued.id, queued.assembly_id, queued.source_input_version,
      async (progress) => {
        const claimed = run(`UPDATE assembly_subtitle_tracks SET status='running', progress=0, started_at=?, updated_at=?
          WHERE id=? AND status='queued' AND updated_at=?`, startedAt, startedAt, queued.id, queued.updated_at);
        if (Number(claimed.changes) !== 1) return false;
        progress("字幕合成与完整解码校验");
        await burnSubtitleTrack({ ...queued, started_at: startedAt });
        return true;
      });
    if (!rendered) return { did: false };
    return { did: true, trackId: queued.id, status: "succeeded" };
  } catch (error) {
    const controlled = settleMediaQueueControl("subtitle-render", queued.id, startedAt, error);
    if (controlled) return { did: true, trackId: queued.id, status: controlled };
    if ((error as { code?: string }).code === "MEDIA_WORK_BUSY") {
      run("UPDATE assembly_subtitle_tracks SET status='queued',started_at=NULL WHERE id=? AND status='running' AND started_at=?", queued.id, startedAt);
      return { did: true, trackId: queued.id, status: "queued" };
    }
    const message = error instanceof Error ? error.message : String(error);
    run(
      "UPDATE assembly_subtitle_tracks SET status='failed', error_json=?, updated_at=?, finished_at=? WHERE id=? AND status='running' AND started_at=?",
      toJson({ code: "SUBTITLE_RENDER_FAILED", message }), nowIso(), nowIso(), queued.id, startedAt,
    );
    return { did: true, trackId: queued.id, status: "failed" };
  }
}

/**
 * 仅恢复已不被媒体执行回执持有的业务记录；进程存活/无法确认结束时保留原任务。
 */
export function recoverInterruptedSubtitleRenders(): number {
  const recovered = run(
    `UPDATE assembly_subtitle_tracks
        SET status='queued', progress=0, output_path=NULL, error_json=NULL,
            started_at=NULL, finished_at=NULL
      WHERE status='running'
        AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
          AND m.kind='subtitle-render' AND m.target_id=assembly_subtitle_tracks.assembly_id)`,
  );
  return Number(recovered.changes);
}

export function assemblySubtitleFile(id: string, kind: "video" | "srt" | "ass") {
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", id);
  if (!row) return null;
  const path = kind === "video" ? row.output_path : kind === "srt" ? row.srt_path : row.ass_path;
  if (!path || !existsSync(path)) return null;
  return { path, mime: kind === "video" ? "video/mp4" : kind === "srt" ? "application/x-subrip; charset=utf-8" : "text/x-ssa; charset=utf-8", kind };
}

const subtitlePlaybackBuilds = new Map<string, Promise<{ ok: true; path: string } | { ok: false; error: string }>>();

/**
 * Inline playback and downloads need a broadly decodable MP4. The stored
 * subtitle track stays lossless; when it is still H.264 High 4:4:4 Predictive
 * (or carries non-AAC audio), lazily build and cache a compatible copy next to
 * it: H.264 High / yuv420p CRF12 + AAC-LC. The lossless file is never changed.
 */
export async function prepareAssemblySubtitlePlayback(id: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const row = get<SubtitleRow>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", id);
  const source = row?.output_path;
  if (!source || !existsSync(source)) return { ok: false, error: "字幕版成片文件不存在" };
  const target = join(dirname(source), `${basename(source, extname(source))}_兼容播放版_v1.mp4`);
  if (existsSync(target) && statSync(target).size > 1024) return { ok: true, path: target };
  const inFlight = subtitlePlaybackBuilds.get(source);
  if (inFlight) return inFlight;
  const job = (async (): Promise<{ ok: true; path: string } | { ok: false; error: string }> => {
    const inspect = async (path: string) => JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
      ["-v", "error", "-show_streams", "-show_format", "-of", "json", path], { timeoutMs: 30_000 })).stdout || "{}") as {
      streams?: { codec_type?: string; codec_name?: string; profile?: string; pix_fmt?: string; level?: number; width?: number; height?: number; duration?: string }[];
      format?: { duration?: string };
    };
    let sourceInfo;
    try { sourceInfo = await inspect(source); }
    catch { return { ok: true, path: source }; } // non-media test fixture keeps old read-through behavior
    const video = sourceInfo.streams?.find(stream => stream.codec_type === "video");
    const audio = sourceInfo.streams?.find(stream => stream.codec_type === "audio");
    if (!video?.width || !video.height) return { ok: true, path: source };
    const videoOk = compatiblePlaybackVideo(video);
    const audioOk = !audio || (audio.codec_name === "aac" && audio.profile === "LC");
    if (videoOk && audioOk) return { ok: true, path: source };
    const width = Math.ceil(Number(video.width) / 2) * 2, height = Math.ceil(Number(video.height) / 2) * 2;
    const assemblyFps = Number(get<{ fps: number }>("SELECT fps FROM assemblies WHERE id=?", row.assembly_id)?.fps);
    const fps = Number.isFinite(assemblyFps) && assemblyFps >= 1 && assemblyFps <= 60 ? assemblyFps : 24;
    const temp = join(dirname(source), `.${basename(source, extname(source))}.${newId("playback")}.tmp.mp4`);
    try {
      await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-nostdin", "-y", "-i", source,
        "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "0",
        ...(videoOk ? ["-c:v", "copy"] : ["-c:v", "libx264", "-preset", "medium", "-crf", "12", "-profile:v", "high",
          // A yuvj420p source carries full-range metadata. -pix_fmt alone (and
          // format=yuv420p) can leave the output tagged yuvj420p; explicitly
          // convert the range to limited so the result is standard yuv420p
          // and passes the ordinary-player compatibility check.
          "-pix_fmt", "yuv420p", "-vf", `pad=${width}:${height}:0:0,scale=out_range=limited,format=yuv420p`,
          // The lossless VFR master can carry microsecond timestamps and a
          // nominal r_frame_rate of 1,000,000. Re-encoding it without a cadence
          // makes x264 declare High@L6.2, which fails the <=5.1 player check.
          // The assembly is authored at `fps`; normalize the compatibility
          // copy to that constant cadence so it stays High@L3.2–4.x and keeps
          // the same timeline duration within the 500ms tolerance.
          "-fps_mode", "cfr", "-r", String(fps)]),
        ...(audioOk ? ["-c:a", "copy"] : ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", "320k"]),
        ...(videoOk ? [] : ["-threads", "2"]),
        // Emit progress so the process watchdog sees activity during a
        // multi-minute transcode. With -v error alone, a healthy conversion
        // prints nothing for >2 minutes and was wrongly killed as idle.
        "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", temp],
        { timeoutMs: 60 * 60_000, idleTimeoutMs: 2 * 60_000 });
      const outputInfo = await inspect(temp);
      const outputVideo = outputInfo.streams?.find(stream => stream.codec_type === "video");
      const outputAudio = outputInfo.streams?.find(stream => stream.codec_type === "audio");
      const sourceMs = Number(sourceInfo.format?.duration) * 1000, outputMs = Number(outputInfo.format?.duration) * 1000;
      if (!compatiblePlaybackVideo(outputVideo) || outputVideo?.width !== width || outputVideo?.height !== height
        || (audio && (outputAudio?.codec_name !== "aac" || outputAudio.profile !== "LC"))
        || !Number.isFinite(outputMs) || Math.abs(outputMs - sourceMs) > 500) {
        throw new Error("兼容播放版视频编码、音轨、画幅或时长校验失败");
      }
      await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-nostdin", "-i", temp, "-map", "0:v:0", "-map", "0:a:0?",
        "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"], { timeoutMs: 240_000 });
      renameSync(temp, target);
      return { ok: true, path: target };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (existsSync(temp)) { try { unlinkSync(temp); } catch { /* best-effort cleanup */ } }
    }
  })();
  subtitlePlaybackBuilds.set(source, job);
  try { return await job; } finally { subtitlePlaybackBuilds.delete(source); }
}

export function assemblySubtitleDownloadName(id: string, kind: "video" | "srt" | "ass"): string {
  const info = get<{ drama_title: string; episode_code: string }>(
    `SELECT d.title AS drama_title, e.code AS episode_code
       FROM assembly_subtitle_tracks st
       JOIN assemblies a ON a.id=st.assembly_id
       JOIN episodes e ON e.id=a.episode_id
       JOIN dramas d ON d.id=e.drama_id
      WHERE st.id=?`,
    id,
  );
  const safe = String(info?.drama_title ?? "漫剧").normalize("NFC").replace(/[\s<>:"/\\|?*，。！？、·]+/g, "").slice(0, 60) || "漫剧";
  const suffix = kind === "video" ? "字幕版.mp4" : kind === "srt" ? "字幕.srt" : "字幕.ass";
  return `${safe}_${info?.episode_code ?? "E00"}_${suffix}`;
}

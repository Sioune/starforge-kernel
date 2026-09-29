import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ASSET_DIR, fromJson, get, toJson } from "../db.ts";
import { getEpisode, getShot, listShots, selectedAssets, updateShot, type Asset, type Shot } from "../domain.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";
import { getKeyframeImageQc, keyframeQcAccepted } from "./keyframe-image-qc.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";

export type SceneRelationMode = "continuous" | "same-location" | "new-scene" | "review";
export type SceneRelation = {
  mode: SceneRelationMode;
  source: "inferred" | "manual";
  previousShotId: string | null;
  previousShotCode: string | null;
  evidence: string[];
  previousAssetId: string | null;
  ready: boolean;
  reason: string;
};

const LOCATION = /会议室|码头|走廊|驾驶舱|驾驶位|塔吊|操作台|舱室|大厅|投票区|控制室|居住区|甲板|街道|广场|病房|舰桥|仓库|庭院|卧室|教室|办公室/u;
const BREAK = /(?:数[日天月年]后|多[日天月年]后|[几数]小时后|片刻后|稍后|过了一会|翌日|次日|第二天|闪回|回忆|梦境|转场|切到|另一处|与此同时|多年以前|时间跳跃|换装后|再次回到)/u;
const CONTINUATION = /(?:仍|继续|保持|刚刚|刚才|紧接|随即|尚未|依旧|已经|已从|还在)/u;

function sharedStateAnchors(prior: string, next: string): string[] {
  const spans = prior.match(/[\p{Script=Han}]{3,}/gu) ?? [];
  const matches = new Set<string>();
  for (const span of spans) {
    for (let length = Math.min(14, span.length); length >= 3; length--) {
      for (let start = 0; start + length <= span.length; start++) {
        const candidate = span.slice(start, start + length);
        if (next.includes(candidate)) matches.add(candidate);
      }
    }
  }
  return [...matches].filter((candidate) => ![...matches].some((other) => other !== candidate && other.includes(candidate)))
    .filter((candidate) => !LOCATION.test(candidate))
    .filter((candidate) => !/画面|镜头|背景|远处|近处/u.test(candidate))
    .sort((a, b) => b.length - a.length).slice(0, 6);
}

function frames(shot: Shot): { first: string; last: string } {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  return { first: String(spec.firstFrame ?? ""), last: String(spec.lastFrame ?? "") };
}

export function classifySceneRelation(previous: Shot, current: Shot): Pick<SceneRelation, "mode" | "evidence"> {
  const prior = frames(previous).last;
  const next = frames(current).first;
  const evidence: string[] = [];
  if (!prior || !next) return { mode: "review", evidence: ["缺少上一镜 Last 或本镜 First 的结构化描述"] };
  const shared = sharedStateAnchors(prior, next);
  const longShared = shared.filter((term) => term.length >= 4);
  // 短词仅能证明相同实体/状态可比，不能凭三字人名和常见道具认定 Last→First 无缝。
  const sameState = shared.length >= 3;
  const exactHandoff = prior.replace(/[\s，。；、]/gu, "") === next.replace(/[\s，。；、]/gu, "");
  // Last/First 往往省略已经建立的地点名称；只能在各自镜头内部回看另一端，不能跨镜臆测。
  const a = (prior.match(LOCATION) ?? frames(previous).first.match(LOCATION))?.[0];
  const b = (next.match(LOCATION) ?? frames(current).last.match(LOCATION))?.[0];
  if (BREAK.test(next)) return a && b && a === b
    ? { mode: "same-location", evidence: [`仍在「${a}」，但本镜 First 含明确时间跳跃或转场信号`] }
    : { mode: "new-scene", evidence: ["本镜 First 含明确时间跳跃或转场信号"] };
  if (a && b && a !== b) return { mode: "new-scene", evidence: [`场景由「${a}」变为「${b}」`] };
  // 同场景的动作推进也可能相隔数拍：上一镜闭眼、本镜已睁眼，不是同一瞬间的 Last→First。
  // 即使人物和道具锚点大量重合，也不能强制把上一格裁图当作下一格的画面模板。
  const eyeStateAdvanced = /(?:双眼|眼睛).{0,6}闭合|闭眼/u.test(prior)
    && /睁(?:开)?(?:双)?眼|双眼.{0,6}睁/u.test(next);
  if (eyeStateAdvanced && (shared.length >= 2 || Boolean(a && b && a === b))) return {
    mode: "same-location",
    evidence: ["上一镜闭眼到本镜睁眼已有可见动作时间差，不作同一瞬间画面复刻", ...shared.map((term) => `共同画面锚点：${term}`)],
  };
  if (!a || !b) {
    if (CONTINUATION.test(next) && (exactHandoff || longShared.length >= 3)) return {
      mode: "continuous",
      evidence: ["两镜未写明可核对的地点，但首尾状态有强承接证据", ...shared.map((term) => `共同画面锚点：${term}`)],
    };
    if (sameState) return { mode: "same-location", evidence: ["两镜共享多项人物/画面状态锚点，但未证实首尾画面无缝衔接", ...shared.map((term) => `共同画面锚点：${term}`)] };
    return { mode: "review", evidence: ["无法从两端画面可靠确认同一场景"] };
  }
  evidence.push(`上一镜 Last 与本镜 First 均位于「${a}」`);
  if (shared.length) evidence.push(`延续画面状态：${shared.join("、")}`);
  if (exactHandoff) evidence.push("上一镜 Last 与本镜 First 画面描述一致");
  if (CONTINUATION.test(next)) evidence.push("本镜 First 含延续状态词");
  if ((longShared.length >= 2 || exactHandoff) && CONTINUATION.test(next)) return { mode: "continuous", evidence };
  return { mode: "same-location", evidence: [...evidence, "仅同地点，未证实时间与动作无缝承接"] };
}

/** 同地点且多项状态相接时，QC 仍应核对紧邻镜头的服装和道具状态，但不强制 Last→First 构图相同。 */
export function carriesAdjacentState(previous: Shot, current: Shot): boolean {
  const relation = classifySceneRelation(previous, current);
  if (relation.mode === "continuous") return true;
  if (relation.mode !== "same-location" || BREAK.test(frames(current).first)) return false;
  return sharedStateAnchors(frames(previous).last, frames(current).first).length >= 3;
}

function predecessor(shot: Shot): Shot | undefined {
  const episode = getEpisode(shot.episodeId);
  if (!episode) return undefined;
  const row = get<{ id: string }>(
    `SELECT s.id FROM shots s JOIN episodes e ON e.id=s.episode_id
     WHERE e.drama_id=? AND (e.ord<? OR (e.ord=? AND s.ord<?))
     ORDER BY e.ord DESC,s.ord DESC LIMIT 1`,
    episode.dramaId, episode.ord, episode.ord, shot.ord,
  );
  return row ? getShot(row.id) : undefined;
}

export function sceneRelation(shotId: string): SceneRelation | null {
  const shot = getShot(shotId);
  if (!shot) return null;
  const previous = predecessor(shot);
  if (!previous) return {
    mode: "new-scene", source: "inferred", previousShotId: null, previousShotCode: null,
    evidence: ["本剧首镜"], previousAssetId: null, ready: true, reason: "无上一镜可承接",
  };
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const override = spec.sceneContinuity as { mode?: SceneRelationMode; previousShotId?: string; note?: string } | undefined;
  const inferred = classifySceneRelation(previous, shot);
  const validOverride = override?.previousShotId === previous.id && ["continuous", "same-location", "new-scene", "review"].includes(override.mode ?? "");
  const mode = validOverride ? override!.mode! : inferred.mode;
  const asset = mode === "continuous" ? selectedAssets(previous.id, "image") : undefined;
  const firstFrameOverride = spec.keyframeFirstFrame as { mode?: string; previousShotId?: string } | undefined;
  // Explicit human use of this predecessor is not conditional on an AI approval.
  // Bind the choice to the same predecessor; a reordered shot cannot silently inherit it.
  const humanConfirmed = mode === "continuous" && (validOverride || (firstFrameOverride?.mode === "copy-last"
    && firstFrameOverride.previousShotId === previous.id && previous.episodeId === shot.episodeId));
  const qc = asset && !humanConfirmed ? getKeyframeImageQc(asset.id) : null;
  const qualityReady = Boolean(qc?.manualReview?.valid
    || (qc?.report?.version === "keyframe-image-qc-v3" && keyframeQcAccepted(qc)));
  const ready = mode !== "continuous" || Boolean(asset?.path && existsSync(asset.path) && (humanConfirmed || qualityReady));
  const reason = mode === "review"
    ? validOverride
      ? "人工标记待复核；确认镜头关系前暂停生成"
      : "自动判断证据不足：按独立镜头生成，不注入上一镜 Last；公共人物和道具仍交由可用质检或人工质量闸门对照"
    : mode !== "continuous" ? "不要求上一镜 Last 生图参考"
    : !asset ? "上一镜尚未优选关键帧" : !asset.path || !existsSync(asset.path) ? "上一镜优选图文件缺失"
      : humanConfirmed ? "人工确认已生效：使用上一镜当前优选图，不要求 AI 质检通过"
        : !qualityReady ? "上一镜优选图尚未通过有效质检或人工复核" : "上一镜 Last 已可作为生图参考";
  return {
    mode, source: validOverride ? "manual" : "inferred", previousShotId: previous.id, previousShotCode: previous.code,
    evidence: validOverride ? [override!.note?.trim() || "人工指定", ...inferred.evidence] : inferred.evidence,
    previousAssetId: asset?.id ?? null, ready, reason,
  };
}

/** 整集只读预检；自动不确定与人工明确要求暂停必须分开统计。 */
export function episodeSceneContinuityPlan(episodeId: string) {
  const entries = listShots(episodeId).map((shot) => ({
    shotId: shot.id, shotCode: shot.code, ...sceneRelation(shot.id)!,
  }));
  return {
    total: entries.length,
    continuous: entries.filter((entry) => entry.mode === "continuous").length,
    sameLocation: entries.filter((entry) => entry.mode === "same-location").length,
    newScene: entries.filter((entry) => entry.mode === "new-scene").length,
    autoReview: entries.filter((entry) => entry.mode === "review" && entry.source === "inferred").length,
    manualReview: entries.filter((entry) => entry.mode === "review" && entry.source === "manual").length,
    entries,
  };
}

export function setSceneRelation(shotId: string, mode: SceneRelationMode | "auto", note = ""): SceneRelation | null {
  const shot = getShot(shotId);
  if (!shot) return null;
  const previous = predecessor(shot);
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  if (mode === "auto") delete spec.sceneContinuity;
  else {
    if (!previous) throw new Error("本剧首镜没有可承接的上一镜");
    spec.sceneContinuity = { mode, previousShotId: previous.id, note: note.trim() };
  }
  updateShot(shot.id, { specJson: toJson(spec) });
  return sceneRelation(shotId);
}

/** Read-only previews must never start ffmpeg or manufacture a reference file. */
export function existingLastPanelReference(asset: Asset): string | undefined {
  const output = join(ASSET_DIR, "scene-handoff", `${asset.sha256 || asset.id}-last.jpg`);
  return existsSync(output) ? output : undefined;
}

/** Explicit generation preparation; publish the cache only after ffmpeg has completed. */
export async function lastPanelReference(asset: Asset): Promise<string> {
  if (!asset.path || !existsSync(asset.path)) throw new Error("上一镜优选关键帧文件不存在");
  const directory = join(ASSET_DIR, "scene-handoff");
  const output = join(directory, `${asset.sha256 || asset.id}-last.jpg`);
  if (existsSync(output)) return output;
  return withMediaWork("scene-handoff", asset.id, output, async (progress) => {
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `${randomUUID()}.jpg`);
    try {
      progress("裁取上一镜 Last");
      await captureObservedProcess(FFMPEG_EXECUTABLE, [
        "-hide_banner", "-loglevel", "error", "-i", asset.path,
        "-vf", "crop=iw/2:ih/2:iw/2:ih/2", "-frames:v", "1", "-q:v", "2", "-y", temporary,
      ], { timeoutMs: 90_000 });
      if (!existsSync(temporary)) throw new Error("无法提取上一镜 Last：FFmpeg 没有输出图片");
      assertMediaWorkCurrent();
      await rename(temporary, output);
      return output;
    } finally { await rm(temporary, { force: true }); }
  });
}

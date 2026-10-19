import { existsSync, mkdirSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, join, resolve } from "node:path";
import { composeAvoidBlock, listRejections, type Rejection } from "../assets/asset-items.ts";
import { ROOT } from "../db.ts";
import { getAsset, getDrama, getEpisode, getShot, listAssets, type Asset, type Shot } from "../domain.ts";
import { createJob, type PublicJob } from "../engine/runner.ts";
import { PYTHON_EXECUTABLE } from "../system-tools.ts";
import { resolveAutomationMode, workflowProfileForMode } from "../workflow/automation-mode.ts";
import type { ReferencePackingPreview } from "./reference-packer.ts";
import { buildImageReferenceContract, planShotReferences, type GenerationReference } from "./reference-plan.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";
import { sceneBackgroundPrompt, stripSceneBackgroundPrompt } from "./scene-background.ts";
import { videoStory } from "./video-prompt-contract.ts";
import { getKeyframeImageQc, keyframeQcAccepted } from "./keyframe-image-qc.ts";
import type { ManualKeyframeContinuationContext, ManualKeyframeQcContext } from "../pipeline/manual-keyframe-request.ts";

/**
 * 关键帧「带历史驳回档案精修」。
 *
 * 关键帧往往只是局部不合格，重新抽一张等于把已经对的部分也交给运气。
 * 这条通路有两档：
 *  1. 单格精修（默认）：从驳回理由判断只坏在哪一格，把那一格裁出来单独重画，
 *     再原位贴回底图——其余三格保持原样，不会连带被重绘；
 *  2. 整图精修：驳回涉及多格或无法判断时，以最新一版为底图做整图局部修改。
 * 两档都会把历史每一版被驳回的总图按「第 N 项 = 第几版 = 当时驳回理由」组成档案传进去。
 */
const HISTORY_ROLE = "keyframe-history";
const HISTORY_ITEM_TYPE = "keyframe-history";
export const DEFAULT_HISTORY_LIMIT = 3;

export type KeyframePanelId = "top-left" | "top-right" | "bottom-left" | "bottom-right";
export type KeyframePanelChoice = KeyframePanelId | "whole" | "auto";
export type PanelRect = { left: number; top: number; width: number; height: number };

export const KEYFRAME_PANELS: { id: KeyframePanelId; label: string; row: 0 | 1; col: 0 | 1; aliases: string[] }[] = [
  { id: "top-left", label: "左上 First（起始画面）", row: 0, col: 0, aliases: ["左上", "first", "起始画面", "起幅"] },
  { id: "top-right", label: "右上 过渡1", row: 0, col: 1, aliases: ["右上", "过渡1", "过渡状态1"] },
  { id: "bottom-left", label: "左下 过渡2", row: 1, col: 0, aliases: ["左下", "过渡2", "过渡状态2"] },
  { id: "bottom-right", label: "右下 Last（结束画面）", row: 1, col: 1, aliases: ["右下", "last", "结束画面", "落幅"] },
];

export function panelLabel(panel: KeyframePanelId): string {
  return KEYFRAME_PANELS.find((entry) => entry.id === panel)?.label ?? panel;
}

/** 从驳回理由判断要精修哪一格；命中多格或没命中都返回 undefined（退回整图精修）。 */
export function detectPanelFromReasons(reasons: string[]): KeyframePanelId | undefined {
  const text = reasons.join("\n").toLowerCase();
  const hits = new Set<KeyframePanelId>();
  for (const panel of KEYFRAME_PANELS) {
    if (panel.aliases.some((alias) => text.includes(alias))) hits.add(panel.id);
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

/**
 * 目标格在原图里的裁切范围。两侧各留一点内缩边距，避免把四格之间的白色分隔线
 * 一起重画；回贴时贴同一个范围，原分隔线保持不变。
 */
export function panelRect(width: number, height: number, panel: KeyframePanelId): PanelRect {
  const meta = KEYFRAME_PANELS.find((entry) => entry.id === panel);
  if (!meta) throw new Error(`未知分格：${panel}`);
  const cellWidth = Math.floor(width / 2);
  const cellHeight = Math.floor(height / 2);
  const inset = Math.max(4, Math.round(Math.min(width, height) * 0.006));
  return {
    left: meta.col * cellWidth + inset,
    top: meta.row * cellHeight + inset,
    width: Math.max(16, cellWidth - inset * 2),
    height: Math.max(16, cellHeight - inset * 2),
  };
}

export type KeyframeHistoryEntry = {
  assetId: string;
  version: number;
  referenceIndex: number;
  label: string;
  createdAt: string;
  width?: number;
  height?: number;
  rejected: boolean;
  reasons: string[];
  isBase: boolean;
};

export type KeyframeRefinePlan = {
  history: KeyframeHistoryEntry[];
  baseAssetId: string;
  archivedWithoutImage: { version: number; reasons: string[] }[];
  extraReasons: string[];
};

export type KeyframeRefineResult =
  | {
      ok: true;
      job: PublicJob;
      panel: KeyframePanelId | "whole";
      panelRect?: PanelRect;
      plan: KeyframeRefinePlan;
      referenceCount: number;
      referencePacking?: ReferencePackingPreview;
    }
  | { ok: false; status: number; error: { code: string; message: string } };

type Candidate = {
  assetId: string;
  createdAt: string;
  width?: number;
  height?: number;
  selected: boolean;
  rejected: boolean;
  reasons: string[];
};

function candidatesFor(shotId: string, rejections: Rejection[]): Candidate[] {
  return listAssets(shotId)
    .filter((asset) => asset.kind === "image" && Boolean(asset.path))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((asset) => {
      const qc = getKeyframeImageQc(asset.id);
      // Current visual evidence is also a repair request; a stale report or an
      // accepted human decision must not silently become an automatic rejection.
      const automaticReasons = qc?.status === "failed" && !keyframeQcAccepted(qc) && qc.report
        ? [qc.report.feedback, ...qc.report.hardIssues].map(reason => reason.trim()).filter(Boolean) : [];
      return {
        assetId: asset.id,
        createdAt: asset.createdAt,
        width: asset.width ?? undefined,
        height: asset.height ?? undefined,
        selected: asset.selected,
        rejected: rejections.some((rejection) => rejection.assetId === asset.id),
        reasons: [...new Set([...rejections
          .filter((rejection) => rejection.assetId === asset.id)
          .map((rejection) => rejection.reason.trim())
          .filter(Boolean), ...automaticReasons])],
      };
    });
}

/** 本分镜所有关键帧候选（可用于精修底图），最新的排前面。 */
export function listKeyframeRefineCandidates(shotId: string) {
  const rejections = listRejections("shot", shotId).filter((rejection) => !rejection.resolved);
  return candidatesFor(shotId, rejections)
    .slice()
    .reverse()
    .map((candidate) => ({
      assetId: candidate.assetId,
      width: candidate.width,
      height: candidate.height,
      createdAt: candidate.createdAt,
      selected: candidate.selected,
      rejected: candidate.rejected,
      reason: candidate.reasons.join("；") || undefined,
    }));
}

/** 关键帧的未解决驳回理由（图片驳回）。 */
export function keyframeRefineReasons(shotId: string, assetId: string): string[] {
  const rejections = listRejections("shot", shotId).filter((rejection) => !rejection.resolved);
  const own = rejections
    .filter((rejection) => rejection.assetId === assetId)
    .map((rejection) => rejection.reason.trim())
    .filter(Boolean);
  const others = rejections
    .filter((rejection) => rejection.assetId !== assetId && (rejection.mediaKind ?? "image") === "image")
    .map((rejection) => rejection.reason.trim())
    .filter(Boolean);
  return [...new Set([...own, ...others])];
}

/** 组织本次精修要附带的「历史关键帧档案」。 */
export function planKeyframeRefine(input: {
  shotId: string;
  assetId?: string;
  historyLimit?: number;
}): { ok: true; plan: KeyframeRefinePlan } | { ok: false; status: number; error: { code: string; message: string } } {
  const shot = getShot(input.shotId);
  if (!shot) return { ok: false, status: 404, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } };
  const rejections = listRejections("shot", shot.id).filter((rejection) => !rejection.resolved);
  const candidates = candidatesFor(shot.id, rejections);
  if (candidates.length === 0) {
    return {
      ok: false,
      status: 409,
      error: { code: "KEYFRAME_BASE_REQUIRED", message: "本分镜还没有关键帧总图可以作为精修底图，请先生成一张。" },
    };
  }

  const rejectedWithReasons = candidates.filter((candidate) => candidate.reasons.length > 0);
  const baseAssetId = input.assetId?.trim()
    || rejectedWithReasons[rejectedWithReasons.length - 1]?.assetId
    || candidates[candidates.length - 1]!.assetId;
  const base = candidates.find((candidate) => candidate.assetId === baseAssetId);
  if (!base) {
    return { ok: false, status: 404, error: { code: "KEYFRAME_BASE_NOT_FOUND", message: "指定的关键帧候选不属于本分镜或已被删除" } };
  }

  const limit = Math.max(1, Math.min(6, input.historyLimit ?? DEFAULT_HISTORY_LIMIT));
  const historyPool = rejectedWithReasons.filter((candidate) => Date.parse(candidate.createdAt) <= Date.parse(base.createdAt));
  const kept = historyPool.slice(-limit);
  const dropped = historyPool.slice(0, Math.max(0, historyPool.length - limit));
  if (kept.length === 0) kept.push(base);
  if (!kept.some((candidate) => candidate.assetId === base.assetId)) kept.push(base);

  const versionOf = (assetId: string) => rejectedWithReasons.findIndex((entry) => entry.assetId === assetId) + 1;
  const history: KeyframeHistoryEntry[] = kept.map((candidate, index) => {
    const version = versionOf(candidate.assetId) || index + 1;
    return {
      assetId: candidate.assetId,
      version,
      referenceIndex: index + 1,
      label: `历史版本 v${version}` + (candidate.assetId === base.assetId ? "（本次精修底图）" : "（已驳回）"),
      createdAt: candidate.createdAt,
      width: candidate.width,
      height: candidate.height,
      rejected: candidate.rejected,
      reasons: candidate.reasons,
      isBase: candidate.assetId === base.assetId,
    };
  });

  const mappedReasons = new Set(history.flatMap((entry) => entry.reasons));
  const extraReasons = rejections
    .filter((rejection) => !rejection.assetId || !candidates.some((candidate) => candidate.assetId === rejection.assetId))
    .map((rejection) => rejection.reason.trim())
    .filter((reason) => reason && !mappedReasons.has(reason));

  return {
    ok: true,
    plan: {
      history,
      baseAssetId: base.assetId,
      archivedWithoutImage: dropped.map((candidate) => ({ version: versionOf(candidate.assetId), reasons: candidate.reasons })),
      extraReasons: [...new Set(extraReasons)],
    },
  };
}

async function runPanelCompose(payload: Record<string, unknown>): Promise<
  | { ok: true; outputPath: string; width?: number; height?: number; handoff?: Record<string, unknown> }
  | { ok: false; error: string }> {
  const outputPath = String(payload.outputPath);
  if ([payload.sourcePath, payload.basePath, payload.panelPath].some((input) => typeof input === "string"
    && resolve(input).toLowerCase() === resolve(outputPath).toLowerCase())) return { ok: false, error: "禁止覆盖任何输入图片" };
  try { return await withMediaWork("keyframe-panel-compose", outputPath, JSON.stringify(payload), async (progress) => {
  const tag = randomUUID();
  const manifestPath = join(dirname(outputPath), `panel-refine-${tag}.json`);
  const temporary = join(dirname(outputPath), `${tag}${extname(outputPath) || ".png"}`);
  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, JSON.stringify({ ...payload, outputPath: temporary }, null, 2), "utf8");
  try {
    progress("裁图或原像素合成关键帧");
    const result = await captureObservedProcess(PYTHON_EXECUTABLE, [join(ROOT, "scripts", "panel-refine-compose.py"), manifestPath], {
      cwd: ROOT,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      timeoutMs: 120_000,
    });
    const stdout = (result.stdout || "").trim();
    const parsed = stdout
      ? JSON.parse(stdout.split("\n").pop()!) as { ok?: boolean; outputPath?: string; width?: number; height?: number; error?: string; handoff?: Record<string, unknown> }
      : {};
    if (!parsed.ok || !existsSync(temporary)) {
      const detail = parsed.error ?? (result.stderr || stdout || "分格处理失败");
      throw new Error(detail.slice(0, 400));
    }
    assertMediaWorkCurrent();
    await rename(temporary, outputPath);
    return { ok: true as const, outputPath, width: parsed.width, height: parsed.height, handoff: parsed.handoff };
  } finally {
    await Promise.all([rm(manifestPath, { force: true }), rm(temporary, { force: true })]);
  }
  }); } catch (error) { return { ok: false, error: String(error) }; }
}

/** 把底图的某一格裁出来，作为单格精修输入。 */
export function cropRefinePanel(basePath: string, rect: PanelRect, outputPath: string) {
  return runPanelCompose({ mode: "crop", sourcePath: basePath, outputPath, rect });
}

/** 把精修后的分格原位贴回底图，得到「只有目标格变化」的新总图。 */
export function pasteRefinePanel(basePath: string, panelPath: string, outputPath: string, rect: PanelRect) {
  return runPanelCompose({ mode: "paste", basePath, panelPath, outputPath, rect });
}

/** 上一镜 Last 原像素直接贴到本镜 First，不调用模型，不覆盖两张原图。 */
export function composeKeyframeHandoff(sourcePath: string, basePath: string, outputPath: string) {
  return runPanelCompose({ mode: "handoff", sourcePath, basePath, outputPath });
}

function historyLines(plan: KeyframeRefinePlan): string[] {
  return plan.history.flatMap((entry) => [
    `- 图${entry.referenceIndex}｜${entry.label}｜生成时间 ${entry.createdAt}`,
    ...entry.reasons.map((reason) => `    驳回理由：${reason}`),
  ]);
}

export function buildKeyframeRefinePrompt(input: {
  shot: Shot;
  plan: KeyframeRefinePlan;
  aspectRatio: string;
  referenceCount: number;
}): string {
  const { plan } = input;
  const base = plan.history.find((entry) => entry.isBase) ?? plan.history[plan.history.length - 1]!;
  const archivedLines = plan.archivedWithoutImage.flatMap((entry) => [
    `- 第 ${entry.version} 版（未附图）：${entry.reasons.join("；") || "无记录"}`,
  ]);
  const original = stripSceneBackgroundPrompt(input.shot.keyframePrompt);
  return [
    "【本图是「精修关键帧总图」，不是重新生成】",
    sceneBackgroundPrompt("keyframe"),
    `当前已确认分镜（切场/机位依据，优先于旧图设计）：${JSON.stringify(videoStory(input.shot))}`,
    `本次提交的逻辑参考共 ${input.referenceCount} 项；其中前 ${plan.history.length} 项是这个分镜的历史关键帧版本（按时间从旧到新），每项的驳回原因与编号一一对应（若文末有系统打包附件清单，以清单里的附件编号为准）：`,
    ...historyLines(plan),
    archivedLines.length > 0 ? "更早的历史版本（未附图，但同样不得重犯）：" : "",
    ...archivedLines,
    "",
    `本次精修底图 = 图${base.referenceIndex}（${base.label}）。请以它为底图做局部精修：`,
    "- 先逐条消除上面每一版被点名的错误，尤其是底图这一版自己的驳回理由；",
    "- 前面各版出现过的错误不得在本次结果里重现；",
    "- 除被点名的部分外，其余内容尽量与底图保持一致，不要重画整张图。",
    "",
    "# 必须保持（与底图一致，不得改动）",
    "- 2×2 四宫格布局与细白线分隔；四格语义固定：左上 First／右上 过渡状态1／左下 过渡状态2／右下 Last，四格的时间顺序与剧情内容不变",
    "- 未被点名的问题区域中，人物身份、数量、脸型、发型、服装、体型、站位、场景结构、机位、构图、光线、画风与色调不变；明确被点名的背景结构错误允许局部纠正，不连带重画人物",
    "- 未被驳回点名的区域保持原样；宁可少改，也不要顺手重画其它格子",
    "- 四格中只有被驳回点名的格子允许发生变化；其它格必须与底图保持像素级一致（人物身份、姿态、构图、光线、道具位置都不许重画）",
    plan.extraReasons.length > 0 ? "# 其它必须处理的驳回要求" : "",
    ...plan.extraReasons.map((reason, index) => `${index + 1}. ${reason}`),
    "",
    "# 版面要求（必须严格遵守）",
    `- 只输出一张完整图片：画布比例 ${input.aspectRatio}，四格拼合后的总图比例与成片一致`,
    "- 四格之间用细白线分隔，保持 2×2 结构完整，不允许拼贴、画中画、嵌套分屏或面板标签",
    "- 关键帧总图绝不出现字幕：禁止对白文字、台词文字、旁白文字、对话框、文字气泡、说明条、片名、时间码和面板标签",
    "- 只有剧情明确要求、且真实存在于标牌、屏幕或道具上的文字可以出现；除此之外不出现文字、编号、箭头、水印或品牌标识",
    original ? "# 原关键帧设计（用于校对剧情意图，不要因为精修而改动未被点名的内容）" : "",
    original,
    "",
    "# 最后一次强调（违反即本次不合格）",
    "- 这是一次局部精修，不是重画：除被驳回点名的问题外，四格的人物、构图、光线、道具和画风必须与底图一致",
    "- 底图中已经正确的格子和元素保持原样；禁止顺手重新设计、重新换角度或替换人物",
    "- 仍然只输出一张 2×2 四宫格总图，四格之间用细白线分隔，画面中不要出现任何文字、编号、水印或品牌标识",
  ].filter(Boolean).join("\n");
}

/** 单格精修：只重画被点名的那一格，其余三格由系统原位贴回。 */
export function buildPanelRefinePrompt(input: {
  shot: Shot;
  plan: KeyframeRefinePlan;
  panel: KeyframePanelId;
  referenceCount: number;
}): string {
  const base = input.plan.history.find((entry) => entry.isBase) ?? input.plan.history[input.plan.history.length - 1]!;
  const reasons = [...input.plan.history.flatMap((entry) => entry.reasons), ...input.plan.extraReasons];
  const label = panelLabel(input.panel);
  const original = stripSceneBackgroundPrompt(input.shot.keyframePrompt);
  return [
    `【本次只精修一个分格：${label}】`,
    sceneBackgroundPrompt("panel"),
    `当前已确认分镜（切场/机位依据，优先于旧图设计）：${JSON.stringify(videoStory(input.shot))}`,
    `本次共 ${input.referenceCount} 项参考。第 1 项是底图里「${label}」这一格的裁切放大图：请以它为基础，只重画这一格的画面。`,
    ...input.plan.history.map((entry) => `紧接着的历史档案：第 ${entry.referenceIndex + 1} 项 = ${entry.label}（整版总图，仅供避免历史错误，不要照抄整图布局）`),
    `本次整版底图 = ${base.label}；其余三格不会被重画，系统会把这一格的结果原位贴回底图。`,
    "",
    `# 这一格（${label}）必须修复的问题`,
    ...reasons.map((reason, index) => `${index + 1}. ${reason}`),
    "",
    "# 这一格必须保持",
    "- 与裁切底图相同的机位、景别、构图、人物身份、服装、光线方向与画风；只改被点名的问题，其余细节保持一致",
    "- 只输出这一格的画面：画幅比例与裁切底图一致，不要输出四宫格、拼贴、分隔线或面板标签",
    "- 画面中不出现文字、编号、箭头、水印或品牌标识；只有剧情明确要求、且真实存在于标牌/屏幕/道具上的文字可以出现",
    "",
    "# 历史档案与驳回理由（逐版对照，不得重犯）",
    ...input.plan.history.flatMap((entry) => [
      `- ${entry.label}（生成时间 ${entry.createdAt}）`,
      ...entry.reasons.map((reason) => `    驳回理由：${reason}`),
    ]),
    input.plan.archivedWithoutImage.length > 0
      ? `- 更早版本（未附图）：${input.plan.archivedWithoutImage.map((entry) => `第${entry.version}版 ${entry.reasons.join("；")}`).join("；")}`
      : "",
    "",
    `# 原关键帧设计（用于校对「${label}」这一格的剧情意图，不要据此改动其它格）`,
    original,
  ].filter(Boolean).join("\n");
}

export async function createKeyframeRefineJob(input: {
  shotId: string;
  manualKeyframeContinuation?: ManualKeyframeContinuationContext;
  manualKeyframeQc?: ManualKeyframeQcContext;
  assetId?: string;
  profileId?: string;
  historyLimit?: number;
  /** auto = 按驳回理由自动判断单格；whole = 整图精修；也可直接指定某一格 */
  panel?: KeyframePanelChoice;
}): Promise<KeyframeRefineResult> {
  const shot = getShot(input.shotId);
  if (!shot) return { ok: false, status: 404, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } };

  const planned = planKeyframeRefine({ shotId: shot.id, assetId: input.assetId, historyLimit: input.historyLimit });
  if (!planned.ok) return planned;
  const { plan } = planned;
  if (plan.history.every((entry) => entry.reasons.length === 0) && plan.extraReasons.length === 0) {
    return {
      ok: false,
      status: 409,
      error: {
        code: "KEYFRAME_REFINE_REASON_REQUIRED",
        message: "精修必须带上驳回理由：请先驳回该关键帧并填写问题，再执行「带驳回档案精修」。",
      },
    };
  }

  const baseAsset: Asset | undefined = getAsset(plan.baseAssetId);
  if (!baseAsset?.path) {
    return { ok: false, status: 409, error: { code: "KEYFRAME_BASE_FILE_MISSING", message: "精修底图的文件已丢失，无法执行。" } };
  }

  const referencePlan = planShotReferences(shot.id, "image");
  if (referencePlan.blocked.length > 0) {
    const list = referencePlan.blocked.map((entry) => `${entry.uid}《${entry.title}》（${entry.reason}）`).join("；");
    return {
      ok: false,
      status: 409,
      error: { code: "ASSET_REF_NOT_READY", message: `本分镜引用的资产尚未就绪：${list}。请先批准对应资产，或解除该引用后再精修。` },
    };
  }

  const reasonsForPanel = [...plan.history.flatMap((entry) => entry.reasons), ...plan.extraReasons];
  const requestedPanel = input.panel ?? "auto";
  const resolvedPanel: KeyframePanelId | "whole" = requestedPanel === "whole"
    ? "whole"
    : requestedPanel === "auto"
      ? detectPanelFromReasons(reasonsForPanel) ?? "whole"
      : requestedPanel;

  // 单格精修：先把目标格裁出来当底图，其余三格完全不动。
  let rect: PanelRect | undefined;
  let panelCropPath: string | undefined;
  if (resolvedPanel !== "whole") {
    const width = Number(baseAsset.width ?? 0);
    const height = Number(baseAsset.height ?? 0);
    if (!width || !height) {
      return { ok: false, status: 409, error: { code: "KEYFRAME_BASE_SIZE_UNKNOWN", message: "底图尺寸未知，无法按格精修；请改用整图精修。" } };
    }
    rect = panelRect(width, height, resolvedPanel);
    const cropDir = join(dirname(baseAsset.path), "panel-refine");
    mkdirSync(cropDir, { recursive: true });
    panelCropPath = join(cropDir, `${plan.baseAssetId}-${resolvedPanel}-${Date.now()}.png`);
    const cropped = await cropRefinePanel(baseAsset.path, rect, panelCropPath);
    if (!cropped.ok) {
      return { ok: false, status: 500, error: { code: "KEYFRAME_PANEL_CROP_FAILED", message: `裁切目标分格失败：${cropped.error}` } };
    }
  }

  if (getShot(shot.id)?.updatedAt !== shot.updatedAt || getAsset(baseAsset.id)?.sha256 !== baseAsset.sha256
    || JSON.stringify(planShotReferences(shot.id, "image")) !== JSON.stringify(referencePlan)
    || JSON.stringify(planKeyframeRefine({ shotId: shot.id, assetId: input.assetId, historyLimit: input.historyLimit })) !== JSON.stringify(planned)) {
    if (panelCropPath) await rm(panelCropPath, { force: true });
    return { ok: false, status: 409, error: { code: "KEYFRAME_REFINE_INPUT_CHANGED", message: "裁图期间分镜、参考资产或驳回理由已更新，尚未提交生图，请使用新版重新精修" } };
  }

  const historyReferences: GenerationReference[] = plan.history
    .map((entry) => {
      const asset = getAsset(entry.assetId);
      return {
        role: HISTORY_ROLE,
        path: asset?.path,
        title: entry.label,
        itemType: HISTORY_ITEM_TYPE,
        assetKind: "image",
        logicalId: entry.assetId,
      } satisfies GenerationReference;
    })
    .filter((reference) => Boolean(reference.path));

  const panelReference: GenerationReference | undefined = resolvedPanel !== "whole" && panelCropPath
    ? {
        role: "keyframe-panel-base",
        path: panelCropPath,
        title: `本格底图（${panelLabel(resolvedPanel)}）`,
        itemType: "keyframe-panel-base",
        assetKind: "image",
        logicalId: `${plan.baseAssetId}:${resolvedPanel}`,
      }
    : undefined;

  const seen = new Set<string>();
  const references = [
    ...(panelReference ? [panelReference] : []),
    ...historyReferences,
    ...referencePlan.references,
  ].filter((reference) => {
    const key = reference.path ?? reference.url ?? `${reference.role}-${reference.title ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const aspectRatio = drama?.aspectRatio ?? "3:4";
  const profileId = workflowProfileForMode({
    mode: resolveAutomationMode(drama?.enginePreferences),
    key: "kernel.engine.keyframe.image",
    capability: "image",
    requestedProfileId: input.profileId,
  });
  const prompt = (resolvedPanel !== "whole"
    ? buildPanelRefinePrompt({ shot, plan, panel: resolvedPanel, referenceCount: references.length })
    : buildKeyframeRefinePrompt({ shot, plan, aspectRatio, referenceCount: references.length }))
    + buildImageReferenceContract(references)
    + composeAvoidBlock("shot", shot.id, "image").block;
  const negativePrompt = [
    shot.negativePrompt?.trim(),
    "字幕，台词文字，对白文字，旁白文字，对话框，文字气泡，说明条，片名，时间码，面板标签",
    "重新构图，改变机位，改变光线方向，改变人物身份，改变人物数量，改变画风，四宫格结构错误，拼贴，画中画",
  ].filter(Boolean).join("，");

  const created = createJob({
    capability: "image",
    targetType: "shot",
    targetId: shot.id,
    profileId,
    manualKeyframeContinuation: input.manualKeyframeContinuation,
    manualKeyframeQc: input.manualKeyframeQc,
    request: {
      prompt,
      negativePrompt,
      referenceImages: references,
      options: {
        taskRole: "keyframe-image",
        ...(input.manualKeyframeContinuation || input.manualKeyframeQc ? {
          keyframeSourceSignature: (input.manualKeyframeContinuation ?? input.manualKeyframeQc)!.sourceSignature } : {}),
        aspectRatio: resolvedPanel !== "whole" && rect ? `${rect.width}:${rect.height}` : aspectRatio,
        refineMode: resolvedPanel === "whole" ? "edit-from-keyframe-history" : "edit-single-panel-from-history",
        refineFromAssetId: plan.baseAssetId,
        refineHistory: plan.history.map((entry) => ({
          assetId: entry.assetId,
          version: entry.version,
          referenceIndex: entry.referenceIndex,
          reasons: entry.reasons,
        })),
        refineReasons: plan.history.flatMap((entry) => entry.reasons),
        ...(resolvedPanel !== "whole" && rect
          ? {
              panelRefine: {
                panel: resolvedPanel,
                label: panelLabel(resolvedPanel),
                baseAssetId: plan.baseAssetId,
                basePath: baseAsset.path,
                rect,
                outputWidth: Number(baseAsset.width ?? 0),
                outputHeight: Number(baseAsset.height ?? 0),
              },
            }
          : {}),
      },
    },
  });
  if (!created.ok) return { ok: false, status: 409, error: created.error };
  return {
    ok: true,
    job: created.job,
    panel: resolvedPanel,
    panelRect: rect,
    plan,
    referenceCount: references.length,
    referencePacking: created.referencePacking,
  };
}

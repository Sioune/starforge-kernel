import { composeAvoidBlock, listRejections, type Rejection } from "../assets/asset-items.ts";
import { getAsset, getDrama, getEpisode, getShot, listAssets, type Shot } from "../domain.ts";
import { createJob, type PublicJob } from "../engine/runner.ts";
import type { ReferencePackingPreview } from "./reference-packer.ts";
import { resolveAutomationMode, workflowProfileForMode } from "../workflow/automation-mode.ts";
import { buildImageReferenceContract, planShotReferences, type GenerationReference } from "./reference-plan.ts";

/**
 * 关键帧「带历史驳回档案精修」。
 *
 * 关键帧总图往往只是局部不合格，重新抽一张等于把已经对的部分也交给运气。
 * 这条通路把**历史每一版被驳回的关键帧总图**按时间顺序作为参考图传进去，并在
 * 提示词里把「图N = 第几版 = 当时被驳回的原因」一一对应，最后以最新一版为底图
 * 做局部精修：既修当前问题，又避免重复历史上已经犯过的错误。
 */
const HISTORY_ROLE = "keyframe-history";
const HISTORY_ITEM_TYPE = "keyframe-history";
/** 默认最多附几版历史底图（含本次精修底图）；再早的版本只保留文字档案。 */
export const DEFAULT_HISTORY_LIMIT = 3;

export type KeyframeHistoryEntry = {
  assetId: string;
  /** 1 起的版本序号（仅统计带驳回记录的关键帧候选） */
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
  /** 因数量上限没有附图、只保留文字档案的更早版本 */
  archivedWithoutImage: { version: number; reasons: string[] }[];
  /** 同镜其它未解决的关键帧驳回（无法归属到某个历史版本时一并带上） */
  extraReasons: string[];
};

export type KeyframeRefineResult =
  | {
      ok: true;
      job: PublicJob;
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
    .map((asset) => ({
      assetId: asset.id,
      createdAt: asset.createdAt,
      width: asset.width ?? undefined,
      height: asset.height ?? undefined,
      selected: asset.selected,
      rejected: rejections.some((rejection) => rejection.assetId === asset.id),
      reasons: rejections
        .filter((rejection) => rejection.assetId === asset.id)
        .map((rejection) => rejection.reason.trim())
        .filter(Boolean),
    }));
}

/** 本分镜所有关键帧候选（含可用于精修的底图），最新的排前面。 */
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

/**
 * 组织本次精修要附带的「历史关键帧档案」。
 * 只把带驳回记录、且有具体理由的版本视为历史版本；最新的若干版附图，更早的只留文字。
 */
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

  const rejectedWithReasons = candidates.filter((candidate) => candidate.rejected && candidate.reasons.length > 0);
  const baseAssetId = input.assetId?.trim()
    || rejectedWithReasons[rejectedWithReasons.length - 1]?.assetId
    || candidates[candidates.length - 1]!.assetId;
  const base = candidates.find((candidate) => candidate.assetId === baseAssetId);
  if (!base) {
    return { ok: false, status: 404, error: { code: "KEYFRAME_BASE_NOT_FOUND", message: "指定的关键帧候选不属于本分镜或已被删除" } };
  }

  const limit = Math.max(1, Math.min(6, input.historyLimit ?? DEFAULT_HISTORY_LIMIT));
  // 以底图为锚点，把不晚于底图的带理由版本按时间排成历史线。
  const historyPool = rejectedWithReasons.filter((candidate) => Date.parse(candidate.createdAt) <= Date.parse(base.createdAt));
  const kept = historyPool.slice(-limit);
  const dropped = historyPool.slice(0, Math.max(0, historyPool.length - limit));
  if (kept.length === 0) kept.push(base);

  const baseIndex = kept.findIndex((candidate) => candidate.assetId === base.assetId);
  if (baseIndex < 0) kept.push(base);

  const history: KeyframeHistoryEntry[] = kept.map((candidate, index) => ({
    assetId: candidate.assetId,
    version: rejectedWithReasons.findIndex((entry) => entry.assetId === candidate.assetId) + 1 || index + 1,
    referenceIndex: index + 1,
    label: `历史版本 v${rejectedWithReasons.findIndex((entry) => entry.assetId === candidate.assetId) + 1 || index + 1}`
      + (candidate.assetId === base.assetId ? "（本次精修底图）" : "（已驳回）"),
    createdAt: candidate.createdAt,
    width: candidate.width,
    height: candidate.height,
    rejected: candidate.rejected,
    reasons: candidate.reasons,
    isBase: candidate.assetId === base.assetId,
  }));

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
      archivedWithoutImage: dropped.map((candidate) => ({
        version: rejectedWithReasons.findIndex((entry) => entry.assetId === candidate.assetId) + 1,
        reasons: candidate.reasons,
      })),
      extraReasons: [...new Set(extraReasons)],
    },
  };
}

export function buildKeyframeRefinePrompt(input: {
  shot: Shot;
  plan: KeyframeRefinePlan;
  aspectRatio: string;
  referenceCount: number;
}): string {
  const { plan } = input;
  const base = plan.history.find((entry) => entry.isBase) ?? plan.history[plan.history.length - 1]!;
  const historyLines = plan.history.flatMap((entry) => [
    `- 图${entry.referenceIndex}｜${entry.label}｜生成时间 ${entry.createdAt}`,
    ...entry.reasons.map((reason) => `    驳回理由：${reason}`),
  ]);
  const archivedLines = plan.archivedWithoutImage.flatMap((entry) => [
    `- 第 ${entry.version} 版（未附图）：${entry.reasons.join("；") || "无记录"}`,
  ]);
  const original = input.shot.keyframePrompt.trim();
  return [
    "【本图是「精修关键帧总图」，不是重新生成】",
    `本次提交的逻辑参考共 ${input.referenceCount} 项；其中前 ${plan.history.length} 项是这个分镜的历史关键帧版本（按时间从旧到新），每项的驳回原因与编号一一对应（若文末有系统打包附件清单，以清单里的附件编号为准）：`,
    ...historyLines,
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
    "- 四格中人物的身份、数量、脸型、发型、服装、体型与彼此相对位置不变；场景结构、机位与构图、光线方向、画风与色调不变",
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

export function createKeyframeRefineJob(input: {
  shotId: string;
  assetId?: string;
  profileId?: string;
  historyLimit?: number;
}): KeyframeRefineResult {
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

  const baseAsset = getAsset(plan.baseAssetId);
  if (!baseAsset?.path) {
    return { ok: false, status: 409, error: { code: "KEYFRAME_BASE_FILE_MISSING", message: "精修底图的文件已丢失，无法执行。" } };
  }

  const referencePlan = planShotReferences(shot.id, "image");
  if (referencePlan.blocked.length > 0) {
    const list = referencePlan.blocked.map((entry) => `${entry.uid}《${entry.title}》（${entry.reason}）`).join("；");
    return {
      ok: false,
      status: 409,
      error: {
        code: "ASSET_REF_NOT_READY",
        message: `本分镜引用的资产尚未就绪：${list}。请先批准对应资产，或解除该引用后再精修。`,
      },
    };
  }

  const historyReferences: GenerationReference[] = plan.history.map((entry) => {
    const asset = getAsset(entry.assetId);
    return {
      role: HISTORY_ROLE,
      path: asset?.path,
      title: entry.label,
      itemType: HISTORY_ITEM_TYPE,
      assetKind: "image",
      logicalId: entry.assetId,
    };
  }).filter((reference) => Boolean(reference.path));

  const seen = new Set<string>();
  const references = [...historyReferences, ...referencePlan.references].filter((reference) => {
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
  const prompt = buildKeyframeRefinePrompt({ shot, plan, aspectRatio, referenceCount: references.length })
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
    request: {
      prompt,
      negativePrompt,
      referenceImages: references,
      options: {
        taskRole: "keyframe-image",
        aspectRatio,
        refineMode: "edit-from-keyframe-history",
        refineFromAssetId: plan.baseAssetId,
        refineHistory: plan.history.map((entry) => ({
          assetId: entry.assetId,
          version: entry.version,
          referenceIndex: entry.referenceIndex,
          reasons: entry.reasons,
        })),
        refineReasons: plan.history.flatMap((entry) => entry.reasons),
      },
    },
  });
  if (!created.ok) return { ok: false, status: 409, error: created.error };
  return {
    ok: true,
    job: created.job,
    plan,
    referenceCount: references.length,
    referencePacking: created.referencePacking,
  };
}
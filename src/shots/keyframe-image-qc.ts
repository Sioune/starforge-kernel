import { createHash } from "node:crypto";
import { holdAutomaticShot } from "../pipeline/manual-shot-hold.ts";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ASSET_DIR, all, db, fromJson, get, newId, nowIso, run, toJson, requestMemo } from "../db.ts";
import { getAsset, getDrama, getEpisode, getShot, selectAsset, type Asset, type Shot } from "../domain.ts";
import { getAssetItem, listAssetItems, listRejections } from "../assets/asset-items.ts";
import { listShotAssetRefs } from "../assets/shot-refs.ts";
import { assetContinuityLines } from "../assets/continuity-contract.ts";
import { propAppearanceFormOnlyAcrossScenes, propAppearanceReviewLines, propAppearanceDependencies } from "../assets/prop-appearance.ts";
import { invokeText } from "../engine/invoke.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";
import { carriesAdjacentState } from "./scene-continuity.ts";
import { sceneBackgroundPrompt, SCENE_BACKGROUND_REVIEW, SCENE_BACKGROUND_VERSION } from "./scene-background.ts";
import { videoStory, videoStoryContext } from "./video-prompt-contract.ts";
import { safetyPresentationGuard } from "./image-safety-adaptation.ts";
import { firstFramePlan, validateFirstFrameSnapshot, type FirstFrameSnapshot } from "./keyframe-first-frame.ts";
import { getProfile } from "../providers/registry.ts";
import { isProviderOwnerAlive, providerProcessToken } from "../engine/provider-account-lease.ts";
import { confirmedPropObservations, PROP_PANELS, PROP_STATES, type PropVisualEvidence } from "./prop-state-evidence.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { withMediaWork } from "../runtime/media-work.ts";
import { technicalRecoveryDelayMs } from "../pipeline/recovery-policy.ts";
import { REVIEW_CONTRACT_VERSION, reviewFindingsSchema, reviewOutputCorrectionContext, parseReviewFindings, reviewFindingSummary,
  assertEvidenceResolved, ReviewEvidenceRequired, needsEvidenceReview, evidenceReviewContext, REVIEW_EVIDENCE_REQUIRED,
  structuredReviewInstructions, type ReviewFinding } from "../workflow/review-rules.ts";

export type KeyframeImageQcReport = {
  version: "keyframe-image-qc-v2" | "keyframe-image-qc-v3";
  overall: "pass" | "warning" | "fail";
  score: number;
  summary: string;
  hardIssues: string[];
  warnings: string[];
  feedback: string;
  checkedAt: string;
  referenceManifest: string;
  continuitySignature?: string;
  previousShot?: string | null;
  propVisualEvidence?: PropVisualEvidence;
  reviewContractVersion?: string;
  sceneBackgroundVersion?: string;
  findings?: ReviewFinding[];
};

export type KeyframeImageQc = {
  assetId: string;
  shotId: string;
  status: "pending" | "running" | "passed" | "warning" | "failed" | "error" | "stale";
  report: KeyframeImageQcReport | null;
  error: { code: string; message: string; retryable?: boolean; findings?: ReviewFinding[]; inputSignature?: string; outputCorrection?: string;
    manualAutoQc?: { jobId: string; attempts: number; nextCheckAt?: string } } | null;
  references: Array<{ index: number; title: string; role: string; path: string }>;
  profileId: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  reviewSignature: string;
  manualReview: KeyframeManualReview | null;
};

export type KeyframeManualReview = {
  id: string; assetId: string; shotId: string;
  decision: "approve" | "revoke"; reason: string; actor: string; createdAt: string;
  signature: string; valid: boolean;
  reviewedQc: { status: KeyframeImageQc["status"]; report: KeyframeImageQcReport | null; error: KeyframeImageQc["error"] };
};

type ManualReviewRow = {
  id: string; asset_id: string; shot_id: string; decision: "approve" | "revoke";
  reason: string; actor: string; created_at: string; continuity_signature: string; qc_snapshot_json: string;
};

export function listKeyframeManualReviews(assetId: string): KeyframeManualReview[] {
  const asset = getAsset(assetId);
  const shot = asset?.shotId ? getShot(asset.shotId) : undefined;
  const signature = asset && shot ? continuityContext(shot, asset).signature : "";
  return manualReviewsWithSignature(assetId, asset, shot, signature);
}

function manualReviewsWithSignature(assetId: string, asset: Asset | undefined, shot: Shot | undefined, signature: string): KeyframeManualReview[] {
  const rejected = shot && listRejections("shot", shot.id).some((r) => !r.resolved && r.assetId === assetId);
  return all<ManualReviewRow>("SELECT * FROM keyframe_manual_reviews WHERE asset_id=? ORDER BY created_at DESC,rowid DESC", assetId)
    .map((row, index) => ({
      id: row.id, assetId: row.asset_id, shotId: row.shot_id, decision: row.decision,
      reason: row.reason, actor: row.actor, createdAt: row.created_at, signature: row.continuity_signature,
      valid: index === 0 && row.decision === "approve" && row.continuity_signature === signature
        && Boolean(asset?.path && existsSync(asset.path)) && !rejected,
      reviewedQc: fromJson(row.qc_snapshot_json, { status: "error" as const, report: null, error: null }),
    }));
}

/** AI 通过与人工明确采纳是不同来源，但都可供下游使用。 */
export function keyframeQcAccepted(qc: KeyframeImageQc | null): boolean {
  return Boolean(qc && (qc.manualReview?.valid || ["passed", "warning"].includes(qc.status)));
}

export class KeyframeManualReviewError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, message: string, httpStatus = 409) { super(message); this.code = code; this.httpStatus = httpStatus; }
}

export function reviewKeyframeManually(shotId: string, assetId: string, input: {
  decision: "approve" | "revoke"; reason: string; confirmed: boolean; expectedSignature: string;
}): { qc: KeyframeImageQc; pipelinePaused: boolean; shotHeld?: boolean } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const shot = getShot(shotId);
    const asset = getAsset(assetId);
    const dramaId = shot && getEpisode(shot.episodeId)?.dramaId;
    if (!shot || !asset || asset.kind !== "image" || asset.shotId !== shotId || asset.dramaId !== dramaId) {
      throw new KeyframeManualReviewError("KEYFRAME_NOT_FOUND", "找不到本分镜的关键帧候选", 404);
    }
    if (input.confirmed !== true || !input.reason?.trim() || input.reason.length > 2000) {
      throw new KeyframeManualReviewError("MANUAL_REVIEW_CONFIRMATION_REQUIRED", "请填写不超过 2000 字的复核理由，并明确确认人工决定", 400);
    }
    if (!["approve", "revoke"].includes(input.decision)) throw new KeyframeManualReviewError("MANUAL_REVIEW_INVALID", "无效的人工复核决定", 400);
    const qc = getKeyframeImageQc(assetId);
    if (!qc) throw new KeyframeManualReviewError("KEYFRAME_QC_REQUIRED", "本候选没有自动质检记录，可直接人工优选，无需覆盖自动结论");
    if (!input.expectedSignature || input.expectedSignature !== qc.reviewSignature) {
      throw new KeyframeManualReviewError("MANUAL_REVIEW_CONTEXT_CHANGED", "图片、剧情或参考关系已变化，请刷新并重新核对后确认");
    }
    if (input.decision === "approve") {
      if (!existsSync(asset.path)) throw new KeyframeManualReviewError("KEYFRAME_FILE_MISSING", "图片文件缺失，不能人工优选");
      if (listRejections("shot", shotId).some((r) => !r.resolved && r.assetId === assetId)) {
        throw new KeyframeManualReviewError("ASSET_REJECTED", "此图还有人工驳回记录，请先明确取消驳回，再人工复核");
      }
    } else if (!qc.manualReview) {
      throw new KeyframeManualReviewError("MANUAL_REVIEW_NOT_APPROVED", "当前没有可撤销的人工采纳记录");
    }
    const reason = input.reason.trim();
    // 双击/网络重试不重复写审计；撤销后再采纳仍产生新记录。
    if (qc.manualReview?.decision !== input.decision || qc.manualReview.signature !== qc.reviewSignature || qc.manualReview.reason !== reason) {
      run(`INSERT INTO keyframe_manual_reviews
        (id,asset_id,shot_id,decision,reason,actor,continuity_signature,qc_snapshot_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        newId("kmr"), assetId, shotId, input.decision, reason, "local-user", qc.reviewSignature,
        toJson({ status: qc.status, report: qc.report, error: qc.error }), nowIso());
    }
    if (input.decision === "approve") selectAsset(shotId, assetId);
    else run("UPDATE assets SET selected=0 WHERE id=? AND shot_id=?", assetId, shotId);
    const shotHeld = input.decision === "revoke" && asset.selected && holdAutomaticShot(shot.episodeId, shotId,
      { kind: "image", assetId, reason: `${shot.code} 人工采纳已撤销` });
    const paused = input.decision === "revoke" && asset.selected && !shotHeld
      ? run(`UPDATE episode_pipelines SET status='paused',message=?,updated_at=? WHERE episode_id=? AND status='running'`,
        `${shot.code} 人工采纳已撤销；请重新优选后从检查点继续，未自动补图`, nowIso(), shot.episodeId) : undefined;
    const result = { qc: getKeyframeImageQc(assetId)!, pipelinePaused: Boolean(paused && Number(paused.changes)), shotHeld };
    db.exec("COMMIT");
    return result;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

type QcRow = {
  asset_id: string; shot_id: string; status: KeyframeImageQc["status"];
  report_json: string; error_json: string | null; references_json: string; profile_id: string;
  created_at: string; updated_at: string; finished_at: string | null;
};

type JobRow = { input_json: string };

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["overall", "score", "summary", "hardIssues", "warnings", "feedback", "propStates", "findings"],
  properties: {
    overall: { type: "string", enum: ["pass", "warning", "fail"] },
    // 数值范围在落库前由代码收敛；schema 保持为 Codex 结构化输出支持最稳定的子集。
    score: { type: "number" },
    summary: { type: "string" },
    hardIssues: { type: "array", items: { type: "string" } },
    warnings: { type: "array", items: { type: "string" } },
    feedback: { type: "string" },
    findings: reviewFindingsSchema("keyframe-image"),
    propStates: {
      type: "array", items: {
        type: "object", additionalProperties: false,
        required: ["propName", "state", "holder", "panel", "note", "confidence"],
        properties: {
          propName: { type: "string" }, state: { type: "string", enum: PROP_STATES },
          holder: { type: "string" }, panel: { type: "string", enum: PROP_PANELS },
          note: { type: "string" }, confidence: { type: "string", enum: ["clear", "uncertain"] },
        },
      },
    },
  },
} as const;

function previousShotContext(shot: Shot) {
  return requestMemo(`previousShotContext:${shot.id}`, () => {
  const episode = getEpisode(shot.episodeId);
  const dependencies = [`shot:${shot.id}`, `row:episodes:${shot.episodeId}`];
  dependencies.push(...propAppearanceDependencies(shot.id));
  if (episode) dependencies.push(`shot-order:${episode.dramaId}`);
  const adjacentShot = episode ? get<{ id: string }>(
    `SELECT s.id,s.code,e.code AS episode_code,s.title,s.prompt,s.keyframe_prompt FROM shots s JOIN episodes e ON e.id=s.episode_id
     WHERE e.drama_id=? AND (e.ord < ? OR (e.ord=? AND s.ord < ?))
     ORDER BY e.ord DESC,s.ord DESC LIMIT 1`,
    episode.dramaId, episode.ord, episode.ord, shot.ord,
  ) : undefined;
  const adjacentFull = adjacentShot ? getShot(adjacentShot.id) : undefined;
  if (adjacentFull) dependencies.push(`row:shots:${adjacentFull.id}`, `row:episodes:${adjacentFull.episodeId}`);
  const sceneOverride = fromJson<{ sceneContinuity?: { mode?: string; previousShotId?: string } }>(shot.specJson, {}).sceneContinuity;
  const adjacentComparable = Boolean(adjacentFull && (sceneOverride?.previousShotId === adjacentFull.id
    ? sceneOverride.mode === "continuous" || (sceneOverride.mode === "same-location" && carriesAdjacentState(adjacentFull, shot))
    : carriesAdjacentState(adjacentFull, shot)));
  type PriorRow = {
    id: string; code: string; episode_code: string; title: string; prompt: string; keyframe_prompt: string;
    asset_id: string; asset_path: string; asset_sha256: string; episode_ord: number; shot_ord: number;
  };
  const currentEntities = [...new Map(listShotAssetRefs(shot.id).filter((ref) => ref.item)
    .map((ref) => [`${ref.item!.kind}:${ref.item!.entityName}`, { ...ref.item!, itemId: ref.itemId }] as const)).values()];
  const byAsset = new Map<string, { row: PriorRow; entities: string[] }>();
  for (const item of currentEntities) {
    if (!episode) break;
    dependencies.push(`entity-anchor:${episode.dramaId}:${item.kind}:${item.entityName}`);
    const row = get<PriorRow>(
    `SELECT s.id,s.code,e.code AS episode_code,s.title,s.prompt,s.keyframe_prompt,
       a.id AS asset_id,a.path AS asset_path,a.sha256 AS asset_sha256,e.ord AS episode_ord,s.ord AS shot_ord
     FROM shots s JOIN episodes e ON e.id=s.episode_id
     JOIN assets a ON a.shot_id=s.id AND a.kind='image' AND a.selected=1
     WHERE e.drama_id=? AND (e.ord < ? OR (e.ord=? AND s.ord < ?))
       AND EXISTS (
         SELECT 1 FROM shot_asset_refs earlier JOIN asset_items earlier_item ON earlier_item.id=earlier.item_id
         WHERE earlier.shot_id=s.id AND earlier_item.kind=? AND earlier_item.entity_name=?
       )
     ORDER BY e.ord DESC,s.ord DESC LIMIT 1`,
      episode.dramaId, episode.ord, episode.ord, shot.ord, item.kind, item.entityName,
    );
    // Subscribe before the file check: a missing anchor may be restored in-place.
    if (row) dependencies.push(`row:shots:${row.id}`, `row:assets:${row.asset_id}`);
    if (row && item.kind === "prop" && !(adjacentComparable && row.id === adjacentShot?.id)
      && propAppearanceFormOnlyAcrossScenes(shot.id, row.id, item.itemId)) continue;
    if (!row?.asset_path || !existsSync(row.asset_path)) continue;
    const existing = byAsset.get(row.asset_id);
    if (existing) existing.entities.push(item.entityName);
    else byAsset.set(row.asset_id, { row, entities: [item.entityName] });
  }
  const anchors = [...byAsset.values()]
    .sort((a, b) => b.row.episode_ord - a.row.episode_ord || b.row.shot_ord - a.row.shot_ord)
    .map(({ row, entities }) => ({
      shot: row, asset: { id: row.asset_id, path: row.asset_path, sha256: row.asset_sha256 },
      entities, adjacent: adjacentComparable && row.id === adjacentShot?.id,
    }));
  const primary = anchors[0];
  return { previous: primary?.shot, prior: primary?.asset, shared: primary?.entities ?? [], adjacent: primary?.adjacent ?? false, anchors, dependencies };
  });
}

/** Scheduling uses the very same anchor search as QC. Keeping subscriptions alongside
 * that search prevents a second, subtly different definition of cross-shot evidence. */
export function keyframeQcEvidenceDependencies(shotId: string): string[] {
  const shot = getShot(shotId);
  return shot ? previousShotContext(shot).dependencies : [`shot:${shotId}`];
}

export function keyframeContinuityPreview(shotId: string) {
  const shot = getShot(shotId);
  if (!shot) return null;
  const context = previousShotContext(shot);
  const items = listShotAssetRefs(shot.id).map((ref) => getAssetItem(ref.itemId))
    .filter((item): item is NonNullable<ReturnType<typeof getAssetItem>> => Boolean(item));
  const locks = assetContinuityLines(items);
  return {
    previousShot: context.previous && context.shared.length > 0
      ? `${context.previous.episode_code} ${context.previous.code}《${context.previous.title}》` : null,
    previousAssetId: context.prior?.id ?? null,
    adjacent: context.adjacent,
    sharedEntities: context.shared,
    comparisons: context.anchors.map((anchor) => ({
      shot: `${anchor.shot.episode_code} ${anchor.shot.code}《${anchor.shot.title}》`,
      assetId: anchor.asset.id, entities: anchor.entities, adjacent: anchor.adjacent,
    })),
    locks,
  };
}

function continuityContext(shot: Shot, asset: Asset, includeBackgroundStory = false) {
  return requestMemo(`continuityContext:${shot.id}:${asset.id}:${includeBackgroundStory}`, () => {
  const { previous, prior, shared, adjacent, anchors } = previousShotContext(shot);
  const items = listShotAssetRefs(shot.id).map((ref) => getAssetItem(ref.itemId))
    .filter((item): item is NonNullable<ReturnType<typeof getAssetItem>> => Boolean(item));
  const locks = assetContinuityLines(items);
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  // Grandfather untouched historical reports; new audits bind the full confirmed scene/camera
  // context they read, so editing only structured story fields also makes those reports stale.
  const backgroundAware = includeBackgroundStory || get<{ version: string | null }>(
    `SELECT CASE WHEN json_valid(report_json) THEN json_extract(report_json,'$.sceneBackgroundVersion') END AS version
     FROM keyframe_image_qc WHERE asset_id=?`, asset.id
  )?.version === SCENE_BACKGROUND_VERSION;
  const origin = asset.jobId ? get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", asset.jobId) : null;
  const handoff = fromJson<WorkerRequest>(origin?.input_json ?? "{}", { prompt: "" }).options?.keyframeFirstFrameReuse as
    { sourceShotId?: string; sourceAssetId?: string; sourceFileSha256?: string } | undefined;
  const currentSource = handoff?.sourceShotId ? get<{ id: string; sha256: string }>(
    "SELECT id,sha256 FROM assets WHERE shot_id=? AND kind='image' AND selected=1", handoff.sourceShotId) : undefined;
  const liveHandoff = handoff ? firstFramePlan(shot.id) : null;
  const signature = createHash("sha256").update(JSON.stringify({
    version: 3, asset: [asset.id, asset.sha256], previous: anchors.map((anchor) => [
      anchor.asset.id, anchor.asset.sha256, anchor.shot.id, anchor.shot.prompt,
      anchor.shot.keyframe_prompt, anchor.entities, anchor.adjacent,
    ]),
    shotContract: [shot.prompt, shot.keyframePrompt, shot.keyframePanels],
    ...(backgroundAware ? { sceneBackgroundVersion: SCENE_BACKGROUND_VERSION, sceneBackgroundStory: videoStory(shot) } : {}),
    sceneContinuity: spec.sceneContinuity,
    // Omit new fields for legacy candidates, so installing the feature does not invalidate existing QC.
    ...(spec.keyframeFirstFrame ? { firstFrameMode: spec.keyframeFirstFrame } : {}),
    ...(handoff ? { copiedFirstFrame: [handoff.sourceShotId, handoff.sourceAssetId, handoff.sourceFileSha256,
      currentSource?.id, currentSource?.sha256, liveHandoff?.signature, liveHandoff?.action] } : {}),
    previousShot: previous && shared.length > 0 ? [previous.id, previous.prompt, previous.keyframe_prompt] : null,
    shared, locks, adjacent,
    ...(spec.propAppearance ? { propAppearance: propAppearanceReviewLines(shot.id) } : {}),
    references: listShotAssetRefs(shot.id).map((ref) => [ref.itemId, ref.resolvedAssetId]),
  })).digest("hex");
  return { previous, prior, shared, adjacent, anchors, locks, signature };
  });
}

function publicQc(row: QcRow): KeyframeImageQc {
  const parsedReport = fromJson<KeyframeImageQcReport & { _execution?: unknown } | null>(row.report_json, null);
  const report = parsedReport?._execution ? null : parsedReport;
  const shot = getShot(row.shot_id);
  const asset = getAsset(row.asset_id);
  // A copied boundary may depend on a chain of prior shots. Evaluate each node once,
  // instead of recursively computing the same context for stale/signature/manual fields.
  const signature = shot && asset ? continuityContext(shot, asset).signature : "";
  const stale = report?.version === "keyframe-image-qc-v3" && shot && asset && ["passed", "warning", "failed"].includes(row.status)
    && report.continuitySignature !== signature;
  const evidencePending = !stale && needsEvidenceReview(report?.findings);
  return {
    assetId: row.asset_id,
    shotId: row.shot_id,
    status: stale ? "stale" : evidencePending ? "error" : row.status,
    report,
    error: stale ? { code: "KEYFRAME_QC_STALE", message: "同实体前序镜头或固定属性已变化，请重新质检跨镜连续性。" }
      : evidencePending ? { code: REVIEW_EVIDENCE_REQUIRED, message: evidenceReviewContext(report?.findings), retryable: true,
        findings: report?.findings, inputSignature: report?.continuitySignature }
      : fromJson<KeyframeImageQc["error"]>(row.error_json, null),
    references: fromJson<KeyframeImageQc["references"]>(row.references_json, []),
    profileId: row.profile_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    reviewSignature: signature,
    manualReview: manualReviewsWithSignature(row.asset_id, asset, shot, signature)[0] ?? null,
  };
}

export function getKeyframeImageQc(assetId: string): KeyframeImageQc | null {
  const row = get<QcRow>("SELECT * FROM keyframe_image_qc WHERE asset_id=?", assetId);
  return row ? publicQc(row) : null;
}

/** 当前优选是下游依据；没有可用优选时才取最近候选，失效报告不用于返工。 */
export function latestKeyframeImageQcForPrompt(shotId: string): KeyframeImageQc | null {
  const preferred = get<{ id: string }>("SELECT id FROM assets WHERE shot_id=? AND kind='image' AND selected=1", shotId);
  const preferredQc = preferred ? getKeyframeImageQc(preferred.id) : null;
  // 有效优选图就是当前依据，晚到的其他候选失败报告不能推翻它。
  if (keyframeQcAccepted(preferredQc)) return preferredQc;
  const row = get<QcRow>(
    `SELECT q.* FROM keyframe_image_qc q
     JOIN assets a ON a.id=q.asset_id AND a.shot_id=q.shot_id AND a.kind='image'
     WHERE q.shot_id=? AND q.status IN ('passed','warning','failed') AND q.finished_at IS NOT NULL
     ORDER BY q.finished_at DESC, q.updated_at DESC, q.asset_id DESC LIMIT 1`,
    shotId,
  );
  return row ? publicQc(row) : null;
}

/** Read only: an already reviewed replacement for a failed selected frame.
 * Current image/plot/reference signatures, original successful receipt and human
 * rejection decisions must all agree. This does not approve or generate media. */
export function passedKeyframeReplacement(shotId: string): Asset | undefined {
  const current = get<{ id: string; created_at: string }>(
    "SELECT id,created_at FROM assets WHERE shot_id=? AND kind='image' AND selected=1", shotId);
  if (!current) return;
  const currentQc = getKeyframeImageQc(current.id);
  if (!currentQc || keyframeQcAccepted(currentQc) || !["failed", "error"].includes(currentQc.status)
    || currentQc.manualReview?.signature === currentQc.reviewSignature
    || listRejections("shot", shotId).some(rejection => !rejection.resolved)
    || listShotAssetRefs(shotId).some(ref => !ref.ready)) return;
  for (const row of all<{ id: string }>(`SELECT a.id FROM assets a JOIN jobs j ON j.id=a.job_id
    WHERE a.shot_id=? AND a.kind='image' AND a.selected=0 AND a.created_at>? AND j.status='succeeded'
      AND j.target_type='shot' AND j.target_id=a.shot_id AND j.capability='image'
      AND json_extract(j.output_json,'$.assetId')=a.id
    ORDER BY a.created_at DESC,a.id DESC`, shotId, current.created_at)) {
    const asset = getAsset(row.id), qc = getKeyframeImageQc(row.id);
    if (!asset?.path || !existsSync(asset.path) || !qc || !["passed", "warning"].includes(qc.status)
      || qc.report?.version !== "keyframe-image-qc-v3" || qc.report.reviewContractVersion !== REVIEW_CONTRACT_VERSION
      || qc.report.continuitySignature !== qc.reviewSignature
      || qc.manualReview?.signature === qc.reviewSignature) continue;
    return asset;
  }
}

export function keyframeContinuitySignature(shotId: string, assetId: string): string | null {
  const shot = getShot(shotId);
  const asset = getAsset(assetId);
  return shot && asset?.shotId === shot.id ? continuityContext(shot, asset).signature : null;
}

function extractJson(text: string): Record<string, unknown> {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try { return JSON.parse(cleaned) as Record<string, unknown>; } catch { /* scan below */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("关键帧图片 QC 没有返回 JSON 对象");
  return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
}

async function buildReferenceSheet(paths: string[], output: string): Promise<boolean> {
  if (paths.length === 0) return false;
  const columns = paths.length <= 2 ? paths.length : 3;
  const rows = Math.ceil(paths.length / columns);
  const inputs = paths.flatMap((path) => ["-i", path]);
  const prepared = paths.map((_, index) =>
    `[${index}:v]scale=420:560:force_original_aspect_ratio=decrease,pad=420:560:(ow-iw)/2:(oh-ih)/2:#151515[v${index}]`,
  ).join(";");
  const layout = paths.map((_, index) => `${(index % columns) * 420}_${Math.floor(index / columns) * 560}`).join("|");
  const streams = paths.map((_, index) => `[v${index}]`).join("");
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-hide_banner", "-loglevel", "error", ...inputs,
    "-filter_complex", paths.length === 1 ? `${prepared};[v0]null[out]` : `${prepared};${streams}xstack=inputs=${paths.length}:layout=${layout}:fill=#151515[out]`,
    "-map", "[out]", "-frames:v", "1", "-q:v", "2", "-y", output,
  ], { timeoutMs: 90_000 });
  if (!existsSync(output)) throw new Error("参考图拼板没有输出文件");
  return rows > 0;
}

function generationEvidence(assetId: string): {
  references: KeyframeImageQc["references"];
  manifest: string;
  prompt: string;
} {
  const asset = getAsset(assetId);
  if (!asset?.jobId) return { references: [], manifest: "本候选没有生成任务参考图记录。", prompt: "" };
  const job = get<JobRow>("SELECT input_json FROM jobs WHERE id=?", asset.jobId);
  const request = fromJson<WorkerRequest>(job?.input_json ?? "{}", { prompt: "" });
  const references = (request.referenceImages ?? []).flatMap((ref, index) => {
    const path = ref.path?.trim() ?? "";
    if (!path || !existsSync(path)) return [];
    return [{ index: index + 1, title: ref.title || ref.uid || ref.entityName || `参考图${index + 1}`, role: ref.role, path }];
  });
  const packing = request.options?.referencePacking as { manifest?: unknown } | undefined;
  const manifest = typeof packing?.manifest === "string" && packing.manifest.trim()
    ? packing.manifest.trim()
    : references.length
      ? references.map((ref) => `参考图${ref.index}=${ref.title}（${ref.role}）`).join("；")
      : "本次生成任务没有可读取的本机参考图。";
  return { references, manifest, prompt: request.prompt || "" };
}

type ManualAutoQc = { jobId: string; attempts: number };
type QcOptions = { profileId?: string; force?: boolean; timeoutMs?: number;
  /** Server-only dispatcher accounting; never accepted from an HTTP body. */
  manualAutoQc?: ManualAutoQc };
type QcExecution = { owner: string; inputSignature: string; expiresAt: string; processId?: number; processToken?: string;
  evidenceFollowup?: ReviewFinding[]; outputCorrection?: string; manualAutoQc?: ManualAutoQc };
const qcInFlight = new Map<string, Promise<KeyframeImageQc>>();

function validManualAutoQc(value: ManualAutoQc | undefined, jobId: string | null | undefined): ManualAutoQc | undefined {
  return value && value.jobId === jobId && typeof jobId === "string" && Number.isSafeInteger(value.attempts) && value.attempts > 0
    ? { jobId, attempts: value.attempts } : undefined;
}

function manualAutoQcError(value: ManualAutoQc | undefined) {
  return value ? { manualAutoQc: { ...value, ...(value.attempts < 3
    ? { nextCheckAt: new Date(Date.now() + technicalRecoveryDelayMs(value.attempts)).toISOString() } : {}) } } : {};
}

function hasLiveForeignOwner(execution: QcExecution | undefined): boolean {
  if (!execution || execution.processId === process.pid) return false; // Live local work is joined via qcInFlight.
  if (!execution.processId) return Date.parse(execution.expiresAt) > Date.now();
  // Legacy PID-only rows get a bounded lease: PID reuse must not strand an audit indefinitely.
  if (!execution.processToken && Date.parse(execution.expiresAt) <= Date.now()) return false;
  return isProviderOwnerAlive(execution.processId, execution.processToken);
}

/** Startup recovery changes only interrupted audits. Generated images and user choices are retained. */
export function recoverInterruptedKeyframeImageQcs(): number {
  let count = 0;
  for (const row of all<QcRow>("SELECT * FROM keyframe_image_qc WHERE status='running'")) {
    if (qcInFlight.has(row.asset_id)) continue;
    const execution = fromJson<{ _execution?: QcExecution }>(row.report_json, {})._execution;
    // Do not recover a different, still-live server process using this same database.
    if (hasLiveForeignOwner(execution)) continue;
    const at = nowIso();
    const result = run(`UPDATE keyframe_image_qc SET status='error',error_json=?,updated_at=?,finished_at=?
      WHERE asset_id=? AND status='running' AND report_json=?`,
    toJson({ code: "KEYFRAME_IMAGE_QC_INTERRUPTED", message: "图片审核被服务中断；原候选已保留，继续时只重审原图。",
      ...(execution?.manualAutoQc ? { retryable: true, ...manualAutoQcError(validManualAutoQc(execution.manualAutoQc, getAsset(row.asset_id)?.jobId)) } : {}) }),
    at, at, row.asset_id, row.report_json);
    count += Number(result.changes);
  }
  return count;
}

/** Every caller, including force/review and background callers, joins the same candidate audit. */
export function runKeyframeImageQc(
  shotId: string, assetId: string, options: QcOptions = {},
): Promise<KeyframeImageQc> {
  const asset = getAsset(assetId);
  if (!getShot(shotId) || !asset || asset.shotId !== shotId || asset.kind !== "image") {
    return Promise.reject(new Error("关键帧 QC 的图片或分镜不存在"));
  }
  const pending = qcInFlight.get(assetId);
  if (pending) {
    return pending;
  }
  const owner = newId("kqo");
  const promise = Promise.resolve().then(() => executeKeyframeImageQc(shotId, assetId, options, owner))
    .catch((error) => {
      const at = nowIso();
      const execution = fromJson<{ _execution?: QcExecution }>(get<{ report_json: string }>(
        "SELECT report_json FROM keyframe_image_qc WHERE asset_id=?", assetId)?.report_json, {})._execution;
      run(`UPDATE keyframe_image_qc SET status='error',error_json=?,updated_at=?,finished_at=?
        WHERE asset_id=? AND status='running' AND json_extract(report_json,'$._execution.owner')=?`,
      toJson({ code: "KEYFRAME_IMAGE_QC_ERROR", message: error instanceof Error ? error.message : String(error),
        ...manualAutoQcError(validManualAutoQc(execution?.manualAutoQc, asset.jobId)) }), at, at, assetId, owner);
      const result = getKeyframeImageQc(assetId);
      if (result) return result;
      throw error;
    }).finally(() => { if (qcInFlight.get(assetId) === promise) qcInFlight.delete(assetId); });
  qcInFlight.set(assetId, promise);
  return promise;
}

async function executeKeyframeImageQc(
  shotId: string,
  assetId: string,
  options: QcOptions,
  owner: string,
): Promise<KeyframeImageQc> {
  const shot = getShot(shotId);
  const asset = getAsset(assetId);
  if (!shot || !asset || asset.shotId !== shot.id || asset.kind !== "image") throw new Error("关键帧 QC 的图片或分镜不存在");
  const existing = getKeyframeImageQc(assetId);
  if (existing && !options.force && (existing.manualReview?.valid
    || ["passed", "warning", "failed"].includes(existing.status) && !needsEvidenceReview(existing.report?.findings))) return existing;
  const previousRow = get<QcRow>("SELECT * FROM keyframe_image_qc WHERE asset_id=?", assetId);
  const previousState = fromJson<{ _execution?: QcExecution; sceneBackgroundVersion?: string }>(previousRow?.report_json, {});
  const previousExecution = previousState._execution;
  if (existing?.status === "running" && hasLiveForeignOwner(previousExecution)) return existing;
  const profileId = options.profileId ?? "text-codex-local";
  const evidence = generationEvidence(asset.id);
  const previousSignature = continuityContext(shot, asset).signature;
  // Explicit reinspection must not revoke an unchanged legacy human decision by merely
  // changing the hash format. Preserve that decision's original binding until input changes.
  const backgroundVersion = !existing?.manualReview?.valid || previousState.sceneBackgroundVersion === SCENE_BACKGROUND_VERSION
    ? SCENE_BACKGROUND_VERSION : undefined;
  const continuity = continuityContext(shot, asset, Boolean(backgroundVersion));
  const evidenceFollowup = existing?.error?.inputSignature === previousSignature ? existing.error.findings
    : existing?.report?.continuitySignature === previousSignature && needsEvidenceReview(existing.report.findings) ? existing.report.findings
    : previousExecution?.inputSignature === previousSignature ? previousExecution.evidenceFollowup : undefined;
  const sameInput = existing?.error?.inputSignature === previousSignature || previousExecution?.inputSignature === previousSignature;
  const outputCorrection = sameInput ? existing?.error?.code === "KEYFRAME_IMAGE_QC_INVALID" ? existing.error.message
    : existing?.error?.outputCorrection ?? previousExecution?.outputCorrection : undefined;
  const startedAt = nowIso();
  const timeoutMs = options.timeoutMs ?? (Number(getProfile(profileId)?.config.timeoutMs) || 20 * 60_000);
  const previousManualAutoQc = [validManualAutoQc(previousExecution?.manualAutoQc, asset.jobId),
    validManualAutoQc(fromJson<{ manualAutoQc?: ManualAutoQc }>(previousRow?.error_json, {}).manualAutoQc, asset.jobId)]
    .filter((value): value is ManualAutoQc => Boolean(value)).sort((a, b) => b.attempts - a.attempts)[0];
  const requestedManualAutoQc = validManualAutoQc(options.manualAutoQc, asset.jobId);
  // Explicit user rechecks remain allowed, but cannot erase the durable count
  // of earlier automatic attempts when they replace the running/error row.
  const manualAutoQc = requestedManualAutoQc && (!previousManualAutoQc || requestedManualAutoQc.attempts >= previousManualAutoQc.attempts)
    ? requestedManualAutoQc : previousManualAutoQc;
  const execution: QcExecution = { owner, inputSignature: continuity.signature, processId: process.pid, processToken: providerProcessToken(),
    evidenceFollowup, outputCorrection, ...(manualAutoQc ? { manualAutoQc } : {}),
    expiresAt: new Date(Date.now() + timeoutMs + 60_000).toISOString() };
  const claim = run(
    `INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,error_json,references_json,profile_id,created_at,updated_at,finished_at)
     VALUES (?,?,'running',?,NULL,?,?,?, ?,NULL)
     ON CONFLICT(asset_id) DO UPDATE SET status='running', report_json=excluded.report_json, error_json=NULL, references_json=excluded.references_json,
       profile_id=excluded.profile_id, updated_at=excluded.updated_at, finished_at=NULL
       WHERE keyframe_image_qc.status<>'running' OR keyframe_image_qc.report_json=?`,
    asset.id, shot.id, toJson({ _execution: execution, sceneBackgroundVersion: backgroundVersion }), toJson(evidence.references), profileId, startedAt, startedAt,
    previousRow?.status === "running" ? previousRow.report_json : "",
  );
  if (!Number(claim.changes)) return getKeyframeImageQc(assetId)!;
  const fail = (code: string, message: string, retryable?: boolean, findings = evidenceFollowup) => {
    const at = nowIso();
    run(`UPDATE keyframe_image_qc SET status='error', error_json=?, updated_at=?, finished_at=?
      WHERE asset_id=? AND status='running' AND json_extract(report_json,'$._execution.owner')=?`,
    toJson({ code, message, retryable, inputSignature: continuity.signature, ...(findings ? { findings } : {}),
      ...manualAutoQcError(execution.manualAutoQc),
      ...(code === "KEYFRAME_IMAGE_QC_INVALID" || outputCorrection
        ? { outputCorrection: (code === "KEYFRAME_IMAGE_QC_INVALID" ? message : outputCorrection)!.slice(0, 2000) } : {}) }), at, at, asset.id, owner);
    return getKeyframeImageQc(asset.id)!;
  };
  if (!existsSync(asset.path)) return fail("KEYFRAME_FILE_MISSING", "关键帧图片文件不存在，无法执行 QC");
  const origin = asset.jobId ? get<{ output_json: string; input_json: string }>("SELECT output_json,input_json FROM jobs WHERE id=?", asset.jobId) : null;
  const handoffError = fromJson<{ raw?: { firstFrameReuseError?: string } }>(origin?.output_json ?? "{}", {}).raw?.firstFrameReuseError;
  if (handoffError) return fail("KEYFRAME_FIRST_FRAME_COMPOSE_FAILED", `本地首格承接未完成，请修复现有候选再核验：${handoffError}`);
  const snapshot = fromJson<WorkerRequest>(origin?.input_json ?? "{}", { prompt: "" }).options?.keyframeFirstFrameReuse as FirstFrameSnapshot | undefined;
  if (snapshot) {
    const invalid = validateFirstFrameSnapshot(shotId, snapshot);
    if (invalid) return fail("KEYFRAME_FIRST_FRAME_STALE", `请先免费替换首格生成新候选，再核验；不需要重新付费生图：${invalid}`);
  }

  const directory = join(ASSET_DIR, "keyframe-image-qc", asset.id, owner);
  await mkdir(directory, { recursive: true });
  const referenceSheet = join(directory, "generation-references.jpg");
  let hasSheet: boolean;
  try {
    hasSheet = await withMediaWork("keyframe-qc-references", asset.id, owner, async (progress) => {
      progress("合成关键帧审核参考联系表");
      return buildReferenceSheet(evidence.references.map((ref) => ref.path), referenceSheet);
    });
  } catch (error) { return fail("KEYFRAME_QC_REFERENCE_PREPARATION_FAILED", error instanceof Error ? error.message : String(error)); }
  const live = get<QcRow>("SELECT * FROM keyframe_image_qc WHERE asset_id=?", assetId);
  if (live?.status !== "running" || fromJson<{ _execution?: QcExecution }>(live.report_json, {})._execution?.owner !== owner) {
    if (live) return publicQc(live);
    throw new Error("审核候选已经移除，不继续提交审核");
  }
  if (keyframeContinuitySignature(shotId, assetId) !== continuity.signature)
    return fail("KEYFRAME_IMAGE_QC_INPUT_CHANGED", "参考拼图期间图片、分镜或参考来源已变化；保留候选，只重审当前输入");
  const images = [asset.path, ...(hasSheet ? [referenceSheet] : []), ...continuity.anchors.map((anchor) => anchor.asset.path)];
  const firstAnchorImageNumber = hasSheet ? 3 : 2;
  const declaredText = [shot.prompt, shot.keyframePrompt, ...shot.keyframePanels.map((panel) => panel.description)].join("\n");
  const mountedNames = new Set(listShotAssetRefs(shot.id).filter((ref) => ref.item?.kind === "prop").map((ref) => ref.item!.entityName));
  const propNames = [...new Set(listAssetItems({ dramaId: getEpisode(shot.episodeId)?.dramaId, kind: "prop" })
    .filter((item) => item.status !== "archived" && (mountedNames.has(item.entityName) || declaredText.includes(item.entityName)))
    .map((item) => item.entityName.trim()).filter(Boolean))];
  const prompt = [
    `审核分镜 ${shot.code}《${shot.title}》的关键帧总图。图1是候选图；${hasSheet ? "图2是本次生成实际传入的全部物理参考图联系表。" : "本次没有可读取的参考图联系表。"}`,
    structuredReviewInstructions("keyframe-image", images.length, "hardIssues"),
    sceneBackgroundPrompt("keyframe"), SCENE_BACKGROUND_REVIEW,
    videoStoryContext(shot, getDrama(getEpisode(shot.episodeId)!.dramaId)?.aspectRatio ?? "3:4"),
    evidenceReviewContext(evidenceFollowup),
    reviewOutputCorrectionContext(outputCorrection),
    "每项硬错误必须包含 image:1 的候选图具体格位与实际观察；仅提示词、规则或参考图不能证明候选画面错误。overall 必须与 findings 一致：有 error 才 fail，只有 warning 则 warning，无 error/warning 则 pass。",
    "唯一合法版式：一张完整的 3:4 或项目指定比例画布，内部为固定 2×2 四宫格；左上 First、右上过渡1、左下过渡2、右下 Last。四格之间的细白线或细中性色分隔线是合法结构，不得把它误判为拼贴框或分屏。",
    "硬门禁仅包括：不是单张2×2四宫格；出现剧情无关文字/字幕/面板标签/水印；核心人物数量或身份明显错误、同一人物分身；关键剧情状态明显缺失；与实际参考图中的核心资产发生明确冲突；同一连续场景段内有清晰候选格位证据证明主要建筑、门窗或固定家具空间关系无依据突变；与紧邻上一镜公共实体的服装、配饰、道具尺寸或状态发生清晰且无剧情依据的跳变；与同实体上次出现镜头的稳定身份、道具形制、材质或相对尺寸发生明确冲突。",
    "以下只记 warning，不得判 fail：轻微构图、景别、视线、手势、机位、动作力度或非实体连续性的尾帧衔接仍可优化，但四个剧情状态已经成立。不要凭不可见细节猜测资产不一致。",
    "资产判断必须以附带的本次实际参考图及其清单为准。清单已经声明提供的资产，不得再声称‘未提供参考图’；只有候选画面明确违背参考图时才可判硬失败。",
    "关键帧是状态图，不要求四格形成逐帧动画；要求剧情推进可读、身份及每个连续场景段内空间结构连续，已确认切场不作同背景要求。",
    ...propAppearanceReviewLines(shot.id),
    continuity.anchors.length
      ? continuity.anchors.map((anchor, index) => anchor.adjacent
        ? `图${firstAnchorImageNumber + index}是紧邻上一镜 ${anchor.shot.episode_code} ${anchor.shot.code}《${anchor.shot.title}》的已优选关键帧；与图1对照的公共实体为：${anchor.entities.join("、")}。比较上一镜右下 Last 与本镜左上 First。若服装、配饰、道具尺寸或状态明显跳变，且剧情没有明确换装/变形/时间跳跃，列为 hardIssues；证据不足只列 warning。对照镜头正文：${anchor.shot.prompt}；关键帧提示词：${anchor.shot.keyframe_prompt}`
        : `图${firstAnchorImageNumber + index}是实体上次出现镜头 ${anchor.shot.episode_code} ${anchor.shot.code}《${anchor.shot.title}》的已优选关键帧；公共实体为：${anchor.entities.join("、")}。比较稳定身份特征、道具形制/材质/相对尺寸；明确冲突列 hardIssues。因存在时间间隔，服装或临时剧情状态变化不得仅凭两图差异判为硬错误；证据不足列 warning。对照镜头正文：${anchor.shot.prompt}；关键帧提示词：${anchor.shot.keyframe_prompt}`).join("\n")
      : "没有可比较的同实体前序正式关键帧；不得凭空推断跨镜画面一致性已通过。",
    continuity.locks.length ? `本镜资产不可漂移属性：\n${continuity.locks.map((line) => `- ${line}`).join("\n")}。若图中有可见且明确的违背，列为 hardIssues；不能判断尺寸时列 warning。` : "",
    `分镜正文：${shot.prompt}`,
    safetyPresentationGuard(shot),
    `关键帧提示词：${shot.keyframePrompt}`,
    `四格规划：${JSON.stringify(shot.keyframePanels)}`,
    `本次实际参考图清单：\n${evidence.manifest}`,
    `另输出图1中以下已知道具的逐格可见状态 propStates：${propNames.length ? propNames.join("、") : "无，返回空数组"}。只依据候选图1，不得用提示词、参考图或前镜推断当前实际状态。`,
    "每条记录 propName、panel(first/transition-1/transition-2/last)、state、holder、note、confidence(clear/uncertain)。state：worn佩戴、held持有、in-container在容器内、released已释放、airborne在空中飞散、falling正在下落、on-ground已在地上、visible仅可见无法判定归属、absent明确未出现。记录容器时 note 写清容器和位置；佩戴/持有必须指明 holder。模糊或看不清标 uncertain，不得凭预期补齐。仅记录真实可辨状态，空中到落地是合法状态变化，不要求前后格状态相同。",
    "输出 JSON 对象必须包含所有这些顶层字段，不得省略：overall（pass|warning|fail）、score（0-100 的数字）、summary（一句话结论）、hardIssues、warnings、feedback、findings、propStates。hardIssues 只能填写上述硬门禁；它与 findings 中 severity=error 的 message 逐字一致，warnings 与 severity=warning 的 message 逐字一致，feedback 仅汇总 error 的 repair.instruction。",
    "只输出符合 schema 的 JSON，不要 Markdown 代码围栏或 JSON 之外的说明。hardIssues 只能填写上述硬门禁；其余问题全部放入 warnings。",
  ].join("\n");
  const invoked = await invokeText({
    prompt,
    profileId,
    localImagePaths: images,
    systemPromptOverride: "你是漫剧关键帧的生产门禁审核员。严格区分阻断性硬错误与可优化提醒，不把主观摄影偏好当作生成失败。",
    requestOptions: { codexOutputSchema: OUTPUT_SCHEMA, taskRole: "keyframe-image-qc", reviewContractVersion: REVIEW_CONTRACT_VERSION },
    scope: { dramaId: getEpisode(shot.episodeId)?.dramaId, targetType: "shot", targetId: shot.id, taskRole: "keyframe-image-qc" },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (!invoked.ok) return fail(invoked.error.code, invoked.error.message, invoked.error.retryable);
  const current = get<QcRow>("SELECT * FROM keyframe_image_qc WHERE asset_id=?", assetId);
  if (current?.status !== "running" || fromJson<{ _execution?: QcExecution }>(current?.report_json, {})._execution?.owner !== owner) {
    if (current) return publicQc(current);
    throw new Error("审核候选已经移除，晚到结果不再写入");
  }
  if (keyframeContinuitySignature(shotId, assetId) !== continuity.signature) {
    return fail("KEYFRAME_IMAGE_QC_INPUT_CHANGED", "审核期间图片、分镜或参考来源已变化；旧结论已丢弃，请只重审当前候选。不得据此重新生图。");
  }
  try {
    const parsed = extractJson(invoked.text) as unknown as Omit<KeyframeImageQcReport, "version" | "checkedAt" | "referenceManifest"> & { propStates?: unknown };
    if (!["pass", "warning", "fail"].includes(parsed.overall) || !Array.isArray(parsed.hardIssues) || !Array.isArray(parsed.warnings)
      || !parsed.hardIssues.every(issue => typeof issue === "string") || !parsed.warnings.every(warning => typeof warning === "string")
      || typeof parsed.score !== "number" || !Number.isFinite(parsed.score) || typeof parsed.summary !== "string"
      || typeof parsed.feedback !== "string") {
      throw new Error("关键帧图片 QC 结构不完整");
    }
    if (propNames.length && !Array.isArray(parsed.propStates)) {
      throw new Error("关键帧图片 QC 缺少道具视觉状态数组；保留原图，只重审补齐结构化观察");
    }
    const findings = parseReviewFindings(parsed.findings, { kind: "keyframe-image", imageCount: images.length });
    const findingSummary = reviewFindingSummary(findings);
    if (findings.some(f => f.severity === "error" && !f.evidence.some(e => e.sourceId === "image:1")))
      throw new Error("关键帧硬错误缺少候选图格位证据；不得仅凭提示词或参考图否决候选");
    const overall: KeyframeImageQcReport["overall"] = findingSummary.issues.length ? "fail" : findingSummary.warnings.length ? "warning" : "pass";
    if (overall !== parsed.overall
      || JSON.stringify(findingSummary.issues) !== JSON.stringify(parsed.hardIssues.map(x => x.trim()).filter(Boolean))
      || JSON.stringify(findingSummary.warnings) !== JSON.stringify(parsed.warnings.map(x => x.trim()).filter(Boolean)))
      throw new Error("关键帧审核结论与结构化规则、证据或严重性矛盾；保留原图，只重审");
    assertEvidenceResolved(findings);
    const rawScore = Number(parsed.score) || 0;
    const report: KeyframeImageQcReport = {
      summary: parsed.summary.trim(),
      hardIssues: findingSummary.issues,
      warnings: findingSummary.warnings,
      feedback: findingSummary.feedback,
      findings,
      reviewContractVersion: REVIEW_CONTRACT_VERSION,
      sceneBackgroundVersion: backgroundVersion,
      overall,
      score: Math.max(0, Math.min(100, rawScore > 0 && rawScore <= 1 ? rawScore * 100 : rawScore)),
      version: "keyframe-image-qc-v3",
      checkedAt: nowIso(),
      referenceManifest: evidence.manifest,
      continuitySignature: continuity.signature,
      previousShot: continuity.prior ? `${continuity.previous!.episode_code} ${continuity.previous!.code}` : null,
      propVisualEvidence: overall !== "fail" ? {
        version: "prop-visual-evidence-v1", assetId: asset.id, assetSha256: asset.sha256,
        inputSignature: continuity.signature, observations: confirmedPropObservations(parsed.propStates, propNames),
      } : undefined,
    };
    const status: KeyframeImageQc["status"] = overall === "fail" ? "failed" : overall === "warning" ? "warning" : "passed";
    run(`UPDATE keyframe_image_qc SET status=?, report_json=?, error_json=NULL, updated_at=?, finished_at=?
      WHERE asset_id=? AND status='running' AND json_extract(report_json,'$._execution.owner')=?`,
    status, toJson(report), report.checkedAt, report.checkedAt, asset.id, owner);
    return getKeyframeImageQc(asset.id)!;
  } catch (error) {
    if (error instanceof ReviewEvidenceRequired) return fail(error.code, error.message, true, error.findings);
    return fail("KEYFRAME_IMAGE_QC_INVALID", error instanceof Error ? error.message : String(error), true);
  }
}

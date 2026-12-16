import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import {
  createAssetItem,
  getAssetItem,
  listAssetItems,
  listAssetsByItem,
  listRejections,
  normalizeAssetCategory,
  stripAvoidBlock,
  type AssetItem,
  type AssetItemType,
  type AssetKind,
  type Rejection,
} from "../assets/asset-items.ts";
import { addShotAssetRef, listShotAssetRefs, roleForAssetKind } from "../assets/shot-refs.ts";
import { isShotAssetRefExcluded } from "../assets/asset-ref-exclusions.ts";
import { readAssetContinuity } from "../assets/continuity-contract.ts";
import { getEpisode, getShot } from "../domain.ts";
import { createJob, getJobExecution, type PublicJob } from "../engine/runner.ts";
import { invokeText } from "../engine/invoke.ts";
import { getProfile, listProfiles } from "../providers/registry.ts";
import { automationModeForShotId, workflowProfileForMode, type AutomationMode } from "../workflow/automation-mode.ts";
import {
  KEYFRAME_PROMPT_OUTPUT_SCHEMA,
  parseShotPromptOutput,
  prepareShotPromptRequest,
  SYSTEM_KEYFRAME,
  type PromptPanel,
} from "./prompt-writer.ts";

export type RejectionSnapshot = {
  id: string;
  reason: string;
  mediaKind: "image" | "video" | "other";
};

export type RejectionAuditCheck = {
  rejectionId: string;
  covered: boolean;
  evidence: string;
  missingInstruction: string;
};

export type RejectionAssetGap = {
  kind: AssetKind;
  name: string;
  visual: string;
  matchedItemId?: string;
  reason?: string;
};

export type RejectionAssetCooperation = {
  requested: number;
  createdItems: number;
  createdUids: string[];
  addedRefs: number;
  mounted: { itemId: string; uid: string; title: string; created: boolean }[];
  skipped: { name: string; reason: string }[];
  complete: boolean;
};

export type RejectionAudit = {
  covered: boolean;
  summary: string;
  checks: RejectionAuditCheck[];
  missing: RejectionAuditCheck[];
  promptSha256?: string;
  checkedAt: string;
  assetCooperation?: RejectionAssetCooperation;
  assetRecovery?: {
    itemId?: string; phase?: "brief" | "image" | "review"; jobId?: string; wave: number;
    nextCheckAt?: string; lastCheckedAt?: string;
    technicalAttempts?: number; briefRetryAttempt?: number; qualityAttempts?: number; rejectedAssetIds?: string[];
    pendingRejection?: { assetId: string; reason: string };
    action?: "wait-original" | "retry-review" | "rewrite-design" | "generate-candidate" | "manual";
    lastError?: { code: string; message: string; kind: "technical" | "quality" | "input" };
  };
};

export type PromptRemediationStatus =
  | "queued"
  | "running"
  | "audit_retry"
  | "assets_pending"
  | "ready"
  | "applied"
  | "audit_failed"
  | "failed";

export type PromptRemediationCycle = {
  id: string;
  shotId: string;
  triggerAssetId: string | null;
  triggerMediaKind: "image" | "video" | "other";
  target: "keyframe";
  status: PromptRemediationStatus;
  rejectionIds: string[];
  rejectionSnapshot: RejectionSnapshot[];
  jobId: string | null;
  profileId: string;
  audit: Partial<RejectionAudit>;
  createdAt: string;
  updatedAt: string;
};

type PromptRemediationRow = {
  id: string;
  shot_id: string;
  trigger_asset_id: string | null;
  trigger_media_kind: string;
  target: string;
  status: string;
  rejection_ids_json: string;
  rejection_snapshot_json: string;
  job_id: string | null;
  profile_id: string;
  audit_json: string;
  created_at: string;
  updated_at: string;
};

const ASSET_GAP_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "name", "visual", "matchedItemId", "reason"],
    properties: {
      kind: { type: "string", enum: ["character", "location", "prop"] },
      name: { type: "string" },
      visual: { type: "string" },
      matchedItemId: { type: "string" },
      reason: { type: "string" },
    },
  },
} as const;

const AUDIT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["covered", "summary", "checks", "assetGaps"],
  properties: {
    covered: { type: "boolean" },
    summary: { type: "string" },
    checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["rejectionId", "covered", "evidence", "missingInstruction"],
        properties: {
          rejectionId: { type: "string" },
          covered: { type: "boolean" },
          evidence: { type: "string" },
          missingInstruction: { type: "string" },
        },
      },
    },
    assetGaps: ASSET_GAP_SCHEMA,
  },
} as const;

const REMEDIATION_KEYFRAME_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["panels", "prompt", "assetGaps"],
  properties: {
    panels: KEYFRAME_PROMPT_OUTPUT_SCHEMA.properties.panels,
    prompt: KEYFRAME_PROMPT_OUTPUT_SCHEMA.properties.prompt,
    assetGaps: ASSET_GAP_SCHEMA,
  },
} as const;

function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

function rowToCycle(row: PromptRemediationRow): PromptRemediationCycle {
  return {
    id: row.id,
    shotId: row.shot_id,
    triggerAssetId: row.trigger_asset_id,
    triggerMediaKind: row.trigger_media_kind === "image" || row.trigger_media_kind === "video"
      ? row.trigger_media_kind
      : "other",
    target: "keyframe",
    status: row.status as PromptRemediationStatus,
    rejectionIds: fromJson<string[]>(row.rejection_ids_json, []),
    rejectionSnapshot: fromJson<RejectionSnapshot[]>(row.rejection_snapshot_json, []),
    jobId: row.job_id,
    profileId: row.profile_id,
    audit: fromJson<Partial<RejectionAudit>>(row.audit_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listRejectionRemediationCycles(shotId: string, limit = 20): PromptRemediationCycle[] {
  return all<PromptRemediationRow>(
    `SELECT * FROM prompt_remediation_cycles
      WHERE shot_id=? AND target='keyframe'
      ORDER BY created_at DESC LIMIT ?`,
    shotId,
    Math.max(1, Math.min(100, Math.floor(limit))),
  ).map(rowToCycle);
}

export function listPendingRejectionRemediationReviews(limit = 4): { cycleId: string; shotId: string; jobId: string }[] {
  return all<{ cycle_id: string; shot_id: string; job_id: string }>(
    `SELECT c.id AS cycle_id, c.shot_id, c.job_id
       FROM prompt_remediation_cycles c
       JOIN jobs j ON j.id = c.job_id
      WHERE c.status IN ('queued', 'running', 'audit_retry')
        AND j.status IN ('succeeded', 'failed')
      ORDER BY c.updated_at ASC
      LIMIT ?`,
    Math.max(1, Math.min(20, Math.floor(limit))),
  ).map((row) => ({ cycleId: row.cycle_id, shotId: row.shot_id, jobId: row.job_id }));
}

export function listPendingRejectionAssetRecoveries(limit = 4): PromptRemediationCycle[] {
  return all<PromptRemediationRow>(
    `SELECT * FROM prompt_remediation_cycles WHERE status='assets_pending'
       AND COALESCE(json_extract(audit_json,'$.assetRecovery.nextCheckAt'),'')<=?
     ORDER BY COALESCE(json_extract(audit_json,'$.assetRecovery.lastCheckedAt'),updated_at) ASC, id ASC LIMIT ?`,
    nowIso(), Math.max(1, Math.min(100, Math.floor(limit))),
  ).map(rowToCycle);
}

export function rejectionRemediationSuperseded(cycle: PromptRemediationCycle): boolean {
  return Boolean(get<{ id: string }>(
    `SELECT id FROM assets WHERE shot_id=? AND kind IN ('image','video') AND selected=1 AND created_at>? LIMIT 1`,
    cycle.shotId, cycle.createdAt,
  ));
}

export function invalidateSupersededReadyRemediation(): PromptRemediationCycle | undefined {
  const candidates = all<PromptRemediationRow>(
    "SELECT * FROM prompt_remediation_cycles WHERE status='ready' ORDER BY updated_at ASC LIMIT 20",
  ).map(rowToCycle);
  const cycle = candidates.find(rejectionRemediationSuperseded);
  if (!cycle) return undefined;
  return setCycle(cycle.id, {
    status: "audit_failed",
    audit: { ...cycle.audit, covered: false,
      summary: "本轮驳回修复开始后，该镜已有更新的优选关键帧或视频；旧提示词已失效，系统不会覆盖后续成果。若新产物仍需修复，请基于当前版本重新发起驳回修复。" },
  });
}

/** 只恢复每镜最新、且唯一阻断项是已经挂载的资产缺口的旧版失败周期。 */
export function listLegacyRejectionAssetRecoveries(limit = 4): PromptRemediationCycle[] {
  return all<PromptRemediationRow>(
    `SELECT c.* FROM prompt_remediation_cycles c
      WHERE c.status='audit_failed'
        AND NOT EXISTS (
          SELECT 1 FROM prompt_remediation_cycles newer
           WHERE newer.shot_id=c.shot_id AND newer.target=c.target
             AND (newer.created_at>c.created_at OR (newer.created_at=c.created_at AND newer.id>c.id))
        )
      ORDER BY c.updated_at ASC LIMIT ?`,
    Math.max(1, Math.min(20, Math.floor(limit))),
  ).map(rowToCycle).filter((cycle) =>
    !cycle.audit.assetRecovery
    && (cycle.audit.missing ?? []).length > 0
    && (cycle.audit.missing ?? []).every((item) => item.rejectionId === "ASSET-COVERAGE")
    && Boolean(cycle.audit.assetCooperation?.mounted.length)
    && cycle.audit.assetCooperation?.skipped.length === 0
    && !rejectionRemediationSuperseded(cycle),
  );
}

export function resumeLegacyRejectionAssetRecovery(cycleId: string, wave: number): PromptRemediationCycle | undefined {
  const cycle = listLegacyRejectionAssetRecoveries(20).find((item) => item.id === cycleId);
  if (!cycle || wave < 1 || wave > 3) return undefined;
  return setCycle(cycle.id, {
    status: "assets_pending",
    audit: { ...cycle.audit, assetRecovery: { wave }, summary: "缺口资产已就绪，自动恢复提示词重写与独立审计。" },
  });
}

export function remediationAssetReady(itemId: string): boolean {
  const item = getAssetItem(itemId);
  if (!item || item.status !== "approved" || !item.approvedAssetId) return false;
  return listAssetsByItem(itemId).some((asset) => asset.id === item.approvedAssetId && Boolean(asset.path) && existsSync(asset.path));
}

export function updateRejectionAssetRecovery(
  cycleId: string,
  patch: { status?: PromptRemediationStatus; recovery?: RejectionAudit["assetRecovery"]; summary?: string },
): PromptRemediationCycle | undefined {
  const cycle = getRejectionRemediationCycle(cycleId);
  if (!cycle || cycle.status !== "assets_pending") return undefined;
  return setCycle(cycleId, {
    status: patch.status,
    audit: {
      ...cycle.audit,
      ...(patch.summary ? { summary: patch.summary } : {}),
      assetRecovery: patch.recovery ?? cycle.audit.assetRecovery,
    },
  });
}

/** Explicitly retry the saved recovery step, preserving paid job IDs and the quality budget. */
export function resumeRejectionAssetRecovery(cycleId: string): PromptRemediationCycle | undefined {
  const cycle = getRejectionRemediationCycle(cycleId);
  const recovery = cycle?.audit.assetRecovery;
  if (!cycle || cycle.status !== "audit_failed" || !recovery || rejectionRemediationSuperseded(cycle)) return undefined;
  // A quality failure needs changed input or an explicitly approved replacement, not another identical draw.
  if (recovery.lastError?.kind === "quality" && !(cycle.audit.assetCooperation?.mounted ?? [])
    .every(({ itemId }) => remediationAssetReady(itemId))) return undefined;
  return setCycle(cycle.id, { status: "assets_pending", audit: { ...cycle.audit,
    summary: "已恢复原资产补齐检查点；保留原任务编号与质量修复记录。",
    assetRecovery: { ...recovery, technicalAttempts: 0, nextCheckAt: undefined, lastError: undefined,
      action: recovery.phase === "review" ? "retry-review" : "wait-original" } } });
}

export function getRejectionRemediationCycle(id: string): PromptRemediationCycle | undefined {
  const row = get<PromptRemediationRow>("SELECT * FROM prompt_remediation_cycles WHERE id=?", id);
  return row ? rowToCycle(row) : undefined;
}

function setCycle(
  id: string,
  patch: { status?: PromptRemediationStatus; jobId?: string | null; profileId?: string; audit?: Partial<RejectionAudit> },
): PromptRemediationCycle | undefined {
  const current = get<PromptRemediationRow>("SELECT * FROM prompt_remediation_cycles WHERE id=?", id);
  if (!current) return undefined;
  const nextAudit = patch.audit === undefined ? current.audit_json : toJson(patch.audit);
  run(
    `UPDATE prompt_remediation_cycles
        SET status=?, job_id=?, profile_id=?, audit_json=?, updated_at=?
      WHERE id=?`,
    patch.status ?? current.status,
    patch.jobId === undefined ? current.job_id : patch.jobId,
    patch.profileId ?? current.profile_id,
    nextAudit,
    nowIso(),
    id,
  );
  return getRejectionRemediationCycle(id);
}

function resolveAutoPromptProfileId(requested: string | undefined, mode: AutomationMode): string {
  if (mode !== "codex") {
    return workflowProfileForMode({
      mode,
      key: "kernel.engine.keyframe-prompt.text",
      capability: "text",
      requestedProfileId: requested,
    });
  }
  const candidates = [requested, "text-codex-local"].filter((value): value is string => Boolean(value?.trim()));
  for (const id of candidates) {
    const profile = getProfile(id);
    if (profile?.enabled && profile.capability === "text" && profile.adapter === "codex-agent") return profile.id;
  }
  return listProfiles("text").find((profile) => profile.enabled && profile.adapter === "codex-agent")?.id ?? "";
}
function mediaKindOf(rejection: Rejection): RejectionSnapshot["mediaKind"] {
  return rejection.mediaKind === "image" || rejection.mediaKind === "video" ? rejection.mediaKind : "other";
}

export function buildRejectionRemediationBlock(
  snapshots: RejectionSnapshot[],
  options: { auditMissing?: RejectionAuditCheck[] } = {},
): string {
  const lines = [
    "【驳回修复任务（必须逐条内化到画面约束，不能只抄写理由）】",
    "以下驳回原因是本轮生成的强制修复项。每一条都必须转写成明确、可见、可检查的画面指令，",
    "并写入最相关的 panel.description；通用句如“注意不要出错”“避免问题”“严格参考”不算吸收。",
  ];
  for (const item of snapshots) {
    lines.push(`- [${item.id}｜${item.mediaKind === "video" ? "视频驳回" : item.mediaKind === "image" ? "关键帧驳回" : "其他驳回"}] ${item.reason}`);
  }
  if (options.auditMissing?.length) {
    lines.push("");
    lines.push("最近一次独立审计认为以下问题仍未真正被吸收。请针对缺失项重写，而不是把理由原样复制：");
    for (const item of options.auditMissing) {
      lines.push(`- [${item.rejectionId}] 缺失的可执行画面指令：${item.missingInstruction || "未说明"}`);
      if (item.evidence) lines.push(`  审计意见：${item.evidence}`);
    }
  }
  return lines.join("\n");
}

function buildAssetCatalog(shotId: string): { dramaId: string; text: string; items: AssetItem[] } {
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  if (!shot || !episode) return { dramaId: "", text: "（无法读取本剧资产库）", items: [] };
  const items = listAssetItems({ dramaId: episode.dramaId })
    .filter((item) => item.status !== "archived")
    .slice(0, 500);
  if (items.length === 0) return { dramaId: episode.dramaId, text: "（资产库目前为空）", items: [] };
  const text = items.map((item) =>
    `- [${item.kind}] ID=${item.id} / UID=${item.uid} / ${item.entityName} / ${item.itemType} / ${item.status} / ${item.title}${item.prompt ? ` / 设定：${item.prompt.slice(0, 160)}` : ""}`,
  ).join("\n");
  return { dramaId: episode.dramaId, text, items };
}

function buildAssetGapInstruction(): string {
  return [
    "【资产缺口检查（必须与四格提示词同时完成）】",
    "分析本镜剧情、原始描述、所有驳回理由，以及下方全剧资产库，找出必须出现但尚未在本镜挂载的人物、场景、道具。",
    "不要凭角色名字创建同一实体的重复条目；库中已有同名/同 UID 的条目必须优先通过 matchedItemId 引用。",
    "assetGaps 每一项都要给出 kind、name、visual、reason；kind 只能是 character / location / prop。",
    "visual 必须是可直接写入资产库的视觉设定文字：人物写身份、脸型、发型、发色、体型、服装与材质；场景写空间结构和光线；道具写形制、尺寸、材质和关键结构。不得只写人物姓名或“待补充”。",
    "人物缺口只输出一条 character，由系统自动创建或挂载“面部身份锚点 + 全身造型”一对资产；不要拆成两条。",
    "如果资产库已有条目，matchedItemId 必须填写对应 ID（也可填写 UID）；如果不存在就留空，系统会创建只含提示词、未触发生图的占位条目。",
    "如果本镜已挂载或无需新增资产，assetGaps 返回空数组。",
  ].join("\n");
}

export async function startKeyframeRejectionRemediation(input: {
  shotId: string;
  triggerAssetId: string;
  triggerMediaKind: "image" | "video" | "other";
  requestedProfileId?: string;
}): Promise<
  | { ok: true; cycle: PromptRemediationCycle; job: PublicJob }
  | { ok: false; error: { code: string; message: string }; cycle?: PromptRemediationCycle }
> {
  const activeRejections = listRejections("shot", input.shotId).filter((rejection) => !rejection.resolved
    && (rejection.mediaKind !== "video" || (input.triggerMediaKind === "video" && rejection.assetId === input.triggerAssetId)));
  if (activeRejections.length === 0) {
    return { ok: false, error: { code: "NO_ACTIVE_REJECTION", message: "当前没有需要修复的驳回理由" } };
  }

  // Only an explicitly selected reference-image repair enters here for video rejections.
  if (input.triggerMediaKind === "video") {
    run("UPDATE assets SET selected=0 WHERE shot_id=? AND kind='image'", input.shotId);
  }

  const snapshot: RejectionSnapshot[] = activeRejections.map((rejection) => ({
    id: rejection.id,
    reason: rejection.reason,
    mediaKind: mediaKindOf(rejection),
  }));
  const cycleId = newId("rem");
  const now = nowIso();
  run(
    `INSERT INTO prompt_remediation_cycles
      (id, shot_id, trigger_asset_id, trigger_media_kind, target, status,
       rejection_ids_json, rejection_snapshot_json, job_id, profile_id, audit_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'keyframe', 'queued', ?, ?, NULL, '', '{}', ?, ?)`,
    cycleId,
    input.shotId,
    input.triggerAssetId,
    input.triggerMediaKind,
    toJson(snapshot.map((item) => item.id)),
    toJson(snapshot),
    now,
    now,
  );

  const automationMode = automationModeForShotId(input.shotId);
  const profileId = resolveAutoPromptProfileId(input.requestedProfileId, automationMode);
  if (!profileId) {
    const cycle = setCycle(cycleId, {
      status: "failed",
      audit: { summary: "没有可用的当前模式文本组合，无法启动驳回修复。", checkedAt: nowIso() },
    });
    return { ok: false, error: { code: "PROMPT_PROFILE_REQUIRED", message: "没有可用的当前模式提示词写作组合" }, cycle };
  }

  const prepared = prepareShotPromptRequest(input.shotId, "keyframe", {});
  if (!prepared.ok) {
    const cycle = setCycle(cycleId, {
      status: "failed",
      profileId,
      audit: { summary: prepared.error.message, checkedAt: nowIso() },
    });
    return { ok: false, error: prepared.error, cycle };
  }

  const assetCatalog = buildAssetCatalog(input.shotId);
  const requestPrompt = [
    prepared.request.prompt,
    "",
    buildRejectionRemediationBlock(snapshot),
    "",
    buildAssetGapInstruction(),
    "",
    "# 全剧资产库（用于判断补齐与引用）",
    assetCatalog.text,
  ].join("\n");
  const created = createJob({
    capability: "text",
    targetType: "shot",
    targetId: input.shotId,
    profileId,
    activeTaskKey: `rejection-remediation:${cycleId}`,
    request: {
      prompt: requestPrompt,
      options: {
        taskRole: "keyframe-prompt-writing",
        codexSystemPrompt: prepared.request.systemPrompt,
        codexOutputSchema: REMEDIATION_KEYFRAME_OUTPUT_SCHEMA,
        promptTarget: "keyframe",
        promptAttempt: 0,
        remediationCycleId: cycleId,
        remediationAttempt: 0,
      },
    },
  });
  if (!created.ok) {
    const cycle = setCycle(cycleId, {
      status: "failed",
      profileId,
      audit: { summary: created.error.message, checkedAt: nowIso() },
    });
    return { ok: false, error: created.error, cycle };
  }

  const cycle = setCycle(cycleId, { status: "queued", jobId: created.job.id, profileId });
  if (!cycle) return { ok: false, error: { code: "REMEDIATION_CREATE_FAILED", message: "驳回修复周期创建失败" } };
  return { ok: true, cycle, job: created.job };
}

function parseAuditJson(text: string): unknown {
  const trimmed = String(text ?? "").trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("审计模型没有返回 JSON");
  return JSON.parse(candidate.slice(start, end + 1));
}

function assetEntityCodeFor(name: string): string {
  const ascii = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ascii.length >= 2) return ascii.slice(0, 6);
  let hash = 2166136261;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `N${(hash >>> 0).toString(36).toUpperCase().padStart(6, "0").slice(0, 5)}`;
}

const GAP_ITEM_TYPE: Record<AssetKind, AssetItemType> = {
  character: "identity-face",
  location: "location-master",
  prop: "prop-master",
  "visual-system": "style-master",
};
const GAP_ASPECT: Record<AssetItemType, string> = {
  "identity-face": "2:3",
  "stage-outfit": "2:3",
  "location-master": "3:2",
  "prop-master": "1:1",
  "style-master": "3:2",
};

export function parseRejectionAssetGaps(text: string): RejectionAssetGap[] {
  const parsed = parseAuditJson(text) as { assetGaps?: unknown };
  if (!Array.isArray(parsed.assetGaps)) {
    // assetGaps 是可选审计结果；缺失时视为没有新增缺口，不阻断本轮修复。
    return [];
  }
  const raw = parsed.assetGaps;
  const gaps: RejectionAssetGap[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const source = item as Record<string, unknown>;
    const kind = source.kind === "character" || source.kind === "location" || source.kind === "prop"
      ? source.kind
      : null;
    const name = String(source.name ?? "").trim();
    const visual = String(source.visual ?? "").trim();
    const reason = String(source.reason ?? "").trim();
    if (!kind || !name || visual.length < 6) {
      throw new Error(`资产缺口字段无效：kind=${String(source.kind ?? "")}，name=${name || "空"}，visual 长度=${visual.length}`);
    }
    gaps.push({
      kind,
      name,
      visual,
      matchedItemId: String(source.matchedItemId ?? "").trim() || undefined,
      reason,
    });
  }
  const deduped = new Map<string, RejectionAssetGap>();
  for (const gap of gaps) deduped.set(`${gap.kind}:${gap.name.replace(/\s+/g, "")}`, gap);
  return [...deduped.values()];
}

export function applyRejectionAssetCooperation(shotId: string, gaps: RejectionAssetGap[]): RejectionAssetCooperation {
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  if (!shot || !episode) {
    return { requested: gaps.length, createdItems: 0, createdUids: [], addedRefs: 0, mounted: [], skipped: [{ name: "*", reason: "分镜或剧集不存在" }], complete: false };
  }
  const existingItems = listAssetItems({ dramaId: episode.dramaId });
  const existingRefs = new Set(listShotAssetRefs(shotId).map((ref) => ref.itemId));
  const createdUids: string[] = [];
  const mounted: RejectionAssetCooperation["mounted"] = [];
  const skipped: RejectionAssetCooperation["skipped"] = [];
  let createdItems = 0;
  let addedRefs = 0;

  const norm = (value: string) => value.replace(/\s+/g, "").trim().toLowerCase();
  const itemsFor = (kind: AssetKind, name: string) => existingItems.filter((item) =>
    item.kind === kind && norm(item.entityName) === norm(name),
  );
  const ensureMounted = (item: AssetItem, created: boolean) => {
    if (!existingRefs.has(item.id)) {
      const added = addShotAssetRef({ shotId, itemId: item.id, role: roleForAssetKind(item.kind) });
      if (!added.ok) {
        skipped.push({ name: item.entityName, reason: added.error.message });
        return;
      }
      existingRefs.add(item.id);
      addedRefs += 1;
    }
    mounted.push({ itemId: item.id, uid: item.uid, title: item.title, created });
  };
  const ensureCharacterPair = (name: string, visual: string, reason: string, matched?: AssetItem) => {
    const candidates = itemsFor("character", name);
    if (matched?.kind === "character" && !candidates.some((item) => item.id === matched.id)) candidates.push(matched);
    const createCharacterItem = (itemType: "identity-face" | "stage-outfit") => {
      const suffix = itemType === "identity-face" ? "面部身份锚点" : "全身造型";
      const item = createAssetItem({
        dramaId: episode.dramaId,
        kind: "character",
        category: normalizeAssetCategory("character", "character-supporting"),
        entityCode: candidates[0]?.entityCode || assetEntityCodeFor(name),
        entityName: name,
        itemType,
        variant: matched?.variant ?? candidates[0]?.variant ?? "A",
        title: `${name}${suffix}`,
        prompt: itemType === "identity-face" ? `面部身份锚点：${visual}` : `全身造型：${visual}`,
        aspectRatio: GAP_ASPECT[itemType],
        specJson: JSON.stringify({ 来源: "驳回修复自动补齐", 原因: reason, 说明: "自动生成设定与候选图，并经现有资产质检流程审批后使用。" }),
      });
      createdItems += 1;
      createdUids.push(item.uid);
      candidates.push(item);
      return item;
    };
    let face = candidates.find((item) => item.itemType === "identity-face");
    let outfit = candidates.find((item) => item.itemType === "stage-outfit");
    if (!face) face = createCharacterItem("identity-face");
    if (!outfit) outfit = createCharacterItem("stage-outfit");
    ensureMounted(face, createdUids.includes(face.uid));
    ensureMounted(outfit, createdUids.includes(outfit.uid));
  };

  for (const gap of gaps) {
    try {
      const matchedItem = gap.matchedItemId ? existingItems.find((item) => item.id === gap.matchedItemId || item.uid === gap.matchedItemId) : undefined;
      const types = gap.kind === "character" ? ["identity-face", "stage-outfit"] as const : [GAP_ITEM_TYPE[gap.kind]];
      const identities = matchedItem ? [matchedItem] : existingItems.filter(item => item.kind === gap.kind
        && [item.entityName, ...readAssetContinuity(item.specJson).aliases].some(name => norm(name) === norm(gap.name)));
      if ((identities.length ? identities : [{ id: "", entityCode: "", entityName: gap.name }]).some(identity =>
        types.some(itemType => isShotAssetRefExcluded(shotId, {
          id: identity.id, kind: gap.kind, itemType, entityCode: identity.entityCode, entityName: identity.entityName,
        })))) {
        skipped.push({ name: gap.name, reason: "该实体的参考已由你手动移除，不会通过审核修复重新补挂或补建，请明确重新引用后再继续" });
        continue;
      }
      if (gap.kind === "character") {
        ensureCharacterPair(gap.name, gap.visual, gap.reason ?? "", matchedItem);
        continue;
      }
      const matchedForKind = matchedItem?.kind === gap.kind ? matchedItem : undefined;
      let item = matchedForKind ?? itemsFor(gap.kind, gap.name)[0];
      if (!item) {
        const itemType = GAP_ITEM_TYPE[gap.kind];
        item = createAssetItem({
          dramaId: episode.dramaId,
          kind: gap.kind,
          category: normalizeAssetCategory(gap.kind),
          entityCode: assetEntityCodeFor(gap.name),
          entityName: gap.name,
          itemType,
          title: gap.kind === "location" ? `${gap.name}空间身份锚点` : `${gap.name}形制锚点`,
          prompt: gap.visual,
          aspectRatio: GAP_ASPECT[itemType],
          specJson: JSON.stringify({ 来源: "驳回修复自动补齐", 原因: gap.reason ?? "", 说明: "自动生成设定与候选图，并经现有资产质检流程审批后使用。" }),
        });
        createdItems += 1;
        createdUids.push(item.uid);
      }
      ensureMounted(item, createdUids.includes(item.uid));
    } catch (error) {
      skipped.push({ name: gap.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    requested: gaps.length,
    createdItems,
    createdUids,
    addedRefs,
    mounted,
    skipped,
    complete: skipped.length === 0,
  };
}

function mergeAssetCooperation(...results: (RejectionAssetCooperation | undefined)[]): RejectionAssetCooperation | undefined {
  const valid = results.filter((item): item is RejectionAssetCooperation => Boolean(item));
  if (valid.length === 0) return undefined;
  const mounted = new Map<string, RejectionAssetCooperation["mounted"][number]>();
  for (const result of valid) {
    for (const item of result.mounted) mounted.set(item.itemId, item);
  }
  const createdUids = [...new Set(valid.flatMap((item) => item.createdUids))];
  const skipped = valid.flatMap((item) => item.skipped);
  return {
    requested: valid.reduce((sum, item) => sum + item.requested, 0),
    createdItems: valid.reduce((sum, item) => sum + item.createdItems, 0),
    createdUids,
    addedRefs: valid.reduce((sum, item) => sum + item.addedRefs, 0),
    mounted: [...mounted.values()],
    skipped,
    complete: skipped.length === 0,
  };
}

type RemediationAuditResult = { ok: true; audit: RejectionAudit }
  | { ok: false; error: { code: string; message: string }; audit?: RejectionAudit };
const remediationAudits = new Map<string, Promise<RemediationAuditResult>>();

export function auditKeyframeRemediation(
  cycleId: string,
  prompt: string,
  panels: PromptPanel[],
  assetCooperation?: RejectionAssetCooperation,
): Promise<RemediationAuditResult> {
  // The background worker and an open page can observe the same candidate concurrently.
  const key = hashPrompt(toJson({ cycleId, prompt, panels, assetCooperation }));
  const existing = remediationAudits.get(key);
  if (existing) return existing;
  const work = performKeyframeRemediationAudit(cycleId, prompt, panels, assetCooperation)
    .finally(() => remediationAudits.delete(key));
  remediationAudits.set(key, work);
  return work;
}

async function performKeyframeRemediationAudit(
  cycleId: string, prompt: string, panels: PromptPanel[], assetCooperation?: RejectionAssetCooperation,
): Promise<RemediationAuditResult> {
  const cycle = getRejectionRemediationCycle(cycleId);
  if (!cycle) return { ok: false, error: { code: "REMEDIATION_NOT_FOUND", message: "驳回修复周期不存在" } };
  if (!cycle.profileId) {
    return { ok: false, error: { code: "CODEX_PROFILE_REQUIRED", message: "驳回修复周期没有记录审核模型组合" } };
  }
  const semanticPrompt = stripAvoidBlock(prompt);
  const reasonBlock = cycle.rejectionSnapshot
    .map((item) => `- ${item.id}｜${item.mediaKind === "video" ? "视频驳回" : "图片驳回"}：${item.reason}`)
    .join("\n");
  const panelBlock = panels.length > 0
    ? panels.map((panel) => `- ${panel.position ?? ""} ${panel.role ?? ""}：${panel.description}`).join("\n")
    : "（模型没有返回结构化 panel）";
  const mountedBlock = listShotAssetRefs(cycle.shotId).length > 0
    ? listShotAssetRefs(cycle.shotId).map((ref) => `- ${ref.item?.uid ?? ref.itemId} / ${ref.item?.entityName ?? ""} / ${ref.item?.itemType ?? ""} / ${ref.ready ? "已批准" : "未就绪"}`).join("\n")
    : "（本镜当前没有任何资产引用）";
  const auditAssetCatalog = buildAssetCatalog(cycle.shotId).text;
  const assetBlock = assetCooperation
    ? [
        "# 自动资产配合结果",
        `请求补齐 ${assetCooperation.requested} 项；新建 ${assetCooperation.createdItems} 条；新增挂载 ${assetCooperation.addedRefs} 条。`,
        assetCooperation.createdUids.length > 0 ? `新建/补齐 UID：${assetCooperation.createdUids.join("、")}` : "没有新建资产条目",
        assetCooperation.skipped.length > 0
          ? `失败项：${assetCooperation.skipped.map((item) => `${item.name}（${item.reason}）`).join("；")}`
          : "资产补齐与挂载未发现失败项",
        "新资产如尚未批准，会阻止实际生图，但不影响本轮提示词审计；审计只需判断资产缺口是否已被发现、创建或挂载。",
      ].join("\n")
    : "# 自动资产配合结果\n（本轮没有资产缺口）";
  const profileId = resolveAutoPromptProfileId(cycle.profileId, automationModeForShotId(cycle.shotId));
  const auditShot = getShot(cycle.shotId);
  const invoked = await invokeText({
    profileId,
    scope: { dramaId: auditShot ? getEpisode(auditShot.episodeId)?.dramaId : undefined,
      targetType: "shot", targetId: cycle.shotId, taskRole: "rejection-remediation-audit" },
    systemPromptOverride: [
      "你是漫剧生产线的独立质量审计员。",
      "你只判断驳回原因是否已经被新关键帧提示词转写成明确、可执行、可检查的画面约束。",
      "把驳回理由原样抄到提示词末尾，或只写“避免”“注意”“不要出错”，都判定为未吸收。",
      "必须逐条给出证据；不能确定吸收时判 false，宁可拦截也不要放行。",
      "只输出 JSON，不要解释、不要 Markdown 代码围栏。",
    ].join("\n"),
    prompt: [
      "# 本轮必须修复的驳回原因",
      reasonBlock,
      "",
      "# 新关键帧四格结构（主要事实来源）",
      panelBlock,
      "",
      "# 新关键帧提示词语义正文",
      semanticPrompt || "（空）",
      "",
      assetBlock,
      "",
      "# 本镜当前资产引用",
      mountedBlock,
      "",
      "# 全剧资产库（用于独立检查是否漏挂）",
      auditAssetCatalog,
      "",
      "# 审核标准",
      "1. 每条驳回原因都必须能对应到至少一条具体画面指令。",
      "2. 清晰度必须足以指导生图模型：谁/什么物件、出现或消失、比例、位置、接触关系、遮挡关系、动作阶段、构图或镜头约束。",
      "3. 自动追加的“必须优先规避”区块不算吸收，必须体现在 panels 或语义正文中。",
      "4. 视频动作类问题若无法直接出现在静帧中，也要转成能避免错误动作的关键姿态、肢体分离、道具位置或构图边界。",
      "5. checks 必须覆盖全部驳回 id，不能漏项。",
      "6. 还要独立检查人物、场景、道具资产是否漏挂。凡是分镜或驳回原因涉及但当前引用中缺失的，必须写入 assetGaps，不能因为提示词写了名字就忽略。",
      "7. 人物资产必须同时包含面部身份锚点和全身造型；缺任意一项都要写入 assetGaps。已有的同名/同 UID 条目请在 matchedItemId 中给出 id。",
      "8. 即使没有发现任何资产缺口，也必须显式输出 assetGaps: []，不能省略该字段。",
      "输出结构：{\"covered\":true|false,\"summary\":\"总体结论\",\"checks\":[{\"rejectionId\":\"...\",\"covered\":true|false,\"evidence\":\"提示词中的具体证据\",\"missingInstruction\":\"如果未覆盖，指出需要补写的可执行指令\"}],\"assetGaps\":[{\"kind\":\"character|location|prop\",\"name\":\"...\",\"visual\":\"可直接入库的设定\",\"matchedItemId\":\"没有匹配项就输出空字符串\",\"reason\":\"为什么必须补\"}]}",
    ].join("\n"),
    requestOptions: { codexOutputSchema: AUDIT_OUTPUT_SCHEMA },
  });
  if (!invoked.ok) return { ok: false, error: invoked.error };

  let parsed: { covered?: boolean; summary?: string; checks?: RejectionAuditCheck[] };
  try {
    parsed = parseAuditJson(invoked.text) as typeof parsed;
  } catch (error) {
    return { ok: false, error: { code: "REJECTION_AUDIT_INVALID", message: String(error) } };
  }
  const rawChecks = Array.isArray(parsed.checks) ? parsed.checks : [];
  const checks: RejectionAuditCheck[] = cycle.rejectionSnapshot.map((item) => {
    const found = rawChecks.find((check) => check?.rejectionId === item.id);
    return {
      rejectionId: item.id,
      covered: found?.covered === true,
      evidence: String(found?.evidence ?? "").trim(),
      missingInstruction: String(found?.missingInstruction ?? "").trim(),
    };
  });
  const missing = checks.filter((check) => !check.covered);
  let combinedAssetCooperation = assetCooperation;
  const assetCoverageIssues: string[] = [];
  try {
    const independentGaps = parseRejectionAssetGaps(invoked.text);
    if (independentGaps.length > 0) {
      combinedAssetCooperation = mergeAssetCooperation(
        combinedAssetCooperation,
        applyRejectionAssetCooperation(cycle.shotId, independentGaps),
      );
      assetCoverageIssues.push(
        `独立审计发现并已挂载新的资产缺口：${independentGaps.map((item) => item.name).join("、")}。必须基于新挂载资产重写提示词并再次审计。`,
      );
    }
  } catch (error) {
    assetCoverageIssues.push(`独立资产缺口解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (combinedAssetCooperation && !combinedAssetCooperation.complete) {
    assetCoverageIssues.push(
      combinedAssetCooperation.skipped.map((item) => `${item.name}：${item.reason}`).join("；"),
    );
  }
  if (assetCoverageIssues.length > 0) {
    missing.push({
      rejectionId: "ASSET-COVERAGE",
      covered: false,
      evidence: assetCoverageIssues.join("；"),
      missingInstruction: "必须补齐并挂载驳回原因涉及的全部人物/场景/道具，尤其是人物的面部锚点与全身造型必须成对存在；新增资产后必须重写提示词并再次审计。",
    });
  }
  const audit: RejectionAudit = {
    covered: parsed.covered === true && missing.length === 0,
    assetCooperation: combinedAssetCooperation,
    summary: String(parsed.summary ?? "").trim() || (missing.length === 0 ? "全部驳回理由已吸收" : "仍有驳回理由未被吸收"),
    checks,
    missing,
    promptSha256: hashPrompt(prompt),
    checkedAt: nowIso(),
  };
  return { ok: true, audit };
}

/**
 * 修复历史误判：独立审计省略 assetGaps 时，旧逻辑把它写成“资产缺口未补齐”。
 * 如果唯一缺失项就是这个可选字段，且所有正式驳回检查均已覆盖，就恢复为 ready，
 * 不再让用户为一个审计格式问题重复付费调用模型。
 */
export function repairOptionalAssetGapAudit(cycleId: string): PromptRemediationCycle | undefined {
  const cycle = getRejectionRemediationCycle(cycleId);
  if (!cycle || (cycle.status !== "audit_failed" && cycle.status !== "failed")) return cycle;
  const missing = cycle.audit.missing ?? [];
  const onlyOptionalGap = missing.length === 1
    && missing[0]?.rejectionId === "ASSET-COVERAGE"
    && `${missing[0]?.evidence ?? ""} ${missing[0]?.missingInstruction ?? ""}`.includes("模型输出缺少 assetGaps");
  const checks = cycle.audit.checks ?? [];
  const checksCovered = checks.length > 0 && checks.every((check) => check.covered);
  const cooperation = cycle.audit.assetCooperation;
  const onlyOptionalSkip = !cooperation || (
    cooperation.requested === 0
    && cooperation.createdItems === 0
    && cooperation.addedRefs === 0
    && cooperation.skipped.length <= 1
    && cooperation.skipped.every((item) => item.reason.includes("模型输出缺少 assetGaps"))
  );
  if (!onlyOptionalGap || !checksCovered || !onlyOptionalSkip) return cycle;
  return setCycle(cycle.id, {
    status: "ready",
    audit: {
      ...cycle.audit,
      covered: true,
      missing: [],
      assetCooperation: cooperation ? { ...cooperation, skipped: [], complete: true } : cooperation,
      summary: `${cycle.audit.summary ?? ""} 资产缺口字段缺失已按空数组处理，本轮不再阻断。`.trim(),
    },
  });
}
export function recordRejectionAudit(
  cycleId: string,
  audit: RejectionAudit,
  options: { status?: PromptRemediationStatus; jobId?: string } = {},
): PromptRemediationCycle | undefined {
  return setCycle(cycleId, {
    status: options.status ?? (audit.covered ? "ready" : "audit_retry"),
    jobId: options.jobId,
    audit,
  });
}

export function createRejectionAuditRetryJob(input: {
  cycleId: string;
  basePrompt: string;
  attempt: number;
  missing: RejectionAuditCheck[];
  assetCooperation?: RejectionAssetCooperation;
}): { ok: true; job: PublicJob; cycle: PromptRemediationCycle } | { ok: false; error: { code: string; message: string } } {
  const cycle = getRejectionRemediationCycle(input.cycleId);
  if (!cycle) return { ok: false, error: { code: "REMEDIATION_NOT_FOUND", message: "驳回修复周期不存在" } };
  const refreshed = prepareShotPromptRequest(cycle.shotId, "keyframe", {});
  const refreshedPrompt = refreshed.ok ? refreshed.request.prompt : input.basePrompt;
  const refreshedCatalog = buildAssetCatalog(cycle.shotId).text;
  const retryPrompt = [
    refreshedPrompt,
    "",
    buildRejectionRemediationBlock(cycle.rejectionSnapshot, { auditMissing: input.missing }),
    "",
    buildAssetGapInstruction(),
    "",
    "# 全剧资产库（用于判断补齐与引用）",
    refreshedCatalog,
    "",
    "# 独立审计返工",
    "上一版关键帧提示词未通过驳回吸收审计。请针对以下缺失项重写完整 JSON：",
    ...input.missing.map((item) => `- [${item.rejectionId}] ${item.missingInstruction || "未给出缺失说明"}`),
  ].join("\n");
  const created = createJob({
    capability: "text",
    targetType: "shot",
    targetId: cycle.shotId,
    profileId: cycle.profileId,
    idempotencyKey: `rejection-audit-retry:${cycle.id}:${input.attempt}`,
    retryOfJobId: cycle.jobId ?? undefined,
    request: {
      prompt: retryPrompt,
      options: {
        taskRole: "keyframe-prompt-writing",
        codexSystemPrompt: SYSTEM_KEYFRAME,
        codexOutputSchema: REMEDIATION_KEYFRAME_OUTPUT_SCHEMA,
        promptTarget: "keyframe",
        promptAttempt: 0,
        remediationCycleId: cycle.id,
        remediationAttempt: input.attempt,
      },
    },
  });
  if (!created.ok) return { ok: false, error: created.error };
  const updated = setCycle(cycle.id, {
    status: "audit_retry",
    jobId: created.job.id,
    audit: {
      ...cycle.audit,
      covered: false,
      summary: "独立审计未通过，已自动发起一次定向返工。",
      missing: input.missing,
      assetCooperation: input.assetCooperation ?? cycle.audit.assetCooperation,
      checkedAt: nowIso(),
    },
  });
  if (!updated) return { ok: false, error: { code: "REMEDIATION_RETRY_FAILED", message: "返工任务创建后状态写入失败" } };
  return { ok: true, job: created.job, cycle: updated };
}

/**
 * 用户在提示词工作台明确确认并保存某个已审计的驳回周期时调用。
 * 哈希可能因托管尾注升级、资产自动补齐后的引用文本变化而不同，
 * 因此以“周期 ID + 同分镜 + 审计任务成功”作为安全应用依据。
 */
export function applyRejectionRemediation(
  cycleId: string,
  shotId: string,
  prompt: string,
): PromptRemediationCycle | undefined {
  if (!prompt.trim()) return undefined;
  const cycle = listRejectionRemediationCycles(shotId).find((item) => item.id === cycleId);
  if (!cycle || cycle.shotId !== shotId || cycle.status !== "ready" || rejectionRemediationSuperseded(cycle)) return undefined;
  if (!cycle.jobId) return undefined;
  const execution = getJobExecution(cycle.jobId);
  if (!execution || execution.job.status !== "succeeded") return undefined;
  return setCycle(cycle.id, { status: "applied" });
}

export function markRejectionRemediationApplied(shotId: string, prompt: string, cycleId?: string): PromptRemediationCycle | undefined {
  const cycle = listRejectionRemediationCycles(shotId).find((item) => (!cycleId || item.id === cycleId)
    && item.status === "ready" && !rejectionRemediationSuperseded(item));
  if (!cycle) return undefined;
  const expectedHash = cycle.audit.promptSha256;
  const exactAuditMatch = Boolean(expectedHash && expectedHash === hashPrompt(prompt));

  // 全局托管尾注可能在审计后升级（例如把“禁止任何文字”改为只禁止剧情无关文字）。
  // 这时整段哈希会变化，但四格语义仍来自同一份已审计任务。重新按当前系统规则组装，
  // 只有结果与已保存提示词完全一致才视为安全应用，避免把任意人工改写误放行。
  let currentManagedMatch = false;
  if (!exactAuditMatch && cycle.jobId) {
    const execution = getJobExecution(cycle.jobId);
    const text = execution?.job.output?.kind === "text" ? execution.job.output.text ?? "" : "";
    if (text) {
      const parsed = parseShotPromptOutput(cycle.shotId, "keyframe", text, execution?.job.profileLabel);
      currentManagedMatch = parsed.ok && parsed.result.prompt === prompt;
    }
  }
  if (!exactAuditMatch && !currentManagedMatch) return undefined;
  return setCycle(cycle.id, { status: "applied" });
}

export function setRejectionRemediationStatus(
  cycleId: string,
  status: PromptRemediationStatus,
  audit?: Partial<RejectionAudit>,
): PromptRemediationCycle | undefined {
  return setCycle(cycleId, { status, audit });
}

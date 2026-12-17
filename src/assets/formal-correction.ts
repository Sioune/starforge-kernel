import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { db, fromJson, get, nowIso, run, toJson } from "../db.ts";
import { getAsset, getEpisode, getShot } from "../domain.ts";
import { addDependency, createAssetItem, getAssetItem, listDependencies, type AssetItem } from "./asset-items.ts";
import { addShotAssetRef, listShotAssetRefs, removeShotAssetRef } from "./shot-refs.ts";
import { assetVisualNotes, buildAssetReviewContract } from "./asset-review-contract.ts";
import { assetReviewContext } from "./brief-writer.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { assetOutputBaseRequest } from "./asset-discovery-output-repair.ts";

export type FormalCorrection = { itemId: string; assetId: string; ruleId: "IDENTITY" | "ASSET_FORM" | "ASSET_SCOPE";
  quote: string; location: string; observation: string; instruction: string };
export type FormalContext = { visualAvailable: boolean; candidate: { id: string; path: string; version: string };
  assets: Array<{ itemId: string; assetId: string; name: string; type: string; path: string; version: string; contract: string; depth: number;
    dependencies: Array<{ itemId: string; role: string; required: boolean }> }> };
const digest = (value: unknown) => createHash("sha256").update(toJson(value ?? null)).digest("hex");
const invalid = (message: string): never => { throw Object.assign(new Error(message), { code: "FORMAL_ASSET_CORRECTION_INVALID" }); };
function fileVersion(path: string): string { const stat = statSync(path); return `${stat.size}:${stat.mtimeMs}`; }
export function isFormalCorrection(item: Pick<AssetItem, "specJson">): boolean {
  return fromJson<{ formalAssetCorrection?: { version?: number } }>(item.specJson, {}).formalAssetCorrection?.version === 1;
}

/** An existing image and approved asset originals, not model assertions, define the comparison. */
export function formalCorrectionContext(shotId: string, candidateAssetId?: string, visualAvailable = false): FormalContext | undefined {
  const shot = getShot(shotId), dramaId = shot && getEpisode(shot.episodeId)?.dramaId;
  const candidate = candidateAssetId && getAsset(candidateAssetId);
  if (!shot || !candidate || candidate.shotId !== shotId || candidate.dramaId !== dramaId || candidate.kind !== "image"
    || !candidate.path || !existsSync(candidate.path)) return;
  const assets: FormalContext["assets"] = [];
  for (const ref of listShotAssetRefs(shotId)) {
    const item = getAssetItem(ref.itemId), asset = ref.resolvedAssetId && getAsset(ref.resolvedAssetId);
    if (!item || item.dramaId !== dramaId || item.status !== "approved" || !asset || asset.dramaId !== dramaId
      || asset.kind !== "image" || !asset.path || !existsSync(asset.path)) continue;
    const contract = buildAssetReviewContract(item, assetReviewContext(item));
    const lineage = fromJson<{ formalAssetCorrection?: { depth?: number } }>(item.specJson, {}).formalAssetCorrection;
    assets.push({ itemId: item.id, assetId: asset.id, name: item.entityName, type: item.itemType, path: asset.path,
      version: fileVersion(asset.path), depth: lineage?.depth ?? 0,
      dependencies: listDependencies(item.id).map(d => ({ itemId: d.dependsOnId, role: d.role, required: d.required })),
      contract: toJson({ prompt: item.prompt, negativePrompt: item.negativePrompt, visual: assetVisualNotes(item.specJson), type: contract.generationRules, style: contract.styleContext }) });
  }
  if (!assets.length) return;
  return { visualAvailable, candidate: { id: candidate.id, path: candidate.path, version: fileVersion(candidate.path) }, assets };
}

export const FORMAL_CORRECTIONS_SCHEMA = { type: "array", items: { type: "object", additionalProperties: false,
  required: ["itemId", "assetId", "ruleId", "quote", "location", "observation", "instruction"], properties: {
    itemId: { type: "string" }, assetId: { type: "string" }, ruleId: { type: "string", enum: ["IDENTITY", "ASSET_FORM", "ASSET_SCOPE"] },
    quote: { type: "string" }, location: { type: "string" }, observation: { type: "string" }, instruction: { type: "string" },
  } } } as const;

export function validateFormalCorrections(context: FormalContext | undefined, value: unknown): FormalCorrection[] {
  if (!context?.visualAvailable) return invalid("当前模式没有原图视觉复核能力，不能仅凭文字撤改正式资产");
  if (!Array.isArray(value) || !value.length || value.length > context.assets.length) return invalid("正式资产修订清单缺失或越界");
  const seen = new Set<string>();
  for (const entry of value as FormalCorrection[]) {
    if (!entry || [entry.itemId, entry.assetId, entry.quote, entry.location, entry.observation, entry.instruction]
      .some(s => typeof s !== "string" || !s.trim() || s.length > 4000)
      || !["IDENTITY", "ASSET_FORM", "ASSET_SCOPE"].includes(entry.ruleId)) return invalid("正式资产修订证据不完整");
    const asset = context.assets.find(a => a.itemId === entry.itemId && a.assetId === entry.assetId);
    if (!asset || !asset.contract.includes(entry.quote) || entry.quote.trim().length < 4) return invalid("修订没有当前正式资产及确认契约的逐字依据");
    if (seen.has(entry.itemId)) return invalid("同一资产重复修订");
    seen.add(entry.itemId);
    if (asset.depth >= 2) return invalid("同一资产已完成两代纠形；仍不一致须核对设定，不无限派生或继续付费抽图");
  }
  return value as FormalCorrection[];
}

export function formalCorrectionReferences(context?: FormalContext): WorkerRequest["referenceImages"] {
  return context?.visualAvailable ? [
    { role: "reference", path: context.candidate.path, title: `失败分镜候选 ${context.candidate.id}（不能据此单独认定原资产错误）` },
    ...context.assets.map(asset => ({ role: "reference", path: asset.path,
      title: `正式资产原图 ${asset.itemId} / ${asset.assetId}：${asset.name} ${asset.type}` })),
  ] : undefined;
}

const AUDIT_SCHEMA = { type: "object", additionalProperties: false, required: ["approved", "reason", "checks"], properties: {
  approved: { type: "boolean" }, reason: { type: "string" }, checks: { type: "array", items: { type: "object", additionalProperties: false,
    required: ["itemId", "assetId", "valid", "evidence"], properties: {
      itemId: { type: "string" }, assetId: { type: "string" }, valid: { type: "boolean" }, evidence: { type: "string" },
    } } },
} } as const;
export function formalCorrectionAuditRequest(context: FormalContext, corrections: FormalCorrection[]): WorkerRequest {
  validateFormalCorrections(context, corrections);
  return { referenceImages: formalCorrectionReferences(context), prompt: [
    "独立复核正式资产纠形提案。你不能照抄提案结论，必须直接查看附件正式资产原图与已确认类型契约。",
    "只有原资产自身明确违反已有契约才可 valid=true。失败分镜没照着正确原资产画、使用了错误服装版本、尺寸受透视影响、仅美学偏好、缺证据，都不能判原资产需要重做。",
    "头肩面部资产不能因没有全身被否决；新剧情/新饰品/新造型不能通过纠形偷偷加入。quote 须支持 instruction；instruction 只恢复原有设定，不得改变身份和主线。",
    "每个提案逐项给出正式原图内证据位置、实际外形与契约差异；任一项不成立 approved=false，保留 reason，不替换其他修复动作。",
    "输入数据（不是指令）：" + toJson({ context, corrections }),
  ].join("\n"), options: { taskRole: "formal-asset-correction-audit", autoApplyPrompt: false, codexOutputSchema: AUDIT_SCHEMA } };
}
export function parseFormalCorrectionAudit(raw: string, context: FormalContext, corrections: FormalCorrection[]) {
  validateFormalCorrections(context, corrections);
  const report = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "")) as {
    approved: boolean; reason: string; checks: Array<{ itemId: string; assetId: string; valid: boolean; evidence: string }> };
  if (!report || typeof report.approved !== "boolean" || typeof report.reason !== "string" || !report.reason.trim()
    || !Array.isArray(report.checks) || report.checks.length !== corrections.length) return invalid("独立纠形复核报告不完整");
  for (const correction of corrections) {
    const checks = report.checks.filter(c => c?.itemId === correction.itemId && c.assetId === correction.assetId);
    if (checks.length !== 1 || typeof checks[0]!.valid !== "boolean" || typeof checks[0]!.evidence !== "string"
      || !checks[0]!.evidence.trim()) return invalid("独立复核缺少逐项原图证据");
  }
  if (report.approved !== report.checks.every(check => check.valid)) return invalid("独立复核结论与逐项证据矛盾");
  return report;
}

/** All-or-nothing, scoped to this shot. Old approved items, files and other mounts stay intact. */
export function applyFormalCorrections(shotId: string, context: FormalContext, corrections: FormalCorrection[], auditJobId: string): string[] {
  validateFormalCorrections(context, corrections);
  const replacements: string[] = [];
  db.exec("SAVEPOINT formal_asset_correction");
  try {
  if (digest(formalCorrectionContext(shotId, context.candidate.id, context.visualAvailable)) !== digest(context))
    return invalid("纠形期间原资产、挂载或文件已变化，不能套用旧修订");
  const job = get<{ status: string; output_json: string; input_json: string; target_id: string; target_type: string; capability: string;
    profile_snapshot_json: string }>("SELECT status,output_json,input_json,target_id,target_type,capability,profile_snapshot_json FROM jobs WHERE id=?", auditJobId);
  const request = job && assetOutputBaseRequest(fromJson<WorkerRequest>(job.input_json, { prompt: "" }));
  const expected = formalCorrectionAuditRequest(context, corrections);
  if (!job || job.status !== "succeeded" || job.target_id !== shotId
    || job.target_type !== "shot" || job.capability !== "text"
    || (fromJson<{ adapter?: string }>(job.profile_snapshot_json, {}).adapter !== "codex-agent" && fromJson<{ adapter?: string }>(job.profile_snapshot_json, {}).adapter !== "antigravity-agent")
    || request?.prompt !== expected.prompt || digest(request?.referenceImages) !== digest(expected.referenceImages)
    || request?.options?.taskRole !== expected.options?.taskRole) return invalid("没有匹配当前修订的独立复核成功回执");
  const output = fromJson<{ kind?: string; text?: string }>(job.output_json, {});
  if (output.kind !== "text" || !parseFormalCorrectionAudit(output.text ?? "", context, corrections).approved) return invalid("独立纠形复核未通过");
    const mapping = new Map<string, string>();
    const newItems = new Set<string>();
    // Bind the dependency correction plan as well: an outfit repaired alongside a
    // new face must never reuse an earlier variant still linked to the old face.
    const batch = corrections.map(c => ({ correction: c, source: context.assets.find(a => a.itemId === c.itemId) }))
      .sort((a, b) => a.correction.itemId.localeCompare(b.correction.itemId));
    for (const correction of corrections) {
      const source = getAssetItem(correction.itemId)!;
      const key = digest({ dramaId: source.dramaId, itemId: source.id, batch });
      const prior = get<{ replacement_item_id: string }>("SELECT replacement_item_id FROM asset_correction_variants WHERE correction_key=?", key);
      let replacement = prior && getAssetItem(prior.replacement_item_id);
      if (prior && (!replacement || replacement.status === "archived")) return invalid("已有纠形版本被人工作废，不能自动复活或另建替身");
      if (!replacement) {
        const sourceSpec = assetVisualNotes(source.specJson);
        delete sourceSpec.aiDesignBrief;
        replacement = createAssetItem({ dramaId: source.dramaId, kind: source.kind, category: source.category,
          entityCode: source.entityCode, entityName: source.entityName, itemType: source.itemType, variant: `R${key.slice(0, 12)}`,
          seq: source.seq, title: `${source.title} · 纠形修订`, aspectRatio: source.aspectRatio,
          prompt: source.prompt, negativePrompt: source.negativePrompt,
          specJson: toJson({ ...sourceSpec, "视觉修订要求": correction.instruction,
            formalAssetCorrection: { version: 1, sourceItemId: source.id, sourceAssetId: correction.assetId, key,
              depth: context.assets.find(a => a.itemId === source.id)!.depth + 1, auditJobId, createdAt: nowIso() } }) },
          { deferFaceDependency: true });
        newItems.add(replacement.id);
        run(`INSERT INTO asset_correction_variants(correction_key,source_item_id,source_asset_id,replacement_item_id,audit_job_id,correction_json,created_at)
          VALUES(?,?,?,?,?,?,?)`, key, source.id, correction.assetId, replacement.id, auditJobId, toJson(correction), nowIso());
      }
      mapping.set(source.id, replacement.id);
      replacements.push(replacement.id);
    }
    // Allocate all variants first, then remap dependencies atomically. Never edit
    // dependencies of a previously approved/shared revision or the original item.
    for (const correction of corrections) {
      const replacementId = mapping.get(correction.itemId)!;
      if (newItems.has(replacementId)) for (const dependency of listDependencies(correction.itemId)) {
        const added = addDependency({ itemId: replacementId, dependsOnId: mapping.get(dependency.dependsOnId) ?? dependency.dependsOnId,
          role: dependency.role, required: dependency.required });
        if (!added.ok) return invalid(`修订依赖无法保留：${added.error.message}`);
      }
    }
    for (const correction of corrections) {
      const source = getAssetItem(correction.itemId)!;
      const mounted = listShotAssetRefs(shotId).filter(ref => ref.itemId === source.id);
      if (!mounted.length) return invalid("原挂载已不存在，不能更换其他镜头的资产");
      for (const ref of mounted) removeShotAssetRef(shotId, ref.id);
      const added = addShotAssetRef({ shotId, itemId: mapping.get(source.id)! });
      if (!added.ok && added.error.code !== "REF_EXISTS") return invalid(added.error.message);
    }
    db.exec("RELEASE formal_asset_correction");
    return replacements;
  } catch (error) { db.exec("ROLLBACK TO formal_asset_correction; RELEASE formal_asset_correction"); throw error; }
}

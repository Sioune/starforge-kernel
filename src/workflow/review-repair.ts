import { REVIEW_CONTRACT_VERSION, type ReviewFinding } from "./review-rules.ts";

export type ReviewRepairEvidence = { sourceAssetId: string; contractVersion: string; findings: ReviewFinding[] };

/** Only parsed, versioned findings are actionable; legacy reports retain their old routing. */
export function keyframeRepairEvidence(sourceAssetId: string, report: {
  reviewContractVersion?: string; findings?: ReviewFinding[];
} | null | undefined): ReviewRepairEvidence | undefined {
  if (report?.reviewContractVersion !== REVIEW_CONTRACT_VERSION || !report.findings?.some(f => f.severity === "error")) return;
  return { sourceAssetId, contractVersion: REVIEW_CONTRACT_VERSION, findings: report.findings.filter(f => f.severity === "error") };
}

export function requiresShotReplan(evidence: ReviewRepairEvidence | undefined): boolean {
  return evidence?.contractVersion === REVIEW_CONTRACT_VERSION
    && evidence.findings.some(f => f.severity === "error" && f.applicability === "applicable" && f.repair.action === "replan-shot");
}

export function requiresAssetCorrection(evidence: ReviewRepairEvidence | undefined): boolean {
  return evidence?.contractVersion === REVIEW_CONTRACT_VERSION
    && evidence.findings.some(f => f.severity === "error" && f.applicability === "applicable" && f.repair.action === "correct-asset");
}

/** Structured repair scope wins over legacy prose labels. A first, explicit
 * prompt-only correction must not become a camera/asset redesign just because
 * its description contains a word such as "关闭". Missing/unknown evidence keeps
 * the old conservative routing; repeated-failure limits are checked separately. */
export function keyframeRequiresStrategyChange(category: string, evidence: ReviewRepairEvidence | undefined): boolean {
  if (requiresShotReplan(evidence) || requiresAssetCorrection(evidence)) return true;
  if (evidence?.contractVersion === REVIEW_CONTRACT_VERSION && evidence.findings.length > 0
    && evidence.findings.every(f => f.severity === "error" && f.applicability === "applicable"
      && f.repair?.action === "rewrite-prompt")) return false;
  return category === "空间关系" || category === "状态演化";
}

export function structuredRepairContext(evidence: ReviewRepairEvidence | undefined): string {
  if (!evidence || evidence.contractVersion !== REVIEW_CONTRACT_VERSION) return "";
  return [
    `修复来源：候选图 ${evidence.sourceAssetId}；以下是已校验的硬问题，不是新增剧情。`,
    ...evidence.findings.filter(f => f.severity === "error" && f.applicability === "applicable").map(f => [
      `[${f.ruleId}] ${f.message}；适用依据：${f.condition}`,
      `原图证据：${f.evidence.map(e => `${e.sourceId} ${e.location}：${e.observation}`).join("；")}`,
      `目标状态：${f.expected}；修复动作：${f.repair.action}；指令：${f.repair.instruction}`,
    ].join("\n")),
    "只修正这些已确认冲突；不得因措辞偏好新增资产、剧情、切镜或推翻人工确认。",
  ].join("\n");
}

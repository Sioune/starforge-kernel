import { createElement as h } from "react";
import type { ReviewFinding } from "../../src/workflow/review-rules.ts";

type Report = { reviewContractVersion?: string; findings?: ReviewFinding[]; checkedAt?: string };
const actions: Record<ReviewFinding["repair"]["action"], string> = {
  "rewrite-prompt": "改写提示词", "replan-shot": "重新规划机位 / 逐格状态",
  "correct-asset": "核对并修正资产", "review-evidence": "补充或重新核对证据",
};
const applicability = { applicable: "适用", uncertain: "适用性待核实", "not-applicable": "不适用" };

/** Read-only evidence: never implies that a proposed repair has already been executed. */
export function ReviewEvidence({ report, assetId, stale = false, references = [] }: {
  report?: Report | null; assetId: string; stale?: boolean;
  references?: Array<{ index: number; title: string }>;
}) {
  if (!report?.reviewContractVersion || !report.findings?.length) return null;
  return h("details", { className: "review-evidence", style: { marginTop: 8, lineHeight: 1.6, overflowWrap: "anywhere" } },
    h("summary", null, `审核规则与证据 · ${report.findings.length} 项${stale ? "（历史结论，当前输入已变化）" : ""}`),
    h("p", { className: "hint" }, `候选 ${assetId} · ${report.reviewContractVersion}${report.checkedAt ? ` · ${report.checkedAt}` : ""}`),
    ...report.findings.map((finding, index) => h("section", { key: index, style: { margin: "8px 0", padding: "8px 0", borderTop: "1px solid #ffffff20" } },
      h("strong", null, `[${finding.ruleId}] ${finding.severity === "error" ? "硬问题" : finding.severity === "warning" ? "提醒（不阻断）" : "说明（不阻断）"} · ${finding.message}`),
      h("div", null, `适用判断：${applicability[finding.applicability]}；${finding.condition}`),
      ...finding.evidence.map((evidence, n) => {
        const imageNumber = /^image:(\d+)$/.exec(evidence.sourceId)?.[1];
        const reference = imageNumber ? references.find(item => item.index === Number(imageNumber)) : undefined;
        const source = evidence.sourceId === "artifact" ? "待审核文字" : evidence.sourceId === "rubric" ? "给定规则" : reference?.title ?? evidence.sourceId;
        return h("div", { key: n }, `证据：${source} · ${evidence.location} — ${evidence.observation}`);
      }),
      h("div", null, `期望状态：${finding.expected}`),
      h("div", null, `建议修复动作（不代表已执行）：${actions[finding.repair.action]}；${finding.repair.instruction}`),
    )),
  );
}

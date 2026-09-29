import type { StrategyAuditInput, StrategyAuditReport } from "../keyframe-strategy-audit.ts";

// Deterministic provider fixture; this checks integration, not real model accuracy.
export function strategyReport(input: StrategyAuditInput, verdict: StrategyAuditReport["verdict"] = "changed"): StrategyAuditReport {
  return {
    verdict, summary: verdict === "changed" ? "调整取景使核心状态清楚可辨" : verdict === "equivalent" ? "仅同义改写，主体与状态安排未变" : "改稿改变了已确认的剧情结果",
    changes: verdict === "equivalent" ? [] : [{ axis: "camera", before: { source: "before:1", quote: input.before[0]! },
      after: { source: "after:1", quote: input.after[0]! }, effect: "调整末格机位使关键结果可见", issueIds: input.issues.map(i => i.id) }],
    invariants: (["story", "identity", "continuity"] as const).map(key => ({ key,
      status: verdict === "conflict" && key === "story" ? "violated" : "preserved", reason: "与已确认分镜对照",
      evidence: [{ source: "confirmed", quote: input.confirmed }, { source: "after:1", quote: input.after[0]! }] })),
    coverage: input.issues.map(i => ({ issueId: i.id, status: verdict === "changed" ? "addressed" : "unaddressed", reason: "原问题的可见状态未解决" })),
  };
}

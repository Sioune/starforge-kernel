export const DISTRIBUTION_TASK_STATUSES = [
  "draft",
  "awaiting_manual_publish",
  "queued_prepare",
  "preparing",
  "awaiting_confirmation",
  "queued_publish",
  "publishing",
  "queued_reconcile",
  "reconciling",
  "platform_reviewing",
  "platform_scheduled",
  "published",
  "rejected",
  "needs_revision",
  "failed",
  "cancelled",
] as const;

export type DistributionTaskStatus = typeof DISTRIBUTION_TASK_STATUSES[number];

export function canCancelDistributionTask(status: DistributionTaskStatus): boolean {
  return status !== "published" && status !== "cancelled";
}

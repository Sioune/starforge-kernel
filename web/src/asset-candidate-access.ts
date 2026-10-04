/** 只锁候选生成配置，不锁手动填写设定。历史资产继续兼容；未读到状态时不提前开放。 */
export function assetCandidateSetupLocked(detail: {
  preparationWorkflow?: { status: string } | null;
} | null | undefined): boolean {
  return !detail || Boolean(detail.preparationWorkflow && detail.preparationWorkflow.status !== "brief-approved");
}

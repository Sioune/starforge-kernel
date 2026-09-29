export type AssetStoryIssue = { code: string; reason: string; shots: { shotId: string; code: string; title: string }[] };

/** Only trust structured server identities, never extract a shot ID from prose. */
export function assetStoryIssueFromError(error: unknown): AssetStoryIssue | null {
  const payload = (error as { payload?: { storyPreparationIssue?: AssetStoryIssue } } | null)?.payload;
  const issue = payload?.storyPreparationIssue;
  if (!issue || !["PROP_STORY_INTRODUCTION_UNCONFIRMED", "PROP_STORY_CONTINUITY_BLOCKED"].includes(issue.code)
    || typeof issue.reason !== "string" || !Array.isArray(issue.shots)
    || !issue.shots.every(shot => shot && /^sht_[A-Za-z0-9_-]+$/u.test(shot.shotId)
      && typeof shot.code === "string" && typeof shot.title === "string")) return null;
  return issue;
}

export function assetStoryControls(detail: { item: { id: string; kind: string };
  referencedBy: AssetStoryIssue["shots"]; storyPreparationIssue?: AssetStoryIssue | null } | null,
  itemId: string, failure: { itemId: string; issue: AssetStoryIssue } | null) {
  if (detail?.item.id !== itemId || detail.item.kind !== "prop") return null;
  const lastFailure = failure?.itemId === itemId ? failure.issue : null;
  const issue = detail.storyPreparationIssue ?? lastFailure;
  // A currently legal shared use must not hide the manual decision route for
  // another shot, nor should a stale initial GET hide the latest 409 targets.
  const shots = [...new Map([...detail.referencedBy, ...(issue?.shots ?? [])].map(shot => [shot.shotId, shot])).values()];
  return shots.length ? { issue, shots, historical: !detail.storyPreparationIssue && Boolean(lastFailure) } : null;
}

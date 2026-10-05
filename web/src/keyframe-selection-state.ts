import type { Asset } from "./api.ts";

export function keyframeSelectionState(assets: Asset[], rejectedIds: ReadonlySet<string> = new Set()) {
  const selected = assets.find(asset => asset.kind === "image" && asset.selected);
  const accepted = (asset: Asset) => Boolean(asset.keyframeQc?.manualReview?.valid
    || ["passed", "warning"].includes(asset.keyframeQc?.status ?? ""));
  const blocked = Boolean(selected && !accepted(selected)
    && ["failed", "error", "stale"].includes(selected.keyframeQc?.status ?? ""));
  const alternatives = assets.filter(asset => asset.kind === "image" && !asset.selected
    && accepted(asset) && !rejectedIds.has(asset.id));
  return { selected, blocked, alternatives };
}

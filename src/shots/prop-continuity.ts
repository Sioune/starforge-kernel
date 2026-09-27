import { createHash } from "node:crypto";
import { fromJson, nowIso, run, toJson } from "../db.ts";
import { getEpisode, getShot, listShots, selectedAssets, updateShot, type Shot } from "../domain.ts";
import { getAssetItem, listAssetItems, referencingShots } from "../assets/asset-items.ts";
import { listShotAssetRefs, removeShotAssetRef } from "../assets/shot-refs.ts";

export type PropState = "worn" | "held" | "visible" | "on-ground" | "absent";
export type PropPanel = "first" | "transition-1" | "transition-2" | "last";
export type PropStateEvidence = {
  propName: string; state: PropState; holder: string; source: "preferred-frame" | "confirmed-shot";
  assetId: string; panel: PropPanel; note: string; checkedAt: string;
};
export type PropContinuityFinding = {
  id: string; shotId: string; shotCode: string; propName: string; kind: "fall-without-origin" | "ground-without-handoff";
  reason: string; sourceScriptMentioned: boolean; confirmedShotMentioned: boolean;
  previousShotId: string | null; previousShotCode: string | null; previousPreferredAssetId: string | null;
  currentPreferredAssetId: string | null; dependentShotIds: string[];
  recommendation: "remove" | "establish-or-remove";
};
export type PropContinuityLedger = {
  propName: string; sourceScriptMentioned: boolean;
  entries: Array<{ shotId: string; shotCode: string; confirmedShotMentioned: boolean;
    keyframePromptMentioned: boolean; videoPromptMentioned: boolean;
    preferredAssetId: string | null; states: Array<PropStateEvidence & { active: boolean }> }>;
};

function states(shot: Shot): PropStateEvidence[] {
  return fromJson<{ propContinuity?: PropStateEvidence[] }>(shot.specJson, {}).propContinuity ?? [];
}

function verifiedState(shot: Shot, name: string, expected: PropState[], panels: PropPanel[]): boolean {
  const preferredId = selectedAssets(shot.id, "image")?.id;
  return Boolean(preferredId && states(shot).some((entry) => entry.propName === name
    && expected.includes(entry.state) && panels.includes(entry.panel)
    && entry.source === "preferred-frame" && entry.assetId === preferredId));
}

function firstVideoSegment(prompt: string): string {
  const body = prompt.split("【系统自动审核修正·开始】", 1)[0] ?? prompt;
  const headers = [...body.matchAll(/【\d+(?:\.\d+)?-\d+(?:\.\d+)?秒[｜|]关键帧区域[:：][^】]+】/gu)];
  return headers.length > 1 ? body.slice(headers[0]!.index, headers[1]!.index) : body;
}

const FALL = /坠|掉|跌落|落地|滑落|滚落/u;
const GROUND = /落在|地上|地面|坠地|掉落|跌落/u;

function hasStateAction(text: string, name: string, action: RegExp): boolean {
  return text.split(/[。；;，,\n]/u).some((clause) => clause.includes(name) && action.test(clause)
    && !/(?:不得|禁止|避免|不要|不应|去除|删除|不出现|不再)/u.test(clause));
}

function groundedDependents(shots: Shot[], sourceIndex: number, name: string): Shot[] {
  const dependents: Shot[] = [];
  for (const shot of shots.slice(sourceIndex + 1)) {
    if (!hasStateAction(shot.keyframePanels[0]?.description ?? "", name, GROUND)) break;
    dependents.push(shot);
  }
  return dependents;
}

function verifiedOrigin(shot: Shot | undefined, name: string, previous: boolean): boolean {
  if (!shot) return false;
  // 提示词中出现并不能证明实际优选图里出现；必须由人对指定优选图留证。
  // 可见不等于佩戴/持有；坠落必须能追溯到失去控制前的持有状态。
  return verifiedState(shot, name, ["worn", "held"], previous
    ? ["last"] : ["first", "transition-1", "transition-2"]);
}

/** 只对具有明确状态因果的道具做硬判断；来源剧本提及不等于视觉上已经建立。 */
export function inspectPropContinuity(shotId: string, draft?: { imagePrompt?: string; videoPrompt?: string }): PropContinuityFinding[] {
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  if (!shot || !episode) return [];
  const shots = listShots(episode.id);
  const index = shots.findIndex((candidate) => candidate.id === shot.id);
  const previous = index > 0 ? shots[index - 1] : undefined;
  const names = [...new Set(listAssetItems({ dramaId: episode.dramaId, kind: "prop" })
    .filter((item) => item.status !== "archived")
    .map((item) => item.entityName.trim()).filter((name) => name.length >= 2))];
  const results: PropContinuityFinding[] = [];
  for (const name of names) {
    const fall = hasStateAction(draft?.videoPrompt ?? shot.videoPrompt, name, FALL);
    const firstPanel = shot.keyframePanels[0]?.description ?? "";
    const groundedFirst = hasStateAction(firstPanel, name, GROUND)
      || hasStateAction(firstVideoSegment(draft?.videoPrompt ?? shot.videoPrompt), name, GROUND)
      || (draft?.imagePrompt ? hasStateAction(draft.imagePrompt.split(/右上（|右上\(/u)[0] ?? "", name, GROUND) : false);
    const ownOrigin = verifiedOrigin(shot, name, false);
    const previousOrigin = verifiedOrigin(previous, name, true);
    const previousGround = Boolean(previous && verifiedState(previous, name, ["on-ground"], ["last"]));
    const previousLast = previous?.keyframePanels[3]?.description ?? "";
    const previousHasFall = Boolean(previous && hasStateAction(previous.videoPrompt, name, FALL));
    const scriptMention = episode.sourceScript.includes(name);
    const base = {
      shotId: shot.id, shotCode: shot.code, propName: name,
      sourceScriptMentioned: scriptMention,
      confirmedShotMentioned: shot.prompt.includes(name),
      previousShotId: previous?.id ?? null, previousShotCode: previous?.code ?? null,
      previousPreferredAssetId: previous ? selectedAssets(previous.id, "image")?.id ?? null : null,
      currentPreferredAssetId: selectedAssets(shot.id, "image")?.id ?? null,
      dependentShotIds: groundedDependents(shots, index, name).map((dependent) => dependent.id),
      // 只在剧本里提及、却没进入本镜确认分镜或上一镜确认分镜时，默认提出删去；
      // 确认分镜确有剧情用途时保留回溯建立的人工选项。
      recommendation: !shot.prompt.includes(name) || (groundedFirst && previous && !previous.prompt.includes(name))
        ? "remove" as const : "establish-or-remove" as const,
    };
    if (fall && !ownOrigin && !previousOrigin) {
      results.push({ ...base, id: `${shot.id}:${name}:fall`, kind: "fall-without-origin",
        reason: `「${name}」在视频提示词中坠落，但本镜或上一镜没有针对已优选画面的佩戴或持有状态确认；不能仅因剧本提及、道具可见或资产已入库就生成坠地动作。` });
    }
    if (groundedFirst && previous && !previousGround
      && !(previousHasFall && previousLast.includes(name) && previousOrigin)) {
      results.push({ ...base, id: `${shot.id}:${name}:handoff`, kind: "ground-without-handoff",
        reason: `首格/首段把「${name}」放在地上，但上一镜的已优选尾格没有经确认的落地状态；后续时空切换后的同名道具不受此判断影响。` });
    }
  }
  return results;
}

/** 原剧本、确认分镜与优选图分别列证；提示词提及本身不会被误当作优选画面证据。 */
export function propContinuityLedger(shotId: string): PropContinuityLedger[] {
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  if (!shot || !episode) return [];
  const shots = listShots(episode.id);
  const index = shots.findIndex((candidate) => candidate.id === shot.id);
  const nearby = shots.slice(Math.max(0, index - 1), index + 2);
  const names = [...new Set(listAssetItems({ dramaId: episode.dramaId, kind: "prop" })
    .filter((item) => item.status !== "archived").map((item) => item.entityName.trim()).filter(Boolean))];
  return names.filter((name) => nearby.some((candidate) => [candidate.prompt, candidate.keyframePrompt,
    candidate.videoPrompt, ...candidate.keyframePanels.map((panel) => panel.description)].some((text) => text.includes(name))
    || states(candidate).some((entry) => entry.propName === name))).map((name) => ({
    propName: name, sourceScriptMentioned: episode.sourceScript.includes(name),
    entries: shots.flatMap((candidate) => {
      const preferredAssetId = selectedAssets(candidate.id, "image")?.id ?? null;
      const entries = states(candidate).filter((entry) => entry.propName === name)
        .map((entry) => ({ ...entry, active: entry.assetId === preferredAssetId }));
      const confirmedShotMentioned = candidate.prompt.includes(name);
      const keyframePromptMentioned = candidate.keyframePrompt.includes(name)
        || candidate.keyframePanels.some((panel) => panel.description.includes(name));
      const videoPromptMentioned = candidate.videoPrompt.includes(name);
      return confirmedShotMentioned || keyframePromptMentioned || videoPromptMentioned || entries.length
        ? [{ shotId: candidate.id, shotCode: candidate.code, confirmedShotMentioned,
          keyframePromptMentioned, videoPromptMentioned, preferredAssetId, states: entries }] : [];
    }),
  }));
}

/** 资产生图前检查挂载依据：剧本提及或挂载关系本身不能代替确认分镜里的出场。 */
export function propAssetStoryIssue(itemId: string): { shotIds: string[]; shotCodes: string[]; reason: string } | null {
  const item = getAssetItem(itemId);
  if (!item || item.kind !== "prop") return null;
  const unsupported = referencingShots(itemId).filter((ref) => {
    const shot = getShot(ref.shotId);
    if (!shot) return false;
    return !shot.prompt.includes(item.entityName)
      && !shot.keyframePrompt.includes(item.entityName)
      && !shot.keyframePanels.some((panel) => panel.description.includes(item.entityName))
      && !states(shot).some((entry) => entry.propName === item.entityName
        && entry.assetId === selectedAssets(shot.id, "image")?.id);
  });
  return unsupported.length ? { shotIds: unsupported.map((ref) => ref.shotId), shotCodes: unsupported.map((ref) => ref.code),
    reason: `「${item.entityName}」已挂载到 ${unsupported.map((ref) => ref.code).join("、")}，但这些镜头的确认分镜/关键帧规划均未建立其出场；请先确认这是关键剧情道具还是误挂，再生成资产。` } : null;
}

export function recordPreferredPropState(shotId: string, input: {
  propName: string; state: PropState; holder?: string; assetId: string; panel: PropPanel; note: string;
}): { ok: true; evidence: PropStateEvidence } | { ok: false; error: string } {
  const shot = getShot(shotId);
  if (!shot) return { ok: false, error: "分镜不存在" };
  if (!listAssetItems({ dramaId: getEpisode(shot.episodeId)?.dramaId, kind: "prop" })
    .some((item) => item.entityName === input.propName)) return { ok: false, error: "道具不属于本剧资产库" };
  if (selectedAssets(shotId, "image")?.id !== input.assetId) return { ok: false, error: "所选优选图已经变化，请重新查看实际画面" };
  if (!["first", "transition-1", "transition-2", "last"].includes(input.panel)) return { ok: false, error: "请选择实际出现的四格位置" };
  if (["worn", "held"].includes(input.state) && !input.holder?.trim()) return { ok: false, error: "佩戴或持有状态必须记录人物" };
  if (!input.note.trim()) return { ok: false, error: "请记录画面证据和所在格，不能只点确认" };
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const evidence: PropStateEvidence = { propName: input.propName, state: input.state,
    holder: input.holder?.trim() ?? "", source: "preferred-frame", assetId: input.assetId, panel: input.panel,
    note: input.note.trim(), checkedAt: nowIso() };
  // 一张 2×2 优选图可同时记录首格佩戴与尾格落地，不能互相覆盖。
  spec.propContinuity = [...states(shot).filter((entry) =>
    !(entry.propName === input.propName && entry.panel === input.panel && entry.assetId === input.assetId)), evidence];
  updateShot(shotId, { specJson: toJson(spec) });
  return { ok: true, evidence };
}

function removePropStateClause(text: string, name: string): string {
  const chunks = text.split(/([，,；;。\n])/u);
  const kept: string[] = [];
  let inReview = false;
  for (let i = 0; i < chunks.length; i += 2) {
    const clause = chunks[i] ?? "";
    const separator = chunks[i + 1] ?? "";
    if (clause.includes("【系统自动审核修正·开始】")) inReview = true;
    if (clause.includes(name) && (inReview || FALL.test(clause) || GROUND.test(clause))) continue;
    kept.push(clause, separator);
    if (clause.includes("【系统自动审核修正·结束】")) inReview = false;
  }
  return kept.join("").replace(/[，,；;]{2,}/gu, "，").trim();
}

function rewriteFirstPanel(text: string, name: string, marker: RegExp): string {
  const match = marker.exec(text);
  return match ? removePropStateClause(text.slice(0, match.index), name) + text.slice(match.index)
    : removePropStateClause(text, name);
}

export type PropRemovalChange = { shotId: string; shotCode: string; field: string; before: string; after: string };
export type PropRemovalPlan = { fingerprint: string; propName: string; changes: PropRemovalChange[];
  invalidatedAssets: string[]; removedMounts: Array<{ shotId: string; shotCode: string; refId: string }> };

/** 只移除无来由状态短句，不触碰时空切换后的独立道具。实际修改前先展示逐字段差异。 */
export function planPropRemoval(shotId: string, name: string): PropRemovalPlan | null {
  const source = getShot(shotId);
  if (!source || !inspectPropContinuity(shotId).some((finding) => finding.propName === name)) return null;
  const shots = listShots(source.episodeId);
  const index = shots.findIndex((shot) => shot.id === shotId);
  const dependents = groundedDependents(shots, index, name);
  const changes: PropRemovalChange[] = [];
  const add = (shot: Shot, field: string, before: string, after: string) => {
    if (before !== after) changes.push({ shotId: shot.id, shotCode: shot.code, field, before, after });
  };
  add(source, "videoPrompt", source.videoPrompt, removePropStateClause(source.videoPrompt, name));
  const sourceSpec = fromJson<Record<string, unknown>>(source.specJson, {});
  if (typeof sourceSpec.videoPrompt === "string") {
    add(source, "spec.videoPrompt", sourceSpec.videoPrompt, removePropStateClause(sourceSpec.videoPrompt, name));
  }
  for (const next of dependents) {
    const first = next.keyframePanels[0]!.description;
    add(next, "keyframePanels[0]", first, removePropStateClause(first, name));
    add(next, "keyframePrompt", next.keyframePrompt,
      rewriteFirstPanel(next.keyframePrompt, name, /右上（|右上\(/u));
    add(next, "videoPrompt", next.videoPrompt,
      rewriteFirstPanel(next.videoPrompt, name, /【(?:\d+(?:\.\d+)?)-\d+(?:\.\d+)?秒[｜|]关键帧区域[:：]右上/u));
    const nextSpec = fromJson<Record<string, unknown>>(next.specJson, {});
    if (typeof nextSpec.firstFrame === "string") add(next, "spec.firstFrame", nextSpec.firstFrame, removePropStateClause(nextSpec.firstFrame, name));
    if (typeof nextSpec.videoPrompt === "string") add(next, "spec.videoPrompt", nextSpec.videoPrompt,
      rewriteFirstPanel(nextSpec.videoPrompt, name, /动作过程[：:]/u));
    add(next, "prompt", next.prompt, rewriteFirstPanel(next.prompt, name, /动作过程[：:]/u));
  }
  const sourceAfterVideo = changes.find((change) => change.shotId === source.id && change.field === "videoPrompt")?.after ?? source.videoPrompt;
  const remainingSourceText = [source.prompt, source.keyframePrompt,
    ...source.keyframePanels.map((panel) => panel.description), sourceAfterVideo].join("\n");
  const removedMounts = remainingSourceText.includes(name) ? [] : listShotAssetRefs(source.id).flatMap((ref) => {
    const item = getAssetItem(ref.itemId);
    return item?.kind === "prop" && item.entityName === name
      ? [{ shotId: source.id, shotCode: source.code, refId: ref.id }] : [];
  });
  const fingerprint = createHash("sha256").update(JSON.stringify({ changes: changes.map((change) =>
    [change.shotId, change.field, change.before]), removedMounts })).digest("hex");
  const invalidatedAssets = [...new Set(changes.flatMap((change) => {
    const kind = change.field.startsWith("keyframe") ? "image" : change.field.includes("video") ? "video" : null;
    return kind ? [selectedAssets(change.shotId, kind)?.id].filter((id): id is string => Boolean(id)) : [];
  }))];
  return { fingerprint, propName: name, changes, invalidatedAssets, removedMounts };
}

export function applyPropRemoval(shotId: string, name: string, fingerprint: string):
  { ok: true; plan: PropRemovalPlan } | { ok: false; error: string } {
  const plan = planPropRemoval(shotId, name);
  if (!plan || plan.fingerprint !== fingerprint) return { ok: false, error: "道具状态或分镜已变化，请重新查看修改差异" };
  if (!plan.changes.length) return { ok: false, error: "没有可安全删除的道具状态短句，请人工编辑并复核" };
  const grouped = new Map<string, PropRemovalChange[]>();
  for (const change of plan.changes) grouped.set(change.shotId, [...(grouped.get(change.shotId) ?? []), change]);
  run("BEGIN IMMEDIATE");
  try {
    for (const [id, changes] of grouped) {
      const shot = getShot(id)!;
      const patch: Record<string, unknown> = {};
      const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
      let specChanged = false;
      for (const change of changes) {
        if (change.field.startsWith("spec.")) { spec[change.field.slice(5)] = change.after; specChanged = true; }
        else if (change.field === "keyframePanels[0]") {
          patch.keyframePanels = shot.keyframePanels.map((panel, index) => index === 0 ? { ...panel, description: change.after } : panel);
        } else patch[change.field] = change.after;
      }
      if (specChanged) { delete spec.autoReview; patch.specJson = toJson(spec); }
      updateShot(id, patch);
    }
    for (const mount of plan.removedMounts) removeShotAssetRef(mount.shotId, mount.refId);
    for (const assetId of plan.invalidatedAssets) run("UPDATE assets SET selected=0 WHERE id=?", assetId);
    run("COMMIT");
  } catch (error) {
    run("ROLLBACK");
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, plan };
}

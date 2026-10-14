import { createHash } from "node:crypto";
import { mountedPropIntroductionApproved } from "../assets/mounted-story-evidence.ts";
import { existsSync } from "node:fs";
import { all, fromJson, get, newId, nowIso, run, toJson, withReadContext, requestMemo } from "../db.ts";
import { getEpisode, getShot, listShots, selectedAssets, updateShot, type Shot } from "../domain.ts";
import { getAssetItem, listAssetItems, referencingShots } from "../assets/asset-items.ts";
import { listShotAssetRefs, removeShotAssetRef } from "../assets/shot-refs.ts";
import { readAssetContinuity } from "../assets/continuity-contract.ts";
import { localSceneAliases, localSceneBindings } from "../assets/scene-asset-binding.ts";
import { getKeyframeImageQc } from "./keyframe-image-qc.ts";
import { sceneRelation } from "./scene-continuity.ts";
import { PROP_STATES, type PropState, type PropPanel } from "./prop-state-evidence.ts";

export type { PropState, PropPanel } from "./prop-state-evidence.ts";
export type PropStateEvidence = {
  propName: string; state: PropState; holder: string; source: "preferred-frame" | "confirmed-shot" | "visual-qc";
  assetId: string; panel: PropPanel; note: string; checkedAt: string;
  assetSha256?: string; inputSignature?: string;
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

export type PropContinuityApproval = {
  approved: boolean; decisionId: string | null; note: string; decidedAt: string | null;
};

export function propContinuityApproval(shotId: string): PropContinuityApproval {
  const decision = get<{ id: string; action: string; note: string; created_at: string }>(
    "SELECT id,action,note,created_at FROM shot_prop_continuity_decisions WHERE shot_id=? ORDER BY rowid DESC LIMIT 1", shotId);
  return { approved: decision?.action === "approve", decisionId: decision?.id ?? null,
    note: decision?.note ?? "", decidedAt: decision?.created_at ?? null };
}

/** Human decision is final for this shot until explicitly revoked. No image proof or
 * version fingerprint is required, and no authored input/QC result is rewritten. */
export function setPropContinuityApproval(shotId: string, approved: boolean, note = ""):
  { ok: true; approval: PropContinuityApproval } | { ok: false; error: string } {
  if (!getShot(shotId)) return { ok: false, error: "分镜不存在" };
  const current = propContinuityApproval(shotId);
  if (current.approved === approved) return { ok: true, approval: current };
  run(`INSERT INTO shot_prop_continuity_decisions(id,shot_id,action,note,findings_json,created_at)
    VALUES(?,?,?,?,?,?)`, newId("pdec"), shotId, approved ? "approve" : "revoke", note.trim(),
    toJson(inspectPropContinuity(shotId, undefined, { includeApproved: true })), nowIso());
  return { ok: true, approval: propContinuityApproval(shotId) };
}

function states(shot: Shot): PropStateEvidence[] {
  return requestMemo(`propStates:${shot.id}`, () => {
  const manual = fromJson<{ propContinuity?: PropStateEvidence[] }>(shot.specJson, {}).propContinuity ?? [];
  const selected = selectedAssets(shot.id, "image");
  if (!selected?.path || !existsSync(selected.path)) return manual;
  const qc = getKeyframeImageQc(selected.id);
  const proof = qc?.report?.propVisualEvidence;
  // Human acceptance of a failed report does not turn that AI report into visual evidence.
  if (!qc || !["passed", "warning"].includes(qc.status) || qc.report?.overall === "fail"
    || !Array.isArray(qc.report?.hardIssues) || qc.report.hardIssues.length || !proof
    || proof.version !== "prop-visual-evidence-v1" || proof.assetId !== selected.id
    || proof.assetSha256 !== selected.sha256 || proof.inputSignature !== qc.reviewSignature
    || !Array.isArray(proof.observations)) return manual;
  const overrides = new Set(manual.filter((entry) => entry.source === "preferred-frame" && entry.assetId === selected.id)
    .map((entry) => `${entry.propName}:${entry.panel}`));
  return [...manual, ...proof.observations.filter((entry) => !overrides.has(`${entry.propName}:${entry.panel}`))
    .map((entry): PropStateEvidence => ({ ...entry, source: "visual-qc", assetId: selected.id,
      assetSha256: selected.sha256, inputSignature: proof.inputSignature, checkedAt: qc.report!.checkedAt }))];
  });
}

function verifiedState(shot: Shot, name: string, expected: PropState[], panels: PropPanel[]): boolean {
  const preferredId = selectedAssets(shot.id, "image")?.id;
  return Boolean(preferredId && states(shot).some((entry) => entry.propName === name
    && expected.includes(entry.state) && panels.includes(entry.panel)
    && ["preferred-frame", "visual-qc"].includes(entry.source) && entry.assetId === preferredId));
}

function firstVideoSegment(prompt: string): string {
  const body = prompt.split("【系统自动审核修正·开始】", 1)[0] ?? prompt;
  const headers = [...body.matchAll(/【(\d+(?:\.\d+)?)[-–—~至](\d+(?:\.\d+)?)秒[^】]*】/gu)];
  if (headers.length) {
    if (Number(headers[0]![1]) !== 0) return ""; // 只有尾段的文案不是首段证据。
    return body.slice(headers[0]!.index, headers[1]?.index ?? body.length);
  }
  // 独立视频提示词不一定使用四格标题，不能把中后段动作当成开场状态。
  return body.split(/动作过程[：:]|结束画面[：:]|结尾[：:]|【(?:动作|过程|结尾|结束)[^】]*】/u, 1)[0] ?? "";
}

const FALL = /坠|掉|跌落|下落|落地|滑落|滚落/u;
const GROUND = /落在|落到|地上|地面|地板|脚边|身侧|坠地|落地|掉落|跌落/u;
const STATE_MODIFIERS = "(?:已|正|仍|开始|突然|缓缓|缓慢|逐渐|直接|从[^，。；\\n]{1,12}?|随(?:身体)?(?:失衡|晃动|震动|惯性)|被){0,4}";

function hasStateAction(text: string, name: string, action: RegExp): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 同一短句里出现道具和“落”不等于道具在落：视线落在驾驶舱上、
  // 缓冲带旁的废船落地，都不能作为道具状态因果的硬证据。
  const modifiers = STATE_MODIFIERS;
  const fall = new RegExp(`${escaped}${modifiers}(?:坠(?:落|地|入|下)|掉(?:落|下)|跌落|下落|落地|滑落|滚落)`, "u");
  const ground = new RegExp(`${escaped}${modifiers}(?:落在|落到|躺在|散落在|留在|放在|置于|摆在|位于|在)(?:[^，。；\\n]{0,12})(?:地上|地面|地板|地砖|脚边|身侧)|${escaped}${modifiers}(?:坠地|落地|掉落|跌落)|(?:地上|地面上|地板上)(?:有|放着|躺着|留着|散落着)${escaped}`, "u");
  return text.split(/[。；;，,\n]/u).some((clause) => clause.includes(name) && action.test(clause)
    && !/(?:不得|禁止|避免|不要|不应|去除|删除|不出现|不再)/u.test(clause)
    && (action === FALL ? fall : ground).test(clause));
}

function hasLandingAction(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const landing = new RegExp(`${escaped}${STATE_MODIFIERS}(?:落到|落在|散落到|散落在)`, "u");
  return hasStateAction(text, name, FALL) || text.split(/[。；;，,\n]/u).some((clause) =>
    !/(?:不得|禁止|避免|不要|不应|去除|删除|不出现|不再)/u.test(clause) && landing.test(clause));
}

function groundedDependents(shots: Shot[], sourceIndex: number, name: string): Shot[] {
  const dependents: Shot[] = [];
  let previous = shots[sourceIndex];
  for (const shot of shots.slice(sourceIndex + 1)) {
    if (!previous || !inheritsPropTimeline(shot, previous)
      || !hasStateAction(shot.keyframePanels[0]?.description ?? "", name, GROUND)) break;
    dependents.push(shot);
    previous = shot;
  }
  return dependents;
}

/** Only a boundary at this shot's FIRST frame cuts inheritance; later flashbacks do not. */
function inheritsPropTimeline(shot: Shot, previous: Shot): boolean {
  const relation = sceneRelation(shot.id);
  if (!relation || relation.previousShotId !== previous.id) return true;
  return relation.mode !== "new-scene" && !(relation.mode === "same-location"
    && relation.evidence.some((line) => /本镜 First 含明确时间跳跃或转场信号/u.test(line)));
}

function verifiedOrigin(shot: Shot | undefined, name: string, previous: boolean): boolean {
  if (!shot) return false;
  // Actual image evidence establishes an origin; mere visibility/prompt mentions do not.
  // A prop already falling in this very candidate cannot prove where its fall started.
  // Airborne states only carry an independently established previous Last into this shot.
  return verifiedState(shot, name, previous ? ["worn", "held", "in-container", "released", "airborne", "falling"]
    : ["worn", "held", "in-container"], previous
    ? ["last"] : ["first", "transition-1", "transition-2"]);
}

/** 只对具有明确状态因果的道具做硬判断；来源剧本提及不等于视觉上已经建立。 */
export function inspectPropContinuity(shotId: string, draft?: { imagePrompt?: string; videoPrompt?: string },
  options?: { includeApproved?: boolean; additionalPropNames?: string[] }): PropContinuityFinding[] {
  return withReadContext(() => {
    if (!options?.includeApproved && propContinuityApproval(shotId).approved) return [];
    return inspectPropContinuityRead(shotId, draft, options?.additionalPropNames);
  });
}

function propStateNeeds(shot: Shot, name: string, draft?: { imagePrompt?: string; videoPrompt?: string }, aliases: string[] = []) {
  const video = draft?.videoPrompt ?? shot.videoPrompt;
  const names = [name, ...aliases];
  const fall = names.some(n => hasStateAction(video, n, FALL));
  const groundedFirst = names.some(n => hasStateAction(shot.keyframePanels[0]?.description ?? "", n, GROUND)
    || hasStateAction(firstVideoSegment(video), n, GROUND)
    || Boolean(draft?.imagePrompt && hasStateAction(draft.imagePrompt.split(/右上（|右上\(/u)[0] ?? "", n, GROUND)));
  return { fall, groundedFirst };
}

/** Continuity needs entity names and registered aliases, not the library's long
 * generation prompts, image history or review metadata. Keep the same catalog
 * membership and fresh input-version invalidation with a narrow projection. */
function propContinuityCatalog(dramaId: string) {
  return requestMemo(`prop-continuity-catalog:${dramaId}`, () => all<{ id: string; entity_name: string; status: string; spec_json: string }>(
    "SELECT id,entity_name,status,spec_json FROM asset_items WHERE drama_id=? AND kind='prop' AND status<>'archived' ORDER BY category,entity_name,variant,seq", dramaId)
    .map(item => ({ id: item.id, entityName: item.entity_name, status: item.status, specJson: item.spec_json })));
}

/** Only the checkpoint's finding reasons, not the UI's downstream editing plan, are
 * cached. Return the actual prior image whose observations can change those reasons. */
export function propCheckpointEvidenceSource(shotId: string): { catalogDramaId?: string; previousShotId?: string } {
  if (propContinuityApproval(shotId).approved) return {};
  const shot = getShot(shotId), episode = shot && getEpisode(shot.episodeId);
  if (!shot || !episode) return {};
  const needsEvidence = propContinuityCatalog(episode.dramaId).some(item => {
    const name = item.entityName.trim();
    if (item.status === "archived" || name.length < 2) return false;
    const needs = propStateNeeds(shot, name, undefined, [...readAssetContinuity(item.specJson).aliases, ...localSceneAliases(shot.id, item.id)]);
    return needs.fall || needs.groundedFirst;
  });
  if (!needsEvidence) return { catalogDramaId: episode.dramaId };
  const shots = listShots(episode.id), index = shots.findIndex(candidate => candidate.id === shot.id);
  const previous = index > 0 ? shots[index - 1] : undefined;
  return { catalogDramaId: episode.dramaId,
    previousShotId: previous && inheritsPropTimeline(shot, previous) ? previous.id : undefined };
}

function inspectPropContinuityRead(shotId: string, draft?: { imagePrompt?: string; videoPrompt?: string }, additionalPropNames: string[] = []): PropContinuityFinding[] {
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  if (!shot || !episode) return [];
  const shots = listShots(episode.id);
  const index = shots.findIndex((candidate) => candidate.id === shot.id);
  const adjacent = index > 0 ? shots[index - 1] : undefined;
  const items = propContinuityCatalog(episode.dramaId);
  const names = [...new Set([...items
    .map((item) => item.entityName.trim()), ...additionalPropNames.map(name => name.trim())].filter((name) => name.length >= 2))];
  const results: PropContinuityFinding[] = [];
  const video = draft?.videoPrompt ?? shot.videoPrompt;
  const firstSegment = firstVideoSegment(video);
  let previous: Shot | undefined;
  let previousResolved = false;
  for (const name of names) {
    const aliases = items.filter(item => item.entityName.trim() === name)
      .flatMap(item => [...readAssetContinuity(item.specJson).aliases, ...localSceneAliases(shot.id, item.id)]);
    const { fall, groundedFirst } = propStateNeeds(shot, name, draft, aliases);
    const firstPanel = shot.keyframePanels[0]?.description ?? "";
    // No state transition for this prop: no image/QC/dependency traversal is needed.
    if (!fall && !groundedFirst) continue;
    if (!previousResolved) {
      previous = adjacent && inheritsPropTimeline(shot, adjacent) ? adjacent : undefined;
      previousResolved = true;
    }
    const ownOrigin = fall && verifiedOrigin(shot, name, false);
    const previousOrigin = (fall || groundedFirst) && verifiedOrigin(previous, name, true);
    const previousGround = Boolean(groundedFirst && previous && verifiedState(previous, name, ["on-ground"], ["last"]));
    const previousFalling = Boolean(groundedFirst && previous && verifiedState(previous, name, ["released", "airborne", "falling"], ["last"]));
    // A shown container/hand may release a prop at the new first frame. Static ground placement
    // alone does not establish that movement, while already falling props may naturally land.
    const explicitLanding = groundedFirst && hasLandingAction(firstPanel + "\n" + firstSegment, name);
    const missingOrigin = fall && !ownOrigin && !previousOrigin;
    const missingHandoff = groundedFirst && previous && !previousGround && !previousFalling && !(previousOrigin && explicitLanding);
    if (!missingOrigin && !missingHandoff) continue;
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
    if (missingOrigin) {
      results.push({ ...base, id: `${shot.id}:${name}:fall`, kind: "fall-without-origin",
        reason: `「${name}」在视频提示词中坠落，但本镜或同一时空上一镜的优选画面没有有效的佩戴、持有、容器内或释放/下落状态证据；不能仅因剧本提及、道具可见或资产已入库就生成坠地动作。` });
    }
    if (missingHandoff) {
      results.push({ ...base, id: `${shot.id}:${name}:handoff`, kind: "ground-without-handoff",
        reason: `首格/首段把「${name}」放在地上，但同一时空上一镜的优选尾格缺少已落地或可自然转为落地的有效状态证据；新时空按独立出场核验。` });
    }
  }
  return results;
}

export type PropEvidenceAuditTarget = { shotId: string; assetId: string; inputSignature: string; propNames: string[] };

/** Legacy accepted images have no structured observations. Re-audit their original files, never
 * manufacture proof from the old prose or regenerate images. The scheduler owns retry budgets. */
export function propEvidenceAuditTargets(shotId: string): PropEvidenceAuditTarget[] {
  const targets = new Map<string, PropEvidenceAuditTarget>();
  for (const finding of inspectPropContinuity(shotId)) {
    const candidates = [finding.previousShotId,
      ...(finding.kind === "fall-without-origin" ? [finding.shotId] : [])].filter((id): id is string => Boolean(id));
    for (const candidateId of candidates) {
      const asset = selectedAssets(candidateId, "image");
      if (!asset) continue;
      const qc = getKeyframeImageQc(asset.id);
      // A completed current observation pass that found no origin is real missing evidence,
      // not a reason to repeatedly ask the model until it invents an origin.
      if (qc?.status === "failed" || (["passed", "warning"].includes(qc?.status ?? "") && qc?.report?.propVisualEvidence)) continue;
      const existing = targets.get(asset.id);
      if (existing) { if (!existing.propNames.includes(finding.propName)) existing.propNames.push(finding.propName); }
      else targets.set(asset.id, { shotId: candidateId, assetId: asset.id,
        inputSignature: qc?.reviewSignature ?? "", propNames: [finding.propName] });
    }
  }
  return [...targets.values()];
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
  // Only explicitly registered aliases are identities; never guess by substring
  // (e.g. 密信 and 密报 may intentionally be different props).
  const names = [item.entityName, ...readAssetContinuity(item.specJson).aliases].filter(Boolean);
  const unsupported = referencingShots(itemId).filter((ref) => {
    const shot = getShot(ref.shotId);
    if (!shot || propContinuityApproval(shot.id).approved) return false;
    if (mountedPropIntroductionApproved(shot.id, itemId)) return false;
    if (localSceneBindings(shot.id).some(binding => binding.kind === "prop" && binding.currentQuote
      && binding.itemIds.includes(itemId))) return false; // Current exact-quote introduction with an independently validated receipt.
    return ![...names, ...localSceneAliases(shot.id, itemId)].some(name => shot.prompt.includes(name)
      || shot.keyframePrompt.includes(name)
      || shot.keyframePanels.some((panel) => panel.description.includes(name)))
      && !states(shot).some((entry) => entry.propName === item.entityName
        && entry.assetId === selectedAssets(shot.id, "image")?.id);
  });
  return unsupported.length ? { shotIds: unsupported.map((ref) => ref.shotId), shotCodes: unsupported.map((ref) => ref.code),
    reason: `「${item.entityName}」已挂载到 ${unsupported.map((ref) => ref.code).join("、")}，但这些镜头的确认分镜/关键帧规划均未建立其出场；请先确认这是关键剧情道具还是误挂，再生成资产。` } : null;
}

/** Expose introduction-only blocks too: they have no fall/ground finding and may
 * have no ledger entry, but must still have a visible human decision route. */
export function propIntroductionIssues(shotId: string) {
  return listShotAssetRefs(shotId).flatMap(ref => {
    const issue = propAssetStoryIssue(ref.itemId);
    return issue?.shotIds.includes(shotId) ? [{ itemId: ref.itemId,
      propName: ref.item?.entityName ?? "", reason: issue.reason }] : [];
  });
}

/** 共享道具只需有一个合法用途即可准备；冲突镜头仍由逐镜闸门拦截。
 * 不按同名实体跨镜封禁，更不能把被过滤掉的草稿计成已准备完成。 */
export function propAssetPreparationIssue(itemId: string, shotIds?: Set<string>):
  { code: "PROP_STORY_INTRODUCTION_UNCONFIRMED" | "PROP_STORY_CONTINUITY_BLOCKED"; reason: string;
    shots: Array<{ shotId: string; code: string; title: string }> } | null {
  const item = getAssetItem(itemId);
  if (!item || item.kind !== "prop") return null;
  const refs = referencingShots(itemId).filter((ref) => !shotIds || shotIds.has(ref.shotId));
  if (!refs.length) return null; // 独立资产库的设计操作不要求先挂载镜头。
  const unsupported = new Set(propAssetStoryIssue(itemId)?.shotIds ?? []);
  const blocked = refs.filter((ref) => unsupported.has(ref.shotId)
    || inspectPropContinuity(ref.shotId).some((finding) => finding.propName === item.entityName));
  if (blocked.length < refs.length) return null;
  const hasUnsupported = blocked.some((ref) => unsupported.has(ref.shotId));
  return { code: hasUnsupported ? "PROP_STORY_INTRODUCTION_UNCONFIRMED" : "PROP_STORY_CONTINUITY_BLOCKED",
    shots: blocked.map(ref => ({ shotId: ref.shotId, code: ref.code, title: ref.title })),
    reason: `「${item.entityName}」在 ${blocked.map((ref) => ref.code).join("、")} 的出场名称或状态依据待确认。这是本系统的剧情检查，并非生图平台风控。可人工特批对应分镜，或在资产别名中登记确认过的同一实体名称后重新检查。` };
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
  if (!PROP_STATES.includes(input.state)) return { ok: false, error: "请选择有效的道具状态" };
  if (["worn", "held"].includes(input.state) && !input.holder?.trim()) return { ok: false, error: "佩戴或持有状态必须记录人物" };
  if (!input.note.trim()) return { ok: false, error: "请记录画面证据和所在格，不能只点确认" };
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const evidence: PropStateEvidence = { propName: input.propName, state: input.state,
    holder: input.holder?.trim() ?? "", source: "preferred-frame", assetId: input.assetId, panel: input.panel,
    note: input.note.trim(), checkedAt: nowIso() };
  // 一张 2×2 优选图可同时记录首格佩戴与尾格落地，不能互相覆盖。
  const manual = fromJson<{ propContinuity?: PropStateEvidence[] }>(shot.specJson, {}).propContinuity ?? [];
  spec.propContinuity = [...manual.filter((entry) =>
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

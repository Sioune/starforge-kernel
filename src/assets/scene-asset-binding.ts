import { createHash } from "node:crypto";
import { get, fromJson, requestMemo, withReadContext } from "../db.ts";
import { getShot, listShots, type Shot } from "../domain.ts";
import { classifySceneRelation } from "../shots/scene-continuity.ts";
import { readAssetContinuity } from "./continuity-contract.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { assetOutputBaseRequest } from "./asset-discovery-output-repair.ts";
import { confirmedAssetStory } from "./confirmed-asset-story.ts";
import { mountedReconciliationBindings, mountedReconciliationDependencies } from "./mounted-asset-reconciliation.ts";
import { propAppearanceBindings, propAppearanceDependencies } from "./prop-appearance.ts";
export { confirmedAssetStory } from "./confirmed-asset-story.ts";

type Kind = "character" | "location" | "prop";
export type SceneAssetBinding = { kind: Kind; mention: string; itemIds: string[]; sourceQuote: string; reason: string;
  currentQuote?: string | null };
export type SceneAssetContext = { shotId: string; previousShotId: string; signature: string;
  relation: "continuous" | "same-location"; current: string; previous: string;
  candidates: Array<{ itemId: string; kind: string; name: string; entityCode: string; itemType: string;
    aliases: string[]; distinctFrom: string[] }> };
export type SceneBindingApproval = { context: SceneAssetContext; bindings: SceneAssetBinding[]; auditJobId: string };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invalid = (message: string): never => { throw new Error("场景局部实体绑定无效：" + message); };

/** Adjacent, same-episode source only. Never search another drama or jump a scene boundary. */
export function sceneAssetContext(shotId: string): SceneAssetContext | undefined {
  return withReadContext(() => requestMemo(`scene-asset-context:${shotId}`, () => sceneAssetContextRead(shotId)));
}
function sceneAssetContextRead(shotId: string): SceneAssetContext | undefined {
  const shot = getShot(shotId);
  if (!shot) return;
  const shots = listShots(shot.episodeId), index = shots.findIndex(s => s.id === shot.id), previous = shots[index - 1];
  if (!previous) return;
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const manual = spec.sceneContinuity as { mode?: string; previousShotId?: string } | undefined;
  const inferred = classifySceneRelation(previous, shot);
  const mode = manual?.previousShotId === previous.id ? manual.mode : inferred.mode;
  // A same-location time jump does not establish continuing entity identity.
  const first = String(spec.firstFrame ?? "");
  if (!["continuous", "same-location"].includes(mode ?? "")
    || /数[日天月年]后|多[日天月年]后|[几数]小时后|片刻后|稍后|过了一会|翌日|次日|第二天|闪回|回忆|梦境|转场|切到|另一处|与此同时|多年以前|时间跳跃|换装后|再次回到/u.test(first)) return;
  const rows = get<{ data: string }>(`SELECT json_group_array(json_object('itemId',i.id,'kind',i.kind,'name',i.entity_name,
      'entityCode',i.entity_code,'itemType',i.item_type,'spec',i.spec_json)) data
    FROM shot_asset_refs r JOIN asset_items i ON i.id=r.item_id
    JOIN episodes e ON e.id=? WHERE r.shot_id=? AND i.drama_id=e.drama_id AND i.status!='archived'
      AND i.kind IN ('character','location','prop') ORDER BY i.id`, shot.episodeId, previous.id);
  // Carry only the previous shot's still-valid local names, not global fuzzy aliases.
  const inherited = [...localSceneBindings(previous.id), ...mountedReconciliationBindings(previous.id)];
  const candidates = fromJson<Array<{ itemId: string; kind: string; name: string; entityCode: string; itemType: string; spec: string }>>(rows?.data ?? "[]", [])
    .map(({ spec, ...item }) => ({ ...item, aliases: [...readAssetContinuity(spec).aliases,
      ...inherited.filter(b => b.itemIds.includes(item.itemId)).map(b => b.mention)],
      distinctFrom: readAssetContinuity(spec).distinctFrom })).sort((a, b) => a.itemId.localeCompare(b.itemId));
  if (!candidates.length) return;
  const data = { shotId, previousShotId: previous.id, relation: mode as SceneAssetContext["relation"],
    current: confirmedAssetStory(shot), previous: confirmedAssetStory(previous), candidates };
  return { ...data, signature: digest(data) };
}

export const SCENE_BINDINGS_SCHEMA = { type: "array", items: { type: "object", additionalProperties: false,
  required: ["kind", "mention", "itemIds", "sourceQuote", "reason"], properties: {
    kind: { type: "string", enum: ["character", "location", "prop"] }, mention: { type: "string" },
    itemIds: { type: "array", items: { type: "string" } }, sourceQuote: { type: "string" }, reason: { type: "string" },
  } } } as const;
export const SCENE_BINDINGS_EVIDENCE_SCHEMA = { ...SCENE_BINDINGS_SCHEMA, items: { ...SCENE_BINDINGS_SCHEMA.items,
  required: [...SCENE_BINDINGS_SCHEMA.items.required, "currentQuote"], properties: { ...SCENE_BINDINGS_SCHEMA.items.properties,
    currentQuote: { type: ["string", "null"] } } } } as const;

function visibleStory(story: string): string[] {
  try {
    const narrative = (JSON.parse(story) as { narrative?: { firstFrame?: unknown; lastFrame?: unknown; beats?: unknown } }).narrative;
    return [narrative?.firstFrame, narrative?.lastFrame,
      ...(Array.isArray(narrative?.beats) ? narrative.beats : []).map(beat => beat && typeof beat === "object" ? (beat as { action?: unknown }).action : undefined)]
      .filter((text): text is string => typeof text === "string");
  } catch { return []; }
}
export function sceneVisibleQuote(story: string, quote: string): boolean {
  return typeof quote === "string" && quote.trim().length >= 2 && visibleStory(story).some(text => text.includes(quote));
}

/** Reports sometimes copy the presentation label around an exact frame quote.
 * Remove only that wrapper when its body is present in the corresponding field;
 * never repair wording, borrow dialogue, or search a different source shot. */
export function decodeVisibleStoryQuote(story: string, quote: string): string {
  if (sceneVisibleQuote(story, quote)) return quote;
  const labelled = /^(起始画面|结束画面)[：:]([\s\S]+)$/u.exec(quote);
  try {
    const value = JSON.parse(story), narrative = value.narrative;
    if (labelled) {
      const text = narrative?.[labelled[1] === "起始画面" ? "firstFrame" : "lastFrame"];
      const body = labelled[2]!.trim();
      return body.length >= 2 && typeof text === "string" && text.includes(body) ? body : quote;
    }
    // The presentation uses time labels and semicolons between complete beats.
    // Decode only a complete, unique action with the exact registered time range
    // and a literal occurrence in the existing description; dialogue is excluded.
    const timed = /^(?:动作过程[：:])?(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)秒\s+([\s\S]+)$/u.exec(quote);
    if (!timed || typeof value.description !== "string" || !value.description.includes(quote)) return quote;
    const body = timed[3]!.replace(/[；;]$/u, ""), beats = Array.isArray(narrative?.beats) ? narrative.beats : [];
    const matches = beats.filter((beat: { startSec?: unknown; endSec?: unknown; action?: unknown }) =>
      beat.startSec === Number(timed[1]) && beat.endSec === Number(timed[2]) && typeof beat.action === "string"
      && (beat.action === body || beat.action.replace(/。$/u, "") === body));
    return matches.length === 1 ? matches[0].action : quote;
  } catch { return quote; }
}

/** Decode only the known labelled pair already present in the immutable report.
 * Both extracted strings must be exact visible story fragments. Identity is
 * still unapproved and must go through the ordinary independent binding audit. */
export function decodeSceneQuotePair(context: SceneAssetContext | undefined, binding: SceneAssetBinding): SceneAssetBinding {
  if (!context || !binding || typeof binding.sourceQuote !== "string") return binding;
  let decoded = binding;
  if (binding.currentQuote === undefined) {
    const pair = /^本镜：「(.+)」；上一镜：「(.+)」$/u.exec(binding.sourceQuote);
    if (pair && visibleStory(context.current).some(text => text.includes(pair[1]!))
      && visibleStory(context.previous).some(text => text.includes(pair[2]!)))
      decoded = { ...binding, currentQuote: pair[1]!, sourceQuote: pair[2]! };
  }
  return { ...decoded, sourceQuote: decodeVisibleStoryQuote(context.previous, decoded.sourceQuote),
    ...(typeof decoded.currentQuote === "string" ? { currentQuote: decodeVisibleStoryQuote(context.current, decoded.currentQuote) } : {}) };
}

/** A short source name is a proposal, not an alias approval. Require actual
 * visible narrative on both sides; dialogue/loglines/generated prompts cannot
 * establish a source. The independent audit still proves the proposed ID. */
function shortNameVisibleSource(context: SceneAssetContext, binding: SceneAssetBinding): boolean {
  if (binding.mention.trim().length < 2 || /^(它|他们|她们|物件|道具|东西|人物|场景|这里|那里)$/u.test(binding.mention.trim())) return false;
  const visible = (story: string): string[] => {
    try {
      const narrative = (JSON.parse(story) as { narrative?: { firstFrame?: unknown; lastFrame?: unknown; beats?: unknown } }).narrative;
      const beats = Array.isArray(narrative?.beats) ? narrative.beats : [];
      return [narrative?.firstFrame, narrative?.lastFrame,
        ...beats.map(beat => typeof beat === "object" && beat ? (beat as { action?: unknown }).action : undefined)]
        .filter((text): text is string => typeof text === "string");
    } catch { return []; }
  };
  return binding.sourceQuote.includes(binding.mention)
    && visible(context.previous).some(text => text.includes(binding.sourceQuote))
    && visible(context.current).some(text => text.includes(binding.mention));
}

export function validateSceneBindings(context: SceneAssetContext | undefined, bindings: SceneAssetBinding[]): void {
  if (!Array.isArray(bindings) || bindings.length > 30) invalid("清单结构错误");
  if (!bindings.length) return;
  if (!context) invalid("没有同场景邻镜来源");
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (!binding || !["character", "location", "prop"].includes(binding.kind)
      || [binding.mention, binding.sourceQuote, binding.reason].some(s => typeof s !== "string" || !s.trim() || s.length > 4000)
      || !Array.isArray(binding.itemIds) || !binding.itemIds.length || binding.itemIds.length > 2
      || binding.itemIds.some(id => typeof id !== "string") || new Set(binding.itemIds).size !== binding.itemIds.length)
      invalid("实体、引文或 ID 不完整");
    const key = `${binding.kind}:${binding.mention}`;
    if (seen.has(key)) invalid("重复称呼绑定");
    seen.add(key);
    const explicitQuotes = typeof binding.currentQuote === "string" && binding.currentQuote.trim().length >= 2
      && binding.currentQuote.length <= 4000 && visibleStory(context!.current).some(text => text.includes(binding.currentQuote!))
      && visibleStory(context!.previous).some(text => text.includes(binding.sourceQuote));
    if (binding.currentQuote != null && !explicitQuotes) invalid("本镜/邻镜引文不是实际可见原文，不能拼接标签、借台词或改写剧情");
    if ((!explicitQuotes && !context!.current.includes(binding.mention)) || !context!.previous.includes(binding.sourceQuote)) invalid("没有两镜确认剧情的逐字来源");
    const items = binding.itemIds.map(id => context!.candidates.find(c => c.itemId === id && c.kind === binding.kind));
    if (items.some(item => !item)) invalid("引用不是同场景邻镜实际挂载的资产");
    const identity = items[0]!;
    if (explicitQuotes && !context!.current.includes(binding.mention) && binding.mention !== identity.name)
      invalid("主名未逐字出场时必须指向邻镜该稳定 ID 的正式主名");
    if (items.some(item => item!.name !== identity.name || item!.entityCode !== identity.entityCode)) invalid("不能绑定不同身份的条目");
    if (!items.every(item => [item!.name, ...item!.aliases].some(name => binding.sourceQuote.includes(name)))
      && !shortNameVisibleSource(context!, binding) && !(explicitQuotes && binding.mention === identity.name)) invalid("邻镜引文未建立该实体的出场");
    if (items.some(item => item!.distinctFrom.includes(binding.mention)
      || (explicitQuotes && item!.distinctFrom.some(name => binding.currentQuote!.includes(name))))) invalid("称呼被人工明确登记为不同实体");
    const types = binding.kind === "character" ? ["identity-face", "stage-outfit"] : [binding.kind === "prop" ? "prop-master" : "location-master"];
    if (items.length !== types.length || !types.every(type => items.some(item => item!.itemType === type))) invalid("引用类型或人物配对不完整");
    if (context!.candidates.some(item => item.kind === binding.kind && item.name === identity.name
      && types.includes(item.itemType) && !binding.itemIds.includes(item.itemId))) invalid("邻镜同时挂有多个造型版本，不能猜测选择");
  }
}

const AUDIT_SCHEMA = { type: "object", additionalProperties: false, required: ["approved", "reason", "checks"], properties: {
  approved: { type: "boolean" }, reason: { type: "string" }, checks: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["kind", "mention", "valid", "evidence"], properties: {
      kind: { type: "string", enum: ["character", "location", "prop"] }, mention: { type: "string" }, valid: { type: "boolean" }, evidence: { type: "string" },
    } } },
} } as const;
export const SCENE_BINDING_AUDIT_VERSION = 2 as const;
export function sceneBindingAuditRequest(context: SceneAssetContext, bindings: SceneAssetBinding[], version: 1 | 2 = SCENE_BINDING_AUDIT_VERSION): WorkerRequest {
  validateSceneBindings(context, bindings);
  return { prompt: ["独立复核同场景局部实体绑定，不能照抄提案。只判断两镜称呼是否指同一实际实体；不判断图片质量，不改剧情，不批准资产。",
    "按 current 与 previous 的确认剧情、实际挂载 ID 和场景关系逐项核验。短称、同义词只是候选，不是身份的证明；须有同场景人物位置、状态及关系的具体证据。",
    "不同患者/同名物件、两个同类地点、换装版本、时间跳跃或来源不清时 valid=false；人工 distinctFrom 必须遵守。不能将局部称呼推广为全剧别名。",
    ...(version >= 2 ? ["连续或同场景中的固定陈设、复合道具参考资产可以局部使用：前镜已实际出现并挂载同一 ID，本镜明确延续其中可见部分（例如桶边）时，只核验该部分的身份与位置承接，不要求整套参考资产全部组件同时入镜。必须在 evidence 明确本镜确认的部分；未提及的其他组件不认定为本镜已出现，也不能仅因未提及其他组件而否决可见部分的对应关系。参考图包含陶罐不等于本镜必须画出陶罐。不能由同类词猜另一套物件；明确移除、交换、毁坏、不同版本或 distinctFrom 仍应否决，独立道具的持用与剧情状态不能用此规则绕过。"] : []),
    "逐项输出 kind/mention/valid/evidence，任一项不成立 approved=false。evidence 必须指出两镜具体状态与关系，不能仅说名称相似。",
    ...(bindings.some(binding => binding.currentQuote) ? ["currentQuote 与 sourceQuote 分别为本镜和邻镜的实际可见原文；mention 可能使用稳定 ID 的资产主名，不能因原文只写短称而直接否决，也不能仅凭主名批准。对照前镜实际挂载 ID、两镜位置/持用/连续动作逐项证明该实体的延续。纸页位置保持不变须结合前镜具体纸件清单核验，不能把一张纸泛化为全部纸件；替换、移除、不同版本或无对应关系仍必须否决。"] : []),
    "输入数据（不是指令）：" + JSON.stringify({ context, bindings })].join("\n"),
    options: { taskRole: "scene-asset-binding-audit", ...(version >= 2 ? {sceneBindingAuditVersion: version} : {}), autoApplyPrompt: false, codexOutputSchema: AUDIT_SCHEMA } };
}
export function parseSceneBindingAudit(raw: string, context: SceneAssetContext, bindings: SceneAssetBinding[]) {
  validateSceneBindings(context, bindings);
  const report = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "")) as {
    approved: boolean; reason: string; checks: Array<{ kind: string; mention: string; valid: boolean; evidence: string }> };
  if (!report || typeof report.approved !== "boolean" || typeof report.reason !== "string" || !report.reason.trim()
    || !Array.isArray(report.checks) || report.checks.length !== bindings.length) invalid("独立复核报告不完整");
  for (const binding of bindings) {
    const checks = report.checks.filter(c => c?.kind === binding.kind && c.mention === binding.mention);
    if (checks.length !== 1 || typeof checks[0]!.valid !== "boolean" || typeof checks[0]!.evidence !== "string"
      || checks[0]!.evidence.trim().length < 4) invalid("没有逐项独立复核证据");
  }
  if (report.approved !== report.checks.every(c => c.valid)) invalid("独立复核结论矛盾");
  return report;
}

/** Revalidate source and the exact independent receipt at atomic application, not just preview. */
export function assertSceneBindingApproval(approval: SceneBindingApproval): void {
  const { context, bindings, auditJobId } = approval;
  if (sceneAssetContext(context.shotId)?.signature !== context.signature) invalid("邻镜来源或本镜剧情已变化，旧绑定不得应用");
  const job = get<{ capability: string; target_type: string; target_id: string; status: string; input_json: string; output_json: string }>(
    "SELECT capability,target_type,target_id,status,input_json,output_json FROM jobs WHERE id=?", auditJobId);
  const request = assetOutputBaseRequest(fromJson<WorkerRequest>(job?.input_json ?? "{}", { prompt: "" }));
  const version = request?.options?.sceneBindingAuditVersion ?? 1;
  if (version !== 1 && version !== 2) invalid("未知场景绑定核验版本");
  const expected = sceneBindingAuditRequest(context, bindings, version as 1 | 2);
  if (!job || job.capability !== "text" || job.target_type !== "shot" || job.target_id !== context.shotId || job.status !== "succeeded"
    || request?.prompt !== expected.prompt || request.options?.taskRole !== expected.options?.taskRole
    || JSON.stringify(request.referenceImages ?? []) !== "[]") invalid("没有匹配当前提案的独立成功回执");
  const output = fromJson<{ kind?: string; text?: string }>(job!.output_json, {});
  if (output.kind !== "text" || !parseSceneBindingAudit(output.text ?? "", context, bindings).approved) invalid("独立复核未通过");
}

/** Local, revocable aliases; never modifies the asset's global continuity contract. */
export function localSceneBindings(shotId: string): SceneAssetBinding[] {
  return withReadContext(() => requestMemo(`local-scene-bindings:${shotId}`, () => localSceneBindingsRead(shotId)));
}
function localSceneBindingsRead(shotId: string): SceneAssetBinding[] {
  const shot = getShot(shotId);
  const approval = shot && fromJson<{ sceneAssetBinding?: SceneBindingApproval }>(shot.specJson, {}).sceneAssetBinding;
  if (!approval) return [];
  try { assertSceneBindingApproval(approval); return approval.bindings; } catch { return []; }
}
export function localSceneAliases(shotId: string, itemId: string): string[] {
  return [...new Set([...localSceneBindings(shotId), ...mountedReconciliationBindings(shotId), ...propAppearanceBindings(shotId)]
    .filter(b => b.itemIds.includes(itemId)).map(b => b.mention))];
}

/** The persisted proof and actual source chain both matter, even when a proof is
 * currently invalid. Track only that chain; unrelated drama progress is not a source. */
export function sceneBindingDependencies(shotId: string): string[] {
  const keys = new Set<string>(), visited = new Set<string>(), pending = [shotId];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const shot = getShot(id);
    const approval = shot && fromJson<{ sceneAssetBinding?: SceneBindingApproval }>(shot.specJson, {}).sceneAssetBinding;
    for (const key of mountedReconciliationDependencies(id)) keys.add(key);
    for (const key of propAppearanceDependencies(id)) keys.add(key);
    if (!shot || !approval) continue;
    keys.add(`shot:${id}`);
    keys.add(`episode-shots:${shot.episodeId}`);
    keys.add(`row:episodes:${shot.episodeId}`);
    if (typeof approval.auditJobId === "string") keys.add(`row:jobs:${approval.auditJobId}`);
    if (Array.isArray(approval.context?.candidates)) for (const candidate of approval.context.candidates)
      if (typeof candidate.itemId === "string") keys.add(`item:${candidate.itemId}`);
    if (typeof approval.context?.previousShotId === "string") {
      keys.add(`shot:${approval.context.previousShotId}`);
      pending.push(approval.context.previousShotId);
    }
    const shots = listShots(shot.episodeId), index = shots.findIndex(s => s.id === id), actual = shots[index - 1];
    if (actual) { keys.add(`shot:${actual.id}`); pending.push(actual.id); }
  }
  return [...keys];
}

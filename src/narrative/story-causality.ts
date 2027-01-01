import { createHash } from "node:crypto";
import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { getEpisode, listShots, type Episode, type Shot } from "../domain.ts";

/**
 * 剧情因果计划：把“观众必须理解什么、人物为什么这样决定、结果如何”显式落库。
 * 每个节点都必须能定位到镜头与时间/声画证据；支持多个镜头对应一个节点、一个镜头承载多个节点。
 * 计划以原剧本和现有分镜指纹做版本校验，过期后必须重新核对，不悄悄沿用旧判断。
 */
export type CausalityNodeKind =
  | "goal" | "obstacle" | "trigger" | "decision" | "reaction" | "outcome" | "fact" | "suspense";

export type CausalityCue = {
  shotCode: string;
  startSec?: number;
  endSec?: number;
  /** 声画证据：观众在画面/台词/声音中能看到或听到什么。 */
  evidence: string;
};

export type CausalityNode = {
  id: string;
  kind: CausalityNodeKind;
  sceneId?: string;
  character?: string;
  summary: string;
  /** 原剧本依据（逐字片段）；派生旧数据时留空并标记待核对。 */
  sourceQuote?: string;
  cues: CausalityCue[];
  /** 前置因果节点 ID；用于先果后因、遗漏与依赖检查。 */
  prerequisites: string[];
  intentionalSuspense?: boolean;
  suspenseReason?: string;
  /** trigger/decision 默认要求有可见反应；显式 false 可关闭。 */
  expectsReaction?: boolean;
  derived?: boolean;
  verification?: "confirmed" | "pending";
};

export type CausalityScene = {
  id: string;
  order: number;
  title: string;
  summary: string;
  sourceQuote?: string;
  shotCodes: string[];
};

export type StoryCausalityPlan = {
  version: 1;
  scenes: CausalityScene[];
  nodes: CausalityNode[];
  derived: boolean;
  needsReview: boolean;
  warnings: string[];
};

export type CausalityIssueCode =
  | "MISSING_NODE"
  | "MISSING_SHOT_REFERENCE"
  | "MISSING_PREREQUISITE"
  | "SELF_DEPENDENCY"
  | "DEPENDENCY_CYCLE"
  | "DUPLICATE_NODE_ID"
  | "DUPLICATE_SCENE_ID"
  | "EFFECT_BEFORE_CAUSE"
  | "MISSING_REACTION"
  | "SOURCE_EVIDENCE_MISMATCH"
  | "ORIGINAL_DIALOGUE_MISSING"
  | "PENDING_REVIEW"
  | "PLAN_STALE";

export type CausalityIssue = {
  code: CausalityIssueCode;
  severity: "error" | "warning";
  nodeId?: string;
  sceneId?: string;
  shotCode?: string;
  timeSec?: number;
  message: string;
  suggestion?: string;
};

export type CausalityPlanStatus = "missing" | "pending" | "confirmed" | "stale";

export type CausalityReview = {
  plan: StoryCausalityPlan;
  status: CausalityPlanStatus;
  stale: boolean;
  staleReasons: string[];
  derived: boolean;
  sourceHash: string;
  shotsHash: string;
  issues: CausalityIssue[];
  sourceScriptAvailable: boolean;
  shotCount: number;
  revision: number;
  updatedAt: string | null;
  // 派生自现有分镜时 updatedAt 为空；持久化后为 ISO 时间。
};

const NODE_KINDS = new Set<CausalityNodeKind>(["goal", "obstacle", "trigger", "decision", "reaction", "outcome", "fact", "suspense"]);

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(asString).filter(Boolean) : [];
}

function finiteTime(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

export function causalitySourceHash(episode: Pick<Episode, "sourceScript" | "synopsis">): string {
  return createHash("sha256")
    .update(`${episode.sourceScript ?? ""}\n\u0000\n${episode.synopsis ?? ""}`)
    .digest("hex");
}

export function causalityShotsHash(
  shots: (Pick<Shot, "id" | "code" | "title" | "durationMs" | "specJson"> & { ord?: number })[],
): string {
  // 分镜顺序本身也会改变叙事时序，必须和镜头内容一起进入版本指纹。
  const payload = shots.map((shot, index) => ({
    position: index,
    ord: typeof shot.ord === "number" ? shot.ord : index,
    id: shot.id,
    code: shot.code,
    title: shot.title,
    durationMs: shot.durationMs,
    specJson: shot.specJson ?? "",
  }));
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function emptyCausalityPlan(): StoryCausalityPlan {
  return { version: 1, scenes: [], nodes: [], derived: false, needsReview: true, warnings: [] };
}

/** 将模型输出/手工输入/旧数据统一为稳定结构，不擅自丢弃已有 ID。 */
export function normalizeCausalityPlan(raw: unknown, defaults: Partial<StoryCausalityPlan> = {}): StoryCausalityPlan {
  const source = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const planDerived = source.derived === true || defaults.derived === true;
  const rawScenes = Array.isArray(source.scenes) ? source.scenes : [];
  const scenes: CausalityScene[] = rawScenes.map((item, index) => {
    const scene = item && typeof item === "object" ? item as Record<string, unknown> : {};
    return {
      id: asString(scene.id) || `scene-${index + 1}`,
      order: Number.isFinite(Number(scene.order)) ? Number(scene.order) : index + 1,
      title: asString(scene.title) || `场次 ${index + 1}`,
      summary: asString(scene.summary),
      ...(asString(scene.sourceQuote) ? { sourceQuote: asString(scene.sourceQuote) } : {}),
      shotCodes: asStringArray(scene.shotCodes ?? scene.shots),
    };
  });
  const rawNodes = Array.isArray(source.nodes) ? source.nodes : [];
  const nodes: CausalityNode[] = [];
  const usedIds = new Set<string>();
  rawNodes.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const node = item as Record<string, unknown>;
    const rawKind = asString(node.kind) as CausalityNodeKind;
    const kind: CausalityNodeKind = NODE_KINDS.has(rawKind) ? rawKind : "fact";
    const explicitId = asString(node.id);
    let id = explicitId || `node-${index + 1}`;
    // 只给缺失 ID 的节点补唯一默认值；显式重复 ID 原样保留，交由审查报错而不是悄悄改名。
    if (!explicitId) {
      while (usedIds.has(id)) id = `${id}-${index + 1}`;
    }
    usedIds.add(id);
    const rawCues = Array.isArray(node.cues) ? node.cues : Array.isArray(node.evidence) ? node.evidence : [];
    const cues: CausalityCue[] = rawCues.flatMap((cueItem) => {
      if (!cueItem || typeof cueItem !== "object") return [];
      const cue = cueItem as Record<string, unknown>;
      const shotCode = asString(cue.shotCode ?? cue.shot) || (Array.isArray(node.shotCodes) ? "" : "");
      if (!shotCode) return [];
      const startSec = finiteTime(cue.startSec);
      const endSec = finiteTime(cue.endSec);
      return [{
        shotCode,
        ...(startSec !== undefined ? { startSec } : {}),
        ...(endSec !== undefined ? { endSec } : {}),
        evidence: asString(cue.evidence ?? cue.audioVisualEvidence ?? node.evidence),
      } satisfies CausalityCue];
    });
    // 兼容更简洁的模型输出：node.shotCodes + 单一 evidence 文本，转成多对多 cues。
    if (cues.length === 0 && Array.isArray(node.shotCodes ?? node.shots)) {
      const codes = asStringArray(node.shotCodes ?? node.shots);
      const evidence = asString(node.audioVisualEvidence ?? node.evidence ?? node.summary);
      codes.forEach((shotCode) => cues.push({ shotCode, evidence }));
    }
    const intentionalSuspense = node.intentionalSuspense === true || kind === "suspense";
    const nodeDerived = planDerived || node.derived === true;
    // 自动派生的节点一律视为未审；正式节点未被显式标为 pending 时保持兼容默认。
    const verification = nodeDerived ? "pending"
      : node.verification === "pending" ? "pending" : "confirmed";
    nodes.push({
      id,
      kind,
      ...(asString(node.sceneId) ? { sceneId: asString(node.sceneId) } : {}),
      ...(asString(node.character) ? { character: asString(node.character) } : {}),
      summary: asString(node.summary),
      ...(asString(node.sourceQuote) ? { sourceQuote: asString(node.sourceQuote) } : {}),
      cues,
      prerequisites: asStringArray(node.prerequisites ?? node.dependsOn),
      ...(intentionalSuspense ? { intentionalSuspense: true } : {}),
      ...(asString(node.suspenseReason) ? { suspenseReason: asString(node.suspenseReason) } : {}),
      ...(node.expectsReaction === false ? { expectsReaction: false } : node.expectsReaction === true ? { expectsReaction: true } : {}),
      ...(nodeDerived ? { derived: true } : {}),
      verification,
    });
  });
  const derived = planDerived;
  const needsReview = source.needsReview === true || defaults.needsReview === true
    || derived || nodes.some((node) => node.verification !== "confirmed") || nodes.length === 0;
  const warnings = asStringArray(source.warnings);
  return {
    version: 1,
    scenes,
    nodes,
    derived,
    needsReview,
    warnings: [...new Set([...(defaults.warnings ?? []), ...warnings])],
  };
}

export function planFromResplit(raw: unknown, shotCodes: string[]): StoryCausalityPlan | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const normalized = normalizeCausalityPlan(raw);
  const validCodes = new Set(shotCodes);
  for (const scene of normalized.scenes) {
    scene.shotCodes = scene.shotCodes.filter((code) => validCodes.has(code));
  }
  for (const node of normalized.nodes) {
    // 模型可能用 1-based 镜号；统一归一化为 SHxxx，同时清理越界引用交给审查定位。
    for (const cue of node.cues) {
      const numeric = /^\d+$/.exec(cue.shotCode);
      if (numeric) {
        const index = Number(numeric[0]) - 1;
        if (index >= 0 && index < shotCodes.length) cue.shotCode = shotCodes[index]!;
      }
    }
  }
  return normalized;
}

function shotOrderMap(shots: Pick<Shot, "code">[]): Map<string, number> {
  return new Map(shots.map((shot, index) => [shot.code, index]));
}

type InspectedCue = {
  cue: CausalityCue;
  startSec: number;
  endSec: number;
  position?: number;
  endPosition?: number;
  compliant: boolean;
  problems: string[];
};

/**
 * 检查一个声画证据是否合规：必须绑定现存分镜、有具体证据文本，
 * 时间不得超出分镜时长，也不能倒序或零长。
 */
function inspectCue(
  cue: CausalityCue,
  order: Map<string, number>,
  durationByCode: Map<string, number>,
): InspectedCue {
  const shotIndex = order.get(cue.shotCode);
  const durationSec = shotIndex !== undefined ? durationByCode.get(cue.shotCode) ?? 0 : undefined;
  const startSec = cue.startSec ?? 0;
  const endSec = cue.endSec ?? startSec;
  const problems: string[] = [];
  if (shotIndex === undefined) problems.push("引用了不存在的分镜");
  if (!cue.evidence || !cue.evidence.trim()) problems.push("缺少具体声画证据");
  if (startSec < 0 || endSec < 0) problems.push("证据时间为负数");
  if (cue.startSec !== undefined && cue.endSec !== undefined) {
    if (endSec < startSec) problems.push("起止时间倒序");
    else if (endSec === startSec) problems.push("证据时长为零");
  } else if (cue.startSec === undefined && cue.endSec !== undefined && endSec <= 0) {
    problems.push("证据时长为零");
  }
  if (durationSec !== undefined) {
    if (startSec > durationSec || endSec > durationSec) problems.push("证据时间超出分镜时长");
    else if (durationSec > 0 && startSec >= durationSec) problems.push("证据起点超出分镜时长");
  }
  const base = shotIndex !== undefined ? shotIndex * 100_000 : undefined;
  const position = base !== undefined ? base + Math.round(startSec * 1000) : undefined;
  const endPosition = base !== undefined ? base + Math.round(endSec * 1000) : undefined;
  return {
    cue,
    startSec,
    endSec,
    ...(position !== undefined ? { position } : {}),
    ...(endPosition !== undefined ? { endPosition } : {}),
    compliant: problems.length === 0,
    problems,
  };
}

function cuePosition(cue: CausalityCue, order: Map<string, number>): number | undefined {
  const index = order.get(cue.shotCode);
  if (index === undefined) return undefined;
  return index * 100_000 + Math.round((cue.startSec ?? 0) * 1000);
}

/**
 * 对计划做结构性因果审查，并对照原剧本检查依据与台词保留。
 * 有意悬念不会被当成遗漏或错误。
 */
export function validateCausalityPlan(
  input: StoryCausalityPlan,
  context: { shots: Pick<Shot, "code" | "durationMs" | "specJson" | "title">[]; sourceScript?: string },
): { plan: StoryCausalityPlan; issues: CausalityIssue[] } {
  const plan = normalizeCausalityPlan(input);
  const issues: CausalityIssue[] = [];
  const order = shotOrderMap(context.shots);
  const validCodes = new Set(order.keys());
  const durationByCode = new Map(context.shots.map((shot) => [shot.code, Math.max(0, shot.durationMs / 1000)]));
  const nodeById = new Map(plan.nodes.map((node) => [node.id, node]));

  if (plan.derived) {
    issues.push({
      code: "PENDING_REVIEW", severity: "warning",
      message: "本因果计划由现有分镜自动派生，只复述已有分镜内容，尚未与原剧本逐条核对。",
      suggestion: "请对照原剧本确认场次、目标、触发、反应与结果，或重新拆镜生成正式因果计划。",
    });
  } else if (plan.needsReview || plan.nodes.some((node) => node.verification !== "confirmed")) {
    issues.push({
      code: "PENDING_REVIEW", severity: "warning",
      message: "因果计划尚未被工作人员确认，不能视为已通过剧情审查。",
      suggestion: "确认各节点的镜头、时间与声画证据后再锁定。",
    });
  }

  // 重复 ID 会让依赖与定位产生歧义，必须显式报错而不是静默改名。
  const nodeIdCounts = new Map<string, number>();
  for (const node of plan.nodes) nodeIdCounts.set(node.id, (nodeIdCounts.get(node.id) ?? 0) + 1);
  for (const [id, count] of nodeIdCounts) {
    if (count > 1) {
      issues.push({
        code: "DUPLICATE_NODE_ID", severity: "error", nodeId: id,
        message: `因果计划中存在重复节点 ID ${id}（共 ${count} 个），无法唯一定位因果链。`,
        suggestion: "为每个节点分配唯一 ID 后再确认。",
      });
    }
  }
  const sceneIdCounts = new Map<string, number>();
  for (const scene of plan.scenes) sceneIdCounts.set(scene.id, (sceneIdCounts.get(scene.id) ?? 0) + 1);
  for (const [id, count] of sceneIdCounts) {
    if (count > 1) {
      issues.push({
        code: "DUPLICATE_SCENE_ID", severity: "error", sceneId: id,
        message: `因果计划中存在重复场次 ID ${id}（共 ${count} 个），无法唯一定位场次。`,
        suggestion: "为每个场次分配唯一 ID 后再确认。",
      });
    }
  }
  if (plan.nodes.length === 0 && !plan.derived) {
    issues.push({
      code: "MISSING_NODE", severity: "error",
      message: "正式因果计划没有任何节点，空计划不能确认通过。",
      suggestion: "补充场次与因果节点，或先由现有分镜派生待核对计划。",
    });
  }

  for (const node of plan.nodes) {
    if (!node.summary) {
      issues.push({ code: "MISSING_NODE", severity: "error", nodeId: node.id,
        message: `因果节点 ${node.id} 缺少摘要，观众无法核对这一条因果。` });
    }
    if (node.sceneId && !plan.scenes.some((scene) => scene.id === node.sceneId)) {
      issues.push({ code: "MISSING_NODE", severity: "warning", nodeId: node.id, sceneId: node.sceneId,
        message: `节点 ${node.id} 引用了不存在的场次 ${node.sceneId}。` });
    }
    for (const cue of node.cues) {
      if (!validCodes.has(cue.shotCode)) {
        issues.push({
          code: "MISSING_SHOT_REFERENCE", severity: "error", nodeId: node.id, shotCode: cue.shotCode,
          message: `节点 ${node.id}「${node.summary}」指向不存在的分镜 ${cue.shotCode}。`,
          suggestion: "重新绑定当前分镜或移除失效引用。",
        });
      }
      if (!cue.evidence) {
        issues.push({
          code: "MISSING_NODE", severity: "warning", nodeId: node.id, shotCode: cue.shotCode,
          message: `节点 ${node.id} 在 ${cue.shotCode} 缺少可核对的声画证据。`,
        suggestion: "补充观众能看到或听到的台词、动作、道具或反应证据。",
        });
      }
    }
    if (node.kind === "suspense" || node.intentionalSuspense) continue;
    const validCues = node.cues.filter((cue) => validCodes.has(cue.shotCode));
    if (validCues.length === 0) {
      issues.push({
        code: "MISSING_NODE", severity: "error", nodeId: node.id,
        message: `观众必懂的${nodeLabel(node.kind)}「${node.summary}」没有对应镜头，整集可能漏戏。`,
        suggestion: "补充承载该节点或可见反应的镜头，并在计划中绑定证据。",
      });
    }
  }

  // 自依赖与循环依赖：因果链必须是有向无环图。
  for (const node of plan.nodes) {
    if (node.prerequisites.includes(node.id)) {
      issues.push({
        code: "SELF_DEPENDENCY", severity: "error", nodeId: node.id,
        shotCode: node.cues[0]?.shotCode, timeSec: node.cues[0]?.startSec,
        message: `节点 ${node.id}「${node.summary}」把自身列为前置因果，自依赖不能成立。`,
        suggestion: "删除指向自身的依赖，改为指向真正先发生的触发或事实节点。",
      });
    }
  }
  const adjacency = new Map<string, string[]>();
  for (const node of plan.nodes) {
    adjacency.set(
      node.id,
      [...new Set(node.prerequisites.filter((id) => id !== node.id && nodeById.has(id)))],
    );
  }
  const reaches = (startId: string, targetId: string): boolean => {
    const stack = [...(adjacency.get(startId) ?? [])];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === targetId) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of adjacency.get(current) ?? []) stack.push(next);
    }
    return false;
  };
  for (const node of plan.nodes) {
    const prerequisites = adjacency.get(node.id) ?? [];
    if (prerequisites.some((prerequisiteId) => reaches(prerequisiteId, node.id))) {
      issues.push({
        code: "DEPENDENCY_CYCLE", severity: "error", nodeId: node.id,
        shotCode: node.cues[0]?.shotCode, timeSec: node.cues[0]?.startSec,
        message: `节点 ${node.id}「${node.summary}」处于循环依赖中，因果链无法成立。`,
        suggestion: "解除循环前置关系，保留真正先发生的原因节点。",
      });
    }
  }

  // 前置依赖：缺失、先果后因。即使结果在后面重复出现，最早的先果后因仍然要检出。
  for (const node of plan.nodes) {
    const occurrences = node.cues
      .map((cue) => ({ cue, position: cuePosition(cue, order) }))
      .filter((item): item is { cue: CausalityCue; position: number } => item.position !== undefined);
    for (const prerequisiteId of node.prerequisites) {
      if (prerequisiteId === node.id) continue;
      const prerequisite = nodeById.get(prerequisiteId);
      if (!prerequisite) {
        issues.push({
          code: "MISSING_PREREQUISITE", severity: "error", nodeId: node.id,
          shotCode: node.cues[0]?.shotCode, timeSec: node.cues[0]?.startSec,
          message: `节点 ${node.id}「${node.summary}」依赖未定义的前置节点 ${prerequisiteId}。`,
        });
        continue;
      }
      if (node.kind === "suspense" || node.intentionalSuspense) continue;
      const prerequisiteOccurrences = prerequisite.cues
        .map((cue) => ({ cue, position: cuePosition(cue, order) }))
        .filter((item): item is { cue: CausalityCue; position: number } => item.position !== undefined);
      if (occurrences.length === 0 || prerequisiteOccurrences.length === 0) continue;
      const earliestDependent = Math.min(...occurrences.map((item) => item.position));
      const earliestPrerequisite = Math.min(...prerequisiteOccurrences.map((item) => item.position));
      if (earliestDependent < earliestPrerequisite) {
        const first = occurrences.slice().sort((a, b) => a.position - b.position)[0]!;
        issues.push({
          code: "EFFECT_BEFORE_CAUSE", severity: "error", nodeId: node.id,
          shotCode: first.cue.shotCode, timeSec: first.cue.startSec,
          message: `先果后因：节点 ${node.id}「${node.summary}」出现在前置「${prerequisite.summary}」之前。`,
          suggestion: "把结果镜头后移，或在前置因果之前补上触发/决定镜头。",
        });
      }
    }
  }

  // 场次归属：用于识别“下一场不相关反应”和错场反应。
  const shotScene = new Map<string, string>();
  for (const scene of plan.scenes) {
    for (const code of scene.shotCodes) {
      if (!shotScene.has(code)) shotScene.set(code, scene.id);
    }
  }
  const sceneRelation = (
    triggerNode: CausalityNode,
    triggerCue: CausalityCue,
    reactionNode: CausalityNode,
    reactionCue: CausalityCue,
  ): "same" | "different" | "unknown" => {
    const triggerScenes = new Set<string>();
    if (triggerNode.sceneId) triggerScenes.add(triggerNode.sceneId);
    const triggerShotScene = shotScene.get(triggerCue.shotCode);
    if (triggerShotScene) triggerScenes.add(triggerShotScene);
    const reactionScenes = new Set<string>();
    if (reactionNode.sceneId) reactionScenes.add(reactionNode.sceneId);
    const reactionShotScene = shotScene.get(reactionCue.shotCode);
    if (reactionShotScene) reactionScenes.add(reactionShotScene);
    if (triggerScenes.size === 0 || reactionScenes.size === 0) {
      // 缺少场次结构时，同镜仍可确认同场；跨镜且无场次信息则不能靠同角色兜底。
      return triggerCue.shotCode === reactionCue.shotCode
        && !(triggerNode.sceneId && reactionNode.sceneId && triggerNode.sceneId !== reactionNode.sceneId)
        ? "same" : "unknown";
    }
    for (const a of triggerScenes) {
      for (const b of reactionScenes) if (a !== b) return "different";
    }
    return "same";
  };

  // 反应检查：触发/决定必须有合规的具体声画依据，并要求存在合规、相关、
  // 有明确依赖且时间顺序正确的 reaction 节点；有意悬念不在此列。
  for (const node of plan.nodes) {
    if (node.kind !== "trigger" && node.kind !== "decision") continue;
    if (node.expectsReaction === false || node.intentionalSuspense) continue;
    const inspectedTriggerCues = node.cues.map((cue) => inspectCue(cue, order, durationByCode));
    const compliantTriggerCues = inspectedTriggerCues.filter((item) => item.compliant);
    const firstCue = compliantTriggerCues[0]?.cue
      ?? node.cues.find((cue) => validCodes.has(cue.shotCode))
      ?? node.cues[0];
    if (compliantTriggerCues.length === 0) {
      issues.push({
        code: "MISSING_REACTION", severity: "error", nodeId: node.id,
        shotCode: firstCue?.shotCode, timeSec: firstCue?.startSec,
        message: `「${node.summary}」缺少合规的具体声画依据（空白证据、缺镜、超时、倒序或零长均不能满足），无法确认人物反应。`,
        suggestion: "补充承载该触发/决定的镜头、时间与具体声画证据，并在其后补上可见反应。",
      });
      continue;
    }
    let hasReaction = false;
    for (const reaction of plan.nodes) {
      if (reaction.id === node.id || reaction.kind !== "reaction" || reaction.intentionalSuspense) continue;
      const explicitDependency = reaction.prerequisites.includes(node.id);
      const sameCharacter = Boolean(reaction.character && node.character && reaction.character === node.character);
      // 对方角色可以反应，但必须有明确的前置依赖；仅靠同角色不能跨场兜底。
      if (!explicitDependency && !sameCharacter) continue;
      const compliantReactionCues = reaction.cues
        .map((cue) => inspectCue(cue, order, durationByCode))
        .filter((item) => item.compliant);
      if (compliantReactionCues.length === 0) continue;
      for (const triggerCue of compliantTriggerCues) {
        for (const reactionCue of compliantReactionCues) {
          const relation = sceneRelation(node, triggerCue.cue, reaction, reactionCue.cue);
          if (relation === "different") continue;
          if (!explicitDependency && relation !== "same") continue;
          const triggerEnd = triggerCue.endPosition ?? triggerCue.position;
          const reactionStart = reactionCue.position;
          if (triggerEnd === undefined || reactionStart === undefined) continue;
          if (reactionStart < triggerEnd) continue;
          hasReaction = true;
          break;
        }
        if (hasReaction) break;
      }
      if (hasReaction) break;
    }
    if (!hasReaction) {
      issues.push({
        code: "MISSING_REACTION", severity: "error", nodeId: node.id,
        shotCode: firstCue?.shotCode, timeSec: firstCue?.startSec,
        message: `「${node.summary}」之后缺少人物可见反应；反应依据必须合规、可定位，观众可能不知道人物如何看待这个决定。`,
        suggestion: "补充反应节点并绑定后续或同镜可见表情/动作（如放弃申辩、握紧玉佩）、具体声画证据、正确场次与时间，再切走。",
      });
    }
  }

  // 对照原剧本：依据引文必须真实存在，原有台词必须保留在分镜中。
  const sourceScript = context.sourceScript ?? "";
  if (sourceScript) {
    const normalizedSource = sourceScript.replace(/\s+/g, "");
    let quoteIssueFound = false;
    for (const node of plan.nodes) {
      if (node.derived) continue;
      const intentional = node.kind === "suspense" || node.intentionalSuspense;
      if (!node.sourceQuote) {
        if (!intentional) {
          quoteIssueFound = true;
          issues.push({
            code: "SOURCE_EVIDENCE_MISMATCH", severity: "warning", nodeId: node.id,
            message: `节点 ${node.id} 缺少原剧本引证（逐字片段），不能自动判定通过。`,
            suggestion: "补充来自本集原剧本的逐字引文；不要用生成后的镜头内容替代原剧本依据。",
          });
        }
        continue;
      }
      if (!normalizedSource.includes(node.sourceQuote.replace(/\s+/g, ""))) {
        quoteIssueFound = true;
        issues.push({
          code: "SOURCE_EVIDENCE_MISMATCH", severity: "warning", nodeId: node.id,
          message: `节点 ${node.id} 引用的原剧本片段未在原剧本中找到，不能自动判定通过：${node.sourceQuote.slice(0, 40)}`,
          suggestion: "核对引文是否来自本集原剧本；不要用生成后的镜头内容替代原剧本依据。",
        });
      }
    }
    if (quoteIssueFound && !issues.some((issue) => issue.code === "PENDING_REVIEW")) {
      issues.push({
        code: "PENDING_REVIEW", severity: "warning",
        message: "原剧本引证存在缺失或不一致，不能自动判定通过，需要逐条人工核对。",
        suggestion: "补齐或更正逐字引文后，再由工作人员显式确认因果计划。",
      });
    }
    const dialogueLines = extractSourceDialogueLines(sourceScript);
    const shotDialogue = context.shots.flatMap((shot) => {
      const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
      return Array.isArray(spec.dialogue)
        ? spec.dialogue.map((item) => asString((item as Record<string, unknown>)?.line))
        : [];
    }).join("\n");
    for (const line of dialogueLines) {
      if (!shotDialogue.includes(line)) {
        issues.push({
          code: "ORIGINAL_DIALOGUE_MISSING", severity: "error",
          message: `原剧本台词未在分镜中逐字保留：「${line}」`,
          suggestion: "恢复原台词，不得因时长或重拆删改。",
        });
      }
    }
  }
  return { plan, issues };
}

function nodeLabel(kind: CausalityNodeKind): string {
  const labels: Record<CausalityNodeKind, string> = {
    goal: "人物目标", obstacle: "阻碍", trigger: "触发", decision: "决定", reaction: "可见反应",
    outcome: "结果", fact: "事实", suspense: "悬念",
  };
  return labels[kind];
}

/** 从原剧本提取角色对白行，用于对照检查台词是否被保留。 */
export function extractSourceDialogueLines(sourceScript: string): string[] {
  const lines: string[] = [];
  const skip = new Set(["剧情梗概", "关键情节", "结尾钩子", "场景", "画面", "镜头", "表演", "旁白", "声音", "参考图", "本集内容"]);
  for (const raw of sourceScript.split(/\r?\n/)) {
    const line = raw.trim().replace(/^对白[：:]\s*/u, "");
    const match = /^[\p{Script=Han}A-Za-z·]{1,12}[：:]\s*(.+)$/u.exec(line);
    if (!match) continue;
    const speaker = line.slice(0, line.length - match[1].length).replace(/[：:]\s*$/u, "").replace(/^对白[：:]\s*/u, "").trim();
    if (skip.has(speaker)) continue;
    const content = match[1].trim();
    if (content.length > 0) lines.push(content);
  }
  return [...new Set(lines)];
}

/**
 * 旧集没有因果计划时，仅从现有分镜字段派生并明确标注“待核对”，不编造剧情。
 */
export function deriveCausalityPlanFromShots(
  episode: Pick<Episode, "sourceScript">,
  shots: Shot[],
): StoryCausalityPlan {
  const sorted = shots.slice().sort((a, b) => a.ord - b.ord);
  const scenes: CausalityScene[] = sorted.length ? [{
    id: "scene-derived-1",
    order: 1,
    title: "现有分镜（自动派生，待核对）",
    summary: "按当前分镜顺序自动归并；原剧本场次尚未结构化，请人工核对。",
    shotCodes: sorted.map((shot) => shot.code),
  }] : [];
  const nodes: CausalityNode[] = [];
  for (const shot of sorted) {
    const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
    const beats = Array.isArray(spec.beats) ? spec.beats : [];
    const beatText = beats.map((beat) => asString((beat as Record<string, unknown>)?.action)).filter(Boolean).join("；");
    const summary = asString(spec.logline) || shot.title || `${shot.code} 现有分镜内容`;
    const evidence = [
      asString(spec.firstFrame) && `首帧：${asString(spec.firstFrame)}`,
      beatText && `动作：${beatText}`,
      asString(spec.performance) && `表演：${asString(spec.performance)}`,
      asString(spec.lastFrame) && `尾帧：${asString(spec.lastFrame)}`,
    ].filter(Boolean).join("；") || shot.prompt || shot.title;
    nodes.push({
      id: `derived-${shot.code}-main`,
      kind: "fact",
      sceneId: scenes[0]?.id,
      summary,
      cues: [{
        shotCode: shot.code,
        startSec: 0,
        endSec: Math.max(0, Math.round(shot.durationMs / 1000)),
        evidence,
      }],
      prerequisites: [],
      derived: true,
      verification: "pending",
    });
    const dialogue = Array.isArray(spec.dialogue) ? spec.dialogue : [];
    dialogue.forEach((raw, index) => {
      const item = raw as Record<string, unknown>;
      const line = asString(item.line);
      if (!line) return;
      const speaker = asString(item.speaker) || "角色";
      const startSec = finiteTime(item.startSec);
      const endSec = finiteTime(item.endSec);
      nodes.push({
        id: `derived-${shot.code}-dialogue-${index + 1}`,
        kind: "fact",
        sceneId: scenes[0]?.id,
        character: speaker,
        summary: `${speaker}说「${line}」`,
        cues: [{
          shotCode: shot.code,
          ...(startSec !== undefined ? { startSec } : {}),
          ...(endSec !== undefined ? { endSec } : {}),
          evidence: `台词：${speaker}「${line}」`,
        }],
        prerequisites: [],
        derived: true,
        verification: "pending",
      });
    });
  }
  return normalizeCausalityPlan({
    version: 1,
    scenes,
    nodes,
    derived: true,
    needsReview: true,
    warnings: [
      sorted.length
        ? "本计划由现有分镜自动派生，只复述现有内容，尚未与原剧本核对；请人工确认场次、目标、决定原因与结果，或重新拆镜生成正式计划。"
        : "本集暂无分镜，无法派生因果计划。",
      ...(episode.sourceScript.trim() ? [] : ["本集未保存原始剧本，无法对照原剧本核验因果与台词。"]),
    ],
  }, { derived: true, needsReview: true });
}

type CausalityPlanRow = {
  id: string;
  episode_id: string;
  drama_id: string;
  plan_json: string;
  source_hash: string;
  shots_hash: string;
  status: string;
  derived: number;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type StoredCausalityState = {
  plan: StoryCausalityPlan;
  status: CausalityPlanStatus;
  derived: boolean;
  revision: number;
  updatedAt: string | null;
  stale: boolean;
  staleReasons: string[];
  sourceHash: string;
  shotsHash: string;
  issues: CausalityIssue[];
  sourceScriptAvailable: boolean;
  shotCount: number;
};

function loadContext(episodeId: string): { episode: Episode; shots: Shot[]; sourceHash: string; shotsHash: string } {
  const episode = getEpisode(episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const shots = listShots(episodeId).sort((a, b) => a.ord - b.ord);
  return {
    episode,
    shots,
    sourceHash: causalitySourceHash(episode),
    shotsHash: causalityShotsHash(shots),
  };
}

function storedRow(episodeId: string): CausalityPlanRow | undefined {
  return get<CausalityPlanRow>("SELECT * FROM episode_causality_plans WHERE episode_id=?", episodeId);
}

function writePlan(
  episodeId: string,
  dramaId: string,
  plan: StoryCausalityPlan,
  hashes: { sourceHash: string; shotsHash: string },
  status: "pending" | "confirmed",
): CausalityPlanRow {
  const existing = storedRow(episodeId);
  const now = nowIso();
  if (existing) {
    run(
      `UPDATE episode_causality_plans
          SET plan_json=?, source_hash=?, shots_hash=?, status=?, derived=?, revision=revision+1, drama_id=?, updated_at=?
        WHERE episode_id=?`,
      toJson(plan), hashes.sourceHash, hashes.shotsHash, status, plan.derived ? 1 : 0, dramaId, now, episodeId,
    );
  } else {
    run(
      `INSERT INTO episode_causality_plans
        (id, episode_id, drama_id, plan_json, source_hash, shots_hash, status, derived, revision, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      newId("ecp"), episodeId, dramaId, toJson(plan), hashes.sourceHash, hashes.shotsHash,
      status, plan.derived ? 1 : 0, 1, now, now,
    );
  }
  return storedRow(episodeId)!;
}

function stateFromRow(
  row: CausalityPlanRow | undefined,
  context: { episode: Episode; shots: Shot[]; sourceHash: string; shotsHash: string },
  options: { deriveIfMissing?: boolean } = {},
): StoredCausalityState {
  if (!row) {
    const deriveIfMissing = options.deriveIfMissing === true;
    const derivedPlan = deriveIfMissing
      ? deriveCausalityPlanFromShots(context.episode, context.shots)
      : emptyCausalityPlan();
    const validation = validateCausalityPlan(derivedPlan, {
      shots: context.shots,
      sourceScript: context.episode.sourceScript,
    });
    return {
      plan: validation.plan,
      status: deriveIfMissing ? "pending" : "missing",
      derived: validation.plan.derived,
      revision: 0,
      updatedAt: null,
      stale: false,
      staleReasons: [],
      sourceHash: context.sourceHash,
      shotsHash: context.shotsHash,
      issues: deriveIfMissing
        ? validation.issues
        : validation.issues.filter((issue) => !(issue.code === "MISSING_NODE" && validation.plan.nodes.length === 0)),
      sourceScriptAvailable: context.episode.sourceScript.trim().length > 0,
      shotCount: context.shots.length,
    };
  }
  const plan = normalizeCausalityPlan(fromJson<unknown>(row.plan_json, {}));
  const derived = plan.derived || Number(row.derived) === 1;
  const staleReasons: string[] = [];
  if (row.source_hash !== context.sourceHash) staleReasons.push("原剧本或梗概已修改，旧因果计划需要重新核对");
  if (row.shots_hash !== context.shotsHash) staleReasons.push("分镜已重新拆分或手工改动，旧因果计划中的镜头定位已失效");
  if (row.drama_id && row.drama_id !== context.episode.dramaId) staleReasons.push("项目归属不一致");
  const stale = staleReasons.length > 0;
  const validation = validateCausalityPlan(plan, {
    shots: context.shots,
    sourceScript: context.episode.sourceScript,
  });
  const issues: CausalityIssue[] = [...validation.issues];
  if (stale) {
    issues.unshift({
      code: "PLAN_STALE", severity: "error",
      message: `因果计划版本已失效：${staleReasons.join("；")}。`,
      suggestion: "重新生成或逐段修订因果计划并确认后，再作为审片依据。",
    });
  }
  const verified = !plan.needsReview && plan.nodes.length > 0
    && plan.nodes.every((node) => node.verification === "confirmed");
  const status: CausalityPlanStatus = stale ? "stale"
    : row.status === "confirmed" && !derived && verified ? "confirmed" : "pending";
  return {
    plan: validation.plan,
    status,
    derived,
    revision: Number(row.revision ?? 1),
    updatedAt: row.updated_at,
    stale,
    staleReasons,
    sourceHash: context.sourceHash,
    shotsHash: context.shotsHash,
    issues,
    sourceScriptAvailable: context.episode.sourceScript.trim().length > 0,
    shotCount: context.shots.length,
  };
}

export function getEpisodeCausality(
  episodeId: string,
  options: { deriveIfMissing?: boolean } = {},
): StoredCausalityState {
  const context = loadContext(episodeId);
  return stateFromRow(storedRow(episodeId), context, options);
}

/** 持久化因果计划；确认后清除待核对状态并绑定当前原剧本/分镜指纹。 */
export function saveEpisodeCausalityPlan(
  episodeId: string,
  input: unknown,
  options: { confirm?: boolean; preserveDerived?: boolean } = {},
): StoredCausalityState {
  const context = loadContext(episodeId);
  const normalized = normalizeCausalityPlan(input);
  const derived = options.preserveDerived ?? normalized.derived;
  const canConfirm = options.confirm === true && !derived;
  const plan: StoryCausalityPlan = {
    ...normalized,
    needsReview: canConfirm ? false : true,
    derived,
    // 未走显式确认时，不沿用输入里自报的 confirmed；自动派生节点始终待审。
    nodes: normalized.nodes.map((node) => canConfirm
      ? { ...node, verification: "confirmed", derived: false }
      : { ...node, verification: "pending", ...(derived ? { derived: true } : {}) }),
  };
  const validation = validateCausalityPlan(plan, {
    shots: context.shots,
    sourceScript: context.episode.sourceScript,
  });
  if (options.confirm === true && validation.issues.some((issue) => issue.severity === "error")) {
    throw Object.assign(
      new Error(`因果计划仍有硬性缺口，不能确认：${validation.issues.filter((issue) => issue.severity === "error").map((issue) => issue.message).slice(0, 4).join("；")}`),
      { code: "CAUSALITY_PLAN_INVALID", issues: validation.issues },
    );
  }
  const status: "pending" | "confirmed" = canConfirm ? "confirmed" : "pending";
  writePlan(episodeId, context.episode.dramaId, plan, context, status);
  return getEpisodeCausality(episodeId);
}

/** 旧片主动派生：明确标记 derived/待核对，不覆盖已确认计划除非显式 force。 */
export function deriveEpisodeCausalityPlan(episodeId: string, options: { force?: boolean } = {}): StoredCausalityState {
  const context = loadContext(episodeId);
  const existing = storedRow(episodeId);
  if (existing?.status === "confirmed" && !options.force) {
    throw Object.assign(new Error("本集已有已确认的因果计划；重新派生会覆盖人工核对结果，请显式确认覆盖。"),
      { code: "CAUSALITY_PLAN_CONFIRMED" });
  }
  const plan = deriveCausalityPlanFromShots(context.episode, context.shots);
  writePlan(episodeId, context.episode.dramaId, plan, context, "pending");
  return getEpisodeCausality(episodeId);
}

/**
 * 只修订受影响的节点或单个场次，其余节点、场次与前置关系保持不变。
 * 用于“修订时只改受影响段”，不会重写整份计划。
 */
export function reviseCausalitySegment(
  episodeId: string,
  revision: {
    scene?: Partial<CausalityScene> & { id: string };
    nodes?: Array<Partial<CausalityNode> & { id: string }>;
    removeNodeIds?: string[];
    confirm?: boolean;
  },
): StoredCausalityState {
  const context = loadContext(episodeId);
  const current = stateFromRow(storedRow(episodeId), context, { deriveIfMissing: true });
  const plan = normalizeCausalityPlan(current.plan);
  if (revision.scene) {
    const patch = revision.scene;
    const index = plan.scenes.findIndex((scene) => scene.id === patch.id);
    if (index >= 0) {
      plan.scenes[index] = normalizeCausalityPlan({
        scenes: [{ ...plan.scenes[index], ...patch, id: patch.id }],
      }).scenes[0]!;
    } else {
      const [scene] = normalizeCausalityPlan({ scenes: [{ ...patch, order: plan.scenes.length + 1 }] }).scenes;
      if (scene) plan.scenes.push(scene);
    }
  }
  const removed = new Set(revision.removeNodeIds ?? []);
  if (removed.size) {
    plan.nodes = plan.nodes.filter((node) => !removed.has(node.id));
    for (const node of plan.nodes) {
      node.prerequisites = node.prerequisites.filter((id) => !removed.has(id));
    }
  }
  for (const patch of revision.nodes ?? []) {
    const index = plan.nodes.findIndex((node) => node.id === patch.id);
    if (index >= 0) {
      const merged = normalizeCausalityPlan({ nodes: [{ ...plan.nodes[index], ...patch, id: patch.id }] }).nodes[0]!;
      plan.nodes[index] = { ...merged, derived: false, verification: "pending" };
    } else {
      const [node] = normalizeCausalityPlan({ nodes: [{ ...patch, derived: false }] }).nodes;
      if (node) plan.nodes.push({ ...node, verification: "pending" });
    }
  }
  plan.needsReview = revision.confirm !== true;
  plan.derived = false;
  plan.warnings = ["已按受影响节点局部修订；未修改段保持不变。"];
  return saveEpisodeCausalityPlan(episodeId, plan, { confirm: revision.confirm === true });
}

export function listEpisodeCausalityProjects(): Array<{ episodeId: string; dramaId: string }> {
  return all<{ episodeId: string; dramaId: string }>(
    "SELECT episode_id AS episodeId, drama_id AS dramaId FROM episode_causality_plans ORDER BY updated_at DESC",
  );
}

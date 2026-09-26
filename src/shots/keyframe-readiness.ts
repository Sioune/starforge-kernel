import type { Shot } from "../domain.ts";
import type { ReferenceImage } from "./reference-packer.ts";
import { panelsFromKeyframePrompt } from "./keyframe-panels.ts";

export type KeyframeReadiness = {
  level: "normal" | "watch" | "review";
  issues: string[];
  priorityUids: string[];
  relationship: { key: string; source: string; target: string; action: string; parent: string | null } | null;
  visualContract: string;
  stateTransition: { entityName: string; panels: string[] } | null;
};

const CONTACT = /托住|托在|托起|托着|承托|支撑|贴上|贴住|接触|顶住|架在/u;
const STRUCTURAL = /托住|托在|托起|托着|承托|支撑|顶住|架在|卡住|挂在|悬挂|碰撞|撞上|咬合|插入/u;
const INTERIOR = /驾驶舱|舱内|舷窗|窗内/u;
const STATE_CHANGE = /闭合|关闭|张开|开启|熄灭|点亮|破裂|恢复/u;
const DOMINANT_FOCUS = /绝对视觉中心|唯一视觉中心|占据画面中心|主体特写|大特写/u;
const EXPLICIT_VISIBLE = /清晰可见|明确可见|清楚可见|同框|画面中.*可见/u;

function stateEvidence(description: string, entityName: string): boolean {
  for (const match of description.matchAll(new RegExp(entityName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gu"))) {
    const near = description.slice(Math.max(0, match.index - 5), match.index + entityName.length + 20);
    if (STATE_CHANGE.test(near)) return true;
  }
  return false;
}

/** 生图前只检查可验证的空间关系与构图冲突，不让 AI 擅自改写剧情。 */
export function inspectKeyframeReadiness(shot: Shot, references: ReferenceImage[]): KeyframeReadiness {
  const panels = panelsFromKeyframePrompt(shot.keyframePrompt) ?? shot.keyframePanels;
  const last = panels.find((panel) => panel.position === "右下")?.description ?? "";
  const source = `${shot.prompt}\n${panels.map((panel) => panel.description).join("\n")}`;
  const props = references.filter((ref) => ref.assetKind === "prop" || ref.role === "prop")
    .filter((ref) => Boolean(ref.entityName && source.includes(ref.entityName)))
    .sort((a, b) => {
      const score = (ref: ReferenceImage) =>
        (last.includes(ref.entityName ?? "") ? 10 : 0) +
        (shot.prompt.includes(ref.entityName ?? "") ? 3 : 0) + (ref.entityName?.length ?? 0);
      return score(b) - score(a);
    });
  // “废船”与“废船机翼”是包含关系，不能把同一词段误当作两个互相接触的物体。
  const distinct = (candidates: ReferenceImage[]) => candidates.filter((ref, index) => !candidates.slice(0, index)
    .some((earlier) => earlier.entityName?.includes(ref.entityName ?? "")));
  const contactWindows = [...source.matchAll(new RegExp(CONTACT.source, "gu"))]
    .map((match) => ({ window: source.slice(Math.max(0, match.index - 16), match.index + match[0].length + 16), action: match[0] }));
  const localPair = contactWindows.map(({ window, action }) => ({ window, action, candidates: distinct(props.filter((ref) => window.includes(ref.entityName ?? ""))
    .sort((a, b) => (b.entityName?.length ?? 0) - (a.entityName?.length ?? 0))) }))
    .filter((entry) => entry.candidates.length >= 2)
    .sort((a, b) => {
      const score = (entry: { window: string; candidates: ReferenceImage[] }) =>
        entry.candidates.slice(0, 2).reduce((sum, ref) => sum + (ref.entityName?.length ?? 0), 0)
        + (/船腹|机翼/u.test(entry.window) ? 3 : 0);
      return score(b) - score(a);
    })[0];
  const involved = (localPair?.candidates ?? distinct(props)).slice(0, 2);
  const hasContact = STRUCTURAL.test(source) && CONTACT.test(source) && involved.length === 2;
  const characterNames = [...new Set(references.filter((ref) => ref.assetKind === "character" || ref.role === "character")
    .map((ref) => ref.entityName).filter((name): name is string => Boolean(name)))];
  const conflictingLast = hasContact && CONTACT.test(last) && INTERIOR.test(last)
    && characterNames.some((name) => last.includes(name));
  const relationship = hasContact ? {
    key: involved.map((ref) => ref.uid || ref.entityName!).sort().join("::"),
    source: involved[0]!.entityName!, target: involved[1]!.entityName!,
    action: localPair?.action ?? source.match(CONTACT)?.[0] ?? "接触",
    parent: props.find((ref) => ref !== involved[0] && involved[0]!.entityName!.includes(ref.entityName ?? "")
      && ref.entityName !== involved[0]!.entityName)?.entityName ?? null,
  } : null;
  const issues: string[] = [];
  if (conflictingLast) issues.push("尾格同时要求舱内人物可见与舱外道具接触/受力细节清晰；单一视角可能无法可靠呈现。建议前两格保留舱内人物，后两格改为舱外斜侧机位并让连接根部、接触面同框；若尾格必须同时看见人物双手，请拆分舱内与舱外镜头。");
  else if (hasContact) issues.push("本镜含两个实体的接触/承托关系，须在关键格清楚看见双方、连接点和结果，单件资产参考不能替代关系构图。");
  const statefulProp = props.map((ref) => ({ ref, matches: panels.filter((panel) => stateEvidence(panel.description, ref.entityName ?? "")) }))
    .filter((entry) => entry.matches.length >= 3).sort((a, b) => b.matches.length - a.matches.length)[0];
  const statePanels = statefulProp?.matches.map((panel) => `${panel.position}：${panel.description}`) ?? [];
  const stateTransition = statefulProp ? { entityName: statefulProp.ref.entityName!, panels: statePanels } : null;
  const firstState = panels.find((panel) => panel.position === "左上")?.description ?? "";
  const middleState = panels.find((panel) => panel.position === "右上")?.description ?? "";
  const thirdState = panels.find((panel) => panel.position === "左下")?.description ?? "";
  const ambiguousMiddle = Boolean(stateTransition && firstState.includes(stateTransition.entityName)
    && /开始闭合/u.test(firstState) && middleState.includes(stateTransition.entityName)
    && /闭合/u.test(middleState) && !/接近闭合|几乎闭合|未完全闭合|尚未闭合|少量缝隙|逐渐闭合/u.test(middleState)
    && thirdState.includes(stateTransition.entityName) && /完全闭合|全部闭合/u.test(thirdState));
  const competingLast = Boolean(statefulProp && last.includes(statefulProp.ref.entityName!)
    && DOMINANT_FOCUS.test(last) && !EXPLICIT_VISIBLE.test(last));
  if (ambiguousMiddle) issues.push(`右上格只写「闭合」，但左上要求开始闭合、左下要求完全闭合；中间态含糊，需写明仍有多少缝隙或“接近闭合”，否则无法稳定审核逐格进程。`);
  if (competingLast) issues.push(`尾格要求「${statefulProp!.ref.entityName}」的最终状态持续可辨，同时让另一主体占据绝对视觉中心，却没有明确两者同框及状态可见的机位；请先规定尾格中该道具的位置、可见面积和状态，必要时拆镜。`);
  else if (stateTransition) issues.push(`「${stateTransition.entityName}」在至少三格发生状态演化；请为各格明确同一外形、机位、可见位置及最终状态，避免只有文字变化而参考图始终相同。`);
  const relationshipContract = relationship
    ? `【空间关系可见性契约 ${relationship.key}】${relationship.source}与${relationship.target}发生“${relationship.action}”时，关键格必须同画面辨认双方、接触点及受力方向；${relationship.parent ? `${relationship.source}的根部必须可追溯到${relationship.parent}，不得画成独立的第三件物体；` : "若有装配根部，须能追溯它连接的主体；"}相对尺寸沿用正式资产，不得因机位改变而随意伸缩。结束格必须表现动作结果，而不能只画成两件彼此靠近的物体。不能为了保留人物特写遮挡关系主体；如原分镜要求两者同时占主画面，应先调整分镜而非猜测。`
    : "";
  const stateContract = stateTransition
    ? `【逐格状态可见性契约 ${stateTransition.entityName}】四格必须保持同一件道具的外框、安装位置和视角连续；各格状态按分镜描述逐步变化，结束格须清楚可见最终状态。若正式参考图同时含多个状态，必须先指定每格采用哪一状态，不能仅靠文字让模型猜测；人物或其他主体特写不得裁掉状态证据。`
    : "";
  const visualContract = [relationshipContract, stateContract].filter(Boolean).join("\n");
  return {
    level: conflictingLast || competingLast || ambiguousMiddle ? "review" : hasContact || stateTransition ? "watch" : "normal",
    issues,
    priorityUids: [...new Set([...involved, ...(statefulProp ? [statefulProp.ref] : [])]
      .map((ref) => ref.uid).filter((uid): uid is string => Boolean(uid)))],
    relationship,
    visualContract,
    stateTransition,
  };
}

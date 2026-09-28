import { createHash } from "node:crypto";
import { fromJson, toJson } from "../db.ts";
import { type Shot, type ShotPanel } from "../domain.ts";
import { FIXED_KEYFRAME_PANELS } from "./keyframe-panels.ts";

export const MAX_IMAGE_SAFETY_ADAPTATIONS = 2;
export const IMAGE_SAFETY_CATEGORY = "内容安全改编";
const VISUAL_FIELDS = ["manualPrompt", "logline", "firstFrame", "lastFrame", "beats", "performance", "camera",
  "continuity", "actionTimeline", "physicsContract", "endFrameContract"];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Adaptation = {
  requiresHuman: boolean; storyPreserved: boolean; reason: string; narrativeIntent: string;
  visualDescription: string; firstFrame: string; lastFrame: string; performance: string; camera: string;
  beats: Array<{ startSec: number; endSec: number; action: string }>;
  panels: ShotPanel[];
};
type SafetyRecord = {
  version: 1; sourceJobId: string; refusal: string; changedAt: string; reason: string; narrativeIntent: string;
  visualSignature: string;
  original: { prompt: string; keyframePrompt: string; videoPrompt: string; specJson: string };
};

export const SAFETY_ADAPTATION_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["requiresHuman", "storyPreserved", "reason", "narrativeIntent", "visualDescription", "firstFrame", "lastFrame", "performance", "camera", "beats", "panels"],
  properties: {
    requiresHuman: { type: "boolean" }, storyPreserved: { type: "boolean" },
    ...Object.fromEntries(["reason", "narrativeIntent", "visualDescription", "firstFrame", "lastFrame", "performance", "camera"].map((name) => [name, { type: "string" }])),
    beats: { type: "array", items: { type: "object", additionalProperties: false, required: ["startSec", "endSec", "action"],
      properties: { startSec: { type: "number" }, endSec: { type: "number" }, action: { type: "string" } } } },
    panels: { type: "array", minItems: 4, maxItems: 4, items: { type: "object", additionalProperties: false,
      required: ["position", "role", "description"], properties: {
        position: { type: "string", enum: ["左上", "右上", "左下", "右下"] },
        role: { type: "string", enum: ["First", "过渡1", "过渡2", "Last"] }, description: { type: "string" },
      } } },
  },
};

/** A conservative lint, not a replacement for the image provider's safety system. */
export function directHarmPresentationIssue(text: string): string | undefined {
  const positive = text.split(/[。；;，,！!\n]/u).filter((clause) =>
    !/(?:不(?:要|得|再)?|禁止|避免|无需|不展示|不呈现|不描绘).{0,10}(?:自伤|自残|行刑|伤害|刺|割|砍|血|伤口|刑具|穿透)/u.test(clause)).join("。");
  if (/自伤|自残|行刑|割腕|割喉|斩首|处刑|受刑|刑具|断肢|伤口|血迹|血泊|流血|喷血|滴血|血肉|血淋淋|鲜血(?:喷|流|滴)|(?:刺(?!客|绣|激)|割|划|砍|穿透).{0,8}(?:手掌|掌心|手腕|身体|皮肤|胸口|颈|喉)|(?:刀|剑|利刃).{0,12}(?:刺入|插入|穿透|切开)/u.test(positive)) {
    return "改编仍要求直接描绘伤害、行刑或血腥细节；不能仅换词后再次提交";
  }
  return undefined;
}

export function parseSafetyAdaptation(text: string, durationMs: number):
  { ok: true; plan: Adaptation } | { ok: false; message: string; requiresHuman?: boolean } {
  try {
    const clean = text.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
    const plan = JSON.parse(clean) as Adaptation;
    if (plan.requiresHuman === true || plan.storyPreserved === false) return {
      ok: false, requiresHuman: true, message: `需要人工判断，不能擅改剧情：${plan.reason || "无法保留原有因果或前后镜状态"}`,
    };
    if (plan.requiresHuman !== false || plan.storyPreserved !== true) throw new Error("缺少明确的剧情保留判断");
    for (const key of ["reason", "narrativeIntent", "visualDescription", "firstFrame", "lastFrame", "performance", "camera"] as const) {
      if (typeof plan[key] !== "string" || !plan[key].trim()) throw new Error(`缺少 ${key}`);
    }
    if (!Array.isArray(plan.panels) || plan.panels.length !== 4) throw new Error("必须返回四格实际画面改编");
    plan.panels.forEach((panel, index) => {
      if (panel.position !== FIXED_KEYFRAME_PANELS[index]!.position || panel.role !== FIXED_KEYFRAME_PANELS[index]!.role
        || typeof panel.description !== "string" || panel.description.trim().length < 12) throw new Error("四格顺序、角色或描述不完整");
    });
    if (!Array.isArray(plan.beats) || !plan.beats.length) throw new Error("缺少独立的视频动作依据");
    let lastEnd = 0;
    for (const beat of plan.beats) {
      if (!Number.isFinite(beat.startSec) || !Number.isFinite(beat.endSec) || beat.startSec < lastEnd
        || beat.endSec <= beat.startSec || beat.endSec > durationMs / 1000 || typeof beat.action !== "string" || !beat.action.trim()) {
        throw new Error("改编时间轴超出分镜或发生重叠");
      }
      lastEnd = beat.endSec;
    }
    const issue = directHarmPresentationIssue([plan.visualDescription, plan.firstFrame, plan.lastFrame, plan.performance,
      plan.camera, ...plan.beats.map((beat) => beat.action), ...plan.panels.map((panel) => panel.description)].join("。"));
    if (issue) throw new Error(issue);
    return { ok: true, plan };
  } catch (error) { return { ok: false, message: `内容安全改编无效：${error instanceof Error ? error.message : String(error)}` }; }
}

function visualSignature(shot: Pick<Shot, "prompt" | "specJson">): string {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  return hash({ prompt: shot.prompt, fields: VISUAL_FIELDS.map((key) => [key, spec[key]]), dialogue: spec.dialogue, narration: spec.narration });
}

export function currentSafetyAdaptation(shot: Shot): SafetyRecord | undefined {
  const record = fromJson<{ imageSafetyAdaptation?: SafetyRecord }>(shot.specJson, {}).imageSafetyAdaptation;
  return record?.version === 1 && record.visualSignature === visualSignature(shot) ? record : undefined;
}

export function safetyPresentationGuard(shot: Shot): string {
  return currentSafetyAdaptation(shot) ? [
    "【已确认的非直接伤害镜头表达】",
    "本镜已因生图安全拒绝改为反应、非伤害动作或画外省略表达。只按当前分镜和四格中实际可见的状态创作与质检。",
    "不得恢复直接伤害或行刑动作，不得描绘伤口或血腥细节；不能因为未直绘伤害而要求返工。人物身份、剧情因果、对白、场景与前后镜连续性仍须核验。",
  ].join("\n") : "";
}

/** Produce a patch only after validation. Preserve the original story verbatim for human comparison. */
export function safetyAdaptationPatch(shot: Shot, plan: Adaptation, sourceJobId: string, refusal: string, changedAt: string) {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const history = Array.isArray(spec.imageSafetyAdaptationHistory) ? spec.imageSafetyAdaptationHistory : [];
  const originalSpec = { ...spec };
  delete originalSpec.imageSafetyAdaptationHistory;
  delete originalSpec.imageSafetyAdaptation;
  const original = { prompt: shot.prompt, keyframePrompt: shot.keyframePrompt, videoPrompt: shot.videoPrompt, specJson: toJson(originalSpec) };
  for (const field of VISUAL_FIELDS) delete spec[field];
  delete spec.autoReview;
  delete spec.videoPromptContract;
  // These are visual revisions, NOT new dialogue, cast, assets or a replacement plot outcome.
  Object.assign(spec, { manualPrompt: plan.visualDescription, logline: plan.narrativeIntent, firstFrame: plan.firstFrame,
    lastFrame: plan.lastFrame, performance: plan.performance, camera: plan.camera, beats: plan.beats });
  const changedShot = { prompt: plan.visualDescription, specJson: toJson(spec) };
  const record: SafetyRecord = { version: 1, sourceJobId, refusal, changedAt, reason: plan.reason,
    narrativeIntent: plan.narrativeIntent, original, visualSignature: visualSignature(changedShot) };
  spec.imageSafetyAdaptation = record;
  spec.imageSafetyAdaptationHistory = [...history, record];
  return { prompt: changedShot.prompt, specJson: toJson(spec), keyframePanels: plan.panels,
    videoPrompt: "", videoPromptModel: "" };
}

export function safetyAdaptationInstructions(): string {
  return [
    "# 自伤/行刑画面安全拒绝：必须改变实际画面表达，不是改词规避",
    "原生图请求已明确被安全系统拒绝。禁止原样重试、谐音/隐语替换或换供应商绕过。",
    "保留原剧情动机、事件因果和结果、人物身份、正式资产、地点、时空、对白及其时间。只允许改摄影视角与可见表达。",
    "只用人物决心与表情、其他人物反应、无伤害的动作、画外省略或无血腥的事后状态表达；四格及后续视频动作均不得直接描绘伤害、行刑过程、伤口或血腥细节。",
    "画外省略不能变成蓄意吊起直接伤害画面的前奏，也不得详细描述被省略的动作。",
    "禁止凭空新增绷带、证物或其他资产；若必须新增资产、改变剧情结果或修改已优选前后镜的共享状态，requiresHuman=true，并在 reason 说明，不提交生图。",
    "输出完整结构化方案：visualDescription 是新的已确认可见剧情；beats 是独立视频写作的简洁动作依据，不粘贴生图修正；panels 为固定2×2四格，不能出现字幕。",
    "旧自检或人物认知任务若要求直绘被拒绝的动作，其可见表达要求不再适用，不能为满足旧审核而恢复；与拒绝无关的身份和场景要求仍保留。",
    "storyPreserved 必须明确判断；无法确认核心事实保留时为 false。reason 说明前后差异供人工验收，不得把原危险动作混入新画面正文。",
    "# 输出字段合同（不支持 schema 的供应商也必须遵循）",
    '只输出 JSON 对象，字段必须齐全：{"requiresHuman":false,"storyPreserved":true,"reason":"改动差异或人工判断原因","narrativeIntent":"保留的剧情作用","visualDescription":"新版完整可见分镜","firstFrame":"首帧","lastFrame":"尾帧","performance":"表演","camera":"机位与切换","beats":[{"startSec":0,"endSec":1,"action":"可见动作"}],"panels":[{"position":"左上","role":"First","description":"完整首格画面"},{"position":"右上","role":"过渡1","description":"完整第二格画面"},{"position":"左下","role":"过渡2","description":"完整第三格画面"},{"position":"右下","role":"Last","description":"完整尾格画面"}]}。beats 使用本镜实际时长，不照抄示例秒数。不要输出 prompt 字段或 Markdown。',
  ].join("\n");
}

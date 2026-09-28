import { invokeText } from "../engine/invoke.ts";
import { getDrama, getEpisode, getShot, updateShot, type Shot, type ShotPanel } from "../domain.ts";
import { listShotAssetRefs } from "../assets/shot-refs.ts";
import { composeAvoidBlock, stripAvoidBlock } from "../assets/asset-items.ts";
import { buildImageReferenceContract, planShotReferences } from "./reference-plan.ts";
import { resolveProfile } from "../providers/registry.ts";
import type { ProviderProfile } from "../providers/types.ts";
import { buildReferencePackingManifest, planReferencePacking } from "./reference-packer.ts";
import { shotCognitionPromptBlock } from "../cognition/character-cognition.ts";
import { sanitizeStyleAgainstContract } from "./style-guard.ts";
import { FIXED_KEYFRAME_PANELS, panelsFromKeyframePrompt } from "./keyframe-panels.ts";
import { latestKeyframeImageQcForPrompt } from "./keyframe-image-qc.ts";
import { currentSafetyAdaptation, safetyPresentationGuard } from "./image-safety-adaptation.ts";
import { compactVideoSafety, stripVideoSystemBlocks, videoFeedbackContext, videoSourceSignature, videoStoryContext, videoPromptStamp } from "./video-prompt-contract.ts";

/**
 * 分镜的两类 AI 提示词。
 *
 * 用途完全不同，不能混用：
 * - **关键帧**：AI 判断这一镜需要哪些关键瞬间，汇总成**一张多格总图**的提示词。
 *   这张总图走"参考图生成模式"，参考图就是分镜挂载的资产引用。
 * - **生视频**：动作过程、运镜、节奏为主，用于图生视频。
 *
 * 关键：两者都**基于分镜已有的结构化内容**（分段节拍 / 首末帧 / 摄影 / 台词）来写，
 * 而不是让模型凭空发挥——否则会像之前那样写出与剧情对不上的提示词。
 */
export type PromptTarget = "keyframe" | "video";
export type PromptPanel = { label?: string; position?: string; role?: string; description: string };

export type WrittenPrompt = {
  target: PromptTarget;
  prompt: string;
  panels?: PromptPanel[];
  keyframeCount?: number;
  profileLabel?: string;
  sourceSignature?: string;
  referenceManifest?: string;
};

const SECTION_LABELS = [
  "起始画面", "首帧状态", "首帧", "动作过程", "分段节拍", "可见表演", "表演",
  "摄影", "镜头", "台词与口型", "台词", "画外旁白", "旁白", "结束画面", "尾帧状态", "尾帧",
  "时长", "时长约",
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sectionValue(prompt: string, labels: string[]): string {
  const label = labels.map(escapeRegExp).join("|");
  const all = SECTION_LABELS.map(escapeRegExp).join("|");
  const match = new RegExp(`(?:${label})[：:]\\s*([\\s\\S]*?)(?=(?:${all})[：:]|$)`, "u").exec(prompt);
  return match?.[1]?.trim().replace(/[。；]$/u, "") ?? "";
}

function hasSection(prompt: string, labels: string[]): boolean {
  const label = labels.map(escapeRegExp).join("|");
  return new RegExp(`(?:${label})[：:]`, "u").test(prompt);
}

export function syncManualShotPrompt(
  prompt: string,
  currentSpecJson: string,
): { specJson: string; durationMs?: number } {
  let spec: Record<string, unknown> = {};
  try { spec = JSON.parse(currentSpecJson || "{}") as Record<string, unknown>; } catch { spec = {}; }

  const hasFirstFrame = hasSection(prompt, ["起始画面", "首帧状态", "首帧"]);
  const hasPerformance = hasSection(prompt, ["可见表演", "表演"]);
  const hasCamera = hasSection(prompt, ["摄影", "镜头"]);
  const hasLastFrame = hasSection(prompt, ["结束画面", "尾帧状态", "尾帧"]);
  const hasBeats = hasSection(prompt, ["动作过程", "分段节拍"]);
  const hasDialogue = hasSection(prompt, ["台词与口型", "台词"]);
  const hasNarration = hasSection(prompt, ["画外旁白", "旁白"]);
  const firstFrame = sectionValue(prompt, ["起始画面", "首帧状态", "首帧"]);
  const performance = sectionValue(prompt, ["可见表演", "表演"]);
  const camera = sectionValue(prompt, ["摄影", "镜头"]);
  const lastFrame = sectionValue(prompt, ["结束画面", "尾帧状态", "尾帧"]);
  const actionText = sectionValue(prompt, ["动作过程", "分段节拍"]);
  const dialogueText = sectionValue(prompt, ["台词与口型", "台词"]);
  const narrationText = sectionValue(prompt, ["画外旁白", "旁白"]);
  const durationMatch = /时长(?:约)?\s*(\d+(?:\.\d+)?)\s*秒/u.exec(prompt);

  const beats: { startSec: number; endSec: number; action: string }[] = [];
  const beatPattern = /(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)秒\s*([\s\S]*?)(?=(?:\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?秒)|$)/gu;
  for (const match of actionText.matchAll(beatPattern)) {
    const action = match[3].trim().replace(/[。；]$/u, "");
    if (action) beats.push({ startSec: Number(match[1]), endSec: Number(match[2]), action });
  }

  const dialogue: { speaker: string; line: string; startSec: number; endSec: number }[] = [];
  const dialoguePattern = /([^，。；\n]+?)在\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)秒说[「“]([^」”]+)[」”]/gu;
  for (const match of dialogueText.matchAll(dialoguePattern)) {
    dialogue.push({
      speaker: match[1].trim(),
      line: match[4].trim(),
      startSec: Number(match[2]),
      endSec: Number(match[3]),
    });
  }

  const narration: { line: string; startSec: number; endSec: number; purpose?: string }[] = [];
  const narrationPattern = /(?:旁白)?\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)秒[：:，,]?[「“]([^」”]+)[」”]/gu;
  for (const match of narrationText.matchAll(narrationPattern)) {
    narration.push({ startSec: Number(match[1]), endSec: Number(match[2]), line: match[3].trim() });
  }

  const next: Record<string, unknown> = {
    ...spec,
    manualPrompt: prompt.trim(),
    manualPromptUpdatedAt: new Date().toISOString(),
  };
  // 人工确认版是唯一事实来源：只要人工版写了对应章节，就整段覆盖旧结构化字段。
  // 即使解析器这次没识别出条目，也必须清掉旧值，绝不能把旧台词或旧动作悄悄带回去。
  if (hasFirstFrame) next.firstFrame = firstFrame;
  if (hasPerformance) next.performance = performance;
  if (hasCamera) next.camera = camera;
  if (hasLastFrame) next.lastFrame = lastFrame;
  if (hasBeats) next.beats = beats;
  if (hasDialogue) next.dialogue = dialogue;
  if (hasNarration) next.narration = narration;
  const durationSec = durationMatch ? Number(durationMatch[1]) : undefined;
  if (durationSec && Number.isFinite(durationSec)) next.durationSec = durationSec;

  return {
    specJson: JSON.stringify(next),
    durationMs: durationSec && Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : undefined,
  };
}

function shotContext(shot: Shot, aspectRatio: string): string {
  const lines: string[] = [
    `分镜：${shot.code}《${shot.title}》，时长约 ${Math.round(shot.durationMs / 1000)} 秒`,
    `成片画面比例：${aspectRatio}（全剧统一，关键帧总图与成片同比例）`,
  ];
  try {
    const spec = JSON.parse(shot.specJson || "{}") as {
      logline?: string; firstFrame?: string; performance?: string; camera?: string; lastFrame?: string;
      manualPrompt?: string; manualPromptUpdatedAt?: string;
      beats?: { startSec: number; endSec: number; action: string }[];
      dialogue?: { speaker: string; line: string; startSec: number; endSec: number }[];
      narration?: { line: string; startSec: number; endSec: number; purpose?: string }[];
    };
    if (spec.manualPrompt) {
      lines.push(currentSafetyAdaptation(shot) ? "当前安全改编的可见分镜版本（原版另行留档）：" : "当前人工确认版本（唯一事实来源，最高优先级）：");
      lines.push(spec.manualPrompt);
      lines.push("以下结构化字段仅用于补充人工确认版未提及的信息；任何冲突内容以人工确认版为准，旧台词、旧动作和旧镜头措辞必须全部丢弃。");
    }
    if (spec.logline) lines.push(`剧情任务：${spec.logline}`);
    if (spec.firstFrame) lines.push(`首帧状态：${spec.firstFrame}`);
    if (spec.beats?.length) {
      lines.push("分段节拍：");
      for (const b of spec.beats) lines.push(`  ${b.startSec}-${b.endSec}秒 ${b.action}`);
    }
    if (spec.performance) lines.push(`可见表演：${spec.performance}`);
    if (spec.camera) lines.push(`摄影：${spec.camera}`);
    if (spec.dialogue?.length) {
      lines.push(`台词：${spec.dialogue.map((d) => `${d.speaker}（${d.startSec}-${d.endSec}秒）「${d.line}」`).join("；")}`);
    }
    if (spec.narration?.length) {
      lines.push(`画外旁白：${spec.narration.map((n) => `${n.startSec}-${n.endSec}秒「${n.line}」（${n.purpose ?? "叙事补充"}，不做人物口型）`).join("；")}`);
    }
    if (spec.lastFrame) lines.push(`尾帧状态：${spec.lastFrame}`);
  } catch {
    // 没有结构化结果时退回原始内容
  }
  // 原始描述通常包含结构化字段尚未覆盖的画面意图；始终带上，避免智能体只看到标题与时长。
  if (shot.prompt) lines.push(`原始描述：${shot.prompt}`);
  return lines.join("\n");
}

function assetContext(shotId: string): { text: string; count: number } {
  const refs = listShotAssetRefs(shotId);
  if (refs.length === 0) return { text: "（本分镜尚未挂载任何资产）", count: 0 };
  const label: Record<string, string> = {
    character: "人物", location: "场景", prop: "道具",
    first_frame: "首帧", last_frame: "尾帧", style: "风格",
  };
  return {
    text: refs.map((r) =>
      `- [${label[r.role] ?? r.role}] ${r.item?.title ?? "（已删除）"}（${r.item?.uid ?? "-"}）${r.ready ? "" : " ⚠ 尚未批准"}`
    ).join("\n"),
    count: refs.length,
  };
}

export const SYSTEM_KEYFRAME = `你是漫剧分镜的关键帧设计师。为这一镜写一张【2×2 四宫格关键帧总图】的生成提示词。

# 固定四格，位置与语义不可变
- 左上 = First：这一镜的起始画面
- 右上 = 过渡状态1：第一个关键推进之后的状态
- 左下 = 过渡状态2：第二个关键推进之后的状态
- 右下 = Last：这一镜的结束画面，供下一镜衔接

# 硬性要求
1. 必须把这一镜的剧情按时间顺序拆成上述**四段**，每段一个画面，依次填入四格。
   四格合起来要能看出完整的剧情走向——**不是越多越好，也不是越少越好，就是四格**。
   这一镜最终只交付**一张图片**，四段内容必须同时存在于同一张 2×2 总图中，不能生成四张独立图片。
2. 四格中的每个角色都必须保持各自的身份、脸型、发型、服装和体型一致；多个角色之间禁止互换或融合特征。
   四格保持同一场景、同一光线与画风，差别只在动作、位置、表情与构图的推进。
3. 画布与成片**同比例**（见下方"成片画面比例"）。因为是 2×2 四宫格、且每格与成片同比例，
   所以**拼合后的总图比例也与成片一致**，可直接作为视频生成的起点，不会有比例错位。
4. 关键帧总图绝不生成字幕。即使上下文含有对白或旁白，也只能用人物口型、表情、动作与镜头反应表达，禁止把台词或旁白写进画面。
   禁止字幕、对白文字、台词文字、旁白文字、对话框、文字气泡、说明条、片名、时间码和面板标签。
   剧情中真实存在的标牌、屏幕或道具文字不属于字幕，但仅在剧情明确要求时出现，并须准确、完整、清晰。
5. 四格之间用细白线分隔；除上述剧情内真实物件文字外，不出现其他文字、编号、箭头、水印或品牌标识。
6. 提示词要写清：这是一张 2×2 四宫格总图，并按位置（左上/右上/左下/右下）说明每一格画什么。
7. 这张图会配合**已挂载的资产参考图**一起提交，所以人物/场景的外观细节不用重复写，
   重点放在**四个瞬间的动作与构图**。

# 输出格式
只输出 JSON，不要解释、不要代码围栏：
{
  "panels": [
    { "position": "左上", "role": "First", "description": "这一格的具体画面" },
    { "position": "右上", "role": "过渡1", "description": "……" },
    { "position": "左下", "role": "过渡2", "description": "……" },
    { "position": "右下", "role": "Last", "description": "……" }
  ],
  "prompt": "整张 2×2 四宫格总图的生成提示词（250-450 字，按位置逐格描述）"
}
注意：系统会以 panels 四个字段为唯一事实来源，重新组装最终提交给生图模型的单一提示词。`;

export const SYSTEM_VIDEO = `你是漫剧视频导演，只写动态执行提示词，不写生图提示词。
依据当前已确认分镜、对白和时长独立写作。优选图确定视觉形象及四个先后状态：左上First→右上过渡→左下过渡→右下Last，不是等长四段。
不复述关键帧生图提示词、四格文字或生图修正历史；参考画面与剧情冲突必须报告，不凭像素或旧图修正新增剧情。
通常200–400字，复杂对白可更长，绝不为长度目标删对白或截断因果动作。
使用2–3个自然动作阶段，必要时4个，标题【0-3秒｜准备/接触】等；从0连续覆盖完整时长，不必逐格标签或等分。
写清谁受何触发、接触/作用方向、过程、可见结局，保留确认机位和转场，不擅自强制单一连续镜头。
对白与旁白逐字完整出现一次，注明说话者与原始起止秒数。对白用于口型且不出字幕；旁白标明画外音、不做人物口型。不改变音频顺序或新增重叠。
不重复外貌、服装、场景设计或附件清单，系统按实际上传次序补上简短参考映射。
有效视频驳回及审核意见须转成正文中的动作、时序、口型或运镜指令，去重合并；不能把抱怨和修正历史原样附在尾部。
成片不得出现四宫格、分隔线、编号、字幕；角色唯一、不串脸、不改变既定道具尺寸。
只输出JSON：{"prompt":"完整动态提示词"}。`;

export const KEYFRAME_PROMPT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["panels", "prompt"],
  properties: {
    panels: {
      type: "array",
      minItems: 4,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["position", "role", "description"],
        properties: {
          position: { type: "string", enum: ["左上", "右上", "左下", "右下"] },
          role: { type: "string", enum: ["First", "过渡1", "过渡2", "Last"] },
          description: { type: "string" },
        },
      },
    },
    prompt: { type: "string" },
  },
} as const;

export const VIDEO_PROMPT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["prompt"],
  properties: { prompt: { type: "string" } },
} as const;

function fmtSec(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

export { panelsFromKeyframePrompt };
function normalizeKeyframePanels(input: unknown): { ok: true; panels: ShotPanel[] } | { ok: false; message: string } {
  const raw = Array.isArray(input) ? input as PromptPanel[] : [];
  if (raw.length !== 4) {
    return {
      ok: false,
      message: `关键帧总图固定为 2×2 四格，但模型给了 ${raw.length} 格。请重试；若反复出现，请检查分镜内容是否足够拆成四个瞬间。`,
    };
  }
  const panels: ShotPanel[] = [];
  for (let i = 0; i < FIXED_KEYFRAME_PANELS.length; i++) {
    const expected = FIXED_KEYFRAME_PANELS[i];
    const source = raw[i] ?? {};
    const position = String(source.position ?? "").trim();
    const role = String(source.role ?? source.label ?? "").trim();
    const description = String(source.description ?? "").trim();
    if (position !== expected.position) {
      return { ok: false, message: `第 ${i + 1} 格位置必须是"${expected.position}"，模型给的是"${position || "空"}"。` };
    }
    const aliases: readonly string[] = expected.aliases;
    if (!aliases.includes(role)) {
      return { ok: false, message: `${expected.position} 格角色必须是"${expected.role}"，模型给的是"${role || "空"}"。` };
    }
    if (description.length < 12) {
      return { ok: false, message: `${expected.position} 格缺少具体画面描述，无法组成可复现的关键帧总图。` };
    }
    panels.push({ position: expected.position, role: expected.role, description });
  }
  return { ok: true, panels };
}

const KEYFRAME_SUBTITLE_TERM = /(?:字幕|对白文字|台词文字|旁白文字|对话框|文字气泡|对白气泡|说明条|片名|时间码|面板标签|subtitles?|captions?|speech\s*bubbles?)/iu;
const KEYFRAME_SUBTITLE_POSITIVE = /(?:显示|出现|呈现|加入|添加|生成|带有|配上|写出|打出|标注|准确|清晰|位于|置于|放在)/iu;
const KEYFRAME_SUBTITLE_NEGATION = /(?:禁止|严禁|不得|不可|不要|绝不|不应|不出现|不生成|不显示|不添加|不加入|无字幕|without\s+(?:subtitles?|captions?|speech\s*bubbles?))/iu;

/**
 * 找出要求把对白/旁白做成画面文字的指令。
 * “画面不要出现字幕”是合法的负向约束，不应被误判。
 */
export function keyframeSubtitleInstructionIssue(text: string): string | undefined {
  const clauses = String(text ?? "")
    .split(/[，,。；;\n]+/u)
    .map((clause) => clause.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    if (!KEYFRAME_SUBTITLE_TERM.test(clause)) continue;
    if (KEYFRAME_SUBTITLE_NEGATION.test(clause)) continue;
    if (KEYFRAME_SUBTITLE_POSITIVE.test(clause) || /(?:下方|底部|画面内|画面中).*(?:字幕|对白文字|台词文字|旁白文字|对话框|气泡)/u.test(clause)) {
      return clause;
    }
  }
  return undefined;
}

/**
 * 兼容旧数据：提交生图前移除历史提示词中明确要求显示字幕的短句。
 * 新生成的 AI 提示词仍会走严格校验；这里仅避免旧提示词绕过新规则。
 */
export function stripKeyframeSubtitleInstructions(text: string): { prompt: string; removed: boolean } {
  let removed = false;
  const chunks = String(text ?? "").split(/([，,。；;\n]+)/u);
  const prompt = chunks.map((chunk) => {
    if (!chunk || /^[，,。；;\n]+$/u.test(chunk)) return chunk;
    if (!keyframeSubtitleInstructionIssue(chunk)) return chunk;
    removed = true;
    return "";
  }).join("")
    .replace(/[，,]{2,}/gu, "，")
    .replace(/^[，,。；;\s]+|[，,；;\s]+$/gu, "")
    .trim();
  return { prompt, removed };
}

function validateKeyframePanelsNoSubtitles(panels: ShotPanel[]): string | undefined {
  for (const panel of panels) {
    const issue = keyframeSubtitleInstructionIssue(panel.description);
    if (issue) return `${panel.position}格要求生成画面字幕：“${issue}”`;
  }
  return undefined;
}

/**
 * 关键帧的最终提示词由系统从四个已验证面板确定性组装。
 *
 * 这样模型即使在 prompt 字段里漏掉一格、改变顺序或擅自生成多张图，
 * 也不会影响真正提交给生图供应商的内容。最终契约永远是：
 * 一张图片、2×2 四格、四格顺序固定、整体比例与成片一致。
 */
export function buildCompositeKeyframePrompt(aspectRatio: string, panels: ShotPanel[]): string {
  return [
    "只生成一张完整的图片，不要生成四张独立图片、不要输出图片组或拼贴预览。",
    `画布整体比例固定为 ${aspectRatio}，采用严格的 2×2 等分四宫格排版；每格也保持 ${aspectRatio} 比例，四格之间用细白线分隔。`,
    "四格表现同一个分镜中按时间连续推进的四个状态；每个人物跨四格必须保持各自的脸型、发型、服装与体型，多个角色之间禁止互换或融合特征，同时保持同一场景、同一光线与画风，只改变动作、位置、表情和构图。",
    `左上（First，起始画面）：${panels[0].description}`,
    `右上（过渡1，第一个关键推进）：${panels[1].description}`,
    `左下（过渡2，第二个关键推进）：${panels[2].description}`,
    `右下（Last，结束画面，供下一镜衔接）：${panels[3].description}`,
    "阅读顺序必须按左上→右上→左下→右下，能一眼看出从 First 到 Last 的剧情走向。",
    "关键帧总图绝不出现字幕：禁止对白文字、台词文字、旁白文字、对话框、文字气泡、说明条、片名、时间码和面板标签；对白与旁白只通过人物口型、表情、动作和镜头反应表达。",
    "只有剧情明确要求、且真实存在于标牌、屏幕或道具上的文字可以出现；除此之外不要出现文字、编号、箭头、水印或品牌标识。",
  ].join("\n");
}

type DialogueSpec = {
  speaker?: string;
  line?: string;
  startSec?: number;
  endSec?: number;
};

type NarrationSpec = {
  line?: string;
  startSec?: number;
  endSec?: number;
};

export function videoPromptIssues(prompt: string, shot: Shot): string[] {
  const issues: string[] = [];
  const compactPrompt = prompt.replace(/\s+/g, "").replace(/[–—－]/g, "-");
  const durationSec = Math.max(0.1, shot.durationMs / 1000);
  // Causal stages and legacy four-region headers both work, without equal quarters.
  const headers = [...compactPrompt.matchAll(/【(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)秒(?:[｜|][^】]*)?】/gu)];
  if (headers.length < 2 || headers.length > 4) issues.push("动作时间轴需要2–4个连续阶段");
  let end = 0;
  for (const header of headers) {
    const start = Number(header[1]), stop = Number(header[2]);
    if (Math.abs(start - end) > 0.01 || stop <= start || stop > durationSec + 0.01) {
      issues.push("动作阶段必须从0连续覆盖、不重叠、不越界");
      break;
    }
    end = stop;
  }
  if (Math.abs(end - durationSec) > 0.01) issues.push("动作时间轴必须结束于" + fmtSec(durationSec) + "秒");

  let spec: { dialogue?: DialogueSpec[]; narration?: NarrationSpec[] } = {};
  try {
    spec = JSON.parse(shot.specJson || "{}") as typeof spec;
  } catch {
    return issues;
  }
  if (!Array.isArray(spec.dialogue ?? []) || !Array.isArray(spec.narration ?? [])) {
    return [...issues, "确认分镜的对白或旁白结构无效，请先修订分镜"];
  }
  const expectedLines = new Map<string, number>();
  for (const entry of [...(spec.dialogue ?? []), ...(spec.narration ?? [])]) {
    const line = String(entry.line ?? "").trim();
    if (line) expectedLines.set(line, (expectedLines.get(line) ?? 0) + 1);
    const start = Number(entry.startSec), stop = Number(entry.endSec);
    if (!Number.isFinite(start) || !Number.isFinite(stop) || start < 0 || stop <= start || stop > durationSec) {
      issues.push("确认分镜的音频时段无效或越界，请先修订分镜，不擅自改时段");
    }
  }
  for (const [line, expected] of expectedLines) {
    if (prompt.split(line).length - 1 > expected) issues.push(`对白/旁白重复：「${line}」只能按确认分镜出现${expected}次`);
  }
  for (const dialogue of spec.dialogue ?? []) {
    const line = String(dialogue.line ?? "").trim();
    if (!line) continue;
    if (!prompt.includes(line)) {
      issues.push(`台词没有逐字完整出现：「${line}」`);
      continue;
    }
    const index = prompt.indexOf(line);
    const context = prompt.slice(Math.max(0, index - 120), Math.min(prompt.length, index + line.length + 120));
    if (dialogue.speaker && !context.includes(dialogue.speaker)) issues.push(`台词「${line}」必须标明说话者${dialogue.speaker}`);
    const start = Number(dialogue.startSec);
    const end = Number(dialogue.endSec);
    const exactTime = [
      `第${start}-${end}秒`,
      `第${start}–${end}秒`,
      `${start}-${end}秒`,
      `${start}–${end}秒`,
      `【${start}-${end}秒`,
      `【${start}–${end}秒`,
    ].some((needle) => context.includes(needle));
    // 接受“1秒开始……持续至6秒”这类等价自然表达；此前只认连字符导致合法结果被卡住。
    const compactContext = context.replace(/\s+/g, "").replace(/[–—－]/g, "-");
    const startLabel = fmtSec(start).replace(".", "\\.");
    const endLabel = fmtSec(end).replace(".", "\\.");
    const naturalTime = new RegExp(
      `(?:第)?${startLabel}秒.{0,${Math.max(100, line.length + 60)}}(?:持续至|直到|延续至|说到|说完(?:于)?)(?:第)?${endLabel}秒`,
      "u",
    ).test(compactContext);
    const correctTime = exactTime || naturalTime;
    if (!correctTime) {
      issues.push(`台词「${line}」必须标注并保持原始时间 ${start}-${end} 秒，不得拆改时段`);
    }
  }
  for (const narration of spec.narration ?? []) {
    const line = String(narration.line ?? "").trim();
    if (!line) continue;
    if (!prompt.includes(line)) {
      issues.push(`旁白没有逐字完整出现：「${line}」`);
      continue;
    }
    const index = prompt.indexOf(line);
    const context = prompt.slice(Math.max(0, index - 120), Math.min(prompt.length, index + line.length + 140));
    const start = Number(narration.startSec);
    const end = Number(narration.endSec);
    const correctTime = [
      `第${start}-${end}秒`, `第${start}–${end}秒`, `${start}-${end}秒`, `${start}–${end}秒`,
      `【${start}-${end}秒`, `【${start}–${end}秒`,
    ].some((needle) => context.includes(needle));
    if (!correctTime) issues.push(`旁白「${line}」必须标注并保持原始时间 ${start}-${end} 秒`);
    if (!/(?:画外|旁白)/u.test(context) || !/(?:不做|无需|禁止).{0,8}口型/u.test(context)) {
      issues.push(`旁白「${line}」必须明确标注为画外音且不做人物口型`);
    }
  }
  return issues;
}

function productionContractContext(drama: ReturnType<typeof getDrama>): string {
  if (!drama) return "";
  const c = drama.productionContract;
  return [
    "# 本项目生产契约（项目级硬约束）",
    `题材与节奏：${c.genre}`,
    `视觉语言：${c.visualLanguage}`,
    `色彩与材质：${c.palette}`,
    `世界观与连续性：${c.worldRules}`,
    `角色规则：${c.characterRules}`,
    `提示词规则：${c.promptRules}`,
    `对白/旁白策略：${c.dialogue.narrationPolicy}`,
    `禁用内容：${c.forbiddenContent}`,
    `交付：${c.delivery.aspectRatio}，${c.delivery.resolution}，${c.delivery.fps}fps${c.delivery.subtitles ? "；字幕仅在最终成片阶段处理，关键帧图与生成视频不得烧入字幕" : ""}`,
  ].join("\n");
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidates = fence ? [fence[1].trim(), trimmed] : [trimmed];
  let sawObjectStart = false;
  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }

    // 不再粗暴截取“第一个 { 到最后一个 }”。Codex 偶尔会在正式 JSON 前后
    // 加说明、示例或另一对花括号；逐个扫描完整对象才能避免把多段内容粘成坏 JSON。
    for (let start = candidate.indexOf("{"); start >= 0; start = candidate.indexOf("{", start + 1)) {
      sawObjectStart = true;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let index = start; index < candidate.length; index += 1) {
        const char = candidate[index];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (char === "\\") {
            escaped = true;
          } else if (char === '"') {
            inString = false;
          }
          continue;
        }
        if (char === '"') {
          inString = true;
          continue;
        }
        if (char === "{") depth += 1;
        if (char !== "}") continue;
        depth -= 1;
        if (depth !== 0) continue;
        try {
          return JSON.parse(candidate.slice(start, index + 1));
        } catch (error) {
          lastError = error;
          break;
        }
      }
    }
  }

  if (!sawObjectStart) throw new Error("模型输出里找不到 JSON 对象");
  throw new Error(`模型输出中的 JSON 对象均无法解析：${String(lastError)}`);
}

/**
 * 某些兼容 OpenAI Responses 的代理不会遵守 outputSchema，而是直接返回提示词正文。
 * 视频提示词仍可通过时间段、关键帧区域和逐字台词校验判断是否合格，因此允许降级接收；
 * 关键帧必须依赖四个结构化 panels，不能做同样的宽松处理。
 */
function plainVideoPrompt(text: string): string {
  const trimmed = text.trim();
  const fence = /```(?:text|markdown)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = (fence ? fence[1] : trimmed).trim();
  // 模型偶尔会吐出结构坏掉的 JSON（例如把分段文字写成了键名）：这种内容绝不能被当成
  // “纯文本提示词”保存，否则整段 {"prompt": ...} 会被原样写进分镜提示词里。
  if (/^[{[]/.test(candidate)) return "";
  return candidate;
}

export type PreparedShotPromptRequest = {
  shot: Shot;
  prompt: string;
  systemPrompt: string;
  outputSchema: unknown;
  aspectRatio: string;
  videoModel: string;
  imageReferenceContract: string;
  avoidBlock: string;
  keyframeQcFeedbackBlock: string;
  videoCharacterCountContract: string;
  videoCharacterIdentityContract: string;
  cognitionBlock: string;
  videoReferencePlan?: ReturnType<typeof planShotReferences>;
  videoReferenceManifest: string;
  videoSourceSignature: string;
  localImagePaths: string[];
};

/** 把最近一次有效画面自检转成返工输入；报告只描述旧图缺陷，不代表新图已通过。 */
export function keyframeQcFeedbackBlock(shotId: string): string {
  const qc = latestKeyframeImageQcForPrompt(shotId);
  if (!qc || qc.manualReview?.valid || qc.status === "passed" || qc.status === "stale" || !qc.report) return "";
  const shot = getShot(shotId);
  const adaptation = shot && currentSafetyAdaptation(shot);
  // Older v2 reports have no source signature; their old direct-action requirements
  // must also stop applying after a genuine visual revision.
  if (adaptation && (qc.finishedAt ?? qc.updatedAt) <= adaptation.changedAt) return "";
  const report = qc.report;
  const issues = [
    ...report.hardIssues.map((issue) => `- 必须修正：${issue.trim()}`),
    ...report.warnings.map((warning) => `- 注意核对：${warning.trim()}`),
  ].filter((line) => !line.endsWith("："));
  if (!issues.length && !report.feedback.trim()) return "";
  return [
    "\n【关键帧自检返工注意事项（系统记录）】",
    `来源：上一候选图 ${qc.assetId} 的画面自检；以下是旧图问题，不表示新图已修复。`,
    ...issues,
    report.feedback.trim() ? `- 自检修正建议：${report.feedback.trim()}` : "",
    "请对照分镜原始剧情、已挂载资产和前后镜连续性，先判断问题是否源于错误提示词；无剧情依据的突兀人物或道具应从四格描述中删除，不要为迎合旧提示词新造资产。其余问题逐格改成可见的动作、构图、状态或身份约束；不能只在末尾复述问题。新图生成后仍需重新自检。",
    "【关键帧自检返工注意事项结束】",
  ].filter(Boolean).join("\n");
}

const MANUAL_VIDEO_PROFILE: ProviderProfile = {
  id: "manual-video-reference-pack",
  label: "手动上传 · 5 张参考位",
  capability: "video",
  adapter: "manual",
  enabled: true,
  priority: 999,
  config: { maxReferences: 5 },
  transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
  features: { supportsMultiReference: true, maxReferences: 5 },
};

function videoReferencePackingManifest(
  shot: Shot,
  aspectRatio: string,
  faceGridEnabled: boolean,
  referencePlan: ReturnType<typeof planShotReferences> | undefined,
  videoModel = "",
  videoProfileId = "",
): string {
  if (!referencePlan) return "";
  const selection = resolveProfile({
    capability: "video",
    profileId: videoProfileId || undefined,
    needs: {
      aspectRatio,
      durationSeconds: Math.round(shot.durationMs / 1000),
      faceGridPreprocess: faceGridEnabled,
    },
  });
  const profile = selection.ok ? selection.profile : MANUAL_VIDEO_PROFILE;
  const preview = planReferencePacking({
    prompt: "",
    referenceImages: referencePlan.references,
    options: videoModel ? { model: videoModel } : {},
  }, profile);
  return buildReferencePackingManifest(preview, profile.adapter === "jimeng-browser" ? "图片" : "附件", true);
}

/** 移除系统动态生成的参考图附件清单，避免模型切换后残留旧编号。 */
export function stripReferenceManifests(prompt: string): string {
  let current = prompt;
  const pattern = /\n?【(?:实际参考(?:附件|图片)映射|参考图上传顺序与作用)[^】]*】[\s\S]*?(?=\n【(?:必须优先规避|实际参考(?:附件|图片)映射|参考图上传顺序与作用)|$)/gu;
  let next = current.replace(pattern, "");
  while (next !== current) {
    current = next;
    next = current.replace(pattern, "");
  }
  return current.trimEnd();
}

/** 视频提示词的语义正文与系统动态区块分离；保存和提交时不会固化旧模型编号。 */
export function stripManagedVideoPrompt(prompt: string): string {
  const withoutCountContract = stripReferenceManifests(prompt)
    .replace(/\n?【人物实体数量锁定（系统强制）】[\s\S]*?(?=\n【|$)/gu, "")
    .replace(/\n?【人物语义身份锁定（系统强制）】[\s\S]*?(?=\n【|$)/gu, "")
    .replace(/\n?【人物认知任务（系统规划）】[\s\S]*?(?=\n【|$)/gu, "");
  return stripVideoSystemBlocks(stripAvoidBlock(withoutCountContract)).trim();
}

type PromptWriterResult =
  | { ok: true; result: WrittenPrompt }
  | { ok: false; error: { code: string; message: string } };

/** 构建可交给同步模型或 Codex 后台任务的完整写作请求，但不调用模型、不写入分镜。 */
export function prepareShotPromptRequest(
  shotId: string,
  target: PromptTarget,
  options: { videoModel?: string; videoProfileId?: string; reviewFeedback?: string } = {},
):
  | { ok: true; request: PreparedShotPromptRequest }
  | { ok: false; error: { code: string; message: string } } {
  const shot = getShot(shotId);
  if (!shot) return { ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } };

  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const aspectRatio = drama?.aspectRatio ?? "3:4";
  const assets = assetContext(shotId);
  const adapted = currentSafetyAdaptation(shot);
  // Pre-adaptation character/action directives may demand the refused action again.
  const cognitionBlock = target === "keyframe" && !adapted ? shotCognitionPromptBlock(shot) : "";
  const avoidBlock = target === "keyframe" ? composeAvoidBlock("shot", shotId, "image", { since: adapted?.changedAt }).block : "";
  const qcFeedbackBlock = target === "keyframe" ? keyframeQcFeedbackBlock(shotId) : "";
  const imageReferenceContract = target === "keyframe"
    ? buildImageReferenceContract(planShotReferences(shotId, "image").references)
    : "";
  let videoReferencePlan: ReturnType<typeof planShotReferences> | undefined;
  let videoReferenceManifest = "";
  const videoCharacterCountContract = "";
  const videoCharacterIdentityContract = "";

  if (target === "video") {
    videoReferencePlan = planShotReferences(shot.id, "video");

    if (videoReferencePlan.blocked.length > 0) {
      const list = videoReferencePlan.blocked
        .map((blocked) => `${blocked.uid}《${blocked.title}》（${blocked.reason}）`)
        .join("；");
      return {
        ok: false,
        error: { code: "ASSET_REF_NOT_READY", message: `生视频参考图尚未就绪：${list}。请先批准对应资产，或解除该引用。` },
      };
    }
    if (!videoReferencePlan.keyframe) {
      return {
        ok: false,
        error: { code: "KEYFRAME_REQUIRED", message: "生视频提示词必须包含已优选的关键帧总图。请先在「关键帧图」区域点击“优选”。" },
      };
    }
    videoReferenceManifest = videoReferencePackingManifest(
      shot,
      aspectRatio,
      Boolean(drama?.faceGridEnabled),
      videoReferencePlan,
      options.videoModel,
      options.videoProfileId,
    );
  }

  const prompt = target === "video" ? [
    productionContractContext(drama), videoStoryContext(shot, aspectRatio),
    options.videoModel ? "# 视频模型\n" + options.videoModel : "",
    "# 优选图读取规则\n只读取实际提供的图像。四格顺序为左上→右上→左下→右下，不等于等长时间段。没有视觉能力时依据确认分镜和参考映射，不宣称看到了像素。",
    videoReferenceManifest, compactVideoSafety(videoReferencePlan?.characterNames ?? []),
    videoFeedbackContext(shot),
    options.reviewFeedback ? "# 本轮审核改写要求（融入正文，改完仍需复审）\n"
      + "已确认分镜和优选图是依据；审核建议不得改变其起幅、机位或切换。若建议冲突，只修正与依据一致的部分，不执行冲突建议。\n" + options.reviewFeedback : "",
    "# 任务\n独立写出简洁动态提示词。不要输出系统参考映射或审核历史。",
  ].filter(Boolean).join("\n") : [
    productionContractContext(drama), "# 本镜内容", shotContext(shot, aspectRatio),
    "# 本镜已挂载的资产", assets.text, cognitionBlock, imageReferenceContract, avoidBlock, qcFeedbackBlock,
    safetyPresentationGuard(shot),
    "# 任务\n逐格写清四个连续状态，汇总一张2×2关键帧总图。",
  ].filter(Boolean).join("\n");

  return {
    ok: true,
    request: {
      shot,
      prompt,
      systemPrompt: target === "keyframe" ? SYSTEM_KEYFRAME : SYSTEM_VIDEO,
      outputSchema: target === "keyframe" ? KEYFRAME_PROMPT_OUTPUT_SCHEMA : VIDEO_PROMPT_OUTPUT_SCHEMA,
      aspectRatio,
      videoModel: options.videoModel ?? "",
      imageReferenceContract,
      avoidBlock,
      keyframeQcFeedbackBlock: qcFeedbackBlock,
      videoCharacterCountContract,
      videoCharacterIdentityContract,
      cognitionBlock,
      videoReferencePlan,
      videoReferenceManifest,
      videoSourceSignature: target === "video" ? videoSourceSignature(shot, options.videoModel, videoReferenceManifest) : "",
      localImagePaths: target === "video" ? (videoReferencePlan?.references.flatMap((ref) => ref.path ? [ref.path] : []) ?? []) : [],
    },
  };
}

/** 解析并校验智能体输出，返回待人工确认的提示词，不修改数据库。 */
/** 按分镜所属剧集的生产契约清理风格词。契约没有真人实拍要求时原样返回。 */
function sanitizeShotPromptStyle(shot: Shot, prompt: string, appendHardConstraint = true): string {
  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!drama) return prompt;
  return sanitizeStyleAgainstContract(prompt, { visualLanguage: drama.productionContract.visualLanguage }, { appendHardConstraint }).prompt;
}

export function parseShotPromptOutput(
  shotId: string,
  target: PromptTarget,
  text: string,
  profileLabel?: string,
  videoReferenceManifestOverride?: string,
  videoModelOverride?: string,
  keyframeQcFeedbackOverride?: string,
  videoSourceSignatureOverride?: string,
): PromptWriterResult {
  const prepared = prepareShotPromptRequest(shotId, target, { videoModel: videoModelOverride });
  if (!prepared.ok) return prepared;
  const context = prepared.request;
  if (target === "video" && videoSourceSignatureOverride
    && videoSourceSignatureOverride !== videoSourceSignature(context.shot, videoModelOverride, videoReferenceManifestOverride)) {
    return { ok: false, error: { code: "VIDEO_PROMPT_SOURCE_CHANGED",
      message: "写作期间确认剧情、优选参考图或有效视频驳回发生变化，旧结果不会覆盖，请重新写作。" } };
  }
  let parsed: { prompt?: string; panels?: PromptPanel[] };
  try {
    parsed = extractJson(text) as typeof parsed;
  } catch (error) {
    if (target !== "video") {
      return { ok: false, error: { code: "INVALID_OUTPUT", message: `模型输出无法解析：${String(error)}` } };
    }
    const prompt = plainVideoPrompt(text);
    if (!prompt) {
      return { ok: false, error: { code: "EMPTY_PROMPT", message: "模型没有返回视频提示词正文" } };
    }
    parsed = { prompt };
  }

  if (target === "keyframe") {
    const normalized = normalizeKeyframePanels(parsed.panels);
    if (!normalized.ok) {
      return { ok: false, error: { code: "KEYFRAME_PANELS_INVALID", message: normalized.message } };
    }
    const subtitleIssue = validateKeyframePanelsNoSubtitles(normalized.panels);
    if (subtitleIssue) {
      return {
        ok: false,
        error: {
          code: "KEYFRAME_SUBTITLE_FORBIDDEN",
          message: `${subtitleIssue}。关键帧总图绝不允许字幕；请只描述人物口型、表情、动作与镜头反应。`,
        },
      };
    }
    const rawPrompt = buildCompositeKeyframePrompt(context.aspectRatio, normalized.panels)
      + context.cognitionBlock + context.imageReferenceContract + context.avoidBlock
      + (keyframeQcFeedbackOverride ?? context.keyframeQcFeedbackBlock) + "\n" + safetyPresentationGuard(context.shot);
    const prompt = sanitizeShotPromptStyle(context.shot, rawPrompt);
    // 外部后台通路会先自动写回，之后页面仍会轮询同一任务。自身写回会使旧 QC 签名失效，
    // 因此允许“当前已保存的正是本任务结果”；其它已变更的自检一律拦截旧任务。
    if (keyframeQcFeedbackOverride !== undefined
      && keyframeQcFeedbackOverride !== context.keyframeQcFeedbackBlock
      && context.shot.keyframePrompt !== prompt) {
      return { ok: false, error: {
        code: "KEYFRAME_QC_CHANGED",
        message: "写作期间关键帧自检结果或分镜依据发生变化；旧任务未吸收最新问题，请重新发起提示词写作。",
      } };
    }
    return {
      ok: true,
      result: { target, prompt, panels: normalized.panels, keyframeCount: 4, profileLabel },
    };
  }

  const prompt = stripManagedVideoPrompt(String(parsed.prompt ?? "").trim());
  if (!prompt) return { ok: false, error: { code: "EMPTY_PROMPT", message: "模型没有产出提示词，请重试。" } };
  const issues = videoPromptIssues(prompt, context.shot);
  if (issues.length > 0) {
    return {
      ok: false,
      error: { code: "VIDEO_PROMPT_INVALID", message: `视频提示词未通过台词/时间轴校验：${issues.join("；")}` },
    };
  }
  const rawFinalPrompt = prompt;
  // 视频正文只保留动态指令；项目风格由参考图及提交层独立管理。
  // 送审前不能补回通用契约，更不能把契约按200字截成残句。
  return { ok: true, result: { target, prompt: sanitizeShotPromptStyle(context.shot, rawFinalPrompt, false), profileLabel,
    sourceSignature: videoSourceSignatureOverride ?? context.videoSourceSignature,
    referenceManifest: videoReferenceManifestOverride ?? context.videoReferenceManifest } };
}

/**
 * 外部文本通路写提示词完成后把结果写回分镜。
 * 与人工保存共用 parseShotPromptOutput 的校验，只有通过校验的结果才会落库；
 * 用户中途切走页面也不会丢成果（任务列表里也能看到它）。
 */
export function applyShotPromptResult(
  shotId: string,
  target: PromptTarget,
  text: string,
  options: { profileLabel?: string; videoReferenceManifest?: string; videoPromptModel?: string; keyframeQcFeedbackBlock?: string; videoSourceSignature?: string } = {},
): PromptWriterResult {
  const parsed = parseShotPromptOutput(
    shotId,
    target,
    text,
    options.profileLabel,
    options.videoReferenceManifest,
    options.videoPromptModel,
    options.keyframeQcFeedbackBlock,
    options.videoSourceSignature,
  );
  if (!parsed.ok) return parsed;
  if (target === "keyframe") {
    const normalized = normalizeKeyframePanels(parsed.result.panels);
    if (!normalized.ok) return { ok: false, error: { code: "KEYFRAME_PANELS_INVALID", message: normalized.message } };
    updateShot(shotId, { keyframePrompt: parsed.result.prompt, keyframePanels: normalized.panels });
  } else {
    // 只有显式带上了视频模型才覆盖这个字段，避免把用户之前记录的模型清空。
    updateShot(shotId, {
      videoPrompt: parsed.result.prompt,
      specJson: videoPromptStamp(getShot(shotId)!, options.videoSourceSignature
        ?? videoSourceSignature(getShot(shotId)!, options.videoPromptModel, options.videoReferenceManifest),
        options.videoPromptModel, options.videoReferenceManifest),
      ...(options.videoPromptModel ? { videoPromptModel: options.videoPromptModel } : {}),
    });
  }
  return parsed;
}

export async function writeShotPrompt(
  shotId: string,
  target: PromptTarget,
  options: { profileId?: string; videoModel?: string; videoProfileId?: string; reviewFeedback?: string } = {},
): Promise<PromptWriterResult> {
  const prepared = prepareShotPromptRequest(shotId, target, options);
  if (!prepared.ok) return prepared;
  const request = prepared.request;
  const profile = resolveProfile({ capability: "text", profileId: options.profileId });
  const imagePaths = profile.ok && profile.profile.adapter === "codex-agent" ? request.localImagePaths : undefined;
  let issue = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const invoked = await invokeText({
      prompt: request.prompt + (issue ? "\n# 结构校验返工\n" + issue + "\n重新输出完整JSON，逐字保留全部对白和时段。" : ""),
      profileId: options.profileId, localImagePaths: imagePaths,
      systemPromptOverride: request.systemPrompt,
      requestOptions: { codexOutputSchema: request.outputSchema },
    });
    if (!invoked.ok) return { ok: false, error: invoked.error };
    const result = applyShotPromptResult(shotId, target, invoked.text, {
      profileLabel: invoked.profileLabel, videoPromptModel: request.videoModel || undefined,
      videoReferenceManifest: request.videoReferenceManifest,
      keyframeQcFeedbackBlock: target === "keyframe" ? request.keyframeQcFeedbackBlock : undefined,
      videoSourceSignature: target === "video" ? request.videoSourceSignature : undefined,
    });
    if (result.ok || ["KEYFRAME_QC_CHANGED", "VIDEO_PROMPT_SOURCE_CHANGED"].includes(result.error.code)) return result;
    issue = result.error.message;
    if (attempt === 1) return result;
  }
  return { ok: false, error: { code: "PROMPT_FAILED", message: issue } };
}

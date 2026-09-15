import { invokeText } from "../engine/invoke.ts";
import { getDrama, getEpisode, getShot, updateShot, type Shot, type ShotPanel } from "../domain.ts";
import { listShotAssetRefs } from "../assets/shot-refs.ts";
import { composeAvoidBlock, stripAvoidBlock } from "../assets/asset-items.ts";
import { buildImageReferenceContract, planShotReferences } from "./reference-plan.ts";
import { resolveProfile } from "../providers/registry.ts";
import type { ProviderProfile } from "../providers/types.ts";
import { buildReferencePackingManifest, planReferencePacking } from "./reference-packer.ts";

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
};

function shotContext(shot: Shot, aspectRatio: string): string {
  const lines: string[] = [
    `分镜：${shot.code}《${shot.title}》，时长约 ${Math.round(shot.durationMs / 1000)} 秒`,
    `成片画面比例：${aspectRatio}（全剧统一，关键帧总图与成片同比例）`,
  ];
  try {
    const spec = JSON.parse(shot.specJson || "{}") as {
      logline?: string; firstFrame?: string; performance?: string; camera?: string; lastFrame?: string;
      beats?: { startSec: number; endSec: number; action: string }[];
      dialogue?: { speaker: string; line: string; startSec: number; endSec: number }[];
      narration?: { line: string; startSec: number; endSec: number; purpose?: string }[];
    };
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
4. 四格之间用细白线分隔；画面中不出现任何文字、编号或品牌。
5. 提示词要写清：这是一张 2×2 四宫格总图，并按位置（左上/右上/左下/右下）说明每一格画什么。
6. 这张图会配合**已挂载的资产参考图**一起提交，所以人物/场景的外观细节不用重复写，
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

export const SYSTEM_VIDEO = `你是漫剧视频导演。为这一镜写**以“2×2 四宫格关键帧总图”为主参考**的图生视频提示词，必须遵守「EP 方法论」的硬约束。

# 关键帧总图和时间段必须对应
本次会把一张 2×2 四宫格关键帧总图作为第一参考图传给视频模型：
- 左上 = First：起始状态
- 右上 = 过渡1：第一个关键推进
- 左下 = 过渡2：第二个关键推进
- 右下 = Last：结束状态，供下一镜衔接
上下文中已经给出四格各自对应的秒数区间。视频提示词必须按照这个顺序推进，
每个时间段开头写明所参考的区域，例如：
【3-6秒｜关键帧区域：右上 过渡1】……

四格只是动作控制图，最终视频必须是**一个连续镜头**，画面中不能出现四宫格、分隔线、编号或拼图边框。

# 硬约束
1. 时间分段必须从 0 连续覆盖到镜头结束时长的最后一秒，不留未说明的空档、不越界。
2. 每个时间段都必须带“关键帧区域”标签；可以在一格区域内继续拆分更细动作，
   但标签必须保持对应，禁止跳区或打乱左上→右上→左下→右下的顺序。
3. 一镜只承载【一个主视觉任务】、【至多一处主要情绪转折】、【至多一个主运镜】。
4. 动作预算上限：10 秒内最多 2 个主要动作 + 2 个辅助动作 + 3 个微表情 + 1 个运镜。这是上限，不是必须用满。
5. 台词**必须逐字保留**，不得删改或增补，并给出说话者的起止时点。
   写法：把原文台词完整写进对应时段，并注明是"用于口型与节奏，画面中不要出现字幕"。
   例：第4-10秒，林见星开口说「十秒，一枚螺丝，救我自己。」（用于口型与节奏，画面中不要出现字幕）
   台词时间轴与四格区域时间窗是两套并行标注：若一句台词跨越区域边界，只在台词开始的区域完整写一次并标明原始总时段；
   后一区域只写“承接上一句对白至第X秒”，禁止拆台词、重复整句或擅自改变原始起止时间。
   同时保留"说话→反应"的先后因果。
6. 上下文中若有画外旁白，必须逐字保留并标明原始起止时间，同时写明“画外音，不做人物口型”；不得让旁白与人物对白重叠，也不得把旁白改成角色开口。
7. 起始画面与结束画面都要写具体（位置、朝向、视线、姿态、道具、接触关系），便于与下一镜衔接。
8. 禁止用"开始动作""情绪变化""完成动作""终态稳定"这类通用模板句凑数；每一段都要写清：谁、受什么触发、向何处、动作如何开始/变化/结束。

# 关于参考图
本次会传入关键帧总图和若干资产参考图。系统会在你的提示词后自动追加「参考图使用说明」，
明确第几张是四宫格关键帧、第几张负责人物/场景/道具。你只写“怎么动、镜头怎么走”和区域映射，
不要重复描述人物长相、发型、服装与场景结构。

# 输出格式
只输出 JSON，不要解释、不要代码围栏：
{ "prompt": "整镜的生视频提示词（500-800 字，按时间分段书写，每段标注关键帧区域）" }`;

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

/**
 * 给视频提示词模型提供不可混淆的四格时间映射。
 * 四个区域按镜头时长等分为连续时间窗，确保字幕式标签和方格位置一一对应。
 */
function keyframePanelContext(shot: Shot): string {
  if (shot.keyframePanels.length !== 4) {
    return "# 关键帧总图\n（当前分镜尚未保存完整的四格拆解）";
  }
  const durationSec = Math.max(0.1, shot.durationMs / 1000);
  const bounds = [0, durationSec / 4, durationSec / 2, (durationSec * 3) / 4, durationSec];
  const lines = [
    "# 关键帧总图（视频的视觉主参考）",
    "这张总图是 2×2 四宫格。视频必须按下面的区域和时间顺序推进：",
  ];
  shot.keyframePanels.forEach((panel, i) => {
    lines.push(
      `- ${panel.position}（${panel.role}）｜第 ${i + 1}/4 段 ${fmtSec(bounds[i])}-${fmtSec(bounds[i + 1])}秒：${panel.description}`,
    );
  });
  lines.push("提示词中的每个时间分段都必须标注对应的关键帧区域，不能只写时间不写区域。");
  return lines.join("\n");
}

const FIXED_KEYFRAME_PANELS = [
  { position: "左上", role: "First", aliases: ["First", "首帧", "起始状态", "起始画面"] },
  { position: "右上", role: "过渡1", aliases: ["过渡1", "过渡状态1"] },
  { position: "左下", role: "过渡2", aliases: ["过渡2", "过渡状态2"] },
  { position: "右下", role: "Last", aliases: ["Last", "尾帧", "结束状态", "结束画面"] },
] as const;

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

/**
 * 关键帧的最终提示词由系统从四个已验证面板确定性组装。
 *
 * 这样模型即使在 prompt 字段里漏掉一格、改变顺序或擅自生成多张图，
 * 也不会影响真正提交给生图供应商的内容。最终契约永远是：
 * 一张图片、2×2 四格、四格顺序固定、整体比例与成片一致。
 */
function buildCompositeKeyframePrompt(aspectRatio: string, panels: ShotPanel[]): string {
  return [
    "只生成一张完整的图片，不要生成四张独立图片、不要输出图片组或拼贴预览。",
    `画布整体比例固定为 ${aspectRatio}，采用严格的 2×2 等分四宫格排版；每格也保持 ${aspectRatio} 比例，四格之间用细白线分隔。`,
    "四格表现同一个分镜中按时间连续推进的四个状态；每个人物跨四格必须保持各自的脸型、发型、服装与体型，多个角色之间禁止互换或融合特征，同时保持同一场景、同一光线与画风，只改变动作、位置、表情和构图。",
    `左上（First，起始画面）：${panels[0].description}`,
    `右上（过渡1，第一个关键推进）：${panels[1].description}`,
    `左下（过渡2，第二个关键推进）：${panels[2].description}`,
    `右下（Last，结束画面，供下一镜衔接）：${panels[3].description}`,
    "阅读顺序必须按左上→右上→左下→右下，能一眼看出从 First 到 Last 的剧情走向。",
    "画面中不要出现任何文字、编号、箭头、水印或品牌标识。",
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

function videoPromptIssues(prompt: string, shot: Shot): string[] {
  const issues: string[] = [];
  const regions = ["左上", "右上", "左下", "右下"] as const;
  const compactPrompt = prompt.replace(/\s+/g, "").replace(/[–—－]/g, "-");
  const durationSec = Math.max(0.1, shot.durationMs / 1000);
  const bounds = [0, durationSec / 4, durationSec / 2, (durationSec * 3) / 4, durationSec];
  // 只解析正式分段标题，不能用 indexOf("右上")：正文中的“人物右上方”不是关键帧区域标签。
  const sectionHeaders = [...compactPrompt.matchAll(
    /【(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)秒[｜|]关键帧区域[:：](左上|右上|左下|右下)[^】]*】/gu,
  )];
  regions.forEach((region, index) => {
    const timeLabel = `${fmtSec(bounds[index])}-${fmtSec(bounds[index + 1])}秒`;
    const header = sectionHeaders[index];
    const start = Number(header?.[1]);
    const end = Number(header?.[2]);
    if (!header || header[3] !== region || Math.abs(start - bounds[index]) > 0.01 || Math.abs(end - bounds[index + 1]) > 0.01) {
      issues.push(`${region}区域必须标注连续时间段 ${timeLabel}`);
    }
  });
  if (sectionHeaders.length > 4) issues.push("视频提示词只能有四个关键帧区域主分段");

  let spec: { dialogue?: DialogueSpec[]; narration?: NarrationSpec[] } = {};
  try {
    spec = JSON.parse(shot.specJson || "{}") as typeof spec;
  } catch {
    return issues;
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

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型输出里找不到 JSON");
  return JSON.parse(candidate.slice(start, end + 1));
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
  videoReferencePlan?: ReturnType<typeof planShotReferences>;
  videoReferenceManifest: string;
};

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
  return buildReferencePackingManifest(preview);
}

/** 移除系统动态生成的参考图附件清单，避免模型切换后残留旧编号。 */
export function stripReferenceManifests(prompt: string): string {
  let current = prompt;
  const pattern = /\n?【(?:实际参考附件映射|参考图上传顺序与作用)[^】]*】[\s\S]*?(?=\n【(?:必须优先规避|实际参考附件映射|参考图上传顺序与作用)|$)/gu;
  let next = current.replace(pattern, "");
  while (next !== current) {
    current = next;
    next = current.replace(pattern, "");
  }
  return current.trimEnd();
}

/** 视频提示词的语义正文与系统动态区块分离；保存和提交时不会固化旧模型编号。 */
export function stripManagedVideoPrompt(prompt: string): string {
  return stripAvoidBlock(stripReferenceManifests(prompt)).trim();
}

type PromptWriterResult =
  | { ok: true; result: WrittenPrompt }
  | { ok: false; error: { code: string; message: string } };

/** 构建可交给同步模型或 Codex 后台任务的完整写作请求，但不调用模型、不写入分镜。 */
export function prepareShotPromptRequest(
  shotId: string,
  target: PromptTarget,
  options: { videoModel?: string; videoProfileId?: string } = {},
):
  | { ok: true; request: PreparedShotPromptRequest }
  | { ok: false; error: { code: string; message: string } } {
  const shot = getShot(shotId);
  if (!shot) return { ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } };

  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const aspectRatio = drama?.aspectRatio ?? "3:4";
  const assets = assetContext(shotId);
  const avoidBlock = composeAvoidBlock("shot", shotId, target === "keyframe" ? "image" : "video").block;
  const imageReferenceContract = target === "keyframe"
    ? buildImageReferenceContract(planShotReferences(shotId, "image").references)
    : "";
  let videoReferencePlan: ReturnType<typeof planShotReferences> | undefined;
  let videoReferenceManifest = "";

  if (target === "video") {
    const keyframeLayout = normalizeKeyframePanels(shot.keyframePanels);
    if (!keyframeLayout.ok) {
      return {
        ok: false,
        error: {
          code: "KEYFRAME_REQUIRED",
          message: `生视频提示词必须基于规范的四格关键帧总图：${keyframeLayout.message} 请先用「AI 写关键帧提示词」重新生成并保存。`,
        },
      };
    }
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

  const prompt = [
    "# 本镜内容",
    shotContext(shot, aspectRatio),
    "",
    target === "video" ? keyframePanelContext(shot) : "",
    "",
    target === "video" && options.videoModel ? `# 当前视频模型\n${options.videoModel}` : "",
    target === "video" && options.videoModel ? `参考图编排：${videoReferenceManifest}` : "",
    "",
    "# 本镜已挂载的资产（关键帧总图会作为参考图传入）",
    assets.text,
    imageReferenceContract,
    target === "video" ? videoReferenceManifest : "",
    avoidBlock,
    "",
    target === "keyframe"
      ? "# 任务\n把这一镜按时间顺序拆成四个连续状态，逐格写清画面，再汇总成一张 2×2 四宫格关键帧总图的生成提示词。"
      : "# 任务\n写出这一镜图生视频用的提示词，并把每个时间段与关键帧总图的左上/右上/左下/右下区域对应起来。",
  ].join("\n");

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
      videoReferencePlan,
      videoReferenceManifest,
    },
  };
}

/** 解析并校验智能体输出，返回待人工确认的提示词，不修改数据库。 */
export function parseShotPromptOutput(
  shotId: string,
  target: PromptTarget,
  text: string,
  profileLabel?: string,
  videoReferenceManifestOverride?: string,
  videoModelOverride?: string,
): PromptWriterResult {
  const prepared = prepareShotPromptRequest(shotId, target, { videoModel: videoModelOverride });
  if (!prepared.ok) return prepared;
  const context = prepared.request;
  let parsed: { prompt?: string; panels?: PromptPanel[] };
  try {
    parsed = extractJson(text) as typeof parsed;
  } catch (error) {
    return { ok: false, error: { code: "INVALID_OUTPUT", message: `模型输出无法解析：${String(error)}` } };
  }

  if (target === "keyframe") {
    const normalized = normalizeKeyframePanels(parsed.panels);
    if (!normalized.ok) {
      return { ok: false, error: { code: "KEYFRAME_PANELS_INVALID", message: normalized.message } };
    }
    const prompt = buildCompositeKeyframePrompt(context.aspectRatio, normalized.panels)
      + context.imageReferenceContract + context.avoidBlock;
    return {
      ok: true,
      result: { target, prompt, panels: normalized.panels, keyframeCount: 4, profileLabel },
    };
  }

  const prompt = String(parsed.prompt ?? "").trim();
  if (!prompt) return { ok: false, error: { code: "EMPTY_PROMPT", message: "模型没有产出提示词，请重试。" } };
  const issues = videoPromptIssues(prompt, context.shot);
  if (issues.length > 0) {
    return {
      ok: false,
      error: { code: "VIDEO_PROMPT_INVALID", message: `视频提示词未通过台词/区域校验：${issues.join("；")}` },
    };
  }
  const finalPrompt = stripManagedVideoPrompt(prompt) + context.avoidBlock;
  return { ok: true, result: { target, prompt: finalPrompt, profileLabel } };
}

export async function writeShotPrompt(
  shotId: string,
  target: PromptTarget,
  options: { profileId?: string; videoModel?: string; videoProfileId?: string } = {},
): Promise<{ ok: true; result: WrittenPrompt } | { ok: false; error: { code: string; message: string } }> {
  const shot = getShot(shotId);
  if (!shot) return { ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } };

  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const aspectRatio = drama?.aspectRatio ?? "3:4";

  const assets = assetContext(shotId);
  // 关键帧和视频的驳回理由严格隔离：视频不要被图片构图问题污染，反之亦然。
  const avoidBlock = composeAvoidBlock("shot", shotId, target === "keyframe" ? "image" : "video").block;
  const imageReferenceContract = target === "keyframe"
    ? buildImageReferenceContract(planShotReferences(shotId, "image").references)
    : "";
  let videoReferencePlan: ReturnType<typeof planShotReferences> | undefined;
  let videoReferenceManifest = "";
  if (target === "video") {
    const keyframeLayout = normalizeKeyframePanels(shot.keyframePanels);
    if (!keyframeLayout.ok) {
      return {
        ok: false,
        error: {
          code: "KEYFRAME_REQUIRED",
          message: `生视频提示词必须基于规范的四格关键帧总图：${keyframeLayout.message} 请先用「AI 写关键帧提示词」重新生成并保存。`,
        },
      };
    }

    videoReferencePlan = planShotReferences(shot.id, "video");
    if (videoReferencePlan.blocked.length > 0) {
      const list = videoReferencePlan.blocked
        .map((b) => `${b.uid}《${b.title}》（${b.reason}）`)
        .join("；");
      return {
        ok: false,
        error: {
          code: "ASSET_REF_NOT_READY",
          message: `生视频参考图尚未就绪：${list}。请先批准对应资产，或解除该引用。`,
        },
      };
    }
    if (!videoReferencePlan.keyframe) {
      return {
        ok: false,
        error: {
          code: "KEYFRAME_REQUIRED",
          message: "生视频提示词必须包含已优选的关键帧总图。请先在「关键帧图」区域点击“优选”。",
        },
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

  const userPrompt = [
    "# 本镜内容",
    shotContext(shot, aspectRatio),
    "",
    target === "video" ? keyframePanelContext(shot) : "",
    "",
    target === "video" && options.videoModel ? `# 当前视频模型\n${options.videoModel}` : "",
    target === "video" && options.videoModel ? `参考图编排：${videoReferenceManifest}` : "",
    "",
    "# 本镜已挂载的资产（关键帧总图会作为参考图传入）",
    assets.text,
    imageReferenceContract,
    target === "video" ? videoReferenceManifest : "",
    avoidBlock,
    "",
    target === "keyframe"
      ? "# 任务\n把这一镜按时间顺序拆成四个连续状态，逐格写清画面，再汇总成一张 2×2 四宫格关键帧总图的生成提示词。"
      : "# 任务\n写出这一镜图生视频用的提示词，并把每个时间段与关键帧总图的左上/右上/左下/右下区域对应起来。",
  ].join("\n");

  const invoked = await invokeText({
    prompt: userPrompt,
    profileId: options.profileId,
    systemPromptOverride: target === "keyframe" ? SYSTEM_KEYFRAME : SYSTEM_VIDEO,
    configOverrides: { maxTokens: 16384 },
    requestOptions: {
      codexOutputSchema: target === "keyframe" ? KEYFRAME_PROMPT_OUTPUT_SCHEMA : VIDEO_PROMPT_OUTPUT_SCHEMA,
    },
  });
  if (!invoked.ok) return { ok: false, error: invoked.error };

  let parsed: { prompt?: string; panels?: PromptPanel[]; keyframeCount?: number };
  try {
    parsed = extractJson(invoked.text) as never;
  } catch (error) {
    return { ok: false, error: { code: "INVALID_OUTPUT", message: `模型输出无法解析：${String(error)}` } };
  }

  if (target === "keyframe") {
    const normalized = normalizeKeyframePanels(parsed.panels);
    if (!normalized.ok) {
      return { ok: false, error: { code: "KEYFRAME_PANELS_INVALID", message: normalized.message } };
    }
    const prompt = buildCompositeKeyframePrompt(aspectRatio, normalized.panels) + imageReferenceContract + avoidBlock;
    updateShot(shotId, { keyframePrompt: prompt, keyframePanels: normalized.panels });
    return {
      ok: true,
      result: {
        target,
        prompt,
        panels: normalized.panels,
        keyframeCount: 4,
        profileLabel: invoked.profileLabel,
      },
    };
  }

  let prompt = String(parsed.prompt ?? "").trim();
  if (!prompt) return { ok: false, error: { code: "EMPTY_PROMPT", message: "模型没有产出提示词，请重试。" } };

  let issues = videoPromptIssues(prompt, shot);
  if (issues.length > 0) {
    const retry = await invokeText({
      prompt: [
        userPrompt,
        "",
        "# 返工要求",
        "上次输出违反以下硬约束，请只修正这些问题并重新输出完整 JSON：",
        ...issues.map((issue) => `- ${issue}`),
        "",
        "台词必须逐字完整出现一次，并严格保留原始起止秒数；跨越四格区域边界时，在开始区域完整写一次，后一格只写承接到结束秒数，不要重复整句、拆句或改字。",
        "上一次输出：",
        prompt,
      ].join("\n"),
      profileId: options.profileId,
      systemPromptOverride: SYSTEM_VIDEO,
      configOverrides: { maxTokens: 16384 },
      requestOptions: { codexOutputSchema: VIDEO_PROMPT_OUTPUT_SCHEMA },
    });
    if (!retry.ok) return { ok: false, error: retry.error };
    try {
      const reparsed = extractJson(retry.text) as { prompt?: string };
      prompt = String(reparsed.prompt ?? "").trim();
    } catch (error) {
      return { ok: false, error: { code: "INVALID_OUTPUT", message: `返工输出无法解析：${String(error)}` } };
    }
    issues = videoPromptIssues(prompt, shot);
    if (!prompt || issues.length > 0) {
      return {
        ok: false,
        error: {
          code: "VIDEO_PROMPT_INVALID",
          message: `视频提示词未通过台词/区域校验：${issues.join("；") || "模型返回空内容"}`,
        },
      };
    }
  }

  // 第一备选方案：手动上传第三方平台时，复制的提示词必须自带语义图板作业单。
  // 附件与板内编号使用和自动 API 相同的 reference packing，不靠用户二次核对。
  // 历史视频驳回理由放在最末尾，保证手动复制和自动调用都能看到同一组硬约束。
  const finalPrompt = stripManagedVideoPrompt(prompt) + avoidBlock;
  updateShot(shotId, { videoPrompt: finalPrompt, videoPromptModel: options.videoModel ?? "" });
  return { ok: true, result: { target, prompt: finalPrompt, profileLabel: invoked.profileLabel } };
}

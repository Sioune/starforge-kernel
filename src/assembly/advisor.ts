import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { resolve, join, sep } from "node:path";
import { ASSET_DIR, all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { getShot, type Shot } from "../domain.ts";
import { invokeText } from "../engine/invoke.ts";
import { getProfile } from "../providers/registry.ts";
import { automationModeForDramaId } from "../workflow/automation-mode.ts";
import { getAssembly, saveAssembly, type AssemblyClip } from "./assembly.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";

export type AssemblyAdvice = {
  clipId?: string;
  shotId?: string;
  shotCode?: string;
  action: "trim" | "remove-range" | "transition" | "reorder" | "speed" | "regenerate" | "manual";
  instruction: string;
  reason: string;
  parameters?: Record<string, unknown>;
};

export type AssemblyAdvisorAnswer = {
  reply: string;
  severity: "info" | "warning" | "critical";
  suggestions: AssemblyAdvice[];
  reviewCoverage?: {
    continuity: AssemblyReviewCheck;
    paceAndRepetition: AssemblyReviewCheck;
  };
  application?: {
    runKey: string;
    appliedCount: number;
    skippedCount: number;
    completedAt: string;
  };
};

export type AssemblyReviewCheck = {
  checked: boolean;
  status: "passed" | "issues" | "not-checked";
  summary: string;
  checkedClipCount: number;
  checkedBoundaryCount: number;
  affectedShotCodes: string[];
};

export type AssemblyAiMessage = {
  id: string;
  assemblyId: string;
  role: "user" | "assistant";
  content: string;
  payload: AssemblyAdvisorAnswer | null;
  createdAt: string;
  profileLabel?: string;
};

type MessageRow = {
  id: string; assembly_id: string; role: "user" | "assistant"; content: string;
  payload_json: string; created_at: string;
};

function publicMessage(row: MessageRow): AssemblyAiMessage {
  return {
    id: row.id,
    assemblyId: row.assembly_id,
    role: row.role,
    content: row.content,
    payload: fromJson<AssemblyAdvisorAnswer | null>(row.payload_json, null),
    createdAt: row.created_at,
  };
}

export function listAssemblyAiMessages(assemblyId: string): AssemblyAiMessage[] {
  return all<MessageRow>(
    "SELECT * FROM assembly_ai_messages WHERE assembly_id=? ORDER BY created_at ASC LIMIT 100",
    assemblyId,
  ).map(publicMessage);
}

function shotContext(shot: Shot): Record<string, unknown> {
  let spec: Record<string, unknown> = {};
  try {
    spec = JSON.parse(shot.specJson || "{}") as Record<string, unknown>;
  } catch {
    spec = {};
  }
  return {
    shotId: shot.id,
    code: shot.code,
    title: shot.title,
    plannedDurationMs: shot.durationMs,
    logline: spec.logline ?? "",
    beats: spec.beats ?? [],
    dialogue: spec.dialogue ?? [],
    narration: spec.narration ?? [],
    firstFrame: spec.firstFrame ?? "",
    lastFrame: spec.lastFrame ?? "",
    camera: spec.camera ?? "",
  };
}

function extractJson(text: string): AssemblyAdvisorAnswer | null {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Partial<AssemblyAdvisorAnswer>;
    const reply = String(parsed.reply ?? "").trim();
    if (!reply) return null;
    const allowed = new Set(["trim", "remove-range", "transition", "reorder", "speed", "regenerate", "manual"]);
    const suggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions.flatMap((item) => {
      const suggestion = item as Partial<AssemblyAdvice>;
      if (!suggestion.action || !allowed.has(suggestion.action) || !suggestion.instruction) return [];
      return [{
        clipId: suggestion.clipId,
        shotId: suggestion.shotId,
        shotCode: suggestion.shotCode,
        action: suggestion.action,
        instruction: String(suggestion.instruction),
        reason: String(suggestion.reason ?? ""),
        parameters: suggestion.parameters ?? {},
      } satisfies AssemblyAdvice];
    }) : [];
    const severity = parsed.severity === "critical" || parsed.severity === "warning" ? parsed.severity : "info";
    const rawCoverage = parsed.reviewCoverage as Record<string, unknown> | undefined;
    const parseCheck = (value: unknown): AssemblyReviewCheck | undefined => {
      if (!value || typeof value !== "object") return undefined;
      const raw = value as Record<string, unknown>;
      const status = raw.status === "passed" || raw.status === "issues" ? raw.status : "not-checked";
      return {
        checked: raw.checked === true,
        status,
        summary: String(raw.summary ?? "").trim(),
        checkedClipCount: Math.max(0, Math.round(Number(raw.checkedClipCount ?? 0))),
        checkedBoundaryCount: Math.max(0, Math.round(Number(raw.checkedBoundaryCount ?? 0))),
        affectedShotCodes: Array.isArray(raw.affectedShotCodes) ? raw.affectedShotCodes.map(String).filter(Boolean) : [],
      };
    };
    const continuity = parseCheck(rawCoverage?.continuity);
    const paceAndRepetition = parseCheck(rawCoverage?.paceAndRepetition);
    return {
      reply,
      severity,
      suggestions,
      reviewCoverage: continuity && paceAndRepetition ? { continuity, paceAndRepetition } : undefined,
    };
  } catch {
    return null;
  }
}

type VisualRangeResult = {
  match: boolean;
  startSourceMs: number;
  endSourceMs: number;
  confidence: number;
  rationale: string;
};

const VISUAL_RANGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["match", "startSourceMs", "endSourceMs", "confidence", "rationale"],
  properties: {
    match: { type: "boolean" },
    startSourceMs: { type: "number" },
    endSourceMs: { type: "number" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    rationale: { type: "string" },
  },
} as const;

function parseVisualRange(text: string): VisualRangeResult | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text.trim());
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(candidate.slice(start, end + 1)) as Partial<VisualRangeResult>;
    const startSourceMs = Number(value.startSourceMs);
    const endSourceMs = Number(value.endSourceMs);
    const confidence = Number(value.confidence);
    if (!Number.isFinite(startSourceMs) || !Number.isFinite(endSourceMs) || !Number.isFinite(confidence)) return null;
    return {
      match: value.match === true,
      startSourceMs: Math.round(startSourceMs),
      endSourceMs: Math.round(endSourceMs),
      confidence: Math.max(0, Math.min(1, confidence)),
      rationale: String(value.rationale ?? "").trim(),
    };
  } catch {
    return null;
  }
}

function sampleTimes(startMs: number, endMs: number, count: number): number[] {
  // 容器声明时长常比最后一个可解码视频帧长 1–6 帧；尾端留 300ms，
  // 避免精确 seek 到音频尾巴后拿不到画面。
  const safeStart = Math.max(0, Math.round(startMs + 80));
  const safeEnd = Math.max(safeStart, Math.round(endMs - 300));
  if (count <= 1 || safeEnd <= safeStart) return [safeStart];
  return Array.from({ length: count }, (_, index) =>
    Math.round(safeStart + (safeEnd - safeStart) * index / (count - 1))
  );
}

function extractFrame(sourcePath: string, sourceTimeMs: number, outputPath: string, label: string): boolean {
  // Windows 下 FFmpeg 的 fontconfig 可能没有默认配置；显式指定系统字体可避免
  // drawtext 直接崩溃（0xC0000005），同时保证每格都有可核对的源时间标签。
  const fontFile = process.platform === "win32"
    ? "C\\:/Windows/Fonts/arial.ttf"
    : "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  const result = spawnSync(FFMPEG_EXECUTABLE, [
    "-hide_banner", "-loglevel", "error", "-ss", (sourceTimeMs / 1000).toFixed(3),
    "-i", sourcePath, "-frames:v", "1",
    "-vf", `scale=720:-2,drawtext=fontfile='${fontFile}':text='${label} ${sourceTimeMs}ms':fontcolor=white:fontsize=30:box=1:boxcolor=black@0.72:boxborderw=8:x=12:y=12`,
    "-q:v", "2", "-y", outputPath,
  ], { encoding: "utf8", windowsHide: true, timeout: 45_000 });
  return result.status === 0 && existsSync(outputPath);
}

function composeContactSheet(framePaths: string[], outputPath: string): boolean {
  if (framePaths.length === 0) return false;
  const columns = Math.min(4, framePaths.length);
  const inputs = framePaths.flatMap((path) => ["-i", path]);
  const prepared = framePaths.map((_, index) =>
    `[${index}:v]scale=360:240:force_original_aspect_ratio=decrease,pad=360:240:(ow-iw)/2:(oh-ih)/2:black[v${index}]`
  ).join(";");
  const layout = framePaths.map((_, index) => `${(index % columns) * 360}_${Math.floor(index / columns) * 240}`).join("|");
  const streams = framePaths.map((_, index) => `[v${index}]`).join("");
  const result = spawnSync(FFMPEG_EXECUTABLE, [
    "-hide_banner", "-loglevel", "error", ...inputs,
    "-filter_complex", `${prepared};${streams}xstack=inputs=${framePaths.length}:layout=${layout}:fill=black[out]`,
    "-map", "[out]", "-frames:v", "1", "-q:v", "2", "-y", outputPath,
  ], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  return result.status === 0 && existsSync(outputPath);
}

function buildSheet(sourcePath: string, times: number[], directory: string, prefix: string): { sheetPath: string; framePaths: string[] } | null {
  const framePaths: string[] = [];
  for (let index = 0; index < times.length; index += 1) {
    const path = join(directory, `${prefix}-${String(index + 1).padStart(2, "0")}-${times[index]}.jpg`);
    if (!extractFrame(sourcePath, times[index]!, path, `F${String(index + 1).padStart(2, "0")}`)) return null;
    framePaths.push(path);
  }
  const sheetPath = join(directory, `${prefix}-contact-sheet.jpg`);
  if (!composeContactSheet(framePaths, sheetPath)) return null;
  return { sheetPath, framePaths };
}

function speechOverlaps(shot: Shot, startMs: number, endMs: number) {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const groups = [
    { kind: "dialogue", items: Array.isArray(spec.dialogue) ? spec.dialogue : [] },
    { kind: "narration", items: Array.isArray(spec.narration) ? spec.narration : [] },
  ];
  return groups.flatMap(({ kind, items }) => items.flatMap((raw) => {
    const item = raw as Record<string, unknown>;
    const cueStartMs = Math.round(Number(item.startSec ?? 0) * 1000);
    const cueEndMs = Math.round(Number(item.endSec ?? 0) * 1000);
    if (!Number.isFinite(cueStartMs) || !Number.isFinite(cueEndMs) || cueEndMs <= startMs || cueStartMs >= endMs) return [];
    return [{
      kind,
      speaker: String(item.speaker ?? (kind === "narration" ? "旁白" : "角色")),
      text: String(item.line ?? item.text ?? "").trim(),
      startSourceMs: cueStartMs,
      endSourceMs: cueEndMs,
    }];
  }));
}

function evidenceUrl(assemblyId: string, analysisId: string, fileName: string): string {
  return `/api/assemblies/${encodeURIComponent(assemblyId)}/director-evidence/${encodeURIComponent(analysisId)}/${encodeURIComponent(fileName)}`;
}

async function locateRemoveRange(
  assemblyId: string,
  clip: NonNullable<ReturnType<typeof getAssembly>>["clips"][number],
  advice: AssemblyAdvice,
): Promise<AssemblyAdvice> {
  const parameters = advice.parameters ?? {};
  const visualQuery = String(parameters.visualQuery ?? parameters.description ?? parameters.note ?? advice.instruction).trim();
  const fail = (message: string): AssemblyAdvice => ({
    ...advice,
    parameters: { ...parameters, visualQuery, visualStatus: "needs-manual", visualError: message, requiresConfirmation: true },
  });
  if (!clip.assetPath || !clip.assetExists) return fail("源视频不存在，无法进行视觉定位");
  const assembly = getAssembly(assemblyId);
  if (automationModeForDramaId(assembly?.dramaId) !== "codex") return fail("当前为 DeepSeek 模式，未启用 Codex 视觉定位；请手动设置切除入点/出点");
  const profile = getProfile("text-codex-local");
  if (!profile?.enabled || profile.adapter !== "codex-agent") return fail("Codex 视觉定位通路未启用");

  const analysisId = newId("avl");
  const directory = join(ASSET_DIR, "assembly-director", assemblyId, analysisId);
  mkdirSync(directory, { recursive: true });
  const coarseTimes = sampleTimes(clip.sourceInMs, clip.sourceOutMs, 12);
  const coarse = buildSheet(clip.assetPath, coarseTimes, directory, "coarse");
  if (!coarse) return fail("无法从源视频提取粗采样帧");
  const visualSystemPrompt = [
    "你是视频剪辑的视觉定位员。必须实际查看附带的联系表，不能仅凭文字剧情猜测时间。",
    "联系表中的每格左上角有 F 编号和源视频毫秒数；输出时间始终是源视频时间，不是总装时间线时间。",
    "任务是定位用户想从一个片段中间删除的连续画面区间，同时保留区间前后的内容。",
    "若看不出用户描述的画面，match=false；绝不编造命中。",
    "边界应落在动作/画面状态转换处，confidence 表示视觉证据可信度。",
    "只输出符合 schema 的 JSON。",
  ].join("\n");
  const coarsePrompt = JSON.stringify({
    phase: "coarse",
    visualQuery,
    clip: { sourceInMs: clip.sourceInMs, sourceOutMs: clip.sourceOutMs, shotCode: clip.shotCode, shotTitle: clip.shotTitle },
    framesInReadingOrder: coarseTimes.map((sourceTimeMs, index) => ({ frame: `F${String(index + 1).padStart(2, "0")}`, sourceTimeMs })),
    instruction: "找出描述画面的连续区间。粗采样阶段允许先给近似边界。",
  });
  const coarseInvoked = await invokeText({
    profileId: profile.id,
    prompt: coarsePrompt,
    systemPromptOverride: visualSystemPrompt,
    localImagePaths: [coarse.sheetPath],
    requestOptions: { codexOutputSchema: VISUAL_RANGE_SCHEMA },
    timeoutMs: 10 * 60 * 1000,
  });
  if (!coarseInvoked.ok) return fail(`视觉粗定位失败：${coarseInvoked.error.message}`);
  const coarseResult = parseVisualRange(coarseInvoked.text);
  if (!coarseResult?.match) return fail(coarseResult?.rationale || "粗采样中没有找到描述画面");

  const fineCandidates = [
    ...[-700, -450, -250, 0, 250, 450, 700].map((delta) => coarseResult.startSourceMs + delta),
    ...[-700, -450, -250, 0, 250, 450, 700].map((delta) => coarseResult.endSourceMs + delta),
  ].map((value) => Math.max(clip.sourceInMs + 80, Math.min(clip.sourceOutMs - 300, Math.round(value))));
  const fineTimes = [...new Set(fineCandidates)].sort((a, b) => a - b);
  const fine = buildSheet(clip.assetPath, fineTimes, directory, "fine");
  if (!fine) return fail("无法提取边界细采样帧");
  const finePrompt = JSON.stringify({
    phase: "fine-boundary",
    visualQuery,
    coarseResult,
    clip: { sourceInMs: clip.sourceInMs, sourceOutMs: clip.sourceOutMs, shotCode: clip.shotCode, shotTitle: clip.shotTitle },
    framesInReadingOrder: fineTimes.map((sourceTimeMs, index) => ({ frame: `F${String(index + 1).padStart(2, "0")}`, sourceTimeMs })),
    instruction: "在细采样帧中把删除区间的起止边界收紧到动作/画面状态转换处。必须保留区间前后内容。",
  });
  const fineInvoked = await invokeText({
    profileId: profile.id,
    prompt: finePrompt,
    systemPromptOverride: visualSystemPrompt,
    localImagePaths: [fine.sheetPath],
    requestOptions: { codexOutputSchema: VISUAL_RANGE_SCHEMA },
    timeoutMs: 10 * 60 * 1000,
  });
  if (!fineInvoked.ok) return fail(`视觉边界细定位失败：${fineInvoked.error.message}`);
  const located = parseVisualRange(fineInvoked.text);
  if (!located?.match) return fail(located?.rationale || "细采样无法确认删除边界");

  const startSourceMs = Math.max(clip.sourceInMs + 400, Math.min(located.startSourceMs, clip.sourceOutMs - 800));
  const endSourceMs = Math.min(clip.sourceOutMs - 400, Math.max(located.endSourceMs, startSourceMs + 100));
  if (endSourceMs <= startSourceMs) return fail("视觉定位结果不能形成有效的中段区间");
  const shot = getShot(clip.shotId);
  const conflicts = shot ? speechOverlaps(shot, startSourceMs, endSourceMs) : [];
  const evidenceTimes = [
    Math.max(clip.sourceInMs, startSourceMs - 200),
    Math.min(endSourceMs, startSourceMs + 80),
    Math.max(startSourceMs, endSourceMs - 80),
    Math.min(clip.sourceOutMs, endSourceMs + 200),
  ];
  const evidenceLabels = ["切除前保留", "切除段开始", "切除段结束", "切除后保留"];
  const evidence = evidenceTimes.flatMap((sourceTimeMs, index) => {
    const fileName = `evidence-${index + 1}-${sourceTimeMs}.jpg`;
    const path = join(directory, fileName);
    return extractFrame(clip.assetPath!, sourceTimeMs, path, `E${index + 1}`) ? [{
      label: evidenceLabels[index],
      sourceTimeMs,
      url: evidenceUrl(assemblyId, analysisId, fileName),
    }] : [];
  });
  const confidence = Math.min(coarseResult.confidence, located.confidence);
  return {
    ...advice,
    parameters: {
      ...parameters,
      visualQuery,
      visualStatus: "located",
      sourceTimeBasis: "source-video",
      sourceStartMs: startSourceMs,
      sourceEndMs: endSourceMs,
      removedDurationMs: endSourceMs - startSourceMs,
      confidence,
      rationale: located.rationale,
      speechConflicts: conflicts,
      evidence,
      requiresConfirmation: confidence < 0.82 || conflicts.length > 0 || endSourceMs - startSourceMs > 500,
      autoApplyEligible: confidence >= 0.82 && conflicts.length === 0,
    },
  };
}

export function directorEvidenceFile(assemblyId: string, analysisId: string, fileName: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(assemblyId) || !/^[A-Za-z0-9_-]+$/.test(analysisId) || !/^[A-Za-z0-9_.-]+$/.test(fileName)) return null;
  const root = resolve(ASSET_DIR, "assembly-director", assemblyId, analysisId);
  const file = resolve(root, fileName);
  return file.startsWith(`${root}${sep}`) && existsSync(file) ? file : null;
}

export async function askAssemblyAdvisor(
  assemblyId: string,
  message: string,
  options: { localImagePaths?: string[]; visualEvidenceNote?: string; profileId?: string } = {},
): Promise<{ ok: true; answer: AssemblyAdvisorAnswer; profileLabel?: string; messages: AssemblyAiMessage[] } | { ok: false; error: string }> {
  const clean = message.trim();
  if (!clean) return { ok: false, error: "请输入要分析的剪辑问题" };
  const assembly = getAssembly(assemblyId);
  if (!assembly) return { ok: false, error: "总装不存在" };

  const now = nowIso();
  run(
    "INSERT INTO assembly_ai_messages (id, assembly_id, role, content, payload_json, created_at) VALUES (?, ?, 'user', ?, '{}', ?)",
    newId("aim"), assemblyId, clean, now,
  );

  const history = listAssemblyAiMessages(assemblyId).slice(-8).map((item) => ({
    role: item.role,
    content: item.content,
  }));
  const clips = assembly.clips.map((clip) => {
    const shot = getShot(clip.shotId);
    return {
      clipId: clip.id,
      shotId: clip.shotId,
      shotCode: clip.shotCode,
      shotTitle: clip.shotTitle,
      sourceInMs: clip.sourceInMs,
      sourceOutMs: clip.sourceOutMs,
      effectiveDurationMs: clip.effectiveDurationMs,
      sourceDurationMs: clip.sourceDurationMs,
      speed: clip.speed,
      transitionIn: clip.transitionIn,
      shotContext: shot ? shotContext(shot) : null,
    };
  });

  const systemPrompt = `你是 AI 漫剧“总装导演”。你只基于用户提供的真实 EDL、分镜节拍、台词、QC 结果和实际附带的视觉证据给建议，不能编造不存在的镜头或台词。

每次审片都必须完整执行两个审查维度，不能因为用户只问其中一项就省略另一项：
1. 全镜头连贯性：逐一检查所有相邻分镜边界，核对剧情因果、动作承接、人物/道具位置、视线和运动方向、景别尺度、光色环境、对白与环境声是否连续；必须覆盖全部片段和全部相邻切点。
2. 节奏与精神重复：逐镜检查镜内拖沓、无效停顿、过长静态反应、可预测过程；跨镜检查同一信息、动作、情绪反应、台词或画面状态是否被重复表达。精神重复指“画面不同但表达的剧情信息或情绪功能相同”。

你的目标：
- 找出镜头衔接、节奏拖沓、精神重复、重复动作、台词、转场、时长和音画问题。
- 优先建议修剪、调整入点/出点、换硬切/短溶解、重排顺序。
- 当前总装以 1.2 倍为快节奏基准；每个片段的 speed 已明确提供。只有在 1.2 倍后仍存在可验证的拖沓、重复动作或无效停顿时，才能建议进一步提速，禁止把片段降回低于当前 speed。
- 进一步提速仅适用于不含对白或旁白的片段，建议范围为大于当前 speed、最高 1.5 倍，并在 parameters.confidence 提供不低于 0.90 的判断置信度。
- 只有剪辑无法解决人物/动作/剧情缺口时，才建议回分镜重生成。
- 不要为了掩盖问题给每个切点加转场；硬切仍是默认。
- 删除任何台词/旁白、剧情信息或超过 1.5 秒内容时，必须标注为需人工确认；删除 0.5–1.5 秒的纯停顿/重复动作，只有视觉证据充分且 parameters.confidence≥0.88 时才可建议安全自动执行。
- 即使没有发现问题，也必须在 reviewCoverage 中明确报告两个维度均已检查，而不能只说“整体没问题”。

严格输出 JSON：
{
  "reply": "给用户的中文分析，具体说明问题以及先改哪里",
  "severity": "info|warning|critical",
  "reviewCoverage": {
    "continuity": {
      "checked": true,
      "status": "passed|issues",
      "summary": "全镜头连贯性结论",
      "checkedClipCount": 7,
      "checkedBoundaryCount": 6,
      "affectedShotCodes": ["SH002"]
    },
    "paceAndRepetition": {
      "checked": true,
      "status": "passed|issues",
      "summary": "拖沓与精神重复结论",
      "checkedClipCount": 7,
      "checkedBoundaryCount": 6,
      "affectedShotCodes": ["SH004"]
    }
  },
  "suggestions": [
    {
      "clipId": "真实 clipId",
      "shotId": "真实 shotId",
      "shotCode": "SHxxx",
      "action": "trim|remove-range|transition|reorder|speed|regenerate|manual",
      "instruction": "一句可直接执行的中文调整指令",
      "reason": "为什么这样调整",
      "parameters": {}
    }
  ]
}

动作参数约定：
- trim: {"sourceInMs": 数字, "sourceOutMs": 数字}
- remove-range: 用户要求按画面描述切掉片段中间一段、且保留前后内容时使用。只给 {"visualQuery": "要切除的连续画面描述"}，禁止猜时间码；系统会再读取源视频做粗到细视觉定位。
- transition: {"type": "hard-cut"|"fade", "durationMs": 数字}
- reorder: {"beforeClipId": "目标前一个 clipId"} 或 {"targetIndex": 数字}
- speed: {"rate": 大于片段当前 speed 且不超过 1.5 的数字, "confidence": 0到1}
- regenerate: {"reason": "需要重生成的具体问题"}
- manual: {"note": "需要人工判断的内容"}`;

  const userPrompt = JSON.stringify({
    request: clean,
    assembly: {
      id: assembly.id,
      dramaTitle: assembly.dramaTitle,
      episodeCode: assembly.episodeCode,
      episodeTitle: assembly.episodeTitle,
      status: assembly.status,
      canvas: assembly.canvas,
      qc: assembly.qc,
      visualEvidence: options.visualEvidenceNote ?? "本次没有额外视觉证据",
      clips,
    },
    mandatoryReviewChecklist: {
      continuity: {
        required: true,
        expectedClipCount: clips.length,
        expectedBoundaryCount: Math.max(0, clips.length - 1),
        instruction: "逐一检查每个相邻分镜切点，并报告所有不连贯处；无问题也要明确给出已检查数量。",
      },
      paceAndRepetition: {
        required: true,
        expectedClipCount: clips.length,
        expectedBoundaryCount: Math.max(0, clips.length - 1),
        instruction: "同时检查镜内拖沓与跨镜精神重复，区分必要铺垫和重复表达。",
      },
    },
    conversation: history,
  }, null, 2);

  const explicitShotMatch = /\bSH\s*0*(\d{1,4})\b/i.exec(clean);
  const explicitShotCode = explicitShotMatch ? `SH${explicitShotMatch[1]!.padStart(3, "0")}` : "";
  const directVisualClip = explicitShotCode
    ? assembly.clips.find((item) => item.shotCode.toUpperCase() === explicitShotCode)
    : undefined;
  const directVisualIntent = Boolean(directVisualClip)
    && /(切掉|剪掉|删掉|去掉|切除|剪去)/.test(clean)
    && /(中间|中段|画面|片段|这一段|那一段|前后.*保留|保留.*前后)/.test(clean);

  let profileLabel: string | undefined;
  let parsedAnswer: AssemblyAdvisorAnswer;
  if (directVisualIntent && directVisualClip && automationModeForDramaId(assembly.dramaId) === "codex") {
    // 用户已经明确指出分镜与“切中段”意图，不再浪费一次通用大模型分类；
    // 直接把原句作为视觉查询交给专属 Codex 视觉定位任务。
    profileLabel = "Codex · 总装视觉定位智能体";
    parsedAnswer = {
      reply: `正在读取 ${directVisualClip.shotCode} 的真实视频画面，定位要切除的中段并检查对白/旁白冲突。`,
      severity: "warning",
      suggestions: [{
        clipId: directVisualClip.id,
        shotId: directVisualClip.shotId,
        shotCode: directVisualClip.shotCode,
        action: "remove-range",
        instruction: clean,
        reason: "用户要求按画面语义切除片段中间的连续区间，并保留前后内容。",
        parameters: { visualQuery: clean },
      }],
    };
  } else {
    const invoked = await invokeText({
      prompt: userPrompt,
      profileId: options.profileId,
      localImagePaths: options.localImagePaths,
      systemPromptOverride: systemPrompt,
      configOverrides: { maxTokens: 8192 },
    });
    if (!invoked.ok) {
      const fallback = `AI 暂时无法分析：${invoked.error.message}`;
      run(
        "INSERT INTO assembly_ai_messages (id, assembly_id, role, content, payload_json, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)",
        newId("aim"), assemblyId, fallback, toJson({ reply: fallback, severity: "warning", suggestions: [] }), nowIso(),
      );
      return { ok: false, error: invoked.error.message };
    }
    profileLabel = invoked.profileLabel;
    parsedAnswer = extractJson(invoked.text) ?? {
      reply: invoked.text.trim(),
      severity: "info" as const,
      suggestions: [],
    };
  }
  const suggestions: AssemblyAdvice[] = [];
  for (const suggestion of parsedAnswer.suggestions) {
    if (suggestion.action !== "remove-range") {
      suggestions.push(suggestion);
      continue;
    }
    const clip = assembly.clips.find((item) =>
      item.id === suggestion.clipId || item.shotId === suggestion.shotId || item.shotCode === suggestion.shotCode
    );
    suggestions.push(clip ? await locateRemoveRange(assemblyId, clip, suggestion) : {
      ...suggestion,
      parameters: { ...(suggestion.parameters ?? {}), visualStatus: "needs-manual", visualError: "找不到建议对应的源片段" },
    });
  }
  const answer: AssemblyAdvisorAnswer = { ...parsedAnswer, suggestions };
  run(
    "INSERT INTO assembly_ai_messages (id, assembly_id, role, content, payload_json, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)",
    newId("aim"), assemblyId, answer.reply, toJson(answer), nowIso(),
  );
  return { ok: true, answer, profileLabel, messages: listAssemblyAiMessages(assemblyId) };
}

export type SafeDirectorRunSummary = {
  runKey: string;
  reply: string;
  severity: AssemblyAdvisorAnswer["severity"];
  reviewCoverage?: AssemblyAdvisorAnswer["reviewCoverage"];
  applied: { action: AssemblyAdvice["action"]; shotCode: string; instruction: string }[];
  skipped: { action: AssemblyAdvice["action"]; shotCode: string; instruction: string; reason: string }[];
};

function markLatestAdviceApplication(
  assemblyId: string,
  answer: AssemblyAdvisorAnswer,
  summary: SafeDirectorRunSummary,
  completedAt: string,
): void {
  const row = get<MessageRow>(
    "SELECT * FROM assembly_ai_messages WHERE assembly_id=? AND role='assistant' ORDER BY created_at DESC LIMIT 1",
    assemblyId,
  );
  if (!row) return;
  const applied = new Set(summary.applied.map((item) => `${item.action}\n${item.shotCode}\n${item.instruction}`));
  const skipped = new Map(summary.skipped.map((item) => [`${item.action}\n${item.shotCode}\n${item.instruction}`, item.reason]));
  const suggestions = answer.suggestions.map((advice) => {
    const key = `${advice.action}\n${advice.shotCode ?? "未知分镜"}\n${advice.instruction}`;
    const status = applied.has(key) ? "applied" : skipped.has(key) ? "skipped" : "not-evaluated";
    return {
      ...advice,
      parameters: {
        ...(advice.parameters ?? {}),
        applicationStatus: status,
        applicationReason: skipped.get(key) ?? (status === "applied" ? "已写入总装 EDL，并保留可撤销历史版本" : "未进入安全自动执行范围"),
      },
    };
  });
  const payload: AssemblyAdvisorAnswer = {
    ...answer,
    suggestions,
    application: {
      runKey: summary.runKey,
      appliedCount: summary.applied.length,
      skippedCount: summary.skipped.length,
      completedAt,
    },
  };
  run("UPDATE assembly_ai_messages SET payload_json=? WHERE id=?", toJson(payload), row.id);
}

function safeClipCopy(clips: NonNullable<ReturnType<typeof getAssembly>>["clips"]): AssemblyClip[] {
  return clips.map((clip) => ({
    id: clip.id,
    shotId: clip.shotId,
    assetId: clip.assetId,
    sourceInMs: clip.sourceInMs,
    sourceOutMs: clip.sourceOutMs,
    transitionIn: { ...clip.transitionIn },
    audioEnabled: clip.audioEnabled,
    speed: clip.speed,
  }));
}

function buildSafeDirectorOverview(
  assembly: NonNullable<ReturnType<typeof getAssembly>>,
  runKey: string,
): { sheetPath: string; evidenceNote: string } | null {
  const analysisId = createHash("sha1").update(runKey).digest("hex").slice(0, 12);
  const directory = join(ASSET_DIR, "assembly-director", assembly.id, `auto-${analysisId}`);
  mkdirSync(directory, { recursive: true });
  const frames: string[] = [];
  for (const clip of assembly.clips) {
    if (!clip.assetPath || !clip.assetExists) continue;
    // 五点采样同时保留每镜首尾和内部节奏证据；三点采样无法可靠判断
    // “动作早已完成但镜头仍停留”以及相邻两镜表达同一信息的问题。
    const times = sampleTimes(clip.sourceInMs, clip.sourceOutMs, 5);
    for (let index = 0; index < times.length; index += 1) {
      const time = Math.max(0, times[index]!);
      const path = join(directory, `${clip.shotCode}-${index + 1}-${time}.jpg`);
      if (extractFrame(clip.assetPath, time, path, `${clip.shotCode} ${["首", "前中", "中", "后中", "尾"][index]}`)) frames.push(path);
    }
  }
  if (frames.length === 0) return null;
  const sheetPath = join(directory, "episode-contact-sheet.jpg");
  if (!composeContactSheet(frames, sheetPath)) return null;
  return {
    sheetPath,
    evidenceNote: `已附带全剧集实际视频联系表：每个分镜按顺序抽取首/前中/中/后中/尾五帧，帧上标有 SH 编号与源时间。必须逐一检查全部相邻切点的首尾连续性，并同时判断镜内拖沓、跨镜动作重复和精神重复。`,
  };
}

/**
 * “安全自动模式”只落地可逆、证据充分且不会切断语音的导演建议。
 * runKey 写入项目数据库，并与 EDL 保存放在同一事务中，重启后不会重复剪同一轮。
 */
export async function runSafeAssemblyDirector(
  assemblyId: string,
  runKey: string,
  options: { profileId?: string } = {},
): Promise<{ ok: true; assembly: NonNullable<ReturnType<typeof getAssembly>>; summary: SafeDirectorRunSummary } | { ok: false; error: string }> {
  const existing = get<{ status: string; result_json: string }>(
    "SELECT status, result_json FROM assembly_automation_runs WHERE run_key=? AND assembly_id=?",
    runKey, assemblyId,
  );
  if (existing?.status === "succeeded") {
    return {
      ok: true,
      assembly: getAssembly(assemblyId)!,
      summary: fromJson<SafeDirectorRunSummary>(existing.result_json, {
        runKey, reply: "安全自动导演检查已完成", severity: "info", applied: [], skipped: [],
      }),
    };
  }
  const assembly = getAssembly(assemblyId);
  if (!assembly) return { ok: false, error: "总装不存在" };
  const now = nowIso();
  if (existing) {
    run(
      "UPDATE assembly_automation_runs SET status='running', error_json=NULL, updated_at=?, finished_at=NULL WHERE run_key=?",
      now, runKey,
    );
  } else {
    run(
      `INSERT INTO assembly_automation_runs
        (run_key, assembly_id, kind, status, result_json, created_at, updated_at)
       VALUES (?, ?, 'safe-director-v2', 'running', '{}', ?, ?)`,
      runKey, assemblyId, now, now,
    );
  }

  const overview = buildSafeDirectorOverview(assembly, runKey);
  if (!overview) {
    const error = "无法从总装片段提取首/中/尾视觉证据，安全模式拒绝仅凭文字审片";
    run(
      "UPDATE assembly_automation_runs SET status='failed', error_json=?, updated_at=?, finished_at=? WHERE run_key=?",
      toJson({ code: "DIRECTOR_EVIDENCE_FAILED", message: error }), nowIso(), nowIso(), runKey,
    );
    return { ok: false, error };
  }
  const reviewed = await askAssemblyAdvisor(assemblyId, [
    "请执行一次全剧集安全自动总装审片。",
    "必须完成并结构化报告两个审查项：①逐一检查所有分镜及相邻切点是否连贯；②找出镜内节奏拖沓以及跨镜精神重复。两项缺一不可。",
    "只提出不改变剧情顺序、不会丢失对白或旁白、且可从现有 EDL 安全执行的建议。",
    "硬切为默认；溶解只用于明确的时空转换，时长 80–400ms。",
    "所有 trim/remove-range 建议必须在 parameters 中提供 0–1 的 confidence；没有把握就用 manual。",
    "不要为了强行达到目标时长而加速、重复或删除剧情。",
  ].join("\n"), {
    localImagePaths: [overview.sheetPath],
    visualEvidenceNote: overview.evidenceNote,
    profileId: options.profileId,
  });
  if (!reviewed.ok) {
    run(
      "UPDATE assembly_automation_runs SET status='failed', error_json=?, updated_at=?, finished_at=? WHERE run_key=?",
      toJson({ code: "DIRECTOR_REVIEW_FAILED", message: reviewed.error }), nowIso(), nowIso(), runKey,
    );
    return { ok: false, error: reviewed.error };
  }
  const coverage = reviewed.answer.reviewCoverage;
  const expectedClipCount = assembly.clips.length;
  const expectedBoundaryCount = Math.max(0, expectedClipCount - 1);
  const coverageComplete = Boolean(
    coverage?.continuity.checked
      && coverage.paceAndRepetition.checked
      && coverage.continuity.checkedClipCount >= expectedClipCount
      && coverage.continuity.checkedBoundaryCount >= expectedBoundaryCount
      && coverage.paceAndRepetition.checkedClipCount >= expectedClipCount,
  );
  if (!coverageComplete) {
    const error = `AI 总装导演未完成强制审查清单：必须检查 ${expectedClipCount} 个分镜、${expectedBoundaryCount} 个相邻切点，并单独报告节奏拖沓与精神重复。`;
    run(
      "UPDATE assembly_automation_runs SET status='failed', error_json=?, updated_at=?, finished_at=? WHERE run_key=?",
      toJson({ code: "DIRECTOR_CHECKLIST_INCOMPLETE", message: error }), nowIso(), nowIso(), runKey,
    );
    return { ok: false, error };
  }

  const next = safeClipCopy(assembly.clips);
  const applied: SafeDirectorRunSummary["applied"] = [];
  const skipped: SafeDirectorRunSummary["skipped"] = [];
  const skip = (advice: AssemblyAdvice, shotCode: string, reason: string) => skipped.push({
    action: advice.action, shotCode, instruction: advice.instruction, reason,
  });

  for (const advice of reviewed.answer.suggestions) {
    const index = next.findIndex((clip) =>
      clip.id === advice.clipId
      || clip.shotId === advice.shotId
      || assembly.clips.find((item) => item.id === clip.id)?.shotCode === advice.shotCode
    );
    const original = assembly.clips.find((candidate) =>
      candidate.id === advice.clipId || candidate.shotId === advice.shotId || candidate.shotCode === advice.shotCode
    );
    const clip = next[index];
    const shotCode = original?.shotCode ?? advice.shotCode ?? "未知分镜";
    if (!clip || !original) {
      skip(advice, shotCode, "找不到建议对应的片段");
      continue;
    }
    const parameters = advice.parameters ?? {};

    if (advice.action === "transition") {
      const type = parameters.type === "fade" ? "fade" : "hard-cut";
      const durationMs = type === "fade" ? Math.max(80, Math.min(400, Math.round(Number(parameters.durationMs ?? 240)))) : 0;
      clip.transitionIn = { type, durationMs };
      applied.push({ action: advice.action, shotCode, instruction: advice.instruction });
      continue;
    }

    if (advice.action === "trim") {
      const confidence = Number(parameters.confidence ?? 0);
      const sourceDuration = original.sourceDurationMs ?? original.sourceOutMs;
      const sourceInMs = Math.max(original.sourceInMs, Math.min(Math.round(Number(parameters.sourceInMs)), sourceDuration - 400));
      const sourceOutMs = Math.min(original.sourceOutMs, Math.max(sourceInMs + 400, Math.round(Number(parameters.sourceOutMs))));
      const removedMs = (sourceInMs - original.sourceInMs) + (original.sourceOutMs - sourceOutMs);
      const shot = getShot(original.shotId);
      const conflicts = shot ? [
        ...speechOverlaps(shot, original.sourceInMs, sourceInMs),
        ...speechOverlaps(shot, sourceOutMs, original.sourceOutMs),
      ] : [];
      if (!Number.isFinite(sourceInMs) || !Number.isFinite(sourceOutMs) || confidence < 0.88 || removedMs > 1500 || conflicts.length > 0) {
        skip(advice, shotCode, "修剪置信度不足、删除超过 1500ms，或覆盖了对白/旁白");
        continue;
      }
      clip.sourceInMs = sourceInMs;
      clip.sourceOutMs = sourceOutMs;
      applied.push({ action: advice.action, shotCode, instruction: advice.instruction });
      continue;
    }

    if (advice.action === "speed") {
      const confidence = Number(parameters.confidence ?? 0);
      const rate = Number(parameters.rate ?? 1);
      const currentRate = Number(original.speed ?? 1);
      const shot = getShot(original.shotId);
      const conflicts = shot ? speechOverlaps(shot, original.sourceInMs, original.sourceOutMs) : [];
      if (!Number.isFinite(rate) || rate <= currentRate || rate > 1.5 || confidence < 0.9 || conflicts.length > 0) {
        skip(advice, shotCode, "进一步提速只允许用于无对白/旁白、速度高于当前值且不超过 1.5 倍、置信度不低于 90% 的拖沓片段");
        continue;
      }
      clip.speed = rate;
      applied.push({ action: advice.action, shotCode, instruction: advice.instruction });
      continue;
    }

    if (advice.action === "remove-range") {
      const startSourceMs = Math.round(Number(parameters.sourceStartMs));
      const endSourceMs = Math.round(Number(parameters.sourceEndMs));
      const confidence = Number(parameters.confidence ?? 0);
      const conflicts = Array.isArray(parameters.speechConflicts) ? parameters.speechConflicts : [];
      const safe = parameters.visualStatus === "located"
        && confidence >= 0.88
        && conflicts.length === 0
        && endSourceMs > startSourceMs
        && endSourceMs - startSourceMs <= 500
        && startSourceMs - clip.sourceInMs >= 400
        && clip.sourceOutMs - endSourceMs >= 400;
      if (!safe) {
        skip(advice, shotCode, "中段切除未达到 88% 置信度、超过 500ms、覆盖语音或前后余量不足");
        continue;
      }
      const left: AssemblyClip = { ...clip, sourceOutMs: startSourceMs, transitionIn: { ...clip.transitionIn } };
      const right: AssemblyClip = {
        ...clip,
        id: newId("acl"),
        sourceInMs: endSourceMs,
        transitionIn: { type: "hard-cut", durationMs: 0 },
      };
      next.splice(index, 1, left, right);
      applied.push({ action: advice.action, shotCode, instruction: advice.instruction });
      continue;
    }

    skip(advice, shotCode, "安全自动模式不执行重排、变速、重生成或需要人工判断的建议");
  }

  const summary: SafeDirectorRunSummary = {
    runKey,
    reply: reviewed.answer.reply,
    severity: reviewed.answer.severity,
    reviewCoverage: reviewed.answer.reviewCoverage,
    applied,
    skipped,
  };
  run("BEGIN IMMEDIATE");
  try {
    if (JSON.stringify(next) !== JSON.stringify(safeClipCopy(assembly.clips))) {
      const saved = saveAssembly(assemblyId, { clips: next, historyReason: `安全自动总装导演 · ${runKey}` });
      if (!saved.ok) throw new Error(saved.error);
    }
    const completedAt = nowIso();
    run(
      `UPDATE assembly_automation_runs
          SET status='succeeded', result_json=?, error_json=NULL, updated_at=?, finished_at=?
        WHERE run_key=?`,
      toJson(summary), completedAt, completedAt, runKey,
    );
    markLatestAdviceApplication(assemblyId, reviewed.answer, summary, completedAt);
    run("COMMIT");
  } catch (error) {
    run("ROLLBACK");
    const message = error instanceof Error ? error.message : String(error);
    run(
      "UPDATE assembly_automation_runs SET status='failed', error_json=?, updated_at=?, finished_at=? WHERE run_key=?",
      toJson({ code: "DIRECTOR_APPLY_FAILED", message }), nowIso(), nowIso(), runKey,
    );
    return { ok: false, error: message };
  }
  return { ok: true, assembly: getAssembly(assemblyId)!, summary };
}

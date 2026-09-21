import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ASSET_DIR, fromJson, get, nowIso, run, toJson } from "../db.ts";
import { getAsset, getShot } from "../domain.ts";
import { invokeText } from "../engine/invoke.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";

export type KeyframeImageQcReport = {
  version: "keyframe-image-qc-v2";
  overall: "pass" | "warning" | "fail";
  score: number;
  summary: string;
  hardIssues: string[];
  warnings: string[];
  feedback: string;
  checkedAt: string;
  referenceManifest: string;
};

export type KeyframeImageQc = {
  assetId: string;
  shotId: string;
  status: "pending" | "running" | "passed" | "warning" | "failed" | "error";
  report: KeyframeImageQcReport | null;
  error: { code: string; message: string } | null;
  references: Array<{ index: number; title: string; role: string; path: string }>;
  profileId: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

type QcRow = {
  asset_id: string; shot_id: string; status: KeyframeImageQc["status"];
  report_json: string; error_json: string | null; references_json: string; profile_id: string;
  created_at: string; updated_at: string; finished_at: string | null;
};

type JobRow = { input_json: string };

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["overall", "score", "summary", "hardIssues", "warnings", "feedback"],
  properties: {
    overall: { type: "string", enum: ["pass", "warning", "fail"] },
    // 数值范围在落库前由代码收敛；schema 保持为 Codex 结构化输出支持最稳定的子集。
    score: { type: "number" },
    summary: { type: "string" },
    hardIssues: { type: "array", items: { type: "string" } },
    warnings: { type: "array", items: { type: "string" } },
    feedback: { type: "string" },
  },
} as const;

function publicQc(row: QcRow): KeyframeImageQc {
  return {
    assetId: row.asset_id,
    shotId: row.shot_id,
    status: row.status,
    report: fromJson<KeyframeImageQcReport | null>(row.report_json, null),
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    references: fromJson<KeyframeImageQc["references"]>(row.references_json, []),
    profileId: row.profile_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function getKeyframeImageQc(assetId: string): KeyframeImageQc | null {
  const row = get<QcRow>("SELECT * FROM keyframe_image_qc WHERE asset_id=?", assetId);
  return row ? publicQc(row) : null;
}

function extractJson(text: string): Record<string, unknown> {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try { return JSON.parse(cleaned) as Record<string, unknown>; } catch { /* scan below */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("关键帧图片 QC 没有返回 JSON 对象");
  return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
}

function buildReferenceSheet(paths: string[], output: string): boolean {
  if (paths.length === 0) return false;
  const columns = paths.length <= 2 ? paths.length : 3;
  const rows = Math.ceil(paths.length / columns);
  const inputs = paths.flatMap((path) => ["-i", path]);
  const prepared = paths.map((_, index) =>
    `[${index}:v]scale=420:560:force_original_aspect_ratio=decrease,pad=420:560:(ow-iw)/2:(oh-ih)/2:#151515[v${index}]`,
  ).join(";");
  const layout = paths.map((_, index) => `${(index % columns) * 420}_${Math.floor(index / columns) * 560}`).join("|");
  const streams = paths.map((_, index) => `[v${index}]`).join("");
  const result = spawnSync(FFMPEG_EXECUTABLE, [
    "-hide_banner", "-loglevel", "error", ...inputs,
    "-filter_complex", `${prepared};${streams}xstack=inputs=${paths.length}:layout=${layout}:fill=#151515[out]`,
    "-map", "[out]", "-frames:v", "1", "-q:v", "2", "-y", output,
  ], { encoding: "utf8", windowsHide: true, timeout: 90_000 });
  return result.status === 0 && existsSync(output) && rows > 0;
}

function generationEvidence(assetId: string): {
  references: KeyframeImageQc["references"];
  manifest: string;
  prompt: string;
} {
  const asset = getAsset(assetId);
  if (!asset?.jobId) return { references: [], manifest: "本候选没有生成任务参考图记录。", prompt: "" };
  const job = get<JobRow>("SELECT input_json FROM jobs WHERE id=?", asset.jobId);
  const request = fromJson<WorkerRequest>(job?.input_json ?? "{}", { prompt: "" });
  const references = (request.referenceImages ?? []).flatMap((ref, index) => {
    const path = ref.path?.trim() ?? "";
    if (!path || !existsSync(path)) return [];
    return [{ index: index + 1, title: ref.title || ref.uid || ref.entityName || `参考图${index + 1}`, role: ref.role, path }];
  });
  const packing = request.options?.referencePacking as { manifest?: unknown } | undefined;
  const manifest = typeof packing?.manifest === "string" && packing.manifest.trim()
    ? packing.manifest.trim()
    : references.length
      ? references.map((ref) => `参考图${ref.index}=${ref.title}（${ref.role}）`).join("；")
      : "本次生成任务没有可读取的本机参考图。";
  return { references, manifest, prompt: request.prompt || "" };
}

export async function runKeyframeImageQc(
  shotId: string,
  assetId: string,
  options: { profileId?: string; force?: boolean } = {},
): Promise<KeyframeImageQc> {
  const shot = getShot(shotId);
  const asset = getAsset(assetId);
  if (!shot || !asset || asset.shotId !== shot.id || asset.kind !== "image") throw new Error("关键帧 QC 的图片或分镜不存在");
  const existing = getKeyframeImageQc(assetId);
  if (existing && !options.force && ["passed", "warning", "failed"].includes(existing.status)) return existing;
  const profileId = options.profileId ?? "text-codex-local";
  const evidence = generationEvidence(asset.id);
  const startedAt = nowIso();
  run(
    `INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,error_json,references_json,profile_id,created_at,updated_at,finished_at)
     VALUES (?,?,'running','{}',NULL,?,?,?, ?,NULL)
     ON CONFLICT(asset_id) DO UPDATE SET status='running', report_json='{}', error_json=NULL, references_json=excluded.references_json,
       profile_id=excluded.profile_id, updated_at=excluded.updated_at, finished_at=NULL`,
    asset.id, shot.id, toJson(evidence.references), profileId, startedAt, startedAt,
  );
  const fail = (code: string, message: string) => {
    const at = nowIso();
    run("UPDATE keyframe_image_qc SET status='error', error_json=?, updated_at=?, finished_at=? WHERE asset_id=?", toJson({ code, message }), at, at, asset.id);
    return getKeyframeImageQc(asset.id)!;
  };
  if (!existsSync(asset.path)) return fail("KEYFRAME_FILE_MISSING", "关键帧图片文件不存在，无法执行 QC");

  const directory = join(ASSET_DIR, "keyframe-image-qc", asset.id);
  mkdirSync(directory, { recursive: true });
  const referenceSheet = join(directory, "generation-references.jpg");
  const hasSheet = buildReferenceSheet(evidence.references.map((ref) => ref.path), referenceSheet);
  const images = [asset.path, ...(hasSheet ? [referenceSheet] : [])];
  const prompt = [
    `审核分镜 ${shot.code}《${shot.title}》的关键帧总图。图1是候选图；${hasSheet ? "图2是本次生成实际传入的全部物理参考图联系表。" : "本次没有可读取的参考图联系表。"}`,
    "唯一合法版式：一张完整的 3:4 或项目指定比例画布，内部为固定 2×2 四宫格；左上 First、右上过渡1、左下过渡2、右下 Last。四格之间的细白线或细中性色分隔线是合法结构，不得把它误判为拼贴框或分屏。",
    "硬门禁仅包括：不是单张2×2四宫格；出现剧情无关文字/字幕/面板标签/水印；核心人物数量或身份明显错误、同一人物分身；关键剧情状态明显缺失；与实际参考图中的核心资产发生明确冲突。",
    "以下只记 warning，不得判 fail：轻微构图、景别、视线、手势、机位、动作力度或尾帧衔接仍可优化，但四个剧情状态已经成立。不要凭不可见细节猜测资产不一致。",
    "资产判断必须以附带的本次实际参考图及其清单为准。清单已经声明提供的资产，不得再声称‘未提供参考图’；只有候选画面明确违背参考图时才可判硬失败。",
    "关键帧是状态图，不要求四格形成逐帧动画；要求剧情推进可读、身份和场景连续。",
    `分镜正文：${shot.prompt}`,
    `关键帧提示词：${shot.keyframePrompt}`,
    `四格规划：${JSON.stringify(shot.keyframePanels)}`,
    `本次实际参考图清单：\n${evidence.manifest}`,
    "只输出符合 schema 的 JSON。hardIssues 只能填写上述硬门禁；其余问题全部放入 warnings。",
  ].join("\n");
  const invoked = await invokeText({
    prompt,
    profileId,
    localImagePaths: images,
    systemPromptOverride: "你是漫剧关键帧的生产门禁审核员。严格区分阻断性硬错误与可优化提醒，不把主观摄影偏好当作生成失败。",
    requestOptions: { codexOutputSchema: OUTPUT_SCHEMA, taskRole: "keyframe-image-qc" },
    timeoutMs: 10 * 60 * 1000,
  });
  if (!invoked.ok) return fail(invoked.error.code, invoked.error.message);
  try {
    const parsed = extractJson(invoked.text) as unknown as Omit<KeyframeImageQcReport, "version" | "checkedAt" | "referenceManifest">;
    if (!["pass", "warning", "fail"].includes(parsed.overall) || !Array.isArray(parsed.hardIssues) || !Array.isArray(parsed.warnings)) {
      throw new Error("关键帧图片 QC 结构不完整");
    }
    const overall: KeyframeImageQcReport["overall"] = parsed.hardIssues.length > 0
      ? "fail"
      : parsed.warnings.length > 0 || parsed.overall === "warning"
        ? "warning"
        : "pass";
    const rawScore = Number(parsed.score) || 0;
    const report: KeyframeImageQcReport = {
      ...parsed,
      overall,
      score: Math.max(0, Math.min(100, rawScore > 0 && rawScore <= 1 ? rawScore * 100 : rawScore)),
      version: "keyframe-image-qc-v2",
      checkedAt: nowIso(),
      referenceManifest: evidence.manifest,
    };
    const status: KeyframeImageQc["status"] = overall === "fail" ? "failed" : overall === "warning" ? "warning" : "passed";
    run("UPDATE keyframe_image_qc SET status=?, report_json=?, error_json=NULL, updated_at=?, finished_at=? WHERE asset_id=?", status, toJson(report), report.checkedAt, report.checkedAt, asset.id);
    return getKeyframeImageQc(asset.id)!;
  } catch (error) {
    return fail("KEYFRAME_IMAGE_QC_INVALID", error instanceof Error ? error.message : String(error));
  }
}

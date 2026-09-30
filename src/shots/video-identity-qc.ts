import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAssetItem, listAssetsByItem } from "../assets/asset-items.ts";
import { listShotAssetRefs } from "../assets/shot-refs.ts";
import { ASSET_DIR, fromJson, get, nowIso, run, toJson } from "../db.ts";
import { getAsset, getEpisode, getShot, selectedAssets } from "../domain.ts";
import { invokeText } from "../engine/invoke.ts";
import { characterSemanticIdentities, type CharacterSemanticIdentity } from "./reference-plan.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { withMediaWork } from "../runtime/media-work.ts";
import { REVIEW_CONTRACT_VERSION, reviewFindingsSchema, reviewOutputCorrectionContext, productionReviewRules, type ReviewFinding } from "../workflow/review-rules.ts";
import { ReviewEvidenceRequired, needsEvidenceReview, evidenceReviewContext, REVIEW_EVIDENCE_REQUIRED } from "../workflow/review-rules.ts";
import { parseVideoIdentityReview } from "./video-identity-review.ts";

export type VideoIdentityQcCharacter = {
  name: string;
  status: "pass" | "fail" | "inconclusive";
  visibleSamples: string[];
  genderConsistent: boolean | null;
  identityConsistent: boolean | null;
  duplicateFree: boolean | null;
  evidence: string;
  issues: string[];
  findings?: ReviewFinding[];
};

export type VideoIdentityQcReport = {
  version: "video-identity-qc-v1";
  overall: "pass" | "fail" | "inconclusive";
  summary: string;
  checkedAt: string;
  sampleTimesMs: number[];
  characters: VideoIdentityQcCharacter[];
  reviewContractVersion?: string;
  findings?: ReviewFinding[];
};

export type VideoIdentityQc = {
  assetId: string;
  shotId: string;
  status: "pending" | "running" | "passed" | "failed" | "error";
  report: VideoIdentityQcReport | null;
  error: { code: string; message: string; retryable?: boolean; findings?: ReviewFinding[]; inputSignature?: string; outputCorrection?: string } | null;
  profileId: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

type QcRow = {
  asset_id: string; shot_id: string; status: VideoIdentityQc["status"];
  report_json: string; error_json: string | null; profile_id: string;
  created_at: string; updated_at: string; finished_at: string | null;
};

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["overall", "summary", "characters"],
  properties: {
    overall: { type: "string", enum: ["pass", "fail", "inconclusive"] },
    summary: { type: "string" },
    characters: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "status", "visibleSamples", "genderConsistent", "identityConsistent", "duplicateFree", "evidence", "issues", "findings"],
        properties: {
          name: { type: "string" },
          status: { type: "string", enum: ["pass", "fail", "inconclusive"] },
          visibleSamples: { type: "array", items: { type: "string" } },
          genderConsistent: { type: ["boolean", "null"] },
          identityConsistent: { type: ["boolean", "null"] },
          duplicateFree: { type: ["boolean", "null"] },
          evidence: { type: "string" },
          issues: { type: "array", items: { type: "string" } },
          findings: reviewFindingsSchema("video-image", ["IDENTITY"]),
        },
      },
    },
  },
} as const;

function publicQc(row: QcRow): VideoIdentityQc {
  const parsed = fromJson<VideoIdentityQcReport & { _reviewContext?: unknown } | null>(row.report_json, null);
  const report = parsed?._reviewContext ? null : parsed;
  const evidencePending = needsEvidenceReview(report?.findings);
  return {
    assetId: row.asset_id,
    shotId: row.shot_id,
    status: evidencePending ? "error" : row.status,
    report,
    error: evidencePending ? { code: REVIEW_EVIDENCE_REQUIRED, message: evidenceReviewContext(report?.findings), retryable: true }
      : fromJson<VideoIdentityQc["error"]>(row.error_json, null),
    profileId: row.profile_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function getVideoIdentityQc(assetId: string): VideoIdentityQc | null {
  const row = get<QcRow>("SELECT * FROM video_identity_qc WHERE asset_id=?", assetId);
  return row ? publicQc(row) : null;
}

function extractJson(text: string): Record<string, unknown> {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try { return JSON.parse(cleaned) as Record<string, unknown>; } catch { /* scan below */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("身份 QC 没有返回 JSON 对象");
  return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
}

function sampleTimes(durationMs: number): number[] {
  const safeEnd = Math.max(100, durationMs - 300);
  return [0.05, 0.25, 0.5, 0.75, 0.95].map((ratio) => Math.min(safeEnd, Math.max(80, Math.round(durationMs * ratio))));
}

async function extractFrame(source: string, timeMs: number, output: string, label: string): Promise<void> {
  const fontFile = process.platform === "win32" ? "C\\:/Windows/Fonts/arial.ttf" : "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-hide_banner", "-loglevel", "error", "-ss", (timeMs / 1000).toFixed(3), "-i", source,
    "-frames:v", "1", "-vf", `scale=720:-2,drawtext=fontfile='${fontFile}':text='${label} ${timeMs}ms':fontcolor=white:fontsize=28:box=1:boxcolor=black@0.72:boxborderw=8:x=12:y=12`,
    "-q:v", "2", "-y", output,
  ], { timeoutMs: 45_000 });
  if (!existsSync(output)) throw new Error(`无法提取身份 QC 样本帧 ${label}`);
}

async function contactSheet(frames: string[], output: string): Promise<void> {
  const inputs = frames.flatMap((path) => ["-i", path]);
  const prepared = frames.map((_, index) => `[${index}:v]scale=360:480:force_original_aspect_ratio=decrease,pad=360:480:(ow-iw)/2:(oh-ih)/2:black[v${index}]`).join(";");
  const layout = frames.map((_, index) => `${(index % 3) * 360}_${Math.floor(index / 3) * 480}`).join("|");
  const streams = frames.map((_, index) => `[v${index}]`).join("");
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-hide_banner", "-loglevel", "error", ...inputs,
    "-filter_complex", `${prepared};${streams}xstack=inputs=${frames.length}:layout=${layout}:fill=black[out]`,
    "-map", "[out]", "-frames:v", "1", "-q:v", "2", "-y", output,
  ], { timeoutMs: 60_000 });
  if (!existsSync(output)) throw new Error("无法合成身份 QC 联系表");
}

function identityReferences(shotId: string): { name: string; path: string; uid: string }[] {
  const seen = new Set<string>();
  return listShotAssetRefs(shotId).flatMap((ref) => {
    const item = getAssetItem(ref.itemId);
    if (!item || item.kind !== "character" || item.itemType !== "identity-face" || !item.approvedAssetId || seen.has(item.entityName)) return [];
    const asset = listAssetsByItem(item.id).find((candidate) => candidate.id === item.approvedAssetId);
    if (!asset?.path || !existsSync(asset.path)) return [];
    seen.add(item.entityName);
    return [{ name: item.entityName, path: asset.path, uid: item.uid }];
  }).slice(0, 4);
}

function identityLines(identities: CharacterSemanticIdentity[]): string {
  return identities.map((identity) => [
    `- ${identity.name}`,
    identity.ageText && `年龄/性别：${identity.ageText}`,
    identity.roleText && `定位：${identity.roleText}`,
    identity.visualCues && `稳定特征：${identity.visualCues}`,
    `性别契约：${identity.gender}`,
  ].filter(Boolean).join("；")).join("\n");
}

const activeIdentityQc = new Map<string, Promise<VideoIdentityQc>>();
export function runVideoIdentityQc(
  shotId: string,
  assetId: string,
  options: { profileId?: string; force?: boolean } = {},
): Promise<VideoIdentityQc> {
  const active = activeIdentityQc.get(assetId);
  if (active) return active;
  const pending = runVideoIdentityQcAttempt(shotId, assetId, options);
  activeIdentityQc.set(assetId, pending);
  void pending.finally(() => { if (activeIdentityQc.get(assetId) === pending) activeIdentityQc.delete(assetId); }).catch(() => {});
  return pending;
}

async function runVideoIdentityQcAttempt(
  shotId: string,
  assetId: string,
  options: { profileId?: string; force?: boolean } = {},
): Promise<VideoIdentityQc> {
  const shot = getShot(shotId);
  const asset = getAsset(assetId);
  if (!shot || !asset || asset.shotId !== shot.id || asset.kind !== "video") throw new Error("身份 QC 的视频或分镜不存在");
  const existing = getVideoIdentityQc(assetId);
  if (existing && !options.force && ["passed", "failed"].includes(existing.status) && !needsEvidenceReview(existing.report?.findings)) return existing;
  const inputVersion = () => JSON.stringify([getAsset(assetId)?.sha256, getShot(shotId)?.specJson, selectedAssets(shotId, "image")?.id, identityReferences(shotId)]);
  const sourceVersion = inputVersion();
  const priorRow = get<{ report_json: string }>("SELECT report_json FROM video_identity_qc WHERE asset_id=?", assetId);
  const priorContext = fromJson<{ _reviewContext?: { inputSignature: string; findings?: ReviewFinding[]; outputCorrection?: string } }>(priorRow?.report_json, {})._reviewContext;
  const evidenceFollowup = existing?.error?.inputSignature === sourceVersion ? existing.error.findings
    : priorContext?.inputSignature === sourceVersion ? priorContext.findings : undefined;
  const sameInput = existing?.error?.inputSignature === sourceVersion || priorContext?.inputSignature === sourceVersion;
  const outputCorrection = sameInput ? existing?.error?.code === "IDENTITY_QC_INVALID" ? existing.error.message
    : existing?.error?.outputCorrection ?? priorContext?.outputCorrection : undefined;
  const now = nowIso();
  run(
    `INSERT INTO video_identity_qc (asset_id,shot_id,status,report_json,error_json,profile_id,created_at,updated_at,finished_at)
     VALUES (?,?,'running',?,NULL,?,?,?,NULL)
     ON CONFLICT(asset_id) DO UPDATE SET status='running', report_json=excluded.report_json, error_json=NULL, profile_id=excluded.profile_id, updated_at=excluded.updated_at, finished_at=NULL`,
    asset.id, shot.id, toJson({ _reviewContext: { inputSignature: sourceVersion, findings: evidenceFollowup, outputCorrection } }), options.profileId ?? "text-codex-local", now, now,
  );
  const fail = (code: string, message: string, retryable?: boolean, findings = evidenceFollowup) => {
    const at = nowIso();
    run("UPDATE video_identity_qc SET status='error', error_json=?, updated_at=?, finished_at=? WHERE asset_id=? AND status='running' AND updated_at=?",
      toJson({ code, message, retryable, inputSignature: sourceVersion, ...(findings ? { findings } : {}),
        ...(code === "IDENTITY_QC_INVALID" || outputCorrection
          ? { outputCorrection: (code === "IDENTITY_QC_INVALID" ? message : outputCorrection)!.slice(0, 2000) } : {}) }), at, at, asset.id, now);
    return getVideoIdentityQc(asset.id)!;
  };
  if (!existsSync(asset.path) || !asset.durationMs) return fail("VIDEO_UNREADABLE", "视频文件不存在或缺少时长，无法执行身份 QC");

  const directory = join(ASSET_DIR, "video-identity-qc", asset.id, randomUUID());
  const times = sampleTimes(asset.durationMs);
  const frames: string[] = [];
  const sheet = join(directory, "contact-sheet.jpg");
  try {
    await withMediaWork("video-identity-evidence", asset.id, `${asset.sha256}:${now}`, async (progress) => {
      await mkdir(directory, { recursive: true });
      for (let index = 0; index < times.length; index += 1) {
        progress(`抽取身份样本 S${index + 1}/${times.length}`, index / (times.length + 1));
        const output = join(directory, `sample-${index + 1}-${times[index]}.jpg`);
        await extractFrame(asset.path, times[index]!, output, `S${index + 1}`);
        frames.push(output);
      }
      progress("合成身份联系表", 0.9);
      await contactSheet(frames, sheet);
    });
  } catch (error) { return fail("IDENTITY_EVIDENCE_FAILED", error instanceof Error ? error.message : String(error)); }
  if (inputVersion() !== sourceVersion) return fail("IDENTITY_INPUT_CHANGED", "抽帧期间分镜或正式身份参考已变化，请基于新版重新核验");

  const identities = characterSemanticIdentities(shot.id).filter((identity) => !/(?:众人|人群|队伍|成员|员工们)$/u.test(identity.name));
  if (identities.length === 0) {
    const report: VideoIdentityQcReport = {
      version: "video-identity-qc-v1", overall: "pass", summary: "本镜没有需要做单人物身份审计的正式角色。",
      checkedAt: nowIso(), sampleTimesMs: times, characters: [], reviewContractVersion: REVIEW_CONTRACT_VERSION, findings: [],
    };
    run("UPDATE video_identity_qc SET status='passed', report_json=?, updated_at=?, finished_at=? WHERE asset_id=? AND status='running' AND updated_at=?", toJson(report), report.checkedAt, report.checkedAt, asset.id, now);
    return getVideoIdentityQc(asset.id)!;
  }
  const refs = identityReferences(shot.id);
  const keyframe = selectedAssets(shot.id, "image");
  const images = [sheet, ...(keyframe?.path && existsSync(keyframe.path) ? [keyframe.path] : []), ...refs.map((ref) => ref.path)];
  const prompt = [
    evidenceReviewContext(evidenceFollowup),
    reviewOutputCorrectionContext(outputCorrection),
    "review-evidence 表示仍需核对证据，不能作为已确认内容缺陷要求重新生成；明确缺陷应给出实际内容修复动作。非必需细节不可见只记提醒。",
    `审核分镜 ${shot.code}《${shot.title}》生成视频的人物身份一致性。`,
    productionReviewRules("video-image", ["IDENTITY"]),
    "本次是人物身份专项审核，仅使用 IDENTITY 规则，其他规则不在本次范围，不得新增质量门禁。",
    "每名正式角色恰好输出一次。每名角色 findings 记录规则 ruleId=IDENTITY、applicability、适用依据 condition、severity、message、evidence、expected、repair。无问题返回 []。",
    `证据 sourceId 只允许 artifact（人物语义）、rubric（审核规则）及 ${images.map((_, i) => `image:${i + 1}`).join("、")}。image:1 是当前视频抽帧，${times.map((time, i) => `S${i + 1}=${time}ms`).join("，")}。`,
    "error 必须 applicable 且证据包含 image:1，location 写实际可见的 S1–S5 采样格和部位，observation 写可见身份反证。repair.action 使用 rewrite-prompt/replan-shot/correct-asset/review-evidence，instruction 写具体修复。仅参考图或语义描述不能证明当前视频有错。",
    "每名角色 issues 必须先列其 error findings 的 message，再列 warning findings 的 message，逐字对应。不可核验角色填写 uncertain+warning 和证据不足原因，不得推断成 error。not-applicable 只能 info。",
    "角色 pass 需有可见样本且 identityConsistent/duplicateFree 为 true、genderConsistent 不为 false；角色 fail 必须至少一项布尔判定为 false 且有对应硬证据。总评按角色汇总：任一 fail 则 fail；无 fail 且至少一名 pass 则 pass；全不可核验则 inconclusive。",
    "图1是视频按时间顺序抽取的 S1–S5 联系表；后续若有图片，先是本镜正式关键帧总图，再依次是人物正式面部身份锚点。",
    refs.length ? `面部身份锚点顺序：${refs.map((ref, index) => `图${images.length - refs.length + index + 1}=${ref.name}(${ref.uid})`).join("；")}` : "本次没有额外面部锚点，只能依据关键帧与语义判断。",
    "逐角色检查：身份/脸是否连续、年龄和性别是否符合正式设定、任一单帧是否出现同一人物分身。短发、工装、中性气质不能作为把女性判成男性的依据。",
    "只有真实可见证据充分时才 pass；看不清或角色在全部样本中不可见时必须 inconclusive；发现任一性别漂移、换脸或分身必须 fail。",
    "若至少一名清晰可见角色通过，其他角色只是因剧情合理的遮挡、背身或未落入抽样帧而无法核验，且没有任何反证，overall 可以为 pass，但必须在 summary 和该角色 issues 中明确提醒。若唯一角色或所有角色都无法核验，overall 必须 inconclusive。",
    "不得评价美丑，不得要求浓妆、夸张身材或性别刻板印象。",
    "正式人物语义：",
    identityLines(identities),
    "只输出符合 schema 的 JSON。visibleSamples 使用 S1–S5。",
  ].join("\n");
  const invoked = await invokeText({
    prompt,
    profileId: options.profileId ?? "text-codex-local",
    scope: { dramaId: getEpisode(shot.episodeId)?.dramaId, targetType: "shot", targetId: shotId, taskRole: "video-identity-qc" },
    localImagePaths: images,
    systemPromptOverride: "你是严格的漫剧人物身份 QC 审核员。只根据附带的真实帧、正式关键帧和人物身份锚点判定，不猜测不可见内容。",
    requestOptions: { codexOutputSchema: OUTPUT_SCHEMA, taskRole: "video-identity-qc", reviewContractVersion: REVIEW_CONTRACT_VERSION },
  });
  if (!invoked.ok) return fail(invoked.error.code, invoked.error.message, invoked.error.retryable);
  if (inputVersion() !== sourceVersion) return fail("IDENTITY_INPUT_CHANGED", "审核期间分镜或正式身份参考已变化，旧报告不写回新版");
  try {
    const parsed = parseVideoIdentityReview(extractJson(invoked.text), identities.map(identity => identity.name), images.length);
    const report: VideoIdentityQcReport = { ...parsed, version: "video-identity-qc-v1", reviewContractVersion: REVIEW_CONTRACT_VERSION,
      checkedAt: nowIso(), sampleTimesMs: times };
    // 次要角色因帽檐、背身或恰好未进入抽样帧而无法核验时，不应让整集自动化停摆。
    // 只要已有角色被真实画面证据确认、且没有任何身份反证，就以“带提醒通过”处理；
    // 唯一/全部角色均不可核验时仍然 fail-closed，交给人工处理。
    const status: VideoIdentityQc["status"] = report.overall === "pass" ? "passed" : "failed";
    run("UPDATE video_identity_qc SET status=?, report_json=?, error_json=NULL, updated_at=?, finished_at=? WHERE asset_id=? AND status='running' AND updated_at=?", status, toJson(report), report.checkedAt, report.checkedAt, asset.id, now);
    return getVideoIdentityQc(asset.id)!;
  } catch (error) {
    if (error instanceof ReviewEvidenceRequired) return fail(error.code, error.message, true, error.findings);
    return fail("IDENTITY_QC_INVALID", error instanceof Error ? error.message : String(error), true);
  }
}

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { db, fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { createShotAsset, getAsset, getEpisode, getShot, updateShot, type Shot } from "../domain.ts";
import { buildShotMediaPath } from "../assets/shot-media-naming.ts";
import { getDrama } from "../domain.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { manualKeyframeRequestSignature, noteManualKeyframeQcReceiptInserted, type ManualKeyframeQcContext } from "../pipeline/manual-keyframe-request.ts";
import { composeKeyframeHandoff } from "./keyframe-refine.ts";
import { sceneRelation } from "./scene-continuity.ts";
import { panelsFromKeyframePrompt } from "./keyframe-panels.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";
import { planShotReferences } from "./reference-plan.ts";

export type FirstFrameMode = "auto" | "reference-only" | "copy-last";
export type FirstFramePlan = {
  mode: FirstFrameMode; action: "copy" | "reference" | "blocked";
  previousShotId: string | null; previousShotCode: string | null;
  sourceAssetId: string | null; signature: string; reason: string;
};
export type FirstFrameSnapshot = {
  version: 1; sourceShotId: string; sourceAssetId: string; sourcePath: string;
  sourceSha256: string; sourceFileSha256: string; signature: string;
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const normalize = (value: string) => value.replace(/[\s，。；、：:]/gu, "");

function boundary(shot: Shot, first: boolean): string {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const panels = panelsFromKeyframePrompt(shot.keyframePrompt) ?? shot.keyframePanels;
  return [String(spec[first ? "firstFrame" : "lastFrame"] ?? ""),
    panels.find((panel) => panel.position === (first ? "左上" : "右下"))?.description ?? ""].filter(Boolean).join("；");
}

/** Same scene/state is not enough: an unchanged camera boundary must also be explicit. */
export function exactBoundaryEvidence(previous: Shot, current: Shot): { copy: boolean; reason: string } {
  const a = boundary(previous, false), b = boundary(current, true);
  if (!a || !b) return { copy: false, reason: "缺少首尾画面描述，仅使用参考图" };
  const camera = fromJson<Record<string, unknown>>(current.specJson, {}).camera;
  const startCamera = typeof camera === "string" ? camera.split(/[；。\n]/u)[0] : "";
  const currentStart = `${b}；${startCamera}`;
  if (/切(?:到|为)|换机位|重新构图|(?:推近|拉远|变焦|环绕).{0,8}(?:起幅|首帧)|起幅.{0,8}(?:推近|拉远|变焦)/u.test(currentStart)) {
    return { copy: false, reason: "本镜起幅要求换机位或重新构图，仅继承状态，不直接贴图" };
  }
  const size = (text: string) => text.match(/大特写|双眼特写|中近景|近景|中景|全景|远景|特写/u)?.[0];
  const angle = (text: string) => text.match(/俯拍|仰拍|正面|背面|侧后方|侧面/u)?.[0];
  if ((size(a) && size(currentStart) && size(a) !== size(currentStart))
    || (angle(a) && angle(currentStart) && angle(a) !== angle(currentStart))) {
    return { copy: false, reason: "首尾景别或拍摄角度不同，不能把同场景当作相同画面" };
  }
  const previousSpec = fromJson<Record<string, unknown>>(previous.specJson, {});
  const currentSpec = fromJson<Record<string, unknown>>(current.specJson, {});
  const exactDescription = Boolean(previousSpec.lastFrame && currentSpec.firstFrame
    && normalize(String(previousSpec.lastFrame)) === normalize(String(currentSpec.firstFrame)));
  const unchangedCamera = /固定机位同轴|同一机位|原机位|机位不变|构图不变|原(?:样|构图)承接|保持(?:上一镜|原)?机位|(?:首帧|起幅).{0,10}(?:复用|复制|沿用)上一镜|直接(?:复用|复制)上一镜/u.test(currentStart);
  return exactDescription || unchangedCamera
    ? { copy: true, reason: exactDescription ? "已确认 Last 与 First 描述一致，直接共享边界帧" : "无缝承接且明确保持同轴机位/原构图，直接共享边界帧" }
    : { copy: false, reason: "仅能确认剧情状态连续，未明确构图不变；保留参考方式，可人工选择直接贴图" };
}

export function firstFramePlan(shotId: string): FirstFramePlan | null {
  const shot = getShot(shotId);
  if (!shot) return null;
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const setting = spec.keyframeFirstFrame as { mode?: FirstFrameMode; previousShotId?: string } | undefined;
  const mode: FirstFrameMode = ["auto", "reference-only", "copy-last"].includes(setting?.mode ?? "") ? setting!.mode! : "auto";
  const relation = sceneRelation(shot.id)!;
  const previous = relation.previousShotId ? getShot(relation.previousShotId) : undefined;
  const source = relation.previousAssetId ? getAsset(relation.previousAssetId) : undefined;
  const result: FirstFramePlan = { mode, action: "reference", previousShotId: previous?.id ?? null,
    previousShotCode: previous?.code ?? null, sourceAssetId: source?.id ?? null,
    signature: hash({ shotId, contract: [shot.prompt, shot.keyframePrompt, shot.keyframePanels,
      spec.firstFrame, spec.lastFrame, spec.camera, spec.sceneContinuity, spec.keyframeFirstFrame],
      previous: previous && [previous.id, previous.episodeId, previous.prompt, previous.keyframePrompt, previous.keyframePanels,
        boundary(previous, false)],
      source: source && [source.id, source.sha256], sourceReady: relation.ready }), reason: "" };
  const blocked = (reason: string) => ({ ...result, action: "blocked" as const, reason });
  if (mode === "reference-only") return { ...result, reason: "仅作为参考，不自动替换首格" };
  if (mode === "copy-last" && setting?.previousShotId !== previous?.id) return blocked("镜头顺序已变化，请重新确认承接来源，不能自动换成另一镜");
  if (!previous || previous.episodeId !== shot.episodeId || relation.mode !== "continuous") {
    return mode === "copy-last" ? blocked("直接贴图仅用于同一集紧邻的无缝承接镜头，请先确认镜头关系")
      : { ...result, reason: "非本集紧邻无缝承接，不自动替换首格" };
  }
  const evidence = exactBoundaryEvidence(previous, shot);
  if (mode === "auto" && !evidence.copy) return { ...result, reason: evidence.reason };
  const panels = (s: Shot) => panelsFromKeyframePrompt(s.keyframePrompt) ?? s.keyframePanels;
  const four = (s: Shot) => ["左上", "右上", "左下", "右下"].every((pos, i) => panels(s).length === 4 && panels(s)[i].position === pos);
  if (!four(previous) || !four(shot)) {
    const reason = "来源与本镜都必须有明确的2×2四格规划，不能盲裁单图或其他版式；当前保留参考方式";
    return mode === "auto" ? { ...result, reason } : blocked(reason);
  }
  if (!relation.ready || !source?.path || !existsSync(source.path)) return blocked(`上一镜末格尚不可复用：${relation.reason}`);
  return { ...result, action: "copy", reason: mode === "copy-last" ? "人工确认：上一镜右下 Last 原像素替换本镜左上 First" : evidence.reason };
}

function busy(shotId: string): boolean {
  // Independent shots may keep producing. Only this shot's in-flight media can race a manual edit.
  return Boolean(get("SELECT id FROM jobs WHERE target_id=? AND capability IN ('image','video') AND status IN ('queued','running') LIMIT 1", shotId));
}

export function setFirstFrameMode(shotId: string, mode: FirstFrameMode): FirstFramePlan {
  const shot = getShot(shotId);
  if (!shot) throw new Error("分镜不存在");
  if (busy(shotId)) throw new Error("本镜生成正在执行，请完成后调整承接方式；其他镜头执行不受影响");
  const relation = sceneRelation(shotId)!;
  if (mode === "copy-last" && (relation.mode !== "continuous" || !relation.previousShotId
    || getShot(relation.previousShotId)?.episodeId !== shot.episodeId)) throw new Error("请先确认本集紧邻镜头为无缝承接，不能跨集或跨场景强贴");
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  spec.keyframeFirstFrame = { mode, previousShotId: relation.previousShotId };
  updateShot(shotId, { specJson: toJson(spec) });
  return firstFramePlan(shotId)!;
}

export function firstFrameSnapshot(shotId: string): FirstFrameSnapshot | null {
  const plan = firstFramePlan(shotId);
  if (!plan) throw new Error("分镜不存在");
  if (plan.action === "blocked") throw new Error(plan.reason);
  if (plan.action !== "copy") return null;
  const source = getAsset(plan.sourceAssetId!)!;
  return { version: 1, sourceShotId: plan.previousShotId!, sourceAssetId: source.id,
    sourcePath: source.path, sourceSha256: source.sha256, sourceFileSha256: fileHash(source.path), signature: plan.signature };
}

export function validateFirstFrameSnapshot(shotId: string, snapshot: FirstFrameSnapshot): string | null {
  const plan = firstFramePlan(shotId);
  if (!plan || plan.action !== "copy" || plan.signature !== snapshot.signature
    || plan.previousShotId !== snapshot.sourceShotId || plan.sourceAssetId !== snapshot.sourceAssetId) {
    return "承接来源、分镜规划、人工设置或上一镜优选版本已改变；保留生成原图，不将旧末格贴入当前首帧";
  }
  const source = getAsset(snapshot.sourceAssetId);
  if (!source || source.path !== snapshot.sourcePath || source.sha256 !== snapshot.sourceSha256
    || !existsSync(source.path) || fileHash(source.path) !== snapshot.sourceFileSha256) return "上一镜源文件已变化或丢失，拒绝使用旧承接帧";
  return null;
}

/** Called centrally for every new keyframe generation/refinement job, including pipelines. */
export function prepareFirstFrameRequest(shotId: string, request: WorkerRequest): WorkerRequest {
  const options = { ...request.options };
  delete options.keyframeFirstFrameReuse; // Never accept client-supplied file paths/snapshots.
  delete options.firstFrameComposeKey;
  const snapshot = firstFrameSnapshot(shotId);
  if (!snapshot) return { ...request, options };
  const source = getAsset(snapshot.sourceAssetId)!;
  const panel = (options.panelRefine as { panel?: string } | undefined)?.panel;
  if (panel === "top-left") throw new Error("首格已锁定上一镜 Last，不应付费重画；请使用‘免费替换首格’，或先改为仅参考再精修");
  return { ...request, prompt: request.prompt + (panel
    ? "\n【首帧像素锁定】仍只输出本次要求的单格精修画面，不输出四宫图。系统回贴精修格后，将上一镜优选总图右下 Last 贴回左上 First；首格不能重绘。"
    : "\n【首帧像素锁定】系统会在落档前将上一镜优选总图右下 Last 原像素贴回本镜左上 First；请保持2×2版式，其余三格按本镜剧情推进。首格不重新设计人物、姿态和构图。"),
    options: { ...options, keyframeFirstFrameReuse: snapshot },
    referenceImages: request.referenceImages?.some((ref) => ref.role === "scene-handoff") ? request.referenceImages
      : [...(request.referenceImages ?? []), { role: "scene-handoff", itemType: "scene-handoff", path: source.path,
        logicalId: `scene-handoff:${source.id}:${source.sha256}`, title: "上一镜优选总图（仅右下 Last 是本镜首帧）" }] };
}

/** Local manual repair produces a NEW, unselected candidate; never pretends a new image has passed QC. */
export async function applyFirstFrameToCandidate(shotId: string, baseAssetId: string, expectedSignature: string,
  manualQc?: ManualKeyframeQcContext) {
  const shot = getShot(shotId);
  const base = getAsset(baseAssetId);
  if (!shot || !base || base.shotId !== shotId || base.kind !== "image" || !existsSync(base.path)) throw new Error("本镜底图不存在或不属于本镜");
  if (busy(shotId)) throw new Error("请完成本镜在途生成，再进行本地首格替换；无需暂停整集流水线");
  const snapshot = firstFrameSnapshot(shotId);
  if (!snapshot || snapshot.signature !== expectedSignature) throw new Error("承接计划已变化，请刷新来源后重试；尚未改动原图");
  const key = hash({ signature: snapshot.signature, base: [base.id, base.sha256, fileHash(base.path)] });
  return withMediaWork("keyframe-first-frame", shotId, key, async (progress) => {
  const existing = get<{ id: string }>("SELECT a.id FROM assets a JOIN jobs j ON j.id=a.job_id WHERE a.shot_id=? AND json_extract(j.input_json,'$.options.firstFrameComposeKey')=?", shotId, key);
  if (existing && getAsset(existing.id)?.path && existsSync(getAsset(existing.id)!.path)) return { asset: getAsset(existing.id)!, reused: true };
  const episode = getEpisode(shot.episodeId)!, drama = getDrama(episode.dramaId)!;
  const assetId = newId("ast"), jobId = newId("job"), at = nowIso();
  const directory = join(projectAssetDir(drama.id), "keyframe-handoff");
  mkdirSync(directory, { recursive: true });
  const path = buildShotMediaPath({ assetDir: projectAssetDir(drama.id), dramaId: drama.id, dramaTitle: drama.title,
    seasonNo: episode.seasonNo, episodeCode: episode.code, shotCode: shot.code, assetType: "KF",
    createdAt: at, sha256: key, assetId, path: join(directory, `${assetId}.png`) });
  progress("合成上一镜 Last 到本镜 First");
  const composed = await composeKeyframeHandoff(snapshot.sourcePath, base.path, path);
  if (!composed.ok) throw new Error(composed.error);
  const bytes = await readFile(path), sha256 = createHash("sha256").update(bytes).digest("hex");
  const invalid = validateFirstFrameSnapshot(shotId, snapshot);
  if (invalid) { rmSync(path, { force: true }); throw new Error(invalid); }
  if (busy(shotId) || getShot(shotId)?.updatedAt !== shot.updatedAt || !getAsset(base.id)
    || hash({ signature: snapshot.signature, base: [base.id, base.sha256, fileHash(base.path)] }) !== key) {
    rmSync(path, { force: true }); throw new Error("KEYFRAME_INPUT_CHANGED：合成期间分镜/底图已改变或自动化已启动，不写入旧候选");
  }
  const evidence = { ...snapshot, baseAssetId: base.id, ...composed.handoff };
  const request: WorkerRequest = {
    prompt: "上一镜 Last → 本镜 First 本地像素替换",
    options: { taskRole: "keyframe-image", keyframeFirstFrameReuse: snapshot, firstFrameComposeKey: key,
      ...(manualQc ? { keyframeSourceSignature: manualQc.sourceSignature } : {}) },
    referenceImages: [{ role: "scene-handoff", path: snapshot.sourcePath,
      logicalId: `scene-handoff:${snapshot.sourceAssetId}:${snapshot.sourceSha256}`,
      title: "上一镜优选总图（右下 Last）" }, { role: "keyframe-base", path: base.path,
      logicalId: base.id, title: "本镜原总图（保留其余三格）" }, ...planShotReferences(shotId, "image").references],
  };
  if (manualQc?.shotId === shotId) request.options!.manualKeyframeQc = {
    ...manualQc, jobId, requestSignature: manualKeyframeRequestSignature(request),
  };
  try {
    db.exec("BEGIN IMMEDIATE");
    run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,cost_micros,output_json,created_at,started_at,finished_at)
      VALUES (?,?,'image','local-keyframe-handoff',?,'shot',?,?,'succeeded',0,?,?,?,?)`, jobId, drama.id,
      toJson({ id: "local-keyframe-handoff", label: "本地首帧承接（免费）", adapter: "local-keyframe-compose", capability: "image" }), shotId,
      toJson(request),
      toJson({ kind: "file", assetId, path, mime: "image/png", width: composed.width, height: composed.height, raw: { keyframeFirstFrameReuse: evidence } }), at, at, at);
    assertMediaWorkCurrent();
    const asset = createShotAsset({ id: assetId, dramaId: drama.id, shotId, kind: "image", mime: "image/png", path, bytes: bytes.length,
      width: composed.width, height: composed.height, sha256 });
    run("UPDATE assets SET job_id=? WHERE id=?", jobId, assetId);
    db.exec("COMMIT");
    if (request.options?.manualKeyframeQc) noteManualKeyframeQcReceiptInserted();
    return { asset: { ...asset, jobId }, reused: false };
  } catch (error) { db.exec("ROLLBACK"); rmSync(path, { force: true }); throw error; }
  });
}

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { manualKeyframeRequestSignature, type ManualKeyframeContinuationContext } from "../pipeline/manual-keyframe-request.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-manual-image-request-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory,
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, get, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { createJob, getJobExecution } = await import("./runner.ts");
const { jobBusinessOwnerDisposition } = await import("./job-business-owner.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "人工图片回执", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "空景" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空景", prompt: "空房间。", keyframePrompt: "持久化提示词。" });
  const profile = get<{ id: string }>("SELECT id FROM provider_profiles WHERE id='image-codex-local'")!;
  const context: ManualKeyframeContinuationContext = { pipelineId: "parent", runId: "original-run", checkpointId: "child",
    shotId: shot.id, roundId: "exhausted-round", sourceSignature: "original-source", blockedAt: "2026-10-18T00:00:00.000Z",
    originalErrorCode: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", preferredAssetId: null };
  return { shot, profile, context };
}

test("人工回执绑定最终请求和具体job，草稿纳入签名且执行不受attention父任务阻塞", () => {
  const f = fixture();
  const result = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: f.profile.id,
    manualKeyframeContinuation: f.context,
    request: { prompt: "人工直接提交的新版草稿", options: { taskRole: "keyframe-image", keyframeSourceSignature: f.context.sourceSignature } } });
  assert(result.ok, JSON.stringify(result));
  const request = getJobExecution(result.job.id)!.request;
  const receipt = request.options!.manualKeyframeContinuation as Record<string, unknown>;
  assert.equal(receipt.jobId, result.job.id);
  assert.equal(receipt.runId, f.context.runId);
  assert.equal(receipt.requestSignature, manualKeyframeRequestSignature(request));
  assert.notEqual(receipt.requestSignature, manualKeyframeRequestSignature({ ...request, prompt: "后来篡改的提示词" }));
  assert.notEqual(receipt.requestSignature, manualKeyframeRequestSignature({ ...request, referenceImages: [{ role: "scene", logicalId: "changed" }] }));
  assert.equal(request.options!.pipelineOwner, undefined);
  assert.equal(jobBusinessOwnerDisposition(request.options!.pipelineOwner), "runnable");
});

test("options不能伪造人工接续回执；非图片任务不接续；幂等返回旧job不重贴新run", () => {
  const f = fixture();
  const forged = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: f.profile.id,
    request: { prompt: "普通人工图", options: { manualKeyframeContinuation: f.context } } });
  assert(forged.ok, JSON.stringify(forged));
  assert.equal(getJobExecution(forged.job.id)!.request.options!.manualKeyframeContinuation, undefined);
  const text = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
    manualKeyframeContinuation: f.context, request: { prompt: "人工写提示词" } });
  assert(text.ok, JSON.stringify(text));
  assert.equal(getJobExecution(text.job.id)!.request.options!.manualKeyframeContinuation, undefined);
  const original = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: f.profile.id,
    idempotencyKey: "same-manual-submission", manualKeyframeContinuation: f.context, request: { prompt: "原轮次图片" } });
  assert(original.ok, JSON.stringify(original));
  run("UPDATE jobs SET status='succeeded' WHERE id=?", original.job.id);
  const replay = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: f.profile.id,
    idempotencyKey: "same-manual-submission", manualKeyframeContinuation: { ...f.context, runId: "new-run" }, request: { prompt: "新轮次图片" } });
  assert(replay.ok, JSON.stringify(replay));
  assert.equal(replay.job.id, original.job.id);
  assert.equal((getJobExecution(replay.job.id)!.request.options!.manualKeyframeContinuation as Record<string, unknown>).runId, "original-run");
});

test("签名跨JSON序列化稳定，保留参考顺序和所有生成参数", () => {
  const request = { prompt: "草稿", options: { b: 2, a: { z: true, x: undefined } }, referenceImages: [{ role: "scene", logicalId: "A" }, { role: "character", logicalId: "B" }] };
  assert.equal(manualKeyframeRequestSignature(request), manualKeyframeRequestSignature(JSON.parse(JSON.stringify(request))));
  assert.notEqual(manualKeyframeRequestSignature(request), manualKeyframeRequestSignature({ ...request, options: { b: 3 } }));
  assert.notEqual(manualKeyframeRequestSignature(request), manualKeyframeRequestSignature({ ...request, referenceImages: [...request.referenceImages].reverse() }));
});

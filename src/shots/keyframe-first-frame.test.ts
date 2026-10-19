import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-first-frame-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getAsset, getShot, selectAsset, selectedAssets, updateShot } = await import("../domain.ts");
const { PYTHON_EXECUTABLE } = await import("../system-tools.ts");
const { firstFramePlan, firstFrameSnapshot, setFirstFrameMode, validateFirstFrameSnapshot, exactBoundaryEvidence, prepareFirstFrameRequest } = await import("./keyframe-first-frame.ts");
const { composeKeyframeHandoff } = await import("./keyframe-refine.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, reviewKeyframeManually, runKeyframeImageQc } = await import("./keyframe-image-qc.ts");
const { sceneRelation, setSceneRelation } = await import("./scene-continuity.ts");
const { createJob, getJob, getJobExecution, tick } = await import("../engine/runner.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { api } = await import("../api.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, pauseEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { dispatchManualKeyframeQc, manualKeyframeQcDispatchSnapshot, manualKeyframeQcPending } = await import("../pipeline/manual-keyframe-qc.ts");
const { manualKeyframeRequestSignature } = await import("../pipeline/manual-keyframe-request.ts");
import type { Shot, Asset } from "../domain.ts";

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
function python(code: string, args: string[] = []): any {
  const result = spawnSync(PYTHON_EXECUTABLE, ["-c", code, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}
function image(path: string, width = 600, height = 800, colors = ["red", "green", "blue", "yellow"]) {
  python("from PIL import Image,ImageDraw; import sys,json; p,w,h,c=sys.argv[1:]; w=int(w); h=int(h); c=json.loads(c); im=Image.new('RGB',(w,h),'white'); d=ImageDraw.Draw(im); [(d.rectangle((x*w//2+8,y*h//2+8,(x+1)*w//2-9,(y+1)*h//2-9),fill=c[y*2+x])) for y in range(2) for x in range(2)]; im.save(p)", [path, String(width), String(height), JSON.stringify(colors)]);
}
function asset(dramaId: string, shot: Shot, colors?: string[], width = 600, height = 800) {
  const path = join(dir, `${newId("fixture")}.png`);
  image(path, width, height, colors);
  const bytes = readFileSync(path);
  return createShotAsset({ dramaId, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: bytes.length,
    width, height, sha256: createHash("sha256").update(bytes).digest("hex") });
}
function recordQc(shot: Shot, image: Asset, status = "passed") {
  const at = nowIso();
  run(`INSERT OR REPLACE INTO keyframe_image_qc (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES (?,?,?,?,?,'text-codex-local',?,?,?)`, image.id, shot.id, status, toJson({ version: "keyframe-image-qc-v3", overall: status === "passed" ? "pass" : "fail",
      continuitySignature: keyframeContinuitySignature(shot.id, image.id), hardIssues: status === "passed" ? [] : ["测试失败"], warnings: [] }), "[]", at, at, at);
}
function fixture() {
  const drama = createDrama({ title: "免费共享边界帧", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "连续性" });
  const panels = ["左上", "右上", "左下", "右下"].map((position, i) => ({ position, role: ["First", "过渡1", "过渡2", "Last"][i], description: "会议室内人物仍保持位置，原机位中景" }));
  const previous = createShot({ episodeId: episode.id, code: "SH001", title: "上一镜", keyframePanels: panels,
    keyframePrompt: "会议室内人物保持位置的严格四格总图", specJson: toJson({ firstFrame: "会议室内人物入座。", lastFrame: "会议室内，人物仍保持原机位中景与位置。" }) });
  const current = createShot({ episodeId: episode.id, code: "SH002", title: "本镜", keyframePanels: panels,
    keyframePrompt: "会议室内人物保持位置，严格四格总图", specJson: toJson({ firstFrame: "会议室内，人物仍保持原机位中景与位置。", lastFrame: "会议室内人物离开。", camera: "原机位中景起幅" }) });
  const source = asset(drama.id, previous);
  selectAsset(previous.id, source.id); recordQc(previous, source);
  const base = asset(drama.id, current, ["purple", "cyan", "black", "orange"]);
  selectAsset(current.id, base.id);
  return { drama, episode, previous, current, source, base };
}
const post = (path: string, body: unknown) => api.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("明确同轴/同机位才直接复用；同场景但景别变化只参考", () => {
  const f = fixture();
  assert.equal(firstFramePlan(f.current.id)?.action, "copy");
  updateShot(f.current.id, { specJson: toJson({ firstFrame: "会议室内人物仍保持位置，固定机位同轴双眼近景起幅。", lastFrame: "会议室内人物离开。" }) });
  assert.equal(exactBoundaryEvidence(f.previous, getShot(f.current.id)!).copy, false);
  assert.equal(firstFramePlan(f.current.id)?.action, "reference");
  updateShot(f.previous.id, { specJson: toJson({ lastFrame: "会议室内人物仍保持位置，双眼近景。" }), keyframePanels: [] });
  assert.equal(exactBoundaryEvidence(getShot(f.previous.id)!, getShot(f.current.id)!).copy, true);
  // Automatic recognition still cannot blind-crop an unplanned source image.
  assert.notEqual(firstFramePlan(f.current.id)?.action, "copy");
});

test("本地替换：首格像素与来源末格完全相等，其余像素不变，原图/优选/自检不被覆盖", async () => {
  const f = fixture();
  const before = readFileSync(f.base.path), sourceBefore = readFileSync(f.source.path);
  const plan = firstFramePlan(f.current.id)!;
  const response = await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: plan.signature });
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json() as any;
  const saved = getAsset(result.asset.id)!;
  assert.equal(saved.selected, false);
  assert.equal(selectedAssets(f.current.id, "image")?.id, f.base.id);
  assert.equal(getKeyframeImageQc(saved.id), null);
  assert.deepEqual(readFileSync(f.base.path), before);
  assert.deepEqual(readFileSync(f.source.path), sourceBefore);
  const check = python("from PIL import Image; import json,sys; a=Image.open(sys.argv[1]); b=Image.open(sys.argv[2]); c=Image.open(sys.argv[3]); print(json.dumps({'first':list(c.getpixel((100,100))), 'lastSource':list(a.getpixel((400,600))), 'outside':all(b.getpixel((x,y))==c.getpixel((x,y)) for x,y in [(450,100),(100,600),(450,600),(0,0),(300,400)])}))", [f.source.path, f.base.path, saved.path]);
  assert.deepEqual(check.first, check.lastSource);
  assert.equal(check.outside, true);
  const local = getJob(saved.jobId!)!;
  assert.equal(local.costMicros, 0); assert.equal(local.status, "succeeded");
  const raw = local.output?.raw as any;
  assert.equal(raw.keyframeFirstFrameReuse.pixelsVerified, true);
  assert.equal(raw.keyframeFirstFrameReuse.otherPixelsUnchanged, true);
  assert.equal(raw.keyframeFirstFrameReuse.sourcePanelSha256, raw.keyframeFirstFrameReuse.copiedPanelSha256);
  const repeat = await (await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: plan.signature })).json() as any;
  assert.equal(repeat.asset.id, saved.id); assert.equal(repeat.reused, true);
});

test("免费首格替换新候选带真实服务端回执并自动QC，原像素、优选与零生图费用保持", async () => {
  upsertProfile({ id: "text-codex-local", label: "私有首格质检", capability: "text", adapter: "codex-agent", config: {} });
  const f = fixture(), adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async (_context, request) => {
    assert.equal(request.options?.taskRole, "keyframe-image-qc"); calls++;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", hardIssues: [], warnings: [],
      score: 99, summary: "本地合成四格成立", feedback: "", findings: [], propStates: [] }) } };
  };
  try {
    const result = await (await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, {
      expectedSignature: firstFramePlan(f.current.id)!.signature })).json() as any;
    assert.equal(result.ok, true);
    const execution = getJobExecution(result.asset.jobId)!;
    assert.equal((execution.job.output as any).assetId, result.asset.id);
    assert.equal(execution.job.costMicros, 0);
    const receipt = execution.request.options!.manualKeyframeQc as any;
    assert.equal(receipt.jobId, execution.job.id);
    assert.equal(receipt.requestSignature, manualKeyframeRequestSignature(execution.request));
    assert(execution.request.referenceImages!.some(ref => ref.role === "scene-handoff"
      && ref.logicalId === `scene-handoff:${f.source.id}:${f.source.sha256}`));
    assert.equal(manualKeyframeQcPending(f.current.id), true);
    assert(dispatchManualKeyframeQc().started > 0);
    const deadline = Date.now() + 30000;
    while (manualKeyframeQcDispatchSnapshot().active.length && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(manualKeyframeQcDispatchSnapshot().active.length, 0);
    assert.equal(calls, 1);
    assert.equal(getKeyframeImageQc(result.asset.id)?.status, "passed");
    assert.equal(manualKeyframeQcPending(f.current.id), false);
    assert.equal(selectedAssets(f.current.id, "image")?.id, f.base.id);
    assert.equal(getJob(result.asset.jobId)!.costMicros, 0);
  } finally { adapter.run = original; }
});

test("明确新场景、跨集、跨项目、失效计划及单图版式拒绝强贴", async () => {
  const f = fixture(), stale = firstFramePlan(f.current.id)!;
  setSceneRelation(f.current.id, "new-scene");
  assert.equal(firstFramePlan(f.current.id)?.action, "reference");
  const invalid = await api.request(`/shots/${f.current.id}/first-frame`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "copy-last" }) });
  assert.equal(invalid.status, 409);
  const old = await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: stale.signature });
  assert.equal(old.status, 409);
  setSceneRelation(f.current.id, "continuous"); setFirstFrameMode(f.current.id, "copy-last");
  const other = fixture();
  assert.equal((await post(`/shots/${f.current.id}/assets/${other.base.id}/copy-first-frame`, { expectedSignature: firstFramePlan(f.current.id)!.signature })).status, 409);
  const nextEpisode = createEpisode({ dramaId: f.drama.id, code: "E02", title: "下一集" });
  const first = createShot({ episodeId: nextEpisode.id, code: "SH001", title: "跨集", keyframePanels: f.current.keyframePanels, specJson: f.current.specJson });
  setSceneRelation(first.id, "continuous");
  assert.throws(() => setFirstFrameMode(first.id, "copy-last"), /跨集/);
});

test("失败/未就绪来源不采纳；有效人工复核可作为来源，撤销后禁止使用", () => {
  const f = fixture();
  recordQc(f.previous, f.source, "failed");
  assert.equal(firstFramePlan(f.current.id)?.action, "blocked");
  reviewKeyframeManually(f.previous.id, f.source.id, { decision: "approve", reason: "人工逐格检查合格", confirmed: true,
    expectedSignature: getKeyframeImageQc(f.source.id)!.reviewSignature });
  assert.equal(firstFramePlan(f.current.id)?.action, "copy");
  const snapshot = firstFrameSnapshot(f.current.id)!;
  reviewKeyframeManually(f.previous.id, f.source.id, { decision: "revoke", reason: "撤销人工检查", confirmed: true,
    expectedSignature: getKeyframeImageQc(f.source.id)!.reviewSignature });
  assert.ok(validateFirstFrameSnapshot(f.current.id, snapshot));
});

test("无 AI 质检的来源经人工确认后可真实免费贴图，接口与计划一致，不伪造优选/QC", async () => {
  const f = fixture();
  run("DELETE FROM keyframe_image_qc WHERE asset_id=?", f.source.id);
  assert.equal(firstFramePlan(f.current.id)?.action, "blocked");
  const relation = await api.request(`/shots/${f.current.id}/scene-continuity`, { method: "PATCH",
    headers: { "Content-Type": "application/json" }, body: '{"mode":"continuous"}' });
  assert.equal(relation.status, 200); assert.equal((await relation.json() as any).relation.ready, true);
  const confirm = await api.request(`/shots/${f.current.id}/first-frame`, { method: "PATCH",
    headers: { "Content-Type": "application/json" }, body: '{"mode":"copy-last"}' });
  assert.equal(confirm.status, 200);
  const preview = await (await api.request(`/shots/${f.current.id}/continuity`)).json() as any;
  assert.equal(preview.continuity.firstFrame.action, "copy");
  const repaired = await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`,
    { expectedSignature: preview.continuity.firstFrame.signature });
  assert.equal(repaired.status, 200, await repaired.clone().text());
  const saved = getAsset((await repaired.json() as any).asset.id)!;
  const pixel = python("from PIL import Image; import sys,json; a=Image.open(sys.argv[1]); b=Image.open(sys.argv[2]); print(json.dumps(a.getpixel((400,600))==b.getpixel((100,100))))", [f.source.path, saved.path]);
  assert.equal(pixel, true); assert.equal(saved.selected, false);
  assert.equal(selectedAssets(f.current.id, "image")?.id, f.base.id);
  assert.equal(getKeyframeImageQc(f.source.id), null); assert.equal(getKeyframeImageQc(saved.id), null);
  assert.equal(getJob(saved.jobId!)!.costMicros, 0);
});

test("人工复制优先于失败/过期质检；恢复自动后再检查质量，缺文件仍明确不可复制", () => {
  const f = fixture();
  for (const status of ["failed", "stale"]) {
    recordQc(f.previous, f.source, status);
    assert.equal(sceneRelation(f.current.id)?.ready, false);
    setFirstFrameMode(f.current.id, "copy-last");
    assert.equal(sceneRelation(f.current.id)?.ready, true);
    assert.equal(firstFramePlan(f.current.id)?.action, "copy");
    assert.equal(getKeyframeImageQc(f.source.id)?.status, status);
    setFirstFrameMode(f.current.id, "auto");
    assert.equal(firstFramePlan(f.current.id)?.action, "blocked");
  }
  setSceneRelation(f.current.id, "continuous");
  assert.equal(sceneRelation(f.current.id)?.ready, true);
  setFirstFrameMode(f.current.id, "copy-last");
  rmSync(f.source.path);
  assert.equal(firstFramePlan(f.current.id)?.action, "blocked");
  assert.match(sceneRelation(f.current.id)!.reason, /文件缺失/);
});

test("其他镜头的流水线在运行不阻拦本镜人工贴图；优选来源换镜后必须重新确认", async () => {
  const f = fixture();
  startEpisodePipeline(f.episode.id, { executionMode: "end-to-end", resplitPolicy: "continue" });
  try {
    setSceneRelation(f.current.id, "continuous");
    setFirstFrameMode(f.current.id, "copy-last");
    const response = await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`,
      { expectedSignature: firstFramePlan(f.current.id)!.signature });
    assert.equal(response.status, 200, await response.clone().text());
    const inserted = createShot({ episodeId: f.episode.id, code: "SH003", title: "新前镜", keyframePanels: f.previous.keyframePanels,
      specJson: f.previous.specJson });
    run("UPDATE shots SET ord=? WHERE id=?", getShot(f.current.id)!.ord, inserted.id);
    run("UPDATE shots SET ord=ord+1 WHERE id=?", f.current.id);
    assert.equal(firstFramePlan(f.current.id)?.action, "blocked");
    assert.match(firstFramePlan(f.current.id)!.reason, /顺序已变化/);
  } finally { pauseEpisodePipeline(f.episode.id); }
});

test("来源换版使合成候选QC过期；旧依赖不能继续生成；视频提示词等无关变动不破坏承接", async () => {
  const f = fixture(), snapshot = firstFrameSnapshot(f.current.id)!;
  updateShot(f.previous.id, { specJson: toJson({ ...JSON.parse(f.previous.specJson), videoPromptContract: { writtenAt: nowIso() } }) });
  assert.equal(validateFirstFrameSnapshot(f.current.id, snapshot), null);
  const saved = await (await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: snapshot.signature })).json() as any;
  recordQc(getShot(f.current.id)!, saved.asset);
  assert.equal(getKeyframeImageQc(saved.asset.id)?.status, "passed");
  const source2 = asset(f.drama.id, f.previous, ["black", "black", "black", "white"]);
  selectAsset(f.previous.id, source2.id); recordQc(getShot(f.previous.id)!, source2);
  assert.equal(getKeyframeImageQc(saved.asset.id)?.status, "stale");
  const recheck = await runKeyframeImageQc(f.current.id, saved.asset.id, { force: true });
  assert.equal(recheck.status, "error");
  assert.equal(recheck.error?.code, "KEYFRAME_FIRST_FRAME_STALE");
  assert.ok(validateFirstFrameSnapshot(f.current.id, snapshot));
  assert.equal((await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: snapshot.signature })).status, 409);
});

test("宽高不同可明确重采样，画幅不兼容拒绝拉伸；不得覆盖任何输入", async () => {
  const f = fixture();
  const small = asset(f.drama.id, f.current, undefined, 450, 600);
  const resized = await composeKeyframeHandoff(f.source.path, small.path, join(dir, newId("scaled") + ".png"));
  assert.equal(resized.ok, true);
  if (resized.ok) assert.equal(resized.handoff?.resampled, true);
  const wide = asset(f.drama.id, f.current, undefined, 800, 600);
  const wrong = await composeKeyframeHandoff(f.source.path, wide.path, join(dir, newId("bad") + ".png"));
  assert.equal(wrong.ok, false);
  const overwrite = await composeKeyframeHandoff(f.source.path, f.base.path, f.source.path);
  assert.equal(overwrite.ok, false);
});

test("自动生成统一落档前贴回首格；只调用一次生图，校验仍待正常QC", async () => {
  const f = fixture();
  upsertProfile({ id: "image-codex-local", label: "假Codex生图", capability: "image", adapter: "codex-image-agent", config: {},
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" }, features: { maxReferences: 5 } });
  const adapter = getAdapter("codex-image-agent")!;
  const original = adapter.run;
  let calls = 0;
  adapter.run = async () => { calls++; const result = asset(f.drama.id, f.current, ["purple", "cyan", "black", "orange"]);
    // Model fixture is a file, not an app candidate; remove fixture registration before returning it.
    run("DELETE FROM assets WHERE id=?", result.id);
    return { ok: true, output: { kind: "file", path: result.path, mime: "image/png", width: 600, height: 800 } }; };
  try {
    const created = createJob({ capability: "image", targetType: "shot", targetId: f.current.id, profileId: "image-codex-local",
      request: { prompt: f.current.keyframePrompt, options: { keyframeFirstFrameReuse: { sourcePath: "C:/unsafe.png" } } } });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const options = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", created.job.id)!.input_json).options;
    assert.equal(options.keyframeFirstFrameReuse.sourceAssetId, f.source.id);
    assert.equal(options.keyframeFirstFrameReuse.sourcePath, f.source.path);
    await tick(() => {}, "codex-keyframe-image");
    const done = getJob(created.job.id)!;
    assert.equal(done.status, "succeeded", JSON.stringify(done.error));
    const saved = getAsset((done.output as any).assetId)!;
    assert.equal(saved.selected, false); assert.equal(getKeyframeImageQc(saved.id), null);
    assert.equal((done.output?.raw as any).keyframeFirstFrameReuse.pixelsVerified, true);
    assert.equal(calls, 1);
    assert.equal(selectedAssets(f.current.id, "image")?.id, f.base.id);
  } finally { adapter.run = original; }
});

test("生成途中前镜优选改变：旧图留档可本地修复，不贴旧末格，不重新付费", async () => {
  const f = fixture();
  const adapter = getAdapter("codex-image-agent")!;
  const original = adapter.run;
  let calls = 0;
  adapter.run = async () => {
    calls++;
    const replacement = asset(f.drama.id, f.previous);
    selectAsset(f.previous.id, replacement.id); recordQc(f.previous, replacement);
    const result = asset(f.drama.id, f.current); run("DELETE FROM assets WHERE id=?", result.id);
    return { ok: true, output: { kind: "file", path: result.path, mime: "image/png", width: 600, height: 800 } };
  };
  try {
    const created = createJob({ capability: "image", targetType: "shot", targetId: f.current.id, profileId: "image-codex-local", request: { prompt: "四格" } });
    assert.equal(created.ok, true); if (!created.ok) return;
    await tick(() => {}, "codex-keyframe-image");
    const done = getJob(created.job.id)!;
    assert.equal(done.status, "failed"); assert.equal(done.error?.code, "KEYFRAME_FIRST_FRAME_COMPOSE_FAILED");
    assert.ok(getAsset((done.output as any).assetId));
    assert.equal(calls, 1);
    const repaired = await post(`/shots/${f.current.id}/assets/${(done.output as any).assetId}/copy-first-frame`, { expectedSignature: firstFramePlan(f.current.id)!.signature });
    assert.equal(repaired.status, 200, await repaired.clone().text());
    assert.equal(calls, 1, "失败后本地修复不得再次调用生图");
  } finally { adapter.run = original; }
});

test("单格精修仍输出单格，回贴后再次锁定首格；锁定首格禁止付费重画", async () => {
  const f = fixture(), adapter = getAdapter("codex-image-agent")!;
  const prepared = prepareFirstFrameRequest(f.current.id, { prompt: "图1是本格底图", options: { panelRefine: { panel: "top-right" } },
    referenceImages: [{ role: "keyframe-panel-base", path: f.base.path }] });
  assert.equal(prepared.referenceImages?.[0].role, "keyframe-panel-base", "追加承接图不能错置原单格底图编号");
  assert.equal(prepared.referenceImages?.[1].role, "scene-handoff");
  const original = adapter.run;
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    assert.match(request.prompt, /仍只输出.*单格精修/);
    const path = join(dir, `${newId("single-panel")}.png`);
    python("from PIL import Image; import sys; Image.new('RGB',(600,800),'cyan').save(sys.argv[1])", [path]);
    return { ok: true, output: { kind: "file", path, mime: "image/png" } };
  };
  try {
    const options = { panelRefine: { panel: "top-right", basePath: f.base.path,
      rect: { left: 304, top: 4, width: 292, height: 392 }, outputWidth: 600, outputHeight: 800 } };
    const locked = createJob({ capability: "image", targetType: "shot", targetId: f.current.id, profileId: "image-codex-local",
      request: { prompt: "只修左上", options: { panelRefine: { ...options.panelRefine, panel: "top-left" } } } });
    assert.equal(locked.ok, false);
    if (!locked.ok) assert.match(locked.error.message, /免费替换首格/);
    const created = createJob({ capability: "image", targetType: "shot", targetId: f.current.id, profileId: "image-codex-local",
      request: { prompt: "只修右上", options } });
    assert.equal(created.ok, true); if (!created.ok) return;
    await tick(() => {}, "codex-keyframe-image");
    const done = getJob(created.job.id)!;
    assert.equal(done.status, "succeeded", JSON.stringify(done.error));
    const saved = getAsset((done.output as any).assetId)!;
    const pixels = python("from PIL import Image; import json,sys; i=Image.open(sys.argv[1]); print(json.dumps([list(i.getpixel(p)) for p in [(100,100),(450,100),(100,600),(450,600)]]))", [saved.path]);
    assert.deepEqual(pixels, [[255,255,0],[0,255,255],[0,0,0],[255,165,0]]);
    assert.equal(calls, 1);
    assert.equal(getKeyframeImageQc(saved.id), null);
  } finally { adapter.run = original; }
});

test("人工仅参考开关生效；在途任务不允许改承接设置或合成本地候选", async () => {
  const f = fixture();
  setFirstFrameMode(f.current.id, "reference-only");
  const created = createJob({ capability: "image", targetType: "shot", targetId: f.current.id, profileId: "image-codex-local",
    request: { prompt: "正常总图", options: { keyframeFirstFrameReuse: { sourcePath: "C:/unsafe.png" } } } });
  assert.equal(created.ok, true); if (!created.ok) return;
  const request = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", created.job.id)!.input_json);
  assert.equal(request.options.keyframeFirstFrameReuse, undefined);
  assert.throws(() => setFirstFrameMode(f.current.id, "auto"), /正在执行/);
  assert.equal((await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: firstFramePlan(f.current.id)!.signature })).status, 409);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", created.job.id);
});

test("上一镜承接来源质检失效或画面规划变化，已合成候选不得沿用旧QC", async () => {
  const f = fixture();
  const saved = await (await post(`/shots/${f.current.id}/assets/${f.base.id}/copy-first-frame`, { expectedSignature: firstFramePlan(f.current.id)!.signature })).json() as any;
  recordQc(f.current, saved.asset);
  recordQc(f.previous, f.source, "failed");
  assert.equal(getKeyframeImageQc(saved.asset.id)?.status, "stale");
  assert.equal((await runKeyframeImageQc(f.current.id, saved.asset.id)).error?.code, "KEYFRAME_FIRST_FRAME_STALE");
  recordQc(f.previous, f.source);
  updateShot(f.previous.id, { keyframePrompt: "修改过的上一镜构图" });
  assert.equal(firstFramePlan(f.current.id)?.action, "blocked");
});

test("流水线遇到本地承接失败不会重新付费生图、重写或跳过", async () => {
  const f = fixture();
  run("UPDATE assets SET selected=0 WHERE shot_id=?", f.current.id);
  upsertProfile({ id: "text-codex-local", label: "测试文本", capability: "text", adapter: "codex-agent", config: {} });
  const created = createJob({ capability: "image", targetType: "shot", targetId: f.current.id, profileId: "image-codex-local", request: { prompt: "四格" } });
  assert.equal(created.ok, true); if (!created.ok) return;
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "KEYFRAME_FIRST_FRAME_COMPOSE_FAILED", message: "原图已保存，请免费修复" }), created.job.id);
  startEpisodePipeline(f.episode.id, { executionMode: "end-to-end", resplitPolicy: "continue" });
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?",
    created.job.id, toJson({ activeAction: "keyframe-image", activeTargetId: f.current.id }), f.episode.id);
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if ((init?.method ?? "GET") !== "GET") {
      assert.equal(path.includes(f.current.id), false, "本地失败镜头不得重投生成/文字任务");
      // The independent predecessor may continue its own video prompt. This test
      // never invokes an actual model, and only the failed local candidate is blocked.
      return new Response('{"ok":true,"job":{"id":"job_independent_stub"}}', { headers: { "content-type": "application/json" } });
    }
    return api.request(path.replace(/^\/api/, ""), init);
  };
  try {
    await tickEpisodePipelines("http://127.0.0.1:1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const pipeline = getEpisodePipeline(f.episode.id)!;
    const stopped = pipeline.shotCheckpoints.find((node) => node.shotId === f.current.id)!;
    assert.equal(stopped.status, "attention");
    assert.equal(stopped.error?.code, "KEYFRAME_FIRST_FRAME_COMPOSE_FAILED");
    assert.equal(stopped.activeJobId, created.job.id, "keep the original image job for free local repair");
    assert.equal(pipeline.status, "running", "unrelated predecessor work is not stopped by this local compose failure");
    assert.deepEqual(JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", f.episode.id)!.state_json).skippedTasks ?? {}, {});
    assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE target_id=?", f.current.id)?.n, 1);
  } finally { globalThis.fetch = original; pauseEpisodePipeline(f.episode.id); }
});

test("长承接链的QC读取线性回溯，不对前镜重复递归而拖慢页面", () => {
  const f = fixture();
  // Isolated metadata fixtures only: no model calls, no media redraws.
  run("UPDATE assets SET selected=0 WHERE shot_id=?", f.current.id);
  let last: Asset = f.source;
  for (let index = 2; index <= 14; index++) {
    const current = index === 2 ? f.current : createShot({ episodeId: f.episode.id,
      code: `SH${String(index).padStart(3, "0")}`, title: "共享帧链", keyframePrompt: f.current.keyframePrompt,
      keyframePanels: f.current.keyframePanels, specJson: f.current.specJson });
    updateShot(current.id, { specJson: toJson({ firstFrame: "会议室内，人物仍保持原机位中景与位置。",
      lastFrame: "会议室内，人物仍保持原机位中景与位置。", camera: "原机位中景起幅" }) });
    const created = createJob({ capability: "image", targetType: "shot", targetId: current.id, profileId: "image-codex-local",
      request: { prompt: "测试元数据" } });
    assert.equal(created.ok, true); if (!created.ok) return;
    run("UPDATE jobs SET status='succeeded' WHERE id=?", created.job.id);
    last = createShotAsset({ dramaId: f.drama.id, shotId: current.id, kind: "image", mime: "image/png",
      path: f.source.path, bytes: f.source.bytes, sha256: f.source.sha256, width: 600, height: 800 });
    run("UPDATE assets SET job_id=? WHERE id=?", created.job.id, last.id);
    selectAsset(current.id, last.id); recordQc(getShot(current.id)!, getAsset(last.id)!);
  }
  const started = performance.now();
  assert.equal(getKeyframeImageQc(last.id)?.status, "passed");
  assert.ok(performance.now() - started < 2000, "14镜承接读取不应指数级展开");
});

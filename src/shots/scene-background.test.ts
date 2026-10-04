import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-background-contract-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, nowIso, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, updateShot, getShot } = await import("../domain.ts");
const { api } = await import("../api.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { prepareShotPromptRequest, parseShotPromptOutput, buildCompositeKeyframePrompt, stripManagedVideoPrompt } = await import("./prompt-writer.ts");
const { videoSourceSignature } = await import("./video-prompt-contract.ts");
const { sceneBackgroundPrompt, stripSceneBackgroundPrompt, withSceneBackgroundPrompt, SCENE_BACKGROUND_REVIEW } = await import("./scene-background.ts");
const { buildKeyframeRefinePrompt, buildPanelRefinePrompt, detectPanelFromReasons } = await import("./keyframe-refine.ts");
const { runKeyframeImageQc, keyframeQcAccepted, getKeyframeImageQc, keyframeContinuitySignature, reviewKeyframeManually } = await import("./keyframe-image-qc.ts");
const adapter = getAdapter("codex-agent")!;
const originalRun = adapter.run;
after(() => { adapter.run = originalRun; db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "背景约定测试", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, title: "E01" });
  const panels = ["殿内握手", "殿内松手", "重生后的闺房", "闺房起身"].map((description, i) => ({
    position: ["左上", "右上", "左下", "右下"][i]!, role: ["First", "过渡1", "过渡2", "Last"][i]!, description,
  }));
  const shot = createShot({ episodeId: episode.id, title: "重生", durationMs: 10_000,
    prompt: "殿内握手后松开，时空切换至重生后的闺房，起身。", keyframePanels: panels,
    keyframePrompt: buildCompositeKeyframePrompt("3:4", panels), videoPrompt: "0-4秒握手后松开。4-10秒时空切换至闺房，起身。",
    specJson: toJson({ camera: "殿内固定机位，切场后推近", firstFrame: "殿内握手", lastFrame: "重生后闺房起身" }) });
  const path = join(directory, `${shot.id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    bytes: 1, sha256: shot.id, width: 1086, height: 1448 });
  selectAsset(shot.id, image.id);
  return { drama, episode, shot, image, panels };
}
upsertProfile({ id: "image-codex-local", label: "无付费测试图", capability: "image", adapter: "codex-image-agent",
  transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
  features: { supportsMultiReference: true, maxReferences: 5, aspectRatios: ["3:4"] } });
upsertProfile({ id: "video-fixture", label: "无付费测试视频", capability: "video", adapter: "local-video",
  transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
  features: { supportsMultiReference: true, maxReferences: 10, aspectRatios: ["3:4"] } });
upsertProfile({ id: "text-codex-local", label: "无网络审核", capability: "text", adapter: "codex-agent", config: {} });

test("短公共约束锁空间而非像素；保留运镜、环境运动和确认切场", () => {
  const prompt = sceneBackgroundPrompt("video");
  assert.ok(prompt.length < 420, `${prompt.length} characters`);
  assert.match(prompt, /建筑、门窗、家具/);
  assert.match(prompt, /确认固定机位/);
  assert.match(prompt, /透视、视差、遮挡/);
  assert.match(prompt, /风、烟、火、光影/);
  assert.match(prompt, /不冻结画面/);
  assert.match(prompt, /不跨新时空复制背景/);
  assert.match(prompt, /非剧情性背景差异不演成环境变化/);
});

test("反复提交仅一个公共区块，不复制剧情台词，不吞人工正文或不完整文本", () => {
  const body = "【0-10秒｜动作】画面切到闺房，说「爹。」（不出字幕）。";
  const first = withSceneBackgroundPrompt(body, "video");
  const second = withSceneBackgroundPrompt(first, "video");
  assert.equal(second, first);
  assert.equal(second.match(/场景连续性约定·开始/g)?.length, 1);
  assert.equal(second.match(/爹。/g)?.length, 1);
  assert.equal(stripSceneBackgroundPrompt(second), body);
  assert.equal(stripManagedVideoPrompt(second), body);
  assert.equal(stripSceneBackgroundPrompt("【场景连续性约定·开始】人工未完成的文字"), "【场景连续性约定·开始】人工未完成的文字");
});

test("写作输入共用约定，视频不吸收图修正，旧图改稿不触发视频重写", () => {
  const f = fixture();
  updateShot(f.shot.id, { keyframePrompt: "旧图修正：窗帘换红色" });
  const signature = videoSourceSignature(getShot(f.shot.id)!);
  const before = get<{ n: number }>("SELECT total_changes() n")!.n;
  for (const target of ["video", "keyframe"] as const) {
    const prepared = prepareShotPromptRequest(f.shot.id, target);
    assert.ok(prepared.ok); if (!prepared.ok) continue;
    assert.match(prepared.request.prompt, /场景连续性约定·开始/);
    assert.match(prepared.request.prompt, /时空切换至重生后的闺房/);
    if (target === "video") assert.doesNotMatch(prepared.request.prompt, /窗帘换红色/);
  }
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, before);
  updateShot(f.shot.id, { keyframePrompt: "又一次图修正：门改蓝色" });
  assert.equal(videoSourceSignature(getShot(f.shot.id)!), signature);
  const body = "【0-4秒｜松手】殿内握手后松开。【4-10秒｜重生】时空切换至重生后的闺房，起身。";
  const parsed = parseShotPromptOutput(f.shot.id, "video", toJson({ prompt: withSceneBackgroundPrompt(body, "video") }));
  assert.ok(parsed.ok, JSON.stringify(parsed));
  if (parsed.ok) assert.equal(parsed.result.prompt, body);
  const composite = buildCompositeKeyframePrompt("3:4", f.panels);
  assert.match(composite, /共用背景设计/);
  assert.match(composite, /不强求四格同一场景/);
  assert.match(composite, /左下.*重生后的闺房/);
});

test("公共生成API覆盖图和视频，新请求前置一次约定、不修改已有任务快照", async () => {
  const f = fixture();
  const snapshots: { id: string; input: string }[] = [];
  for (const capability of ["image", "video"] as const) {
    const response = await api.request(`/shots/${f.shot.id}/generate`, { method: "POST",
      headers: { "content-type": "application/json" }, body: toJson({ capability,
        profileId: capability === "image" ? "image-codex-local" : "video-fixture" }) });
    const body = await response.json() as any;
    assert.equal(response.status, 202, JSON.stringify(body));
    const input = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", body.job.id)!.input_json;
    const prompt = JSON.parse(input).prompt;
    assert.ok(prompt.startsWith("【场景连续性约定·开始】"));
    assert.equal(prompt.match(/场景连续性约定·开始/g)?.length, 1);
    assert.match(prompt, /闺房/);
    snapshots.push({ id: body.job.id, input });
  }
  updateShot(f.shot.id, { prompt: "当前人工改稿：保持殿内，不再重生。" });
  for (const snapshot of snapshots) assert.equal(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", snapshot.id)!.input_json, snapshot.input);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});

test("精修只改被点名格子，不硬贴不同机位背景，旧公共块不重复", () => {
  const f = fixture();
  const reason = "右上窗户位置无依据变化，参照左上同场景背景，仅修正窗户，人物不动";
  const plan = { baseAssetId: f.image.id, history: [{ assetId: f.image.id, version: 1, referenceIndex: 1,
    label: "原图", createdAt: "2026-10-04", rejected: true, reasons: [reason], isBase: true }], archivedWithoutImage: [], extraReasons: [] };
  assert.equal(detectPanelFromReasons(["右上窗户位置错误"]), "top-right");
  const whole = buildKeyframeRefinePrompt({ shot: f.shot, plan, aspectRatio: "3:4", referenceCount: 1 });
  const panel = buildPanelRefinePrompt({ shot: f.shot, plan, panel: "top-right", referenceCount: 2 });
  for (const prompt of [whole, panel]) assert.equal(prompt.match(/场景连续性约定·开始/g)?.length, 1);
  assert.match(whole, /背景结构错误允许局部纠正，不连带重画人物/);
  assert.match(panel, /不同机位不能直接硬贴背景/);
  assert.match(panel, /其余三格不会被重画/);
  assert.match(panel, /不要输出四宫格/);
});

test("背景并入一次现有自检，实际证据优先，轻微差异只提醒、无额外任务", async () => {
  const f = fixture(); let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    assert.match(request.prompt, /背景核对并入本次自检，不新增审核任务/);
    assert.match(request.prompt, /证据不足只提醒/);
    assert.match(request.prompt, /时空切换至重生后的闺房/);
    assert.match(request.prompt, /主要建筑、门窗或固定家具空间关系无依据突变/);
    assert.match(request.prompt, /人工确认权限保持不变/);
    return { ok: true, output: { kind: "text", text: toJson({ overall: "warning", score: 97,
      summary: "正确切场，闺房装饰略有差异", hardIssues: [], warnings: ["闺房装饰略有差异"], feedback: "", propStates: [],
      findings: [{ ruleId: "PRESENTATION", applicability: "applicable", condition: "细小装饰差异不改变空间",
        severity: "warning", message: "闺房装饰略有差异", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "帘子纹理有差异，门窗家具未变" }],
        expected: "装饰统一", repair: { action: "replan-shot", instruction: "" } }] }) } };
  };
  const before = get<{ n: number }>("SELECT count(*) n FROM jobs")!.n;
  const qc = await runKeyframeImageQc(f.shot.id, f.image.id);
  assert.equal(qc.status, "warning", JSON.stringify(qc));
  assert.ok(keyframeQcAccepted(qc));
  assert.equal(calls, 1);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs")!.n, before);
  assert.match(SCENE_BACKGROUND_REVIEW, /优先单格\/局部修正/);
  updateShot(f.shot.id, { specJson: toJson({ camera: "全程殿内固定机位", firstFrame: "殿内站立", lastFrame: "殿内转身" }) });
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "stale", "新审核必须绑定它读取的结构化分镜，不复用已改变场景方案的报告");
});

test("有实际格位证据的背景硬问题沿用CONTINUITY；人工复核仍可采纳", async () => {
  const f = fixture();
  const issue = "殿内右上窗户与左上相对桌案的位置无依据反转";
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 70,
    summary: issue, hardIssues: [issue], warnings: [], feedback: "只修右上窗户位置，保留人物和其他格", propStates: [],
    findings: [{ ruleId: "CONTINUITY", applicability: "applicable", condition: "左上和右上是同场景固定机位的连续动作",
      severity: "error", message: issue, evidence: [{ sourceId: "image:1", location: "右上与左上", observation: "同一固定机位下，右上窗户从桌案左侧变为右侧" }],
      expected: "殿内空间布局不变", repair: { action: "rewrite-prompt", instruction: "只修右上窗户位置，保留人物和其他格" } }] }) } });
  const qc = await runKeyframeImageQc(f.shot.id, f.image.id);
  assert.equal(qc.status, "failed", JSON.stringify(qc));
  assert.equal(keyframeQcAccepted(qc), false);
  const approved = reviewKeyframeManually(f.shot.id, f.image.id, { decision: "approve", confirmed: true,
    reason: "人工核对确认可用", expectedSignature: qc.reviewSignature });
  assert.ok(approved.qc.manualReview?.valid);
  assert.ok(keyframeQcAccepted(approved.qc));
});

test("不因升级批量作废历史通过报告；只有主动新审才升级场景输入绑定", async () => {
  const f = fixture();
  const signature = keyframeContinuitySignature(f.shot.id, f.image.id);
  const at = nowIso();
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES(?,?,'passed',?,'[]','text-codex-local',?,?,?)`, f.image.id, f.shot.id,
    toJson({ version: "keyframe-image-qc-v3", overall: "pass", hardIssues: [], warnings: [], findings: [], continuitySignature: signature }), at, at, at);
  adapter.run = async () => { throw new Error("历史通过报告不得被升级自动重审"); };
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal((await runKeyframeImageQc(f.shot.id, f.image.id)).status, "passed");
  assert.equal(keyframeContinuitySignature(f.shot.id, f.image.id), signature);
});

test("新审核技术异常后人工采纳，再次自检保留决定和新版输入绑定", async () => {
  const f = fixture();
  adapter.run = async () => ({ ok: false, error: { code: "CODEX_TIMEOUT", message: "模拟技术超时", retryable: true } });
  const errored = await runKeyframeImageQc(f.shot.id, f.image.id);
  assert.equal(errored.status, "error");
  assert.equal(errored.report, null);
  const approved = reviewKeyframeManually(f.shot.id, f.image.id, { decision: "approve", confirmed: true,
    reason: "人工核验图片可用", expectedSignature: errored.reviewSignature });
  const reviewed = await runKeyframeImageQc(f.shot.id, f.image.id, { force: true });
  assert.equal(reviewed.status, "error");
  assert.equal(reviewed.reviewSignature, approved.qc.reviewSignature);
  assert.ok(reviewed.manualReview?.valid);
  assert.ok(keyframeQcAccepted(reviewed));
  updateShot(f.shot.id, { specJson: toJson({ camera: "新的机位和场景" }) });
  assert.equal(getKeyframeImageQc(f.image.id)?.manualReview?.valid, false);
});

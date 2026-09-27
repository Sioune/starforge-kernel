import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-scene-continuity-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { db, get, run, toJson } = await import("../db.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { carriesAdjacentState, classifySceneRelation, episodeSceneContinuityPlan, sceneRelation, setSceneRelation } = await import("./scene-continuity.ts");
const { keyframeContinuitySignature } = await import("./keyframe-image-qc.ts");
const { api } = await import("../api.ts");

after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("E53 型同场景状态承接被判为无缝，缺上一镜优选图时阻止生图", async () => {
  const drama = createDrama({ title: "场景链测试" });
  const episode = createEpisode({ dramaId: drama.id, code: "E53", title: "测试" });
  const previous = createShot({ episodeId: episode.id, code: "SH001", title: "三比三", specJson: JSON.stringify({
    firstFrame: "会议室内，六名密钥持有人分坐长桌两侧。",
    lastFrame: "林见星仍坐在长桌尽头，面对密钥；六名密钥持有人看着她，表决状态保持三比三。",
  }) });
  const current = createShot({ episodeId: episode.id, code: "SH002", title: "拒绝代决", keyframePrompt: "会议室内六名持有人和林见星，四格呈现三比三表决至公投开放。", specJson: JSON.stringify({
    firstFrame: "会议室的三比三表决状态仍在显示，林见星面对密钥，六名密钥持有人维持注视。",
    lastFrame: "林见星站在会议室控制台前，居民公投已开放。",
  }) });
  assert.equal(classifySceneRelation(previous, current).mode, "continuous");
  assert.equal(sceneRelation(current.id)?.ready, false);
  const response = await api.request(new Request(`http://localhost/shots/${current.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image" }),
  }));
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "KEYFRAME_CONTINUITY_WAITING");

  const source = join(testDataDir, "prior.png");
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), source);
  const asset = createShotAsset({ dramaId: drama.id, shotId: previous.id, kind: "image", mime: "image/png", path: source, bytes: 1, sha256: "scene-handoff-test" });
  selectAsset(previous.id, asset.id);
  upsertProfile({ id: "image-codex-local", label: "测试生图", capability: "image", adapter: "codex-image-agent",
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
    features: { supportsMultiReference: true, maxReferences: 5, aspectRatios: ["3:4"] } });
  const now = new Date().toISOString();
  run(`INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`, asset.id, previous.id, "passed", toJson({ version: "keyframe-image-qc-v3",
      continuitySignature: keyframeContinuitySignature(previous.id, asset.id) }), "[]", "text-codex-local", now, now);
  const queued = await api.request(new Request(`http://localhost/shots/${current.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image", profileId: "image-codex-local" }),
  }));
  assert.equal(queued.status, 202, await queued.clone().text());
  const body = await queued.json() as { job: { id: string } };
  const job = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", body.job.id);
  const input = JSON.parse(job!.input_json) as { referenceImages: { role: string; path: string }[]; prompt: string };
  assert.equal(input.referenceImages[0].role, "scene-handoff");
  assert.equal(existsSync(input.referenceImages[0].path), true);
  assert.match(input.prompt, /无缝承接硬约束/);

  const extra = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "居民", entityCode: "RES", itemType: "identity-face", title: "居民面部" });
  const extraAssetId = "ast_scene_extra";
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, extraAssetId, drama.id, extra.id, "image", "image/png", source, 1, "extra", 1, now);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", extraAssetId, extra.id);
  const outfit = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "居民", entityCode: "RES", itemType: "stage-outfit", title: "居民全身" });
  const outfitAssetId = "ast_scene_extra_outfit";
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, outfitAssetId, drama.id, outfit.id, "image", "image/png", source, 1, "extra-outfit", 1, now);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", outfitAssetId, outfit.id);
  assert.equal(addShotAssetRef({ shotId: current.id, itemId: extra.id }).ok, true);
  assert.equal(addShotAssetRef({ shotId: current.id, itemId: outfit.id }).ok, true);
  const extraResponse = await api.request(new Request(`http://localhost/shots/${current.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image", profileId: "image-codex-local" }),
  }));
  assert.equal(extraResponse.status, 409, await extraResponse.clone().text());
  assert.equal((await extraResponse.json() as { error: { code: string } }).error.code, "KEYFRAME_UNDECLARED_NEW_CAST");
});

test("明确转场优先于共同人物；同地点缺状态承接只算同场景", () => {
  const drama = createDrama({ title: "非无缝判定测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "测试" });
  const previous = createShot({ episodeId: episode.id, code: "SH001", title: "会议结束", specJson: JSON.stringify({
    firstFrame: "会议室内，众人入座。", lastFrame: "会议室内，林见星放下密钥。",
  }) });
  const sameLocation = createShot({ episodeId: episode.id, code: "SH002", title: "再次开会", specJson: JSON.stringify({
    firstFrame: "会议室内，林见星和新来的人讨论计划。", lastFrame: "会议室内，众人离开。",
  }) });
  const timeJump = createShot({ episodeId: episode.id, code: "SH003", title: "次日", specJson: JSON.stringify({
    firstFrame: "次日，会议室内，林见星再次出现。", lastFrame: "会议室内，林见星离开。",
  }) });
  assert.equal(classifySceneRelation(previous, sameLocation).mode, "same-location");
  assert.equal(classifySceneRelation(sameLocation, timeJump).mode, "same-location");
  assert.equal(carriesAdjacentState(sameLocation, timeJump), false);
  const relocated = createShot({ episodeId: episode.id, code: "SH004", title: "离开会议室", specJson: JSON.stringify({
    firstFrame: "走廊内，林见星继续前行。", lastFrame: "走廊内，林见星停下。",
  }) });
  assert.equal(classifySceneRelation(timeJump, relocated).mode, "new-scene");
});

test("E01 泼酒后闭眼到夺剑前睁眼属于同场景隔数拍，不能强制复刻上一镜 Last", () => {
  const drama = createDrama({ title: "E01 动作时间差判定" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试" });
  const previous = createShot({ episodeId: episode.id, code: "SH004", title: "泼酒", specJson: JSON.stringify({
    firstFrame: "东宫婚房中苏昭宁坐在桌旁。",
    lastFrame: "苏昭宁在桌子左侧半站起，右臂向前伸直握着空杯；萧承煜坐在右侧，酒刚落到脸上，双眼本能闭合，边缘侍卫摸向佩剑。",
  }) });
  const current = createShot({ episodeId: episode.id, code: "SH005", title: "夺剑", specJson: JSON.stringify({
    firstFrame: "苏昭宁在桌子左侧半站起，右臂仍向前伸直握空杯；萧承煜坐在右侧，脸上残留酒液并刚睁开眼，边缘侍卫拔剑。",
    lastFrame: "萧承煜遇刺后抬眼看向苏昭宁。",
  }) });
  assert.equal(classifySceneRelation(previous, current).mode, "same-location");
  assert.equal(sceneRelation(current.id)?.previousAssetId, null);
});

test("人工覆核可覆盖自动判断，恢复自动后保留原镜头内容", async () => {
  const drama = createDrama({ title: "人工覆核测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "测试" });
  createShot({ episodeId: episode.id, code: "SH001", title: "上一镜", specJson: '{"firstFrame":"会议室内","lastFrame":"会议室内"}' });
  const current = createShot({ episodeId: episode.id, code: "SH002", title: "本镜", specJson: '{"firstFrame":"会议室内","lastFrame":"会议室内","custom":"preserve"}' });
  assert.equal(sceneRelation(current.id)?.mode, "same-location");
  const response = await api.request(new Request(`http://localhost/shots/${current.id}/scene-continuity`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "continuous", note: "导演确认无缝" }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { relation: { source: string } }).relation.source, "manual");
  assert.equal(sceneRelation(current.id)?.mode, "continuous");
  assert.equal(setSceneRelation(current.id, "auto")?.source, "inferred");
});

test("跨集相邻镜头也沿用稳定镜头 ID 判定承接", () => {
  const drama = createDrama({ title: "跨集承接测试" });
  const firstEpisode = createEpisode({ dramaId: drama.id, code: "E01", title: "上集" });
  const nextEpisode = createEpisode({ dramaId: drama.id, code: "E02", title: "下集" });
  const previous = createShot({ episodeId: firstEpisode.id, code: "SH009", title: "上集末镜", specJson: JSON.stringify({
    firstFrame: "会议室内，苏昭宁持剑。", lastFrame: "会议室内，苏昭宁仍持剑。",
  }) });
  const current = createShot({ episodeId: nextEpisode.id, code: "SH001", title: "下集首镜", specJson: JSON.stringify({
    firstFrame: "会议室内，苏昭宁仍持剑。", lastFrame: "会议室内，苏昭宁继续前行。",
  }) });
  assert.equal(sceneRelation(current.id)?.previousShotId, previous.id);
  assert.equal(sceneRelation(current.id)?.mode, "continuous");
});

test("E32 型跨集转场自动判新场景；证据不足不逐镜卡住，人工明确待复核仍阻断", async () => {
  const drama = createDrama({ title: "E32 自动承接预检" });
  const e31 = createEpisode({ dramaId: drama.id, code: "E31", title: "迟到七分钟的警报" });
  const e32 = createEpisode({ dramaId: drama.id, code: "E32", title: "他为什么要飞进风暴" });
  const tower = createShot({ episodeId: e31.id, code: "SH006", title: "塔吊顶端", specJson: JSON.stringify({
    firstFrame: "远景中塔吊顶端矗立在画面右上方，祁野站在废飞船旁。",
    lastFrame: "废飞船启动面板指示灯全部亮起，祁野站在飞船旁；林见星和石砾站在塔吊下方空地。",
  }) });
  const cockpit = createShot({ episodeId: e32.id, code: "SH001", title: "冲向黑墙", specJson: JSON.stringify({
    firstFrame: "祁野坐在废船驾驶位上，双手压在操纵杆上，机头正对远处的酸尘黑墙。",
    lastFrame: "废船机头对准酸尘黑墙，祁野保持推杆姿势。",
  }) });
  const operator = createShot({ episodeId: e32.id, code: "SH002", title: "航线异样", specJson: JSON.stringify({
    firstFrame: "林见星站在操作台前，双手撑在台面边缘，视线落在屏幕上的航线轨迹。",
    lastFrame: "林见星直立在操作台前，手按在屏幕上，祁野的废船标记已逼近转运艇。",
  }) });
  const operatorContinuation = createShot({ episodeId: e32.id, code: "SH003", title: "导航被关", specJson: JSON.stringify({
    firstFrame: "林见星的手指停在屏幕上一行红色告警上，告警指向转运艇的自动导航状态。",
    lastFrame: "林见星双手悬在公共电源网接入界面上方，屏幕告警仍亮着。",
  }) });
  const uncertain = createShot({ episodeId: e32.id, code: "SH004", title: "零能见度贴近", keyframePrompt: "祁野驾驶废船逼近风暴中的转运艇，画面按四格推进。", specJson: JSON.stringify({
    firstFrame: "祁野的废船驾驶舱内，舷窗外只剩翻滚的酸尘，祁野双手紧握操纵杆。",
    lastFrame: "废船机翼托在转运艇船腹下方，两船并排穿过酸尘。",
  }) });
  createShot({ episodeId: e32.id, code: "SH005", title: "脉冲导航", specJson: JSON.stringify({
    firstFrame: "林见星站在操作台前，公共电源网接入界面已经打开，屏幕上两艘船的标记并排。",
    lastFrame: "林见星手停在发送键上，屏幕上两船标记已经对齐窄门入口。",
  }) });
  createShot({ episodeId: e32.id, code: "SH006", title: "穿越窄门", specJson: JSON.stringify({
    firstFrame: "避难城窄门在酸尘中露出轮廓，两船并排朝门内推进；林见星站在操作台前，屏幕上的两船标记正对门线。",
    lastFrame: "转运艇已进门内，祁野的废船半边露在门外，祁野在驾驶舱内转头看向门缝。",
  }) });
  createShot({ episodeId: e32.id, code: "SH007", title: "撕掉半边", specJson: JSON.stringify({
    firstFrame: "窄门门框已经收拢到只剩一道缝；林见星站在操作台前，手按在通讯键上。",
    lastFrame: "窄门几乎闭合，废船残存的半边卡在门缝内。",
  }) });
  assert.equal(classifySceneRelation(tower, cockpit).mode, "new-scene");
  assert.equal(classifySceneRelation(cockpit, operator).mode, "new-scene");
  assert.equal(classifySceneRelation(operator, operatorContinuation).mode, "same-location");
  assert.equal(carriesAdjacentState(operator, operatorContinuation), true);
  assert.equal(sceneRelation(uncertain.id)?.mode, "review");
  assert.equal(sceneRelation(uncertain.id)?.source, "inferred");
  const plan = episodeSceneContinuityPlan(e32.id);
  assert.equal(plan.total, 7);
  assert.equal(plan.newScene, 4);
  assert.equal(plan.sameLocation, 2);
  assert.equal(plan.autoReview, 1);
  assert.equal(plan.manualReview, 0);
  assert.equal(plan.continuous, 0);
  upsertProfile({ id: "image-codex-local", label: "测试生图", capability: "image", adapter: "codex-image-agent",
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
    features: { supportsMultiReference: true, maxReferences: 5, aspectRatios: ["3:4"] } });
  const request = () => api.request(new Request(`http://localhost/shots/${uncertain.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ capability: "image", profileId: "image-codex-local" }),
  }));
  const queued = await request();
  assert.equal(queued.status, 202, await queued.clone().text());
  const jobId = (await queued.json() as { job: { id: string } }).job.id;
  const job = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", jobId);
  const input = JSON.parse(job!.input_json) as { referenceImages: { role: string }[]; prompt: string };
  assert.equal(input.referenceImages.some((ref) => ref.role === "scene-handoff"), false);
  assert.match(input.prompt, /场景承接未证实/);
  setSceneRelation(uncertain.id, "review");
  assert.equal(episodeSceneContinuityPlan(e32.id).manualReview, 1);
  const blocked = await request();
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as { error: { code: string } }).error.code, "SCENE_RELATION_REVIEW_REQUIRED");
});

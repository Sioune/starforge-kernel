import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-prop-continuity-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot, selectAsset, selectedAssets } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef, listShotAssetRefs } = await import("../assets/shot-refs.ts");
const { inspectPropContinuity, planPropRemoval, applyPropRemoval, propAssetPreparationIssue, propContinuityLedger,
  recordPreferredPropState, propContinuityApproval } = await import("./prop-continuity.ts");
const { schedulingRead } = await import("../pipeline/scheduling-reads.ts");
const { keyframeInputSignature } = await import("../pipeline/episode-pipeline.ts");
const { api } = await import("../api.ts");

after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("页面打开后新增挂载：生成409携带人工处理目标，特批后不伪造资产就绪", async () => {
  const d = createDrama({ title: "迟到挂载页面闭环" });
  const e = createEpisode({ dramaId: d.id, code: "E01", title: "开匣" });
  const s = createShot({ episodeId: e.id, code: "SH007", title: "开匣", prompt: "苏昭宁拿出钥匙。" });
  const item = createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "KEY", entityName: "木匣钥匙", itemType: "prop-master", title: "木匣钥匙" });
  const initial = await (await api.request(`/asset-items/${item.id}`)).json();
  assert.equal(initial.storyPreparationIssue, null);
  assert.deepEqual(initial.referencedBy, []);
  addShotAssetRef({ shotId: s.id, itemId: item.id });
  const jobs = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
  const response = await api.request(`/asset-items/${item.id}/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 409);
  const blocked = await response.json();
  assert.equal(blocked.error.code, "PROP_STORY_INTRODUCTION_UNCONFIRMED");
  assert.deepEqual(blocked.storyPreparationIssue.shots, [{ shotId: s.id, code: "SH007", title: "开匣" }]);
  await api.request(`/shots/${s.id}/prop-continuity/approval`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"approved":true}' });
  const fresh = await (await api.request(`/asset-items/${item.id}`)).json();
  assert.equal(fresh.storyPreparationIssue, null);
  assert.equal(fresh.item.status, "draft");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, jobs);
});

test("密报名称不一致：资产页和分镜页均展示出场拦截；人工确认后可解除且不提交生图", async () => {
  const d = createDrama({ title: "名称闭环" });
  const e = createEpisode({ dramaId: d.id, code: "E04", title: "罪名已备" });
  const s = createShot({ episodeId: e.id, code: "SH006", title: "罪名已备", prompt: "苏靖双手展开密报。" });
  const item = createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "REPORT", entityName: "侯府密报", itemType: "prop-master", title: "侯府密报形制锚点" });
  addShotAssetRef({ shotId: s.id, itemId: item.id });
  const assetView = async () => (await api.request(`/asset-items/${item.id}`)).json();
  const shotView = async () => (await api.request(`/shots/${s.id}/prop-continuity`)).json();
  const before = getShot(s.id);
  const jobsBefore = get<{ n: number }>("SELECT count(*) n FROM jobs")!.n;
  const view = await shotView();
  assert.deepEqual(view.findings, []);
  assert.deepEqual(view.ledger, [], "no matching canonical name; previously the entire decision card disappeared");
  assert.equal(view.introductionIssues[0].itemId, item.id);
  assert.equal((await assetView()).storyPreparationIssue.shots[0].shotId, s.id);
  await api.request(`/shots/${s.id}/prop-continuity/approval`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"approved":true}' });
  assert.equal((await assetView()).storyPreparationIssue, null);
  assert.deepEqual((await shotView()).introductionIssues, []);
  assert.deepEqual(getShot(s.id), before);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs")!.n, jobsBefore);
  await api.request(`/shots/${s.id}/prop-continuity/approval`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"approved":false}' });
  assert.equal((await assetView()).storyPreparationIssue.code, "PROP_STORY_INTRODUCTION_UNCONFIRMED");
});

test("明确别名可建立出场，不猜测同义词，也不能绕过坠落的视觉因果检查", async () => {
  const d = createDrama({ title: "别名出场" });
  const e = createEpisode({ dramaId: d.id, code: "E04", title: "密报" });
  const s = createShot({ episodeId: e.id, code: "SH006", title: "阅报", prompt: "苏靖展开密报。" });
  const item = createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "REPORT", entityName: "侯府密报", itemType: "prop-master", title: "密报" });
  addShotAssetRef({ shotId: s.id, itemId: item.id });
  assert.ok(propAssetPreparationIssue(item.id));
  const res = await api.request(`/asset-items/${item.id}/continuity`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ aliases: ["密报"], locks: [] }) });
  assert.equal(res.status, 200);
  assert.equal(propAssetPreparationIssue(item.id), null);
  updateShot(s.id, { videoPrompt: "密报突然坠落。" });
  assert.equal(inspectPropContinuity(s.id)[0]?.propName, "侯府密报");
  assert.equal(propAssetPreparationIssue(item.id)?.code, "PROP_STORY_CONTINUITY_BLOCKED");
  updateShot(s.id, { prompt: "苏靖展开密信。", videoPrompt: "" });
  assert.equal(propAssetPreparationIssue(item.id)?.code, "PROP_STORY_INTRODUCTION_UNCONFIRMED");
});

const drama = createDrama({ title: "凤阙连续性测试" });
const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "重生", sourceScript: "凤冠坠地。随后重生闺房，镜中有新的凤冠。" });
const crown = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "CROWN", entityName: "凤冠", itemType: "prop-master", title: "凤冠" });
const previous = createShot({ episodeId: episode.id, code: "SH005", title: "夺剑",
  keyframePanels: [{ position: "左上", role: "First", description: "苏昭宁持剑。" }, { position: "右上", role: "过渡1", description: "苏昭宁夺剑。" },
    { position: "左下", role: "过渡2", description: "苏昭宁转身。" }, { position: "右下", role: "Last", description: "苏昭宁持剑面对萧承煜。" }] });
const source = createShot({ episodeId: episode.id, code: "SH006", title: "临终",
  prompt: "苏昭宁失去支撑，萧承煜接住她。",
  videoPrompt: "【9-13秒｜关键帧区域：右下 Last】苏昭宁脱离剑柄，凤冠随失衡坠落在二人身侧，身体向后倾倒。\n【系统自动审核修正·开始】\n保留佩剑参考，S-PROP-CROWN 锁定凤冠形制。\n【系统自动审核修正·结束】",
  specJson: JSON.stringify({ videoPrompt: "动作过程：9-13秒 苏昭宁脱离剑柄，凤冠坠地，身体倒下。" }),
  keyframePanels: [{ position: "左上", role: "First", description: "苏昭宁持剑。" }, { position: "右上", role: "过渡1", description: "苏昭宁追问。" },
    { position: "左下", role: "过渡2", description: "侍卫冲来。" }, { position: "右下", role: "Last", description: "萧承煜接住苏昭宁。" }] });
const next = createShot({ episodeId: episode.id, code: "SH007", title: "三日前醒",
  prompt: "起始画面：凤冠落在二人身侧，苏昭宁失焦。动作过程：黑场后苏昭宁在闺房重生，铜镜中有完整凤冠。",
  keyframePrompt: "左上（First）：凤冠落在二人身侧，苏昭宁失焦。\n右上（过渡1）：黑场。\n左下（过渡2）：闺房铜镜中有完整凤冠。\n右下（Last）：苏昭宁看着铜镜中的凤冠。",
  keyframePanels: [{ position: "左上", role: "First", description: "凤冠落在二人身侧，苏昭宁失焦。" }, { position: "右上", role: "过渡1", description: "黑场。" },
    { position: "左下", role: "过渡2", description: "闺房铜镜中有完整凤冠。" }, { position: "右下", role: "Last", description: "苏昭宁看着铜镜中的凤冠。" }],
  videoPrompt: "【0-2秒｜关键帧区域：左上 First】凤冠落在二人身侧，苏昭宁失焦。【2-5秒｜关键帧区域：右上 过渡1】黑场。【5-10秒｜关键帧区域：左下 过渡2】闺房铜镜中有完整凤冠。",
  specJson: JSON.stringify({ firstFrame: "凤冠落在二人身侧，苏昭宁失焦。",
    videoPrompt: "起始画面：凤冠落在二人身侧，苏昭宁失焦。动作过程：黑场后闺房中有完整凤冠。" }),
});
assert.equal(addShotAssetRef({ shotId: source.id, itemId: crown.id }).ok, true);
for (const shot of [previous, source, next]) {
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
    path: join(testDataDir, `${shot.code}.png`), bytes: 1, sha256: shot.code });
  selectAsset(shot.id, asset.id);
}

test("剧本虽有凤冠，但无优选画面佩戴证据时拦截 SH006 坠地及 SH007 前时空首格", async () => {
  const first = inspectPropContinuity(source.id);
  const second = inspectPropContinuity(next.id);
  assert.equal(first[0]?.kind, "fall-without-origin");
  assert.equal(first[0]?.sourceScriptMentioned, true);
  assert.equal(first[0]?.recommendation, "remove"); // 剧本提及不等于主线必留。
  assert.deepEqual(first[0]?.dependentShotIds, [next.id]);
  assert.equal(second[0]?.kind, "ground-without-handoff");
  assert.equal(second[0]?.recommendation, "remove");
  assert.equal(second.length, 1); // 重生后的闺房凤冠不应算同一时空里的突兀坠地。
  const response = await api.request(new Request(`http://localhost/shots/${source.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "video" }),
  }));
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "PROP_STORY_CONTINUITY_BLOCKED");
  const itemResponse = await api.request(new Request(`http://localhost/asset-items/${crown.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  }));
  assert.equal(itemResponse.status, 409);
  assert.equal((await itemResponse.json() as { error: { code: string } }).error.code, "PROP_STORY_INTRODUCTION_UNCONFIRMED");
});

test("仅可见而非佩戴/持有，不足以放行坠地", () => {
  const assetId = selectedAssets(previous.id, "image")!.id;
  assert.equal(propContinuityLedger(previous.id)[0]?.propName, "凤冠"); // 下一镜提及，可在上一镜预先登记。
  assert.equal(recordPreferredPropState(previous.id, { propName: "凤冠", state: "visible", panel: "last",
    assetId, note: "尾格角落能看到凤冠，未被人物佩戴或持有" }).ok, true);
  assert.equal(inspectPropContinuity(source.id)[0]?.kind, "fall-without-origin");
});

test("删稿预览跨镜保留重生后凤冠；应用后撤销旧优选，未删除候选文件", () => {
  const plan = planPropRemoval(source.id, "凤冠");
  assert.ok(plan);
  assert.ok(plan.changes.some((change) => change.shotId === source.id && change.field === "videoPrompt"));
  assert.ok(plan.changes.some((change) => change.shotId === next.id && change.field === "keyframePanels[0]"));
  assert.ok(plan.changes.some((change) => change.shotId === next.id && change.field === "prompt"));
  const rewrittenVideo = plan.changes.find((change) => change.shotId === source.id && change.field === "videoPrompt")!.after;
  assert.match(rewrittenVideo, /保留佩剑参考/u);
  assert.doesNotMatch(rewrittenVideo, /锁定凤冠形制/u);
  assert.equal(plan.removedMounts.length, 1);
  assert.match(plan.changes.find((change) => change.shotId === next.id && change.field === "videoPrompt")!.after, /闺房铜镜中有完整凤冠/u);
  assert.doesNotMatch(plan.changes.find((change) => change.shotId === next.id && change.field === "keyframePrompt")!.after.split("右上（")[0]!, /凤冠/u);
  assert.equal(applyPropRemoval(source.id, "凤冠", "old-fingerprint").ok, false);
  const applied = applyPropRemoval(source.id, "凤冠", plan.fingerprint);
  assert.equal(applied.ok, true);
  assert.doesNotMatch(getShot(source.id)!.videoPrompt, /凤冠/u);
  assert.doesNotMatch(getShot(next.id)!.keyframePanels[0]!.description, /凤冠/u);
  assert.match(getShot(next.id)!.keyframePanels[2]!.description, /凤冠/u);
  assert.equal(selectedAssets(next.id, "image"), undefined);
  assert.equal(listShotAssetRefs(source.id).some((ref) => ref.itemId === crown.id), false);
  assert.equal(inspectPropContinuity(source.id).length, 0);
});

test("人工核对只允许绑定当前优选图并要求说明格位", () => {
  const assetId = selectedAssets(previous.id, "image")!.id;
  assert.equal(recordPreferredPropState(previous.id, { propName: "凤冠", state: "worn", panel: "last", holder: "苏昭宁", assetId: "wrong", note: "右下佩戴" }).ok, false);
  assert.equal(recordPreferredPropState(previous.id, { propName: "凤冠", state: "worn", panel: "last", holder: "苏昭宁", assetId, note: "" }).ok, false);
  assert.equal(recordPreferredPropState(previous.id, { propName: "凤冠", state: "worn", panel: "last", assetId, note: "右下明确佩戴在苏昭宁头上" }).ok, false);
  assert.equal(recordPreferredPropState(previous.id, { propName: "凤冠", state: "worn", panel: "last", holder: "苏昭宁", assetId, note: "右下明确佩戴在苏昭宁头上" }).ok, true);
  assert.equal(propContinuityLedger(previous.id)[0]?.entries.find((entry) => entry.shotId === previous.id)?.states[0]?.active, true);
});

test("E33：视线落在缓冲带/驾驶舱上、旁边废船落地，不是道具坠地", () => {
  const d = createDrama({ title: "E33 动作主体测试" });
  const e = createEpisode({ dramaId: d.id, code: "E33", title: "没有起落架的着陆" });
  createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "BUFFER", entityName: "缓冲带", itemType: "prop-master", title: "缓冲带形制锚点" });
  createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "COCKPIT", entityName: "驾驶舱", itemType: "prop-master", title: "驾驶舱形制锚点" });
  createShot({ episodeId: e.id, code: "SH002", title: "铺缓冲带" });
  const shot = createShot({ episodeId: e.id, code: "SH003", title: "蜂窝减震层",
    keyframePrompt: "左上（First）：视线落在缓冲带上。\n右上（过渡1）：蜂窝层浮出。",
    videoPrompt: "驾驶舱旁的祁野跳下落地。缓冲带旁的废船落地。视线落在驾驶舱舱口上。",
    keyframePanels: [{ position: "左上", role: "First", description: "目光落在缓冲带上，焦点落在驾驶舱舱口上。" }] });
  assert.deepEqual(inspectPropContinuity(shot.id), []);
  const real = createShot({ episodeId: e.id, code: "SH004", title: "真实坠落", videoPrompt: "驾驶舱突然坠地。" });
  assert.equal(inspectPropContinuity(real.id)[0]?.kind, "fall-without-origin");
});

test("共享资产有合法镜头用途时可准备，但争议镜头仍单独拦截", () => {
  const d = createDrama({ title: "共享道具逐镜用途测试" });
  const e = createEpisode({ dramaId: d.id, code: "E01", title: "共享凤冠" });
  const item = createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "CROWN", entityName: "凤冠", itemType: "prop-master", title: "凤冠" });
  const bad = createShot({ episodeId: e.id, code: "SH001", title: "无来由", videoPrompt: "凤冠突然坠地。" });
  const good = createShot({ episodeId: e.id, code: "SH002", title: "合法造型", prompt: "苏昭宁整理佩戴的凤冠。" });
  addShotAssetRef({ shotId: bad.id, itemId: item.id });
  addShotAssetRef({ shotId: good.id, itemId: item.id });
  assert.equal(propAssetPreparationIssue(item.id), null);
  assert.equal(propAssetPreparationIssue(item.id, new Set([good.id])), null);
  assert.ok(propAssetPreparationIssue(item.id, new Set([bad.id])));
  assert.equal(inspectPropContinuity(bad.id)[0]?.kind, "fall-without-origin");
});

test("独立视频提示词后段才落地，不反向污染首段；真实首段地上道具仍拦截", () => {
  const d = createDrama({ title: "独立视频首段测试" });
  const e = createEpisode({ dramaId: d.id, code: "E01", title: "铜杯" });
  createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "CUP", entityName: "铜杯", itemType: "prop-master", title: "铜杯" });
  createShot({ episodeId: e.id, code: "SH001", title: "前镜" });
  const shot = createShot({ episodeId: e.id, code: "SH002", title: "移杯",
    videoPrompt: "【0-3秒】人物进屋。【3-8秒】铜杯落在二人身侧。" });
  assert.deepEqual(inspectPropContinuity(shot.id), []);
  assert.equal(inspectPropContinuity(shot.id, { videoPrompt: "【0-3秒】铜杯落在二人身侧。【3-8秒】人物进屋。" })[0]?.kind, "ground-without-handoff");
});

test("无图片/证据也可一键人工特批；生成入口、资产准备、调度缓存共同放行，输入不改写", async () => {
  const d = createDrama({ title: "人工最终裁定" });
  const e = createEpisode({ dramaId: d.id, code: "E01", title: "玉佩" });
  const item = createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "JADE", entityName: "苏靖玉佩", itemType: "prop-master", title: "玉佩" });
  const s = createShot({ episodeId: e.id, code: "SH003", title: "玉佩坠落", videoPrompt: "苏靖玉佩突然坠落。" });
  const other = createShot({ episodeId: e.id, code: "SH004", title: "另一镜", videoPrompt: "苏靖玉佩突然坠落。" });
  addShotAssetRef({ shotId: s.id, itemId: item.id });
  const request = () => api.request(`/shots/${s.id}/generate`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image" }) });
  assert.equal((await (await request()).json()).error.code, "PROP_STORY_CONTINUITY_BLOCKED");
  const cached = () => schedulingRead(`approval:${s.id}`, () => inspectPropContinuity(s.id));
  assert.ok(cached().length); assert.ok(propAssetPreparationIssue(item.id));
  const before = getShot(s.id)!; const inputSignature = keyframeInputSignature(before);
  const jobsBefore = get<{ n: number }>("SELECT count(*) n FROM jobs")!.n;
  const approve = () => api.request(`/shots/${s.id}/prop-continuity/approval`, { method: "POST",
    headers: { "content-type": "application/json" }, body: '{"approved":true}' });
  assert.equal((await (await approve()).json()).approval.approved, true);
  const id = propContinuityApproval(s.id).decisionId;
  await approve(); assert.equal(propContinuityApproval(s.id).decisionId, id, "double click is idempotent");
  assert.deepEqual(cached(), [], "business revision immediately invalidates old blocked cache");
  assert.equal(propAssetPreparationIssue(item.id), null);
  assert.ok(inspectPropContinuity(other.id).length, "only the manually approved shot is released");
  assert.deepEqual(getShot(s.id), before); assert.equal(keyframeInputSignature(getShot(s.id)!), inputSignature);
  const allowed = await (await request()).json();
  assert.equal(allowed.error.code, "ASSET_REF_NOT_READY", "the prop gate is passed without pretending a missing file exists");
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs")!.n, jobsBefore);
  const view = await (await api.request(`/shots/${s.id}/prop-continuity`)).json();
  assert.deepEqual(view.findings, []); assert.ok(view.warnings.length); assert.equal(view.approval.approved, true);
});

test("人工特批跨改稿和换优选持续有效；主动撤销恢复检查，保留历次裁定", async () => {
  const s = get<{ shot_id: string }>("SELECT shot_id FROM shot_prop_continuity_decisions ORDER BY rowid DESC LIMIT 1")!.shot_id;
  updateShot(s, { videoPrompt: "苏靖玉佩仍突然坠落。", prompt: "已人工调整的剧情" });
  const image = createShotAsset({ dramaId: get<{ drama_id: string }>("SELECT drama_id FROM episodes WHERE id=?", getShot(s)!.episodeId)!.drama_id,
    shotId: s, kind: "image", path: join(testDataDir, "new-preferred.png"), mime: "image/png", bytes: 1, sha256: "new" });
  selectAsset(s, image.id);
  assert.deepEqual(inspectPropContinuity(s, { imagePrompt: "苏靖玉佩落地。", videoPrompt: "苏靖玉佩坠地。" }), []);
  assert.ok(inspectPropContinuity(s, undefined, { includeApproved: true }).length);
  const connection = new (await import("node:sqlite")).DatabaseSync(join(testDataDir, "kernel.sqlite"), { readOnly: true });
  try { assert.equal(connection.prepare("SELECT action FROM shot_prop_continuity_decisions WHERE shot_id=? ORDER BY rowid DESC LIMIT 1").get(s)!.action, "approve"); }
  finally { connection.close(); }
  const response = await api.request(`/shots/${s}/prop-continuity/approval`, { method: "POST",
    headers: { "content-type": "application/json" }, body: '{"approved":false}' });
  assert.equal((await response.json()).approval.approved, false);
  assert.ok(inspectPropContinuity(s).length);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM shot_prop_continuity_decisions WHERE shot_id=?", s)!.n, 2);
});

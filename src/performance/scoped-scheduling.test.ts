import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-scoped-cache-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, createShotAsset, createUploadedAsset, addShotReference, selectAsset, selectedAssets, listShots } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { schedulingRead } = await import("../pipeline/scheduling-reads.ts");
const { shotSchedulingDependencies, videoReadDependencies, episodeSchedulingDependencies } = await import("../pipeline/scheduling-dependencies.ts");
const { videoSourceSignature } = await import("../shots/video-prompt-contract.ts");
const { getKeyframeImageQc, keyframeContinuitySignature } = await import("../shots/keyframe-image-qc.ts");
const { sceneRelation, setSceneRelation } = await import("../shots/scene-continuity.ts");
const { inspectPropContinuity, recordPreferredPropState } = await import("../shots/prop-continuity.ts");
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
function fixture(title: string) {
  const drama = createDrama({ title });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title });
  return { drama, episode, shot };
}
function reader(shotId: string, mode: "project" | "video" = "video") {
  let calls = 0, subscriptions = 0;
  return { calls: () => calls, subscriptions: () => subscriptions,
    read: () => schedulingRead(`${mode}:${shotId}`, () => {
      calls++; return videoSourceSignature(getShot(shotId)!);
    }, () => { subscriptions++; return mode === "video" ? videoReadDependencies(shotId) : shotSchedulingDependencies(shotId); }) };
}
function itemImage(dramaId: string, itemId: string) {
  const path = join(dir, `${itemId}.png`); writeFileSync(path, "fixture");
  const asset = createUploadedAsset({ dramaId, kind: "image", mime: "image/png", path, bytes: 7, sha256: itemId });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", itemId, asset.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, itemId);
  return asset;
}

test("共享实体成批修改只使真实六十个依赖镜各重算一次，无关剧连续写入不扩大重审批次", t => {
  const clock = Date.now(); t.mock.method(Date, "now", () => clock);
  const a = fixture("共享依赖批次"), b = fixture("无关并行剧");
  const shared = createAssetItem({ dramaId: a.drama.id, kind: "prop", entityCode: "SHARED", entityName: "共享控制台", itemType: "prop-master", title: "控制台" });
  const image = itemImage(a.drama.id, shared.id);
  const shots = [a.shot, ...Array.from({ length: 59 }, (_, i) => createShot({ episodeId: a.episode.id, code: `SH${String(i + 2).padStart(3, "0")}`, title: "独立机位" }))];
  for (const shot of shots) addShotAssetRef({ shotId: shot.id, itemId: shared.id, role: "prop" });
  const reads = shots.map(shot => reader(shot.id)), independent = reader(b.shot.id);
  const before = reads.map(read => read.read()); independent.read();
  for (let batch = 0; batch < 12; batch++) {
    run("UPDATE shots SET title=? WHERE id=?", `其他剧进度${batch}`, b.shot.id);
    for (let n = 0; n < reads.length; n++) assert.equal(reads[n]!.read(), before[n]);
  }
  assert.ok(reads.every(read => read.calls() === 1 && read.subscriptions() === 1));
  const independentAfterOwnEdits = independent.read(), independentCalls = independent.calls();
  const external = new DatabaseSync(join(dir, "kernel.sqlite"));
  try {
    external.exec("BEGIN");
    for (let i = 0; i < 6; i++) external.prepare("UPDATE asset_items SET prompt=?,spec_json=? WHERE id=?")
      .run(`同一批设计修改${i}`, toJson({ fixedAttributes: `确认形制${i}` }), shared.id);
    external.prepare("UPDATE assets SET sha256='shared-revision-batch-final' WHERE id=?").run(image.id);
    external.exec("COMMIT");
  } finally { external.close(); }
  const changed = reads.map((read, i) => { const value = read.read(); assert.notEqual(value, before[i]); return value; });
  for (let pass = 0; pass < 20; pass++) for (let i = 0; i < reads.length; i++) assert.equal(reads[i]!.read(), changed[i]);
  assert.ok(reads.every(read => read.calls() === 2 && read.subscriptions() === 2), "每个真实依赖只按最终已提交版本重算一次，而非每字段/每轮重审");
  assert.equal(independent.read(), independentAfterOwnEdits);
  assert.equal(independent.calls(), independentCalls, "无关共享实体修改不应使另一剧再次重算");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0, "性能读取不会创建生成或审核任务");
});

test("跨剧修改不重算另一剧；同剧无关分镜/资产不重算视频来源", () => {
  const a = fixture("甲剧"), b = fixture("乙剧"), ra = reader(a.shot.id), rp = reader(a.shot.id, "project");
  ra.read(); rp.read();
  for (let i = 0; i < 25; i++) { run("UPDATE shots SET title=? WHERE id=?", `乙改稿${i}`, b.shot.id); ra.read(); rp.read(); }
  assert.equal(ra.calls(), 1); assert.equal(rp.calls(), 1); assert.equal(ra.subscriptions(), 1);
  const sibling = createShot({ episodeId: a.episode.id, code: "SH002", title: "另一镜" });
  createAssetItem({ dramaId: a.drama.id, kind: "prop", entityCode: "CUP", entityName: "无关杯子", itemType: "prop-master", title: "杯子" });
  ra.read(); rp.read(); assert.equal(ra.calls(), 1); assert.equal(rp.calls(), 2);
  run("UPDATE shots SET title='相关修改' WHERE id=?", a.shot.id);
  ra.read(); assert.equal(ra.calls(), 2);
  assert.ok(sibling.id);
});

test("挂载实体与新批准的同人物配套造型更新立即失效，不因其他人物变化重算", () => {
  const f = fixture("人物依赖");
  const face = createAssetItem({ dramaId: f.drama.id, kind: "character", entityName: "青禾", entityCode: "HERO", itemType: "identity-face", title: "面部" });
  itemImage(f.drama.id, face.id);
  addShotAssetRef({ shotId: f.shot.id, itemId: face.id, role: "character" });
  const r = reader(f.shot.id), original = r.read();
  const other = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "OTHER", entityName: "其他人物", itemType: "stage-outfit", title: "无关" });
  itemImage(f.drama.id, other.id); assert.equal(r.read(), original); assert.equal(r.calls(), 1);
  const outfit = createAssetItem({ dramaId: f.drama.id, kind: "character", entityName: "青禾", entityCode: "HERO", itemType: "stage-outfit", title: "衣装" });
  const image = itemImage(f.drama.id, outfit.id);
  assert.notEqual(r.read(), original); assert.equal(r.calls(), 2);
  const before = r.read(); run("UPDATE assets SET sha256='new-bytes' WHERE id=?", image.id);
  assert.notEqual(r.read(), before); assert.equal(r.calls(), 3);
  run("DELETE FROM shot_asset_refs WHERE shot_id=?", f.shot.id);
  r.read(); assert.equal(r.calls(), 4);
  run("UPDATE asset_items SET title='已解绑的造型' WHERE id=?", outfit.id);
  r.read(); assert.equal(r.calls(), 4, "解绑后不再订阅旧实体");
});

test("另一连接写入、手动参考图更新以及同路径新版本均立即使订阅失效", () => {
  const f = fixture("手动参考");
  const image = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path: join(dir, "manual.png"), bytes: 1, sha256: "first" });
  addShotReference({ shotId: f.shot.id, assetId: image.id, role: "reference" });
  const r = reader(f.shot.id), before = r.read();
  const external = new DatabaseSync(join(dir, "kernel.sqlite"));
  try { external.prepare("UPDATE assets SET sha256='external-version' WHERE id=?").run(image.id); }
  finally { external.close(); }
  assert.notEqual(r.read(), before); assert.equal(r.calls(), 2);
  const previous = r.read();
  const duplicate = createUploadedAsset({ dramaId: f.drama.id, kind: "image", mime: "image/png", path: image.path, bytes: 1, sha256: "path-latest" });
  run("UPDATE assets SET created_at='2099-01-01' WHERE id=?", duplicate.id);
  assert.notEqual(r.read(), previous); assert.equal(r.calls(), 3);
});

test("事务回滚不污染分范围版本；外部文件变化仍按到期时间复核", t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const f = fixture("事务边界"), r = reader(f.shot.id), before = r.read();
  db.exec("BEGIN"); run("UPDATE shots SET title='未提交' WHERE id=?", f.shot.id);
  assert.notEqual(r.read(), before); db.exec("ROLLBACK");
  run("UPDATE shots SET title='实际提交' WHERE id=?", f.shot.id);
  assert.notEqual(r.read(), before); assert.equal(r.calls(), 3);
  r.read(); assert.equal(r.calls(), 3);
  const path = join(dir, "external-file"); writeFileSync(path, "exists"); let calls = 0;
  const file = () => schedulingRead(`file:${f.shot.id}`, () => { calls++; return existsSync(path); }, [`shot:${f.shot.id}`]);
  assert.equal(file(), true); rmSync(path); assert.equal(file(), true);
  now += 5001; assert.equal(file(), false); assert.equal(calls, 2);
});

test("分镜跨集跨剧移动会失效新旧归属，删除也保留失效通知", () => {
  const a = fixture("移出"), b = fixture("移入");
  const version = (id: string) => get<{ version: number }>("SELECT version FROM scheduling_scope_revision WHERE scope=?", `drama:${id}`)?.version ?? 0;
  const av = version(a.drama.id), bv = version(b.drama.id);
  run("UPDATE shots SET episode_id=?,code='SH002' WHERE id=?", b.episode.id, a.shot.id);
  assert.ok(version(a.drama.id) > av); assert.ok(version(b.drama.id) > bv);
  const next = version(b.drama.id); run("DELETE FROM shots WHERE id=?", a.shot.id);
  assert.ok(version(b.drama.id) > next);
});

test("分范围订阅不被视频心跳失效，但终态输出变化立即失效", () => {
  const f = fixture("队列心跳"), r = reader(f.shot.id);
  run(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES('job_scoped','video','test','{}','shot',?,'{}','running',?)`, f.shot.id, new Date().toISOString());
  r.read(); run("UPDATE jobs SET progress=0.5 WHERE id='job_scoped'"); r.read(); assert.equal(r.calls(), 1);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id='job_scoped'", toJson({ assetId: "test" }));
  r.read(); assert.equal(r.calls(), 2);
});

test("失效传播查询使用反向引用索引；更换订阅集合不误用旧缓存", () => {
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT e.drama_id FROM shot_references r JOIN shots s ON s.id=r.shot_id
    JOIN episodes e ON e.id=s.episode_id WHERE r.asset_id=?`).all("fixture");
  assert.match(JSON.stringify(plan), /idx_shot_references_asset_dependency/);
  let calls = 0;
  const read = (scope: string) => schedulingRead("explicit-scopes", () => ++calls, [scope]);
  assert.equal(read("shot:one"), 1); assert.equal(read("shot:one"), 1);
  assert.equal(read("shot:two"), 2);
});

test("嵌套调度缓存传播命中和未命中的依赖，且不将扩展依赖误当成声明变化", () => {
  const a = fixture("嵌套当前"), b = fixture("嵌套前镜"), unrelated = fixture("嵌套无关");
  let innerCalls = 0, outerCalls = 0;
  const inner = () => schedulingRead("nested:inner", () => {
    innerCalls++; return getShot(b.shot.id)!.title;
  }, [`shot:${b.shot.id}`]);
  const outer = () => schedulingRead("nested:outer", () => { outerCalls++; return inner(); }, [`shot:${a.shot.id}`]);
  assert.equal(outer(), b.shot.title); assert.equal(outer(), b.shot.title);
  assert.equal(outerCalls, 1); assert.equal(innerCalls, 1);
  run("UPDATE shots SET title='前镜已改变' WHERE id=?", b.shot.id);
  assert.equal(outer(), "前镜已改变"); assert.equal(outerCalls, 2); assert.equal(innerCalls, 2);
  let warmedCalls = 0;
  const warmed = () => schedulingRead("nested:warmed-parent", () => { warmedCalls++; return outer(); }, []);
  assert.equal(warmed(), "前镜已改变");
  run("UPDATE shots SET title='无关改动' WHERE id=?", unrelated.shot.id);
  warmed(); assert.equal(warmedCalls, 1); assert.equal(outerCalls, 2);
  run("UPDATE shots SET title='再次改变' WHERE id=?", b.shot.id);
  assert.equal(warmed(), "再次改变"); assert.equal(warmedCalls, 2);
});

test("嵌套全局依赖不能被外层局部缓存屏蔽，动态分支切换后释放旧依赖", () => {
  const a = fixture("分支甲"), b = fixture("分支乙");
  let globalCalls = 0;
  const global = () => schedulingRead("nested:global-parent", () => {
    globalCalls++; return schedulingRead("nested:global-child", () => getShot(b.shot.id)!.title);
  }, [`shot:${a.shot.id}`]);
  global(); run("UPDATE shots SET title='全局变化' WHERE id=?", b.shot.id);
  assert.equal(global(), "全局变化"); assert.equal(globalCalls, 2);
  let branchCalls = 0;
  const branch = () => schedulingRead("nested:branch", () => {
    branchCalls++;
    return getShot(a.shot.id)!.title === "切断" ? "独立" : schedulingRead("nested:branch-child", () => getShot(b.shot.id)!.title, [`shot:${b.shot.id}`]);
  }, () => [`shot:${a.shot.id}`]);
  assert.equal(branch(), "全局变化");
  run("UPDATE shots SET title='切断' WHERE id=?", a.shot.id);
  assert.equal(branch(), "独立"); assert.equal(branchCalls, 2);
  run("UPDATE shots SET title='不再相关' WHERE id=?", b.shot.id);
  assert.equal(branch(), "独立"); assert.equal(branchCalls, 2);
});

test("嵌套缓存不能延长文件复核期限；异常、事务和读取中写入不污染父缓存", t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const f = fixture("嵌套边界");
  const path = join(dir, "nested-file"); writeFileSync(path, "exists");
  const child = () => schedulingRead("nested:file-child", () => existsSync(path), []);
  assert.equal(child(), true); now += 4500;
  const outer = () => schedulingRead("nested:file-parent", child, []);
  assert.equal(outer(), true); rmSync(path); now += 501;
  assert.equal(outer(), false, "父缓存不得从命中时间重新延长子缓存的文件期限");
  let failed = true, attempts = 0;
  const recover = () => schedulingRead("nested:catch", () => {
    attempts++;
    try { return schedulingRead("nested:throws", () => { if (failed) throw new Error("temporary"); return "ok"; }, []); }
    catch { return "fallback"; }
  }, []);
  assert.equal(recover(), "fallback"); failed = false;
  assert.equal(recover(), "ok"); assert.equal(attempts, 2);
  let calls = 0;
  const transactional = () => schedulingRead("nested:transaction", () => {
    calls++; return schedulingRead("nested:transaction-child", () => getShot(f.shot.id)!.title, [`shot:${f.shot.id}`]);
  }, []);
  transactional(); db.exec("BEGIN");
  run("UPDATE shots SET title='未提交' WHERE id=?", f.shot.id);
  assert.equal(transactional(), "未提交"); db.exec("ROLLBACK");
  assert.equal(transactional(), f.shot.title); assert.equal(calls, 2);
  let writeOnce = true, writes = 0;
  const mixed = () => schedulingRead("nested:writes", () => {
    writes++; const title = getShot(f.shot.id)!.title;
    schedulingRead("nested:writing-child", () => { if (writeOnce) { writeOnce = false; run("UPDATE shots SET title='已写入' WHERE id=?", f.shot.id); } return 1; }, []);
    return title;
  }, []);
  assert.equal(mixed(), f.shot.title); assert.equal(mixed(), "已写入"); assert.equal(writes, 2);
});

let imageSequence = 0;
function selectedImage(dramaId: string, shotId: string, input?: unknown) {
  const seq = ++imageSequence, path = join(dir, `selected-${seq}.png`);
  writeFileSync(path, "image fixture");
  const asset = createShotAsset({ dramaId, shotId, kind: "image", mime: "image/png", path, bytes: 13, sha256: `sha-${seq}` });
  if (input) {
    const jobId = `job_scoped_image_${seq}`;
    run(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES(?,'image','test','{}','shot',?,?,'succeeded',?)`, jobId, shotId, toJson(input), new Date().toISOString());
    run("UPDATE assets SET job_id=? WHERE id=?", jobId, asset.id);
  }
  selectAsset(shotId, asset.id);
  const report = { version: "keyframe-image-qc-v3", overall: "pass", score: 98, summary: "测试通过", hardIssues: [], warnings: [], feedback: "",
    continuitySignature: keyframeContinuitySignature(shotId, asset.id) };
  const now = new Date().toISOString();
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,created_at,updated_at,finished_at)
    VALUES(?,?,'passed',?,?,?,?)`, asset.id, shotId, toJson(report), now, now, now);
  return asset;
}
function complexReader(shotId: string) {
  let calls = 0;
  const direct = () => {
    const asset = selectedAssets(shotId, "image"), qc = asset && getKeyframeImageQc(asset.id);
    return toJson({ scene: sceneRelation(shotId), assetId: asset?.id, signature: qc?.reviewSignature,
      status: qc?.status, manual: qc?.manualReview?.valid, reasons: inspectPropContinuity(shotId).map(f => f.reason) });
  };
  const read = () => schedulingRead(`complex:${shotId}`, () => { calls++; return direct(); }, () => shotSchedulingDependencies(shotId));
  return { direct, read, calls: () => calls, current: () => { const value = read(); assert.equal(value, direct(), "缓存必须等于当下未缓存的真实连续性结果"); return value; } };
}

test("复杂连续性只跟随真实前镜/实体锚点：同剧无关进度不重算，新挂载/换图/外部改稿立即生效", () => {
  const f = fixture("精确锚点"), middle = createShot({ episodeId: f.episode.id, code: "SH002", title: "另一人" });
  const target = createShot({ episodeId: f.episode.id, code: "SH003", title: "主角再次出场" });
  const unrelated = createShot({ episodeId: f.episode.id, code: "SH004", title: "后续无关" });
  const person = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "ANCHOR", entityName: "清禾", itemType: "identity-face", title: "清禾" });
  const prop = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "OTHER", entityName: "无关茶杯", itemType: "prop-master", title: "茶杯" });
  itemImage(f.drama.id, person.id);
  for (const shot of [f.shot, target]) addShotAssetRef({ shotId: shot.id, itemId: person.id });
  const source = selectedImage(f.drama.id, f.shot.id);
  selectedImage(f.drama.id, middle.id); selectedImage(f.drama.id, target.id);
  const reader = complexReader(target.id), original = reader.current();
  for (let i = 0; i < 12; i++) {
    run("UPDATE shots SET title=? WHERE id=?", `无关修改${i}`, unrelated.id);
    run("UPDATE asset_items SET spec_json=?,status=? WHERE id=?", toJson({ unrelated: i }), i % 2 ? "generated" : "generating", prop.id);
    reader.current();
  }
  assert.equal(reader.calls(), 1, "同剧无关镜头和道具生产进度不重算复杂缓存");
  run("UPDATE shots SET prompt='原锚点确认剧情变更' WHERE id=?", f.shot.id);
  assert.notEqual(reader.current(), original); assert.equal(reader.calls(), 2);
  const prior = reader.read(); addShotAssetRef({ shotId: middle.id, itemId: person.id });
  assert.notEqual(reader.current(), prior, "此前不存在的近邻锚点必须立即接入");
  const calls = reader.calls();
  run("UPDATE assets SET sha256='旧远端锚点改变' WHERE id=?", source.id);
  reader.current(); assert.equal(reader.calls(), calls, "被新锚点替代后不订阅旧图");
  run("DELETE FROM shot_asset_refs WHERE shot_id=?", middle.id);
  reader.current(); assert.equal(reader.calls(), calls + 1);
  const beforeExternal = reader.read(), external = new DatabaseSync(join(dir, "kernel.sqlite"));
  try { external.prepare("UPDATE assets SET sha256='另一连接改锚点' WHERE id=?").run(source.id); }
  finally { external.close(); }
  assert.notEqual(reader.current(), beforeExternal);
  const beforeSelection = reader.read(); selectedImage(f.drama.id, f.shot.id);
  assert.notEqual(reader.current(), beforeSelection);
});

test("结构集合追踪新增/删除/跨集移动前镜，而非依赖已找到的固定前镜", () => {
  const f = fixture("结构顺序"), r = complexReader(f.shot.id);
  assert.equal(JSON.parse(r.current()).scene.previousShotId, null);
  const predecessor = createShot({ episodeId: f.episode.id, code: "SH000", title: "后插入前镜" });
  run("UPDATE shots SET ord=-1 WHERE id=?", predecessor.id);
  assert.equal(JSON.parse(r.current()).scene.previousShotId, predecessor.id);
  const nextEpisode = createEpisode({ dramaId: f.drama.id, code: "E02", title: "后集" });
  run("UPDATE shots SET episode_id=? WHERE id=?", nextEpisode.id, predecessor.id);
  assert.equal(JSON.parse(r.current()).scene.previousShotId, null);
  run("UPDATE episodes SET ord=-1 WHERE id=?", nextEpisode.id);
  assert.equal(JSON.parse(r.current()).scene.previousShotId, predecessor.id);
  run("DELETE FROM shots WHERE id=?", predecessor.id);
  assert.equal(JSON.parse(r.current()).scene.previousShotId, null);
});

test("整集闸门的嵌套缓存订阅兄弟镜头，并在新加入镜头后重建依赖", () => {
  const f = fixture("整集闸门"), sibling = createShot({ episodeId: f.episode.id, code: "SH002", title: "兄弟" });
  selectedImage(f.drama.id, f.shot.id); const siblingImage = selectedImage(f.drama.id, sibling.id);
  let outerCalls = 0;
  const directGate = () => toJson(listShots(f.episode.id).map(shot => {
    const image = selectedAssets(shot.id, "image"); return [shot.id, image?.sha256, image && getKeyframeImageQc(image.id)?.status];
  }));
  const gate = () => schedulingRead(`gate-test:${f.episode.id}`, directGate, () => episodeSchedulingDependencies(f.episode.id));
  gate(); // Exercise inheriting an already warm child, as the real frontier does.
  const outer = () => schedulingRead(`gate-frontier:${f.shot.id}`, () => { outerCalls++; return gate(); }, () => shotSchedulingDependencies(f.shot.id, "frontier"));
  assert.equal(outer(), directGate()); assert.equal(outer(), directGate()); assert.equal(outerCalls, 1);
  run("UPDATE keyframe_image_qc SET status='error' WHERE asset_id=?", siblingImage.id);
  assert.equal(outer(), directGate()); assert.equal(outerCalls, 2);
  const next = createShot({ episodeId: f.episode.id, code: "SH003", title: "新镜" });
  assert.equal(outer(), directGate()); assert.equal(outerCalls, 3);
  selectedImage(f.drama.id, next.id);
  assert.equal(outer(), directGate()); assert.equal(outerCalls, 4);
});

test("连续复制首格的多级审核依赖会向后失效，人工明确承接后不再受远端 AI 门禁阻拦", () => {
  const f = fixture("首格链"), shots = [f.shot, ...[2, 3].map(i => createShot({ episodeId: f.episode.id, code: `SH00${i}`, title: `连续${i}` }))];
  const boundary = "驾驶舱内祁野仍握住主操纵杆，沈雾白仍站在通信终端旁";
  const panels = ["左上", "右上", "左下", "右下"].map((position, i) => ({ position, role: ["First", "过渡1", "过渡2", "Last"][i], description: boundary }));
  for (const shot of shots) run("UPDATE shots SET spec_json=?,keyframe_panels_json=? WHERE id=?", toJson({ firstFrame: boundary, lastFrame: boundary }), toJson(panels), shot.id);
  const images = shots.map((shot, i) => selectedImage(f.drama.id, shot.id,
    i ? { options: { keyframeFirstFrameReuse: { sourceShotId: shots[i - 1].id } } } : undefined));
  const r = complexReader(shots[2].id), original = r.current();
  assert.equal(sceneRelation(shots[2].id)?.mode, "continuous");
  run("UPDATE keyframe_image_qc SET status='failed',report_json='{}' WHERE asset_id=?", images[0].id);
  assert.notEqual(r.current(), original); assert.equal(r.calls(), 2);
  setSceneRelation(shots[2].id, "continuous", "人工确认使用上一镜");
  r.current(); const calls = r.calls();
  run("UPDATE keyframe_image_qc SET status='error' WHERE asset_id=?", images[0].id);
  r.current(); assert.equal(r.calls(), calls, "人工确认不得隐含订阅远端 AI 通过状态");
});

test("道具目录新增与归档影响剧情检查，相关前镜人工状态接回；无关道具生产不触发复核", () => {
  const f = fixture("道具缓存"), target = createShot({ episodeId: f.episode.id, code: "SH002", title: "掉落",
    videoPrompt: "【0-2秒｜左上】人物站立。【2-4秒｜右上】玉佩从手中坠落地面。" });
  setSceneRelation(target.id, "same-location");
  selectedImage(f.drama.id, f.shot.id); selectedImage(f.drama.id, target.id);
  const r = complexReader(target.id); r.current();
  assert.equal(JSON.parse(r.read()).reasons.length, 0);
  const prop = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "JADE", entityName: "玉佩", itemType: "prop-master", title: "玉佩" });
  assert.equal(JSON.parse(r.current()).reasons.length, 1);
  const previous = selectedAssets(f.shot.id, "image")!;
  const result = recordPreferredPropState(f.shot.id, { assetId: previous.id, propName: "玉佩", state: "held", holder: "角色", panel: "last", note: "右下确认握在掌中" });
  assert.ok(result);
  assert.equal(JSON.parse(r.current()).reasons.length, 0);
  run("UPDATE asset_items SET status='archived' WHERE id=?", prop.id); r.current();
  run("UPDATE asset_items SET status='draft' WHERE id=?", prop.id); r.current();
});

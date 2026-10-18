import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

// Even an API import must use a fresh fixture and its own machine media ledger.
const tempRoot = realpathSync(tmpdir());
const directory = mkdtempSync(join(tempRoot, "starforge-manual-ref-removal-"));
Object.assign(process.env, {
  NODE_ENV: "test", KERNEL_DATA_DIR: directory,
  KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0",
});
const { db, run, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createUploadedAsset, getShot } = await import("../domain.ts");
const { createAssetItem, getAssetItem, listAssetItems } = await import("./asset-items.ts");
const { addShotAssetRef, removeShotAssetRef, listShotAssetRefs, repairCharacterAssetRefPairs, resolveShotReferenceImages } = await import("./shot-refs.ts");
const { listShotAssetRefExclusions, isShotAssetRefExcluded, recordShotAssetRefExclusion, clearShotAssetRefExclusions } = await import("./asset-ref-exclusions.ts");
const { planShotReferences } = await import("../shots/reference-plan.ts");
const { keyframeAssetCoverageIssue } = await import("../pipeline/episode-pipeline.ts");
const { applyEpisodeMounting, planEpisodeMountingFromOutput } = await import("./asset-mounting.ts");
const { applyRejectionAssetCooperation } = await import("../shots/rejection-remediation.ts");
const { api } = await import("../api.ts");

after(() => {
  db.close();
  assert.equal(dirname(directory), tempRoot);
  assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-manual-ref-removal-"));
  rmSync(directory, { recursive: true, force: true });
});

let sequence = 0;
function fixture() {
  const name = `清禾${++sequence}`, code = `MANUAL_REF_${sequence}`;
  const drama = createDrama({ title: `人工移除资产 ${sequence}` });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "本镜" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "人物进入", prompt: `${name}走进客舱。` });
  const sibling = createShot({ episodeId: episode.id, code: "SH002", title: "另一镜", prompt: `${name}停在门边。`, ord: 2 });
  function item(itemType: "identity-face" | "stage-outfit", variant = "A", entityName = name, entityCode = code) {
    const value = createAssetItem({ dramaId: drama.id, kind: "character", category: "character-main",
      entityName, entityCode, itemType, variant, title: `${entityName}${itemType}${variant}` });
    const path = join(directory, `${value.id}.png`);
    writeFileSync(path, "private-reference-fixture");
    const asset = createUploadedAsset({ dramaId: drama.id, kind: "image", path, mime: "image/png", bytes: 25, sha256: value.id });
    run("UPDATE assets SET asset_item_id=? WHERE id=?", value.id, asset.id);
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, value.id);
    return getAssetItem(value.id)!;
  }
  const face = item("identity-face"), outfit = item("stage-outfit");
  const mount = (itemId: string, shotId = shot.id) => {
    const result = addShotAssetRef({ shotId, itemId });
    assert(result.ok, result.ok ? undefined : result.error.message);
    return result.ref;
  };
  return { drama, episode, shot, sibling, name, code, item, face, outfit, mount };
}
const ids = (shotId: string) => listShotAssetRefs(shotId).map(ref => ref.itemId).sort();
const jobs = () => get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
const remove = (shotId: string, refId: string) => api.request(`/shots/${shotId}/asset-refs/${refId}`, { method: "DELETE" });
const manuallyMount = (shotId: string, itemId: string) => api.request(`/shots/${shotId}/asset-refs`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ itemId, role: "character" }),
});

test("真实移除API保留脸/衣/整个人工决定：重复核验与启动补配套不会回挂或偷偷进入参考图", async () => {
  for (const removedTypes of [["identity-face"], ["stage-outfit"], ["identity-face", "stage-outfit"]] as const) {
    const f = fixture();
    f.mount(f.face.id); f.mount(f.outfit.id);
    const alternateFace = f.item("identity-face", "B"), alternateOutfit = f.item("stage-outfit", "B");
    const renamedCodeFace = f.item("identity-face", "C", f.name, `${f.code}_renamed`);
    const renamedCodeOutfit = f.item("stage-outfit", "C", f.name, `${f.code}_renamed`);
    const removed = [f.face, f.outfit].filter(item => (removedTypes as readonly string[]).includes(item.itemType));
    for (const item of removed) {
      const ref = listShotAssetRefs(f.shot.id).find(ref => ref.itemId === item.id)!;
      assert.equal((await remove(f.shot.id, ref.id)).status, 200);
    }
    const kept = [f.face, f.outfit].filter(item => !removed.includes(item)).map(item => item.id).sort();
    assert.equal(listShotAssetRefExclusions(f.shot.id).length, removed.length);
    const persisted = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true });
    try {
      assert.equal(persisted.prepare("SELECT COUNT(*) n FROM shot_asset_ref_exclusions WHERE shot_id=?").get(f.shot.id)!.n, removed.length,
        "A separate connection must see the persisted decision, rather than a process-only cache");
    } finally { persisted.close(); }
    const jobsBefore = jobs();
    for (let round = 0; round < 3; round++) {
      repairCharacterAssetRefPairs();
      const issue = keyframeAssetCoverageIssue(getShot(f.shot.id)!);
      assert.deepEqual(ids(f.shot.id), kept, "Generation preflight and restart repair must preserve the user's removal");
      const excluded = [f.face, f.outfit, alternateFace, alternateOutfit, renamedCodeFace, renamedCodeOutfit]
        .filter(item => (removedTypes as readonly string[]).includes(item.itemType));
      assert(excluded.every(item => isShotAssetRefExcluded(f.shot.id, item)), "Same-identity variants must not bypass a manual removal");
      const resolved = resolveShotReferenceImages(f.shot.id);
      for (const capability of ["image", "video"]) {
        const plan = planShotReferences(f.shot.id, capability);
        assert(!plan.references.some(ref => excluded.some(item => item.id === ref.logicalId)), "Removed references must not reach either generation plan");
        if (kept.length) assert(plan.blocked.length > 0, "The required character pair must remain guarded, rather than silently approving a missing half");
      }
      assert(!resolved.references.some(ref => excluded.some(item => item.id === ref.logicalId)));
      if (!kept.length) assert(issue, "Removing every character reference does not waive the original visible-character coverage rule");
    }
    assert.equal(jobs(), jobsBefore, "Reference checks must not submit a paid or model job");
  }
});

test("未曾手动移除的单边挂载仍可自动配套，重复启动修复幂等", () => {
  const f = fixture(); f.mount(f.face.id);
  assert.equal(listShotAssetRefExclusions(f.shot.id).length, 0);
  assert.deepEqual(resolveShotReferenceImages(f.shot.id).references.map(ref => ref.logicalId).sort(), [f.face.id, f.outfit.id].sort());
  repairCharacterAssetRefPairs(); repairCharacterAssetRefPairs();
  assert.equal(keyframeAssetCoverageIssue(getShot(f.shot.id)!), null);
  assert.deepEqual(ids(f.shot.id), [f.face.id, f.outfit.id].sort());
  assert.deepEqual(resolveShotReferenceImages(f.shot.id).blocked, []);
  for (const capability of ["image", "video"]) assert.deepEqual(planShotReferences(f.shot.id, capability).blocked, []);
});

test("只有明确手动再挂可解除同身份该类型的排除，别镜和别剧不被传播", async () => {
  const f = fixture(); f.mount(f.face.id); const outfitRef = f.mount(f.outfit.id);
  const alternate = f.item("stage-outfit", "B", `${f.name}别名`, f.code);
  assert.equal((await remove(f.shot.id, outfitRef.id)).status, 200);
  const automatic = addShotAssetRef({ shotId: f.shot.id, itemId: alternate.id });
  assert.equal(automatic.ok, false, "The central insertion path cannot restore a removed variant automatically");
  assert(isShotAssetRefExcluded(f.shot.id, alternate));
  f.mount(f.face.id, f.sibling.id); f.mount(f.outfit.id, f.sibling.id);
  assert.deepEqual(listShotAssetRefExclusions(f.sibling.id), []);
  const foreign = fixture(); foreign.mount(foreign.face.id); foreign.mount(foreign.outfit.id);
  assert.deepEqual(listShotAssetRefExclusions(foreign.shot.id), []);
  const beforeCrossDrama = listShotAssetRefExclusions(f.shot.id);
  assert.equal((await manuallyMount(f.shot.id, foreign.outfit.id)).status, 409);
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), beforeCrossDrama, "A rejected cross-drama POST cannot clear the user's decision");
  assert.equal((await manuallyMount(f.shot.id, alternate.id)).status, 201);
  assert.equal(isShotAssetRefExcluded(f.shot.id, f.outfit), false);
  assert.equal(isShotAssetRefExcluded(f.shot.id, alternate), false);
  repairCharacterAssetRefPairs(); keyframeAssetCoverageIssue(getShot(f.shot.id)!);
  assert.deepEqual(ids(f.shot.id), [f.face.id, alternate.id].sort(), "The explicit new variant wins over the older approved companion");
  assert.deepEqual(ids(f.sibling.id), [f.face.id, f.outfit.id].sort());
});

test("错镜头、错引用或重复DELETE不新增或改写人工排除记录", async () => {
  const f = fixture(), ref = f.mount(f.face.id);
  assert.equal((await remove(f.sibling.id, ref.id)).status, 404);
  assert.equal((await remove(f.shot.id, "sar_not_present")).status, 404);
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), []);
  assert.deepEqual(listShotAssetRefExclusions(f.sibling.id), []);
  assert.equal((await remove(f.shot.id, ref.id)).status, 200);
  const receipt = listShotAssetRefExclusions(f.shot.id);
  assert.equal((await remove(f.shot.id, ref.id)).status, 404);
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), receipt);
});

test("删除及重新手挂中途失败均原子回滚，不留下半条排除或意外解禁", async () => {
  const f = fixture(), ref = f.mount(f.outfit.id);
  db.exec(`CREATE TRIGGER reject_manual_ref_delete BEFORE DELETE ON shot_asset_refs
    WHEN OLD.shot_id='${f.shot.id}' BEGIN SELECT RAISE(ABORT,'injected-manual-delete-failure'); END`);
  try {
    assert.throws(() => removeShotAssetRef(f.shot.id, ref.id, { source: "manual" }), /injected-manual-delete-failure/);
  } finally { db.exec("DROP TRIGGER reject_manual_ref_delete"); }
  assert.deepEqual(ids(f.shot.id), [f.outfit.id]);
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), []);
  assert.equal((await remove(f.shot.id, ref.id)).status, 200);
  const receipt = listShotAssetRefExclusions(f.shot.id);
  db.exec(`CREATE TRIGGER reject_manual_ref_insert BEFORE INSERT ON shot_asset_refs
    WHEN NEW.shot_id='${f.shot.id}' BEGIN SELECT RAISE(ABORT,'injected-manual-insert-failure'); END`);
  try {
    assert.throws(() => addShotAssetRef({ shotId: f.shot.id, itemId: f.outfit.id, source: "manual" }), /injected-manual-insert-failure/);
  } finally { db.exec("DROP TRIGGER reject_manual_ref_insert"); }
  assert.deepEqual(ids(f.shot.id), []);
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), receipt, "A failed reattach cannot consume the original manual exclusion");
});

test("内部替换删除不冒充用户移除，保留正常显式变体及自动配套能力", () => {
  const f = fixture(), ref = f.mount(f.face.id); f.mount(f.outfit.id);
  const replacement = f.item("identity-face", "B");
  assert.equal(removeShotAssetRef(f.shot.id, ref.id), true);
  assert.equal(addShotAssetRef({ shotId: f.shot.id, itemId: replacement.id }).ok, true);
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), []);
  repairCharacterAssetRefPairs();
  assert.equal(keyframeAssetCoverageIssue(getShot(f.shot.id)!), null);
  assert.deepEqual(ids(f.shot.id), [replacement.id, f.outfit.id].sort());
  assert(!planShotReferences(f.shot.id, "image").references.some(ref => ref.logicalId === f.face.id));
});

test("人工删除之后旧挂载回执失效，新自动分析也不能重建同实体来撤销决定", async () => {
  const f = fixture();
  // A single-shot episode keeps the report complete and avoids unrelated planning guards.
  run("DELETE FROM shots WHERE id=?", f.sibling.id);
  f.mount(f.face.id); const ref = f.mount(f.outfit.id);
  const output = JSON.stringify({ shots: [{ index: 1, characters: [f.name], locations: [], props: [] }], newEntities: [] });
  const old = planEpisodeMountingFromOutput(f.episode.id, output);
  assert(old.ok, old.ok ? undefined : old.error.message);
  assert.equal((await remove(f.shot.id, ref.id)).status, 200);
  const assetCount = listAssetItems({ dramaId: f.drama.id }).length, receipt = listShotAssetRefExclusions(f.shot.id);
  assert.throws(() => applyEpisodeMounting(old.plan), { code: "MOUNTING_INPUT_CHANGED" });
  const fresh = planEpisodeMountingFromOutput(f.episode.id, output);
  if (fresh.ok) assert.throws(() => applyEpisodeMounting(fresh.plan), "Fresh automatic plans must respect the manual exclusion too");
  assert.deepEqual(ids(f.shot.id), [f.face.id]);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, assetCount, "Rejected auto restoration cannot leave replacement draft assets behind");
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), receipt);
});

test("人工移除跨两个真实新进程持久保存：初始化及实际启动补挂不会恢复旧配套", async () => {
  const f = fixture(); f.mount(f.face.id); const ref = f.mount(f.outfit.id);
  assert.equal((await remove(f.shot.id, ref.id)).status, 200);
  const receipt = listShotAssetRefExclusions(f.shot.id), jobsBefore = jobs();
  const childSource = `
    globalThis.fetch = () => { throw new Error("External fetch forbidden in this restart fixture"); };
    const { db } = await import(${JSON.stringify(new URL("../db.ts", import.meta.url).href)});
    const { getShot } = await import(${JSON.stringify(new URL("../domain.ts", import.meta.url).href)});
    const refs = await import(${JSON.stringify(new URL("./shot-refs.ts", import.meta.url).href)});
    const { keyframeAssetCoverageIssue } = await import(${JSON.stringify(new URL("../pipeline/episode-pipeline.ts", import.meta.url).href)});
    const { planShotReferences } = await import(${JSON.stringify(new URL("../shots/reference-plan.ts", import.meta.url).href)});
    const { listShotAssetRefExclusions } = await import(${JSON.stringify(new URL("./asset-ref-exclusions.ts", import.meta.url).href)});
    try {
      refs.repairCharacterAssetRefPairs();
      const issue = keyframeAssetCoverageIssue(getShot(${JSON.stringify(f.shot.id)}));
      const plans = ["image", "video"].map(capability => {
        const plan = planShotReferences(${JSON.stringify(f.shot.id)}, capability);
        return { ids: plan.references.map(ref => ref.logicalId), blocked: plan.blocked.length };
      });
      console.log(JSON.stringify({ pid: process.pid,
        refs: refs.listShotAssetRefs(${JSON.stringify(f.shot.id)}).map(ref => ref.itemId).sort(),
        receipt: listShotAssetRefExclusions(${JSON.stringify(f.shot.id)}), issue, plans }));
    } finally { db.close(); }
  `;
  const pids = new Set<number>();
  for (let restart = 0; restart < 2; restart++) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", childSource], {
      cwd: dirname(directory), env: { ...process.env, KERNEL_DATA_DIR: directory,
        KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"), KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
        KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" },
      windowsHide: true, encoding: "utf8", timeout: 20_000, maxBuffer: 512_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!);
    assert.notEqual(result.pid, process.pid); pids.add(result.pid);
    assert.deepEqual(result.refs, [f.face.id]);
    assert.deepEqual(result.receipt, receipt, "Restart cannot consume or rewrite the manual decision");
    assert(result.issue, "The restart retains the missing visible-asset guard");
    for (const plan of result.plans) {
      assert(!plan.ids.includes(f.outfit.id));
      assert(plan.blocked > 0, "Removing one half must retain the required face/outfit blocker");
    }
  }
  assert.equal(pids.size, 2, "Both checks must initialize in separate OS processes");
  assert.equal(jobs(), jobsBefore);
});

test("人工排除的新增、语义更新和清除均更新输入及显示版本，回滚原子且别镜别剧不失效", () => {
  const f = fixture(), foreign = fixture();
  const scope = (key: string) => get<{ version: number }>("SELECT version FROM scheduling_scope_revision WHERE scope=?", key)?.version ?? 0;
  const versions = () => ({
    input: get<{ version: number }>("SELECT version FROM scheduling_input_revision WHERE id=1")!.version,
    shot: scope(`shot:${f.shot.id}`), drama: scope(`drama:${f.drama.id}`),
    display: scope(`display-episode:${f.episode.id}`), row: scope(`row:shot_asset_ref_exclusions:${f.shot.id}:${f.outfit.id}`),
    sibling: scope(`shot:${f.sibling.id}`), foreignDrama: scope(`drama:${foreign.drama.id}`),
    foreignDisplay: scope(`display-episode:${foreign.episode.id}`),
  });
  const changed = (before: ReturnType<typeof versions>, after: ReturnType<typeof versions>) => {
    for (const key of ["input", "shot", "drama", "display", "row"] as const) assert(after[key] > before[key], `${key} revision must reject stale async receipts`);
    for (const key of ["sibling", "foreignDrama", "foreignDisplay"] as const) assert.equal(after[key], before[key], `${key} must remain scoped`);
  };
  const before = versions();
  recordShotAssetRefExclusion(f.shot.id, f.outfit);
  changed(before, versions());
  const recorded = versions(), receipt = listShotAssetRefExclusions(f.shot.id);
  db.exec("SAVEPOINT manual_exclusion_rollback_test");
  try {
    clearShotAssetRefExclusions(f.shot.id, f.outfit);
    changed(recorded, versions());
  } finally { db.exec("ROLLBACK TO manual_exclusion_rollback_test; RELEASE manual_exclusion_rollback_test"); }
  assert.deepEqual(versions(), recorded, "All revision triggers must share the business transaction rollback");
  assert.deepEqual(listShotAssetRefExclusions(f.shot.id), receipt);
  const other = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    const beforeUpdate = versions();
    other.prepare("UPDATE shot_asset_ref_exclusions SET entity_name=? WHERE shot_id=? AND item_id=?")
      .run(`${f.name}外部连接别名`, f.shot.id, f.outfit.id);
    changed(beforeUpdate, versions());
    const beforeDelete = versions();
    other.prepare("DELETE FROM shot_asset_ref_exclusions WHERE shot_id=? AND item_id=?").run(f.shot.id, f.outfit.id);
    changed(beforeDelete, versions());
    assert.deepEqual(listShotAssetRefExclusions(f.shot.id), []);
    assert.equal(isShotAssetRefExcluded(f.shot.id, f.outfit), false);
  } finally { other.close(); }
});

test("人工移除仍在可见剧情内的资产后，真实手动生图及重复重试在入队前返回明确冲突", async () => {
  const f = fixture(); f.mount(f.face.id); const ref = f.mount(f.outfit.id);
  assert.equal((await remove(f.shot.id, ref.id)).status, 200);
  const before = { jobs: jobs(), assetCount: listAssetItems({ dramaId: f.drama.id }).length,
    receipt: listShotAssetRefExclusions(f.shot.id) };
  for (let retry = 0; retry < 2; retry++) {
    const response = await api.request(`/shots/${f.shot.id}/generate`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ capability: "image", profileId: "must-not-resolve-an-adapter" }),
    });
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "REF_MANUALLY_REMOVED");
    assert.equal(jobs(), before.jobs, "Each retry must fail before creating or dispatching a model job");
    assert.equal(listAssetItems({ dramaId: f.drama.id }).length, before.assetCount);
    assert.deepEqual(listShotAssetRefExclusions(f.shot.id), before.receipt);
    assert.deepEqual(ids(f.shot.id), [f.face.id]);
  }
});

test("驳回修复不会用同名、新造型或已登记别名补建草稿绕过人工移除", async () => {
  for (const proposal of ["canonical", "same-code-variant", "registered-alias"] as const) {
    const f = fixture(); f.mount(f.face.id); const ref = f.mount(f.outfit.id);
    const alias = `${f.name}已登记别名`;
    for (const item of [f.face, f.outfit]) run("UPDATE asset_items SET spec_json=? WHERE id=?",
      JSON.stringify({ continuity: { aliases: [alias], distinctFrom: [], locks: [] } }), item.id);
    const alternate = f.item("stage-outfit", "B", `${f.name}另一称呼`, f.code);
    assert.equal((await remove(f.shot.id, ref.id)).status, 200);
    const before = { assetIds: listAssetItems({ dramaId: f.drama.id }).map(item => item.id).sort(),
      receipt: listShotAssetRefExclusions(f.shot.id), jobs: jobs() };
    const gap = { kind: "character" as const,
      name: proposal === "registered-alias" ? alias : proposal === "same-code-variant" ? alternate.entityName : f.name,
      visual: "沿用剧情确认的人物面部及完整服装", reason: "既有审核回执提出补齐人物",
      ...(proposal === "same-code-variant" ? { matchedItemId: alternate.id } : {}) };
    for (let retry = 0; retry < 2; retry++) {
      const result = applyRejectionAssetCooperation(f.shot.id, [gap]);
      assert.equal(result.complete, false, proposal);
      assert.equal(result.createdItems, 0, proposal);
      assert.equal(result.addedRefs, 0, proposal);
      assert.equal(result.skipped.length, 1, proposal);
      assert.deepEqual(listAssetItems({ dramaId: f.drama.id }).map(item => item.id).sort(), before.assetIds, proposal);
      assert.deepEqual(ids(f.shot.id), [f.face.id], proposal);
      assert.deepEqual(listShotAssetRefExclusions(f.shot.id), before.receipt, proposal);
      assert.equal(jobs(), before.jobs, proposal);
    }
  }
});

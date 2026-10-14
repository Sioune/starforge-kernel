import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-character-label-batch-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_BGM_DIR = join(directory, "bgm");
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = join(directory, "posters");
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db, run } = await import("../db.ts");
const { saveCharacterLabelBatch, listCharacterLabels, upsertCharacterLabel } = await import("./character-labels.ts");
const { api } = await import("../api.ts");
const { performanceSnapshot } = await import("../performance/metrics.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const at = "2026-10-14T01:00:00.000Z";
run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES('dra_labels','人物保存测试',?,?)", at, at);
run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES('dra_foreign','其他项目',?,?)", at, at);
run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES('eps_labels','dra_labels','E01','第一集',1,?,?)", at, at);
const clips = Array.from({ length: 100 }, (_, index) => ({ id: `acl_${index}`, shotId: `sht_${index}`, assetId: `ast_${index}`,
  sourceInMs: 0, sourceOutMs: 1000, speed: 1 }));
run("INSERT INTO assemblies(id,episode_id,title,edl_json,created_at,updated_at) VALUES('asm_labels','eps_labels','总装',?,?,?)", JSON.stringify({ version: 1, clips }), at, at);
for (let index = 0; index < 68; index++) assert.ok(upsertCharacterLabel("dra_labels", { characterName: `人物${index}`, sortOrder: index }).ok);
const baseline = listCharacterLabels("dra_labels");
const first = baseline[0]!, second = baseline[1]!;
const foreign = upsertCharacterLabel("dra_foreign", { characterName: "其他项目人物" }); assert.ok(foreign.ok);
const snapshot = () => listCharacterLabels("dra_labels");
const changes = () => db.prepare("SELECT total_changes() AS n").get()!.n;
const request = (body: unknown) => api.request("/assemblies/asm_labels/character-labels/batch", {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

test("actual label GET bypasses a 100-clip assembly and remains read-only", async () => {
  const before = changes();
  const response = await api.request("/assemblies/asm_labels/character-labels");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).labels.length, 68);
  assert.equal(changes(), before);
  const metric = performanceSnapshot().api.find(row => row.route === "GET /assemblies/:id/character-labels")!;
  assert.equal(metric.sqlP95, 2, "only identity and labels; no clip, render, history or filesystem projection");
  assert.equal((await api.request("/assemblies/asm_missing/character-labels")).status, 404);
});

test("one edited label uses one atomic batch and leaves all other label revisions untouched", async () => {
  const before = snapshot();
  const response = await request({ labels: [{ id: first.id, subtitle: "只改这一条" }], expectedUpdatedAt: { [first.id]: first.updatedAt } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.saved, 1); assert.equal(result.labels.length, 68);
  assert.equal(result.labels.find((label: { id: string }) => label.id === first.id).subtitle, "只改这一条");
  const afterSave = snapshot();
  assert.deepEqual(afterSave.filter(label => label.id !== first.id), before.filter(label => label.id !== first.id));
  assert.ok(afterSave.find(label => label.id === first.id)!.updatedAt > first.updatedAt);
  const metric = performanceSnapshot().api.find(row => row.route === "PATCH /assemblies/:id/character-labels/batch")!;
  assert.ok(metric.sqlP95 <= 10, `unexpected full assembly work: ${metric.sqlP95}`);
});

test("stale, foreign and duplicate edits reject without changing any label", async () => {
  for (const body of [
    { labels: [{ id: first.id, subtitle: "旧页面覆盖" }], expectedUpdatedAt: { [first.id]: first.updatedAt } },
    { labels: [{ id: foreign.label.id, subtitle: "跨项目覆盖" }], expectedUpdatedAt: { [foreign.label.id]: foreign.label.updatedAt } },
    { labels: [{ id: second.id }, { id: second.id }], expectedUpdatedAt: { [second.id]: second.updatedAt } },
  ]) {
    const before = snapshot(), response = await request(body);
    assert.ok([400, 409].includes(response.status)); assert.deepEqual(snapshot(), before);
  }
});

test("final duplicate names are validated before writes and legal name swaps commit together", () => {
  let current = snapshot(); const a = current.find(label => label.id === first.id)!, b = current.find(label => label.id === second.id)!;
  const duplicate = saveCharacterLabelBatch("dra_labels", { labels: [{ id: a.id, characterName: b.characterName }], expectedUpdatedAt: { [a.id]: a.updatedAt } });
  assert.equal(duplicate.ok, false); assert.deepEqual(snapshot(), current);
  const swapped = saveCharacterLabelBatch("dra_labels", { labels: [{ id: a.id, characterName: b.characterName }, { id: b.id, characterName: a.characterName }],
    expectedUpdatedAt: { [a.id]: a.updatedAt, [b.id]: b.updatedAt } });
  assert.ok(swapped.ok);
  current = snapshot();
  assert.equal(current.find(label => label.id === a.id)!.characterName, b.characterName);
  assert.equal(current.find(label => label.id === b.id)!.characterName, a.characterName);
});

test("failure after the first update rolls the entire batch back", () => {
  const before = snapshot(), a = before.find(label => label.id === first.id)!, b = before.find(label => label.id === second.id)!;
  db.exec(`CREATE TEMP TRIGGER reject_label_test BEFORE UPDATE ON character_labels WHEN NEW.subtitle='force failure'
    BEGIN SELECT RAISE(ABORT,'isolated forced failure'); END`);
  try {
    assert.throws(() => saveCharacterLabelBatch("dra_labels", {
      labels: [{ id: a.id, subtitle: "必须回滚" }, { id: b.id, subtitle: "force failure" }],
      expectedUpdatedAt: { [a.id]: a.updatedAt, [b.id]: b.updatedAt },
    }), /isolated forced failure/);
    assert.deepEqual(snapshot(), before);
  } finally { db.exec("DROP TRIGGER reject_label_test"); }
});

test("invalid/missing shape and empty batch have bounded deterministic outcomes", async () => {
  for (const body of [null, {}, { labels: "bad" }, { labels: [null] }, { labels: Array.from({ length: 501 }, () => ({ id: "x" })) }]) {
    assert.equal((await request(body)).status, 400);
  }
  const before = snapshot(), result = saveCharacterLabelBatch("dra_labels", { labels: [], expectedUpdatedAt: {} });
  assert.ok(result.ok); assert.equal(result.saved, 0); assert.deepEqual(snapshot(), before);
});

test("non-text, non-boolean and invalid numeric edits cannot silently corrupt a label", async () => {
  for (const patch of [{ subtitle: {} }, { characterName: 12 }, { enabled: "false" }, { holdMs: "3" },
    { fadeMs: null }, { styleId: "unknown-style" }, { anchor: "unknown-position" }]) {
    const before = snapshot(), current = before.find(label => label.id === first.id)!;
    const response = await request({ labels: [{ id: first.id, ...patch }], expectedUpdatedAt: { [first.id]: current.updatedAt } });
    assert.equal(response.status, 400); assert.deepEqual(snapshot(), before);
  }
});

test("compatible name-based save advances the revision even when the saved clock is ahead", () => {
  const current = snapshot().find(label => label.id === first.id)!;
  const version = new Date(Date.now() + 2000).toISOString();
  run("UPDATE character_labels SET updated_at=? WHERE id=?", version, current.id);
  const result = upsertCharacterLabel("dra_labels", { characterName: current.characterName, subtitle: "另一窗口按姓名保存" });
  assert.ok(result.ok);
  assert.ok(result.label.updatedAt > version);
  const before = snapshot();
  const stale = saveCharacterLabelBatch("dra_labels", {
    labels: [{ id: current.id, subtitle: "旧版本不得覆盖" }], expectedUpdatedAt: { [current.id]: version },
  });
  assert.equal(stale.ok, false); assert.equal(stale.conflict, true); assert.deepEqual(snapshot(), before);
});

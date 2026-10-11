import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-cognition-natural-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db } = await import("../db.ts");
const { cognitionBriefForEpisode, shotCognitionPromptBlock, buildEpisodeCognitionPlan } = await import("./character-cognition.ts");
const now = new Date().toISOString();
db.prepare("INSERT INTO dramas (id,title,created_at,updated_at) VALUES (?,?,?,?)").run("dra_nat", "对白自然度", now, now);
db.prepare("INSERT INTO episodes (id,drama_id,code,title,ord,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
  .run("ep_nat", "dra_nat", "E01", "陌生来客", 1, now, now);
const legacyTask = {
  characterName: "苏昭宁", type: "reinforce" as const, priority: "primary" as const,
  audienceTakeaway: "再次用苏昭宁的姓名巩固识别。", recognitionCue: "必要时称呼姓名。",
  familiarityBefore: 1.2, familiarityAfter: 1.9,
};
const legacyPlan = {
  version: "character-cognition-v1", episodeId: "ep_nat", episodeCode: "E01", enabled: true,
  sourceHash: "old-hash", generatedAt: now,
  characters: [
    { characterName: "苏昭宁", roleTier: "main", familiarityBefore: 0, familiarityAfter: 1.2, appearanceCount: 1, firstShotCode: "SH001" },
    { characterName: "谢沉渊", roleTier: "supporting", familiarityBefore: 1.2, familiarityAfter: 1.9, appearanceCount: 1, firstShotCode: "SH001" },
  ], shots: [], qc: { mode: "advisory", status: "pass", issues: [] },
};
db.prepare("INSERT INTO episode_cognition_plans (episode_id,enabled,source_hash,plan_json,qc_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
  .run("ep_nat", 1, "old-hash", JSON.stringify(legacyPlan), JSON.stringify(legacyPlan.qc), now, now);
after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("legacy enabled plans receive current natural dialogue rules without updating stored rows", () => {
  const before = db.prepare("SELECT * FROM episode_cognition_plans").all();
  const brief = cognitionBriefForEpisode("ep_nat")!;
  assert.equal(brief.version, "character-cognition-v2");
  assert.match(brief.directives[0].audienceGoal, /不强制新增自报姓名/);
  assert.match(brief.directives[1].audienceGoal, /不重复姓名职务介绍/);
  assert.deepEqual(db.prepare("SELECT * FROM episode_cognition_plans").all(), before);
});

test("legacy shot tasks cannot force newly inserted speech or generated name card lettering", () => {
  const shot = { focusCharacters: ["苏昭宁"], cognitionTasks: [legacyTask] };
  const before = JSON.stringify(shot);
  const prompt = shotCognitionPromptBlock(shot);
  assert.match(prompt, /既有对白逐字保留，不为认知任务额外补台词/);
  assert.match(prompt, /dialogue\.line.*允许自然/);
  assert.match(prompt, /关键帧不得生成名片文字/);
  assert.equal(JSON.stringify(shot), before);
  assert.equal(shotCognitionPromptBlock({ focusCharacters: [], cognitionTasks: [] }), "");
});

test("disabled plans remain disabled without creating or updating cognition data", () => {
  db.prepare("UPDATE episode_cognition_plans SET enabled=0 WHERE episode_id=?").run("ep_nat");
  assert.equal(cognitionBriefForEpisode("ep_nat"), undefined);
  db.prepare("UPDATE episode_cognition_plans SET enabled=1 WHERE episode_id=?").run("ep_nat");
});

test("new plans reinforce observable action rather than mandatory spoken naming", () => {
  db.prepare("INSERT INTO asset_items (id,drama_id,uid,kind,category,entity_name,item_type,title,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run("item_nat", "dra_nat", "C-01", "character", "character-main", "苏昭宁", "identity-face", "苏昭宁", now, now);
  for (let index = 1; index <= 2; index += 1) {
    db.prepare("INSERT INTO shots (id,episode_id,code,title,ord,prompt,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(`sht_nat${index}`, "ep_nat", `SH00${index}`, "寻找父亲", index, "苏昭宁走向书桌并拿起信件。", now, now);
  }
  const plan = buildEpisodeCognitionPlan("ep_nat");
  assert.equal(plan.version, "character-cognition-v2");
  assert.equal(plan.shots[0].tasks[0].type, "introduce");
  assert.match(plan.shots[0].tasks[0].recognitionCue, /已确认职务/);
  assert.equal(plan.shots[1].tasks[0].type, "reinforce");
  assert.match(plan.shots[1].tasks[0].audienceTakeaway, /不重复自报姓名或职务/);
});

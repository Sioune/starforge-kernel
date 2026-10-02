import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-character-labels-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db } = await import("../db.ts");
const { ensureCharacterLabels, listCharacterLabels } = await import("./character-labels.ts");
const { generateAssemblySubtitles, getAssemblySubtitleTrack } = await import("./subtitles.ts");

const now = new Date().toISOString();
db.exec(`
  INSERT INTO dramas (id,title,created_at,updated_at) VALUES ('dra_cl','角色标注测试剧','${now}','${now}');
  INSERT INTO episodes (id,drama_id,code,title,ord,created_at,updated_at)
    VALUES ('ep_cl','dra_cl','E01','第一集',1,'${now}','${now}');
  INSERT INTO shots (id,episode_id,code,title,ord,created_at,updated_at,focus_characters_json,spec_json)
    VALUES ('sht_cl1','ep_cl','SH001','开场',1,'${now}','${now}','["林见星"]','{}'),
           ('sht_cl2','ep_cl','SH002','配角登场',2,'${now}','${now}','["林见星","段魁"]','{}');
  INSERT INTO assemblies (id,episode_id,title,status,edl_json,canvas_width,canvas_height,fps,created_at,updated_at)
    VALUES ('asm_cl','ep_cl','第一集总装','draft','{"version":1,"clips":[]}','1080','1440',24,'${now}','${now}');
  INSERT INTO character_cognition_profiles (id,drama_id,character_name,role_tier,identity_hook,created_at,updated_at)
    VALUES ('ccp_cl1','dra_cl','林见星','main','','${now}','${now}'),
           ('ccp_cl2','dra_cl','段魁','supporting','','${now}','${now}');
`);

db.prepare("UPDATE assemblies SET edl_json=? WHERE id='asm_cl'").run(JSON.stringify({
  version: 1,
  clips: [
    { id: "clip1", shotId: "sht_cl1", assetId: "ast_1", sourceInMs: 0, sourceOutMs: 10_000, transitionIn: { type: "cut" }, audioEnabled: true, speed: 1 },
    { id: "clip2", shotId: "sht_cl2", assetId: "ast_2", sourceInMs: 0, sourceOutMs: 10_000, transitionIn: { type: "cut" }, audioEnabled: true, speed: 1 },
  ],
}));
const edlJson = (db.prepare("SELECT edl_json AS v FROM assemblies WHERE id='asm_cl'").get() as { v: string }).v;
const edlHash = createHash("sha256").update(edlJson).digest("hex");
const masterPath = join(testDataDir, "master.mp4");
writeFileSync(masterPath, "fake-master");
db.prepare(
  "INSERT INTO assembly_renders (id,assembly_id,status,output_path,source_edl_hash,created_at) VALUES (?,?,?,?,?,?)",
).run("rnd_cl", "asm_cl", "succeeded", masterPath, edlHash, now);
const { assemblyRenderInputVersion } = await import("./render-input-version.ts");
db.prepare("UPDATE assembly_renders SET source_input_version=? WHERE id='rnd_cl'").run(assemblyRenderInputVersion("asm_cl")!);

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("按角色圣经补齐人物标注，只写入项目里真实存在的角色", () => {
  const result = ensureCharacterLabels("dra_cl");
  assert.equal(result.ok, true);
  assert.equal(result.created, 2, "只应补出项目里存在的林见星与段魁");
  const labels = listCharacterLabels("dra_cl");
  assert.equal(labels.length, 2);
  assert.equal(labels.find((l) => l.characterName === "林见星")?.subtitle, "危机供应链工程师");
  assert.equal(labels.find((l) => l.characterName === "段魁")?.subtitle, "锈星管制官");

  const again = ensureCharacterLabels("dra_cl");
  assert.equal(again.ok, true);
  assert.equal(again.created, 0, "重复执行不应重复写入");
  assert.equal(listCharacterLabels("dra_cl").length, 2);
});

test("首次出场插入人物标注，并在 ASS 里输出定位与淡入淡出", () => {
  const generated = generateAssemblySubtitles("asm_cl");
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  const track = getAssemblySubtitleTrack("asm_cl");
  assert.ok(track);
  const characterCues = track!.cues.filter((cue) => cue.kind === "character");
  assert.equal(characterCues.length, 2, "林见星只标一次，段魁首次登场再标一次");
  assert.equal(characterCues[0]!.speaker, "林见星");
  assert.equal(characterCues[0]!.text, "危机供应链工程师");
  assert.equal(characterCues[0]!.anchor, "bottom-left");
  assert.equal(characterCues[1]!.speaker, "段魁");
  assert.ok(characterCues[0]!.startMs < characterCues[1]!.startMs);

  const row = (db.prepare("SELECT ass_path AS v FROM assembly_subtitle_tracks WHERE assembly_id='asm_cl'").get() as { v: string }).v;
  const ass = readFileSync(row, "utf8");
  assert.match(ass, /Style: Character-card-dark/u, "缺少人物标注样式");
  assert.match(ass, /Style: Character-tech-cyan/u, "四种样式都应可用");
  assert.match(ass, /\\fad\(400,400\)/u, "缺少淡入淡出");
  assert.match(ass, /\\an1\\pos\(\d+,\d+\)/u, "缺少九宫格定位");
  assert.match(ass, /林见星/u, "缺少人物姓名");
  assert.match(ass, /危机供应链工程师/u, "缺少人物职务");
  assert.match(ass, /\\N/u, "缺少两行名片的换行标记");
});

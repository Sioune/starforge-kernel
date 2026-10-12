import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-character-labels-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db } = await import("../db.ts");
const { characterLabelCandidates, characterLabelSubtitle, ensureCharacterLabels, listCharacterLabels, upsertCharacterLabel, deleteCharacterLabel } = await import("./character-labels.ts");
const { generateAssemblySubtitles, getAssemblySubtitleTrack, syncCharacterLabelCues, saveAssemblySubtitles } = await import("./subtitles.ts");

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
for (const [id, name, position] of [["ait_cl1", "林见星", "女主｜28岁｜危机供应链工程师"], ["ait_cl2", "段魁", "45岁｜锈星管制官"]]) {
  db.prepare("INSERT INTO asset_items(id,drama_id,kind,entity_name,item_type,title,spec_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id!, "dra_cl", "character", name!, "identity-face", name!, JSON.stringify({ 定位: position }), now, now);
}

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

function drama(id: string) {
  db.prepare("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)").run(id, id, now, now);
}
function asset(id: string, dramaId: string, name: string, spec: unknown, category = "character-main", status = "approved") {
  db.prepare("INSERT INTO asset_items(id,drama_id,kind,entity_name,item_type,title,spec_json,category,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, dramaId, "character", name, "identity-face", name, JSON.stringify(spec), category, status, now, now);
}

test("通用角色圣经支持任意剧、同名角色隔离、变体去重并保留人工修改", () => {
  drama("dra_generic_a"); drama("dra_generic_b");
  asset("ait_ga1", "dra_generic_a", "林岚", { 职务: "舰长" });
  asset("ait_ga2", "dra_generic_a", "林岚", { 职务: "舰长" });
  asset("ait_gb", "dra_generic_b", "林岚", { occupation: "医师" });
  assert.equal(ensureCharacterLabels("dra_generic_a").created, 1);
  assert.equal(ensureCharacterLabels("dra_generic_b").created, 1);
  const label = listCharacterLabels("dra_generic_a")[0]!;
  assert.equal(label.subtitle, "舰长");
  assert.equal(listCharacterLabels("dra_generic_b")[0]!.subtitle, "医师");
  upsertCharacterLabel("dra_generic_a", { id: label.id, subtitle: "用户确认的身份", enabled: false, anchor: "top-right", holdMs: 5200 });
  asset("ait_ga3", "dra_generic_a", "江云", { jobTitle: "导航员" });
  assert.equal(ensureCharacterLabels("dra_generic_a").created, 1);
  assert.deepEqual(listCharacterLabels("dra_generic_a").find(l => l.id === label.id), { ...label, subtitle: "用户确认的身份", enabled: false, anchor: "top-right", holdMs: 5200, updatedAt: listCharacterLabels("dra_generic_a").find(l => l.id === label.id)!.updatedAt });
  assert.equal(ensureCharacterLabels("dra_generic_a").created, 0);
});

test("凤阙身份短句读取实际职务，外观和未经确认身份保持空白", () => {
  for (const [name, identity, expected] of [
    ["苏昭宁", "苏昭宁，23岁，镇国侯嫡女。稳定身份核心为冷艳。", "镇国侯嫡女"],
    ["谢沉渊", "谢沉渊是青年至壮年之间的成年男性摄政王；面部骨相清峻成熟。", "摄政王"],
    ["萧承煜", "萧承煜，古装权谋剧中的当朝太子，年龄约二十七八岁。", "当朝太子"],
    ["青禾", "青禾是苏昭宁身边的年轻侍女；稳定身份定位为面容清秀。", "苏昭宁身边的年轻侍女"],
    ["江云", "江云的正式人物资产，是跨镜识别的唯一身份来源。", ""],
    ["江云", "江云，五官端正，脸型瘦削。", ""],
    ["江云", "江云不是舰长。", ""],
    ["江云", "江云身份未知。", ""],
    ["江云", "其他人是舰长。", ""],
  ]) assert.equal(characterLabelSubtitle(name!, { aiDesignBrief: { visualIdentity: identity } }), expected);
  assert.equal(characterLabelSubtitle("Alice", { occupation: "Chief engineer" }), "Chief engineer");
});

test("无认知档案时从分镜焦点、说话人与导入名单发现角色，忽略坏数据和旁白", () => {
  drama("dra_roster");
  db.prepare("INSERT INTO episodes(id,drama_id,code,title,ord,source_script,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
    .run("ep_roster", "dra_roster", "E01", "新剧", 1, "【项目具名角色（仅用于姓名对应）】顾雪、周舟\n原文", now, now);
  db.prepare("INSERT INTO shots(id,episode_id,code,title,ord,focus_characters_json,spec_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run("sht_roster", "ep_roster", "SH001", "开场", 1, '["顾雪","旁白",{}]', JSON.stringify({ dialogue: [{ speaker: "林岚" }, { speaker: "画外音" }] }), now, now);
  db.prepare("INSERT INTO shots(id,episode_id,code,title,ord,focus_characters_json,spec_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run("sht_roster_bad", "ep_roster", "SH002", "坏数据", 2, "null", '{"dialogue":{}}', now, now);
  assert.deepEqual(characterLabelCandidates("dra_roster").map(l => l.characterName).sort(), ["周舟", "林岚", "顾雪"]);
  assert.equal(ensureCharacterLabels("dra_roster").created, 3);
  assert(listCharacterLabels("dra_roster").every(l => l.subtitle === ""));
  assert.equal(listCharacterLabels("dra_roster").find(l => l.characterName === "林岚")!.enabled, false, "没有人物出场依据的说话人不能自动作为人物烧录");
});

test("一次性与群像默认关闭，归档资产不新增，补齐不创建生成任务或更改资产", () => {
  drama("dra_groups");
  asset("ait_extra", "dra_groups", "信使", {}, "character-one-off");
  asset("ait_archived", "dra_groups", "旧角色", {}, "character-main", "archived");
  asset("ait_guards", "dra_groups", "近卫", { aiDesignBrief: { visualIdentity: "近卫为成年男性侍卫群像。" } }, "character-supporting");
  db.prepare("INSERT INTO character_cognition_profiles(id,drama_id,character_name,role_tier,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run("ccp_groups", "dra_groups", "人群", "group", now, now);
  const before = db.prepare("SELECT * FROM asset_items ORDER BY id").all();
  const jobs = db.prepare("SELECT COUNT(*) AS n FROM jobs").get();
  assert.equal(ensureCharacterLabels("dra_groups").created, 3);
  assert(listCharacterLabels("dra_groups").every(l => !l.enabled));
  assert.deepEqual(db.prepare("SELECT * FROM asset_items ORDER BY id").all(), before);
  assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM jobs").get(), jobs);
});

test("手动新增改名删除及重复姓名校验不跨项目覆盖", () => {
  drama("dra_manual");
  const a = upsertCharacterLabel("dra_manual", { characterName: "顾雪" }); assert(a.ok);
  const b = upsertCharacterLabel("dra_manual", { characterName: "林岚" }); assert(b.ok);
  assert.equal(upsertCharacterLabel("dra_manual", { characterName: "林岚", subtitle: "错误覆盖", createOnly: true }).ok, false);
  assert.equal(listCharacterLabels("dra_manual").find(l => l.id === b.label.id)!.subtitle, "");
  assert.equal(upsertCharacterLabel("dra_manual", { id: a.label.id, characterName: "林岚" }).ok, false);
  assert.equal(upsertCharacterLabel("dra_generic_b", { id: a.label.id, subtitle: "坏写入" }).ok, false);
  const renamed = upsertCharacterLabel("dra_manual", { id: a.label.id, characterName: "顾霜", subtitle: "船医" }); assert(renamed.ok);
  assert.equal(renamed.label.characterName, "顾霜");
  assert.equal(deleteCharacterLabel(b.label.id).ok, true);
  assert.equal(listCharacterLabels("dra_manual").length, 1);
});

test("无职务姓名名片可保存和烧录，同镜同位置错开，每集独立首次标注", () => {
  const labels = listCharacterLabels("dra_cl");
  const lin = labels.find(l => l.characterName === "林见星")!;
  upsertCharacterLabel("dra_cl", { id: lin.id, subtitle: "" });
  upsertCharacterLabel("dra_cl", { characterName: "新人物", subtitle: "" });
  db.prepare("UPDATE shots SET focus_characters_json=? WHERE id='sht_cl1'").run('["林见星","新人物"]');
  const result = syncCharacterLabelCues("asm_cl"); assert(result.ok);
  const cues = result.track.cues.filter(c => c.kind === "character");
  assert.equal(cues.length, 3);
  assert.equal(cues.find(c => c.speaker === "林见星")!.text, "");
  assert(cues[1]!.startMs >= cues[0]!.endMs);
  const saved = saveAssemblySubtitles("asm_cl", { cues: result.track.cues }); assert(saved.ok);
  assert.equal(saved.track.cues.filter(c => c.kind === "character").length, 3);
  const paths = db.prepare("SELECT ass_path,srt_path FROM assembly_subtitle_tracks WHERE assembly_id=?").get("asm_cl") as { ass_path: string; srt_path: string };
  const ass = readFileSync(paths.ass_path, "utf8");
  assert.match(ass, /林见星/u); assert.match(ass, /新人物/u);
  assert.doesNotMatch(readFileSync(paths.srt_path, "utf8"), /新人物/u);
  const clone = db.prepare("SELECT * FROM assemblies WHERE id='asm_cl'").get() as Record<string, unknown>;
  db.prepare("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run("ep_cl2", "dra_cl", "E02", "第二集", 2, now, now);
  db.prepare("INSERT INTO assemblies(id,episode_id,title,edl_json,created_at,updated_at) VALUES(?,?,?,?,?,?)").run("asm_cl2", "ep_cl2", "第二集总装", String(clone.edl_json), now, now);
  db.prepare("INSERT INTO assembly_renders(id,assembly_id,status,output_path,source_edl_hash,source_input_version,created_at) VALUES(?,?,?,?,?,?,?)")
    .run("rnd_cl2", "asm_cl2", "succeeded", masterPath, edlHash, assemblyRenderInputVersion("asm_cl2")!, now);
  const next = generateAssemblySubtitles("asm_cl2"); assert(next.ok);
  assert.equal(next.track.cues.filter(c => c.kind === "character" && c.speaker === "林见星").length, 1);
});

test("极短首次镜头不消耗名片，后续出场补上；480P长职务换行并缩放", () => {
  const label = listCharacterLabels("dra_cl").find(l => l.characterName === "林见星")!;
  upsertCharacterLabel("dra_cl", { id: label.id, subtitle: "负责远航飞船动力系统和维护调度及紧急情况下设备抢修工作的工程师", anchor: "top-left" });
  const edl = JSON.parse(edlJson);
  edl.clips[0].sourceOutMs = 500;
  db.prepare("UPDATE assemblies SET edl_json=?,canvas_width=480,canvas_height=640 WHERE id='asm_cl2'").run(JSON.stringify(edl));
  // Exercise first generation for this new EDL, rather than replacing authored card timings.
  db.prepare("UPDATE assembly_subtitle_tracks SET cues_json='[]' WHERE assembly_id='asm_cl2'").run();
  const result = syncCharacterLabelCues("asm_cl2"); assert(result.ok);
  const cue = result.track.cues.find(c => c.kind === "character" && c.speaker === "林见星");
  assert(cue); assert.equal(cue.shotCode, "SH002"); assert(cue.startMs >= 500);
  const {ass_path} = db.prepare("SELECT ass_path FROM assembly_subtitle_tracks WHERE assembly_id='asm_cl2'").get() as {ass_path:string};
  const line = readFileSync(ass_path, "utf8").split("\n").find(l => l.includes("林见星"))!;
  assert.match(line, /\\fs26/u, "480P名片应按画幅缩放姓名字号");
  assert(line.split("\\N").length >= 3, "长职务应该换行，不越出画面");
});

test("古装项目新增默认宣纸，旧样式保留，并可切换保存墨金", () => {
  drama("dra_ancient");
  db.prepare("UPDATE dramas SET production_contract_json=? WHERE id=?").run('{"genre":"真人古装权谋剧"}', "dra_ancient");
  asset("ait_ancient", "dra_ancient", "苏昭宁", { 职务: "镇国侯嫡女" });
  const seeded = ensureCharacterLabels("dra_ancient"); assert(seeded.ok);
  assert.equal(seeded.labels[0]!.styleId, "ink-scroll");
  const selected = upsertCharacterLabel("dra_ancient", { id: seeded.labels[0]!.id, styleId: "imperial-gold" }); assert(selected.ok);
  assert.equal(selected.label.styleId, "imperial-gold");
  assert.equal(ensureCharacterLabels("dra_ancient").labels![0]!.styleId, "imperial-gold");
});

test("两款古装样式输出原生矢量边框、专用字体、展开与淡出，旧科技样式仍保留", () => {
  for (const styleId of ["ink-scroll", "imperial-gold"] as const) {
    const label = listCharacterLabels("dra_cl").find(l => l.characterName === "林见星")!;
    upsertCharacterLabel("dra_cl", { id: label.id, styleId, anchor: "top-left" });
    const result = syncCharacterLabelCues("asm_cl2"); assert(result.ok);
    assert.equal(result.track.cues.find(c => c.kind === "character" && c.speaker === "林见星")!.styleId, styleId);
    const {ass_path} = db.prepare("SELECT ass_path FROM assembly_subtitle_tracks WHERE assembly_id='asm_cl2'").get() as {ass_path:string};
    const ass = readFileSync(ass_path, "utf8");
    assert.match(ass, /Style: Character-tech-cyan/u);
    assert.match(ass, /\\p1/u); assert.match(ass, /\\t\(0,400,\\clip/u); assert.match(ass, /\\fad\(400,400\)/u);
    assert.match(ass, /\\fnSimSun/u);
    if (styleId === "ink-scroll") assert.match(ass, /\\fnKaiTi/u);
    assert(ass.split("\n").filter(line => line.startsWith("Dialogue:") && line.includes(`Character-${styleId}`)).length > 3);
  }
});

test("反复应用人物标注保留整条已调字幕轴和名片 ID，不触发对白重新校准", async () => {
  const { queueSpeechAlignment, speechAlignmentStatus, subtitleCuesHash } = await import("./speech-alignment.ts");
  const track = getAssemblySubtitleTrack("asm_cl")!;
  const adjusted = track.cues.map(c => ({ ...c, startMs: c.startMs + 1500, endMs: c.endMs + 2000 }));
  const spoken = [
    { id: "spoken-manual", kind: "dialogue" as const, speaker: "林见星", text: "正确对白", startMs: 5000.25, endMs: 6800.5, shotId: "sht_cl1", shotCode: "SH001" },
    { id: "narration-manual", kind: "narration" as const, speaker: "旁白", text: "正确旁白", startMs: 7000, endMs: 8900, shotId: "sht_cl1", shotCode: "SH001" },
  ];
  const allCues = [...adjusted, ...spoken].sort((a,b) => a.startMs-b.startMs || a.endMs-b.endMs);
  db.prepare("UPDATE assembly_subtitle_tracks SET cues_json=?,alignment_mode='speech-aligned' WHERE assembly_id='asm_cl'").run(JSON.stringify(allCues));
  const queued = queueSpeechAlignment("asm_cl", "rnd_cl"); assert(queued.ok);
  db.prepare("UPDATE assembly_subtitle_alignments SET status='partial',output_cues_hash=? WHERE id=?").run(subtitleCuesHash(JSON.stringify(allCues)), queued.id);
  const label = listCharacterLabels("dra_cl").find(l => l.characterName === "林见星")!;
  upsertCharacterLabel("dra_cl", { id: label.id, subtitle: "最新职务", styleId: "imperial-gold", holdMs: 8000 });
  const first = syncCharacterLabelCues("asm_cl"); assert(first.ok);
  const persisted = JSON.parse((db.prepare("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id='asm_cl'").get() as {cues_json:string}).cues_json) as typeof allCues;
  assert.deepEqual(persisted.filter(c=>c.kind!=="character"), spoken);
  assert.deepEqual(first.track.cues.filter(c=>c.kind==="character").map(c=>[c.id,c.startMs,c.endMs,c.shotId]),
    adjusted.filter(c=>c.kind==="character").map(c=>[c.id,c.startMs,c.endMs,c.shotId]));
  assert.equal(first.track.cues.find(c=>c.speaker==="林见星")!.text, "最新职务");
  assert.equal(speechAlignmentStatus("asm_cl")!.status,"partial");
  assert.equal(queueSpeechAlignment("asm_cl","rnd_cl").id, queued.id);
  const second = syncCharacterLabelCues("asm_cl"); assert(second.ok);
  assert.deepEqual(second.track.cues, first.track.cues);
  assert.equal(speechAlignmentStatus("asm_cl")!.status,"partial");
});

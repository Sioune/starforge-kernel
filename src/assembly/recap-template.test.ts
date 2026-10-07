import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { recapTemplate } from "../shared/recap-template.ts";
import { recapPackagingFilters } from "./recap-template-render.ts";

const dir = mkdtempSync(join(tmpdir(), "starforge-recap-template-"));
process.env.KERNEL_DATA_DIR = dir;
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = join(dir, "posters");
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db, get, run, toJson, nowIso } = await import("../db.ts");
const { api } = await import("../api.ts");
const { updateDrama } = await import("../domain.ts");
const { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } = await import("../system-tools.ts");
const { dramaRecapTemplate, setDramaRecapTemplate } = await import("./recap-template.ts");
const { BGM_DIR } = await import("./feature-bgm.ts");
const { recapPlan, queueRecapRender, getRecapSegment, tickRecapRender, resolveMergeInputs } = await import("./recap.ts");
const { queueAssemblySubtitleRender, tickAssemblySubtitleRender } = await import("./subtitles.ts");
const stamp = nowIso();
function ffmpeg(args: string[]) {
  const result = spawnSync(FFMPEG_EXECUTABLE, ["-v", "error", "-y", ...args], { encoding: "utf8", windowsHide: true, timeout: 45_000 });
  assert.equal(result.status, 0, result.stderr);
}
function probe(path: string) {
  const result = spawnSync(FFPROBE_EXECUTABLE, ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", path],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as { format: { duration: string }; streams: { codec_type: string; width?: number; height?: number }[] };
}
function pathFor(kind: string) { return get<{ output_path: string }>("SELECT output_path FROM assembly_recaps WHERE episode_id='ep_tpl2' AND kind=?", kind)!.output_path; }
const image = join(dir, "frame.png");
ffmpeg(["-f", "lavfi", "-i", "color=c=0x203441:s=480x640,drawgrid=w=120:h=160:t=2:c=0x526270", "-frames:v", "1", image]);
for (const id of ["dra_tpl", "dra_unrelated"]) run("INSERT INTO dramas(id,title,engine_preferences_json,created_at,updated_at) VALUES(?,?,'{\"automationMode\":\"codex\"}',?,?)", id, id, stamp, stamp);
for (const [id, ord] of [["ep_tpl1", 1], ["ep_tpl2", 2], ["ep_tpl3", 3]] as const) {
  run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,'dra_tpl',?,'模板测试',?,?,?)", id, `E0${ord}`, ord, stamp, stamp);
  run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,'SH001','测试首镜',1,?,?)", "shot_" + id, id, stamp, stamp);
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,created_at) VALUES(?,'dra_tpl',?,'image','image/png',?,1,?)", "ast_" + id, "shot_" + id, image, stamp);
  run("INSERT INTO assemblies(id,episode_id,title,canvas_width,canvas_height,fps,created_at,updated_at) VALUES(?,?,'模板总装',480,640,24,?,?)", "asm_" + id, id, stamp, stamp);
}
run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES('ep_unrelated','dra_unrelated','E01','其他剧',1,?,?)", stamp, stamp);
run("INSERT INTO assemblies(id,episode_id,title,created_at,updated_at) VALUES('asm_unrelated','ep_unrelated','其他总装',?,?)", stamp, stamp);
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
async function patch(value: unknown, drama = "dra_tpl") {
  return api.request(`/dramas/${drama}/recap-template`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
}
async function info(assembly = "asm_ep_tpl2") { return (await api.request(`/assemblies/${assembly}/recaps`)).json(); }

test("历史项目默认原版；一个全剧选择覆盖所有集和两类包装，不影响其他剧", async () => {
  assert.equal(dramaRecapTemplate("dra_tpl").id, "original");
  assert.equal(recapPackagingFilters(recapTemplate("original"), "recap", { width: 480, height: 640, fps: 24 }), null);
  assert.equal((await patch({ templateId: "scifi" })).status, 200);
  for (const asm of ["asm_ep_tpl1", "asm_ep_tpl2", "asm_ep_tpl3"]) assert.equal((await info(asm)).template.id, "scifi");
  assert.equal((await (await api.request("/dramas/dra_tpl/recap-template")).json()).template.id, "scifi", "新剧无总装时也能从项目设置读取");
  assert.equal((await info("asm_unrelated")).template.id, "original");
  for (const kind of ["recap", "preview"] as const) { const plan = recapPlan("ep_tpl2", kind); assert.ok(plan.ok); if (plan.ok) assert.equal(plan.template.id, "scifi"); }
  assert.equal(get<{ recap_template_id: string }>("SELECT recap_template_id FROM dramas WHERE id='dra_tpl'")?.recap_template_id, "scifi", "不是客户端缓存，设置必须落库");
  const before = get("SELECT production_contract_json,production_contract_version,production_contract_hash FROM dramas WHERE id='dra_tpl'");
  updateDrama("dra_tpl", { enginePreferences: { automationMode: "deepseek" } });
  assert.equal(dramaRecapTemplate("dra_tpl").id, "scifi", "供应商设置的全量替换不应丢失模板");
  // updateDrama 对历史 {} 制作契约做规范化，模板操作本身不能再更改它。
  const normalized = get("SELECT engine_preferences_json,production_contract_json,production_contract_version,production_contract_hash FROM dramas WHERE id='dra_tpl'");
  setDramaRecapTemplate("dra_tpl", "ancient"); setDramaRecapTemplate("dra_tpl", "scifi");
  assert.deepEqual(get("SELECT engine_preferences_json,production_contract_json,production_contract_version,production_contract_hash FROM dramas WHERE id='dra_tpl'"), normalized);
  assert.ok(before);
});
test("非法模板、空请求、未知剧拒绝；单集请求不能偷偷覆盖全剧模板", async () => {
  for (const body of [{ templateId: "unsafe" }, { templateId: 7 }, {}, null]) assert.equal((await patch(body)).status, 400);
  assert.equal((await patch({ templateId: "scifi" }, "dra_missing")).status, 404);
  const queued = queueRecapRender("ep_tpl2", "preview", { templateId: "ancient", beatMs: 500, coverMs: 500, fadeMs: 100 });
  assert.ok(queued.ok); if (queued.ok) assert.equal(queued.segment.template.id, "scifi");
  assert.equal((await patch({ templateId: "ancient" })).status, 409, "任一集在途包装保护全剧模板");
  assert.equal((await patch({ templateId: "scifi" })).status, 200, "相同设置不改动，允许幂等保存");
  run("DELETE FROM assembly_recaps");
});

test("科幻 / 古风真实渲染：全程角标、回顾末尾与预告开头分隔、固定时长和音轨", async () => {
  // 包装底纹新增视频输入后，真实 BGM 的索引也必须跟随移动；预告保留无 BGM 分支。
  mkdirSync(BGM_DIR, { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=0.5", join(BGM_DIR, "recap.wav")]);
  for (const id of ["scifi", "ancient"] as const) {
    setDramaRecapTemplate("dra_tpl", id);
    const demoSource = process.env[id === "scifi" ? "KERNEL_RECAP_DEMO_SCIFI" : "KERNEL_RECAP_DEMO_ANCIENT"];
    if (demoSource && existsSync(demoSource)) run("UPDATE assets SET path=? WHERE drama_id='dra_tpl'", demoSource);
    for (const kind of ["recap", "preview"] as const) {
      const queued = queueRecapRender("ep_tpl2", kind, { beatMs: 500, coverMs: 500, fadeMs: 100 });
      assert.ok(queued.ok); if (!queued.ok) continue;
      assert.equal(queued.segment.durationMs, 1000 + recapTemplate(id).transitionMs);
      const rendered = await tickRecapRender();
      assert.equal(rendered.status, "succeeded", JSON.stringify(getRecapSegment("ep_tpl2", kind)?.error));
      const segment = getRecapSegment("ep_tpl2", kind)!;
      assert.equal(segment.exists, true);
      const output = pathFor(kind), media = probe(output);
      assert.ok(Math.abs(Number(media.format.duration) * 1000 - segment.durationMs) < 60, "视频时长与字幕拼接偏移必须一致");
      assert.ok(media.streams.some(stream => stream.codec_type === "audio"));
      assert.ok(media.streams.some(stream => stream.width === 480 && stream.height === 640));
      const plan = recapPlan("ep_tpl2", kind); assert.ok(plan.ok); if (plan.ok) {
        assert.equal(plan.source.drama_id, "dra_tpl");
        assert.equal(Boolean(plan.bgmPath), kind === "recap");
      }
      const manifest = JSON.parse(get<{ source_manifest_json: string }>("SELECT source_manifest_json FROM assembly_recaps WHERE episode_id='ep_tpl2' AND kind=?", kind)!.source_manifest_json);
      assert.equal(manifest.template.id, id); assert.equal(manifest.template.version, recapTemplate(id).version);
      const filters = recapPackagingFilters(recapTemplate(id), kind, { width: 480, height: 640, fps: 24 })!;
      assert.match(filters.badge, new RegExp(kind === "recap" ? "前情回顾" : "下集预告"));
      assert.match(filters.card, new RegExp(kind === "recap" ? "本集正片" : "下集预告"));
      const previewDir = process.env.KERNEL_RECAP_PREVIEW_DIR;
      if (previewDir) {
        mkdirSync(previewDir, { recursive: true }); copyFileSync(output, join(previewDir, `${id}-${kind}.mp4`));
        for (const [name, second] of [["角标", kind === "recap" ? 0.4 : recapTemplate(id).transitionMs / 1000 + 0.4],
          ["转场", kind === "recap" ? 1.45 : 0.45]] as const) {
          ffmpeg(["-ss", String(second), "-i", output, "-frames:v", "1", join(previewDir, `${id}-${kind}-${name}.png`)]);
        }
      }
    }
  }
});
test("切换全剧模板让旧段落失效，拦截旧文件预览和混用；不删除历史文件", async () => {
  const oldRecap = pathFor("recap"), oldPreview = pathFor("preview");
  const changed = await patch({ templateId: "scifi" }); assert.equal(changed.status, 200);
  assert.equal((await changed.json()).affectedSegments, 2);
  assert.equal(getRecapSegment("ep_tpl2", "recap")?.stale, true);
  assert.match(getRecapSegment("ep_tpl2", "preview")?.sourceIssue ?? "", /全剧包装/);
  assert.equal((await api.request("/assemblies/asm_ep_tpl2/recaps/preview/file")).status, 409);
  run("UPDATE assemblies SET include_recap=1,include_preview=1 WHERE id='asm_ep_tpl2'");
  assert.throws(() => resolveMergeInputs("asm_ep_tpl2", "ep_tpl2", 2), /全剧包装/);
  assert.ok(existsSync(oldRecap) && existsSync(oldPreview));
  setDramaRecapTemplate("dra_tpl", "ancient");
  assert.equal(getRecapSegment("ep_tpl2", "recap")?.exists, true, "切回完全相同模板与素材时可重用旧输出");
  assert.equal(setDramaRecapTemplate("dra_tpl", "ancient").affectedSegments, 0);
});
test("同一模板升级版本也让旧包装失效，不混入新交付且保留历史 MP4", () => {
  const row = get<{ source_manifest_json: string }>("SELECT source_manifest_json FROM assembly_recaps WHERE episode_id='ep_tpl2' AND kind='recap'")!;
  const manifest = JSON.parse(row.source_manifest_json);
  manifest.template.version = 1;
  run("UPDATE assembly_recaps SET source_manifest_json=? WHERE episode_id='ep_tpl2' AND kind='recap'", toJson(manifest));
  try {
    assert.equal(getRecapSegment("ep_tpl2", "recap")?.stale, true);
    assert.throws(() => resolveMergeInputs("asm_ep_tpl2", "ep_tpl2", 2), /全剧包装/);
    assert.ok(existsSync(pathFor("recap")));
  } finally {
    run("UPDATE assembly_recaps SET source_manifest_json=? WHERE episode_id='ep_tpl2' AND kind='recap'", row.source_manifest_json);
  }
});
test("交付 / 自动总装在途保护；其他剧的工作不应阻止切换", async () => {
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,status,created_at,updated_at) VALUES('str_tpl_busy','asm_ep_tpl1','running',?,?)", stamp, stamp);
  assert.equal((await patch({ templateId: "scifi" })).status, 409);
  assert.equal((await patch({ templateId: "scifi" }, "dra_unrelated")).status, 200);
  run("DELETE FROM assembly_subtitle_tracks WHERE id='str_tpl_busy'");
  run("INSERT INTO episode_pipelines(id,episode_id,status,stage,created_at,updated_at) VALUES('p_tpl','ep_tpl3','running','render-master',?,?)", stamp, stamp);
  assert.equal((await patch({ templateId: "scifi" })).status, 409);
  run("UPDATE episode_pipelines SET status='paused' WHERE id='p_tpl'");
  assert.equal((await patch({ templateId: "scifi" })).status, 200);
  // 供应商偏好不参与本地包装，各种模式都从全剧设置读取。
  setDramaRecapTemplate("dra_tpl", "ancient");
});
test("真实字幕成片拼接带包装的片头片尾，时长包含两次分隔且正片不带角标", async () => {
  const master = join(dir, "master.mp4");
  ffmpeg(["-f", "lavfi", "-i", "color=c=0x333333:s=480x640:r=24:d=2", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "2", "-c:v", "libx264", "-c:a", "aac", master]);
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id='asm_ep_tpl2'")!.edl_json).digest("hex");
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,created_at,finished_at) VALUES('rnd_tpl','asm_ep_tpl2','succeeded',?,2000,?,?,?)", master, hash, stamp, stamp);
  const { assemblyRenderInputVersion } = await import("./render-input-version.ts");
  run("UPDATE assembly_renders SET source_input_version=? WHERE id='rnd_tpl'", assemblyRenderInputVersion("asm_ep_tpl2"));
  const cues = [{ id: "cue_tpl", kind: "narration", speaker: "", text: "正片测试", startMs: 100, endMs: 1500, shotId: "shot_ep_tpl2", shotCode: "SH001" }];
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at) VALUES('str_tpl','asm_ep_tpl2','rnd_tpl',?,'draft',?,'{}',?,?)", hash, toJson(cues), stamp, stamp);
  assert.equal(queueAssemblySubtitleRender("asm_ep_tpl2").ok, true);
  assert.equal((await tickAssemblySubtitleRender()).status, "succeeded",
    get<{ error_json: string }>("SELECT error_json FROM assembly_subtitle_tracks WHERE id='str_tpl'")?.error_json);
  const path = get<{ output_path: string }>("SELECT output_path FROM assembly_subtitle_tracks WHERE id='str_tpl'")!.output_path;
  assert.ok(Math.abs(Number(probe(path).format.duration) - 6.2) < 0.12);
  const previewDir = process.env.KERNEL_RECAP_PREVIEW_DIR;
  if (previewDir) copyFileSync(path, join(previewDir, "ancient-assembled-with-subtitles.mp4"));
});

test("自动总装包装步骤也排队全剧当前模板，供应商配置和历史快照不能覆盖", async () => {
  const { tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("../pipeline/episode-pipeline.ts");
  setDramaRecapTemplate("dra_tpl", "scifi");
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,stage,config_json,state_json,created_at,updated_at) VALUES('p_tpl_package','ep_tpl2','run_tpl_package','running','assembly-package',?,?,?,?)",
    toJson({ automationMode: "deepseek", includeRecap: true, includePreview: true, includeBgm: false, includeCharacterLabels: false, templateId: "ancient" }),
    toJson({ assemblyId: "asm_ep_tpl2" }), stamp, stamp);
  await tickEpisodePipelines("http://127.0.0.1:1");
  for (let i = 0; i < 500 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id='p_tpl_package'")!.status, "running");
  for (const kind of ["recap", "preview"] as const) {
    const segment = getRecapSegment("ep_tpl2", kind)!;
    assert.equal(segment.status, "queued"); assert.equal(segment.template.id, "scifi");
    assert.equal(segment.config.beatMs, 500, "自动包装仍保留手动调整过的节拍");
    assert.deepEqual(JSON.parse(get<{ business_owner_json: string }>("SELECT business_owner_json FROM assembly_recaps WHERE id=?", segment.id)!.business_owner_json),
      { pipelineId: "p_tpl_package", runId: "run_tpl_package" });
  }
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs")?.n, 0, "包装不能生成模型任务或付费素材");
  run("UPDATE episode_pipelines SET status='paused' WHERE id='p_tpl_package'");
});

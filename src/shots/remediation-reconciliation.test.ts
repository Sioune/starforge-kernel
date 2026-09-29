import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-remediation-readonly-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { api } = await import("../api.ts");
const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { reconcileSavedRemediations } = await import("./remediation-reconciliation.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
let sequence = 0;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function fixture(status = "ready", prompt = "已保存且通过审计的四格提示词") {
  const drama = createDrama({ title: "只读业务查询" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "云层" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "云层", prompt: "云层飘动", keyframePrompt: prompt });
  const id = `rem_readonly_${String(++sequence).padStart(4, "0")}`;
  const at = new Date().toISOString();
  run(`INSERT INTO prompt_remediation_cycles
    (id,shot_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,profile_id,audit_json,created_at,updated_at)
    VALUES(?,?,'image','keyframe',?,'[]','[]','text-codex-local',?,?,?)`, id, shot.id, status,
    toJson({ covered: true, checks: [{ rejectionId: "rej", covered: true, evidence: "已修复" }], missing: [], promptSha256: hash(prompt) }), at, at);
  return { id, shot, episode, drama };
}
const cycle = (id: string) => get<{ status: string; audit_json: string; updated_at: string }>("SELECT status,audit_json,updated_at FROM prompt_remediation_cycles WHERE id=?", id)!;
const changes = () => get<{ n: number }>("SELECT total_changes() n")!.n;
function settle() { for (let i = 0; i < 20; i++) reconcileSavedRemediations(2); }

test("分镜 GET 不再暗中应用旧修复；后台原位对账不改提示词、不创建任务且幂等", async () => {
  const f = fixture(), before = cycle(f.id), n = changes();
  for (const suffix of ["", "?view=nav", ""]) {
    const response = await api.request(`/shots/${f.shot.id}${suffix}`);
    assert.equal(response.status, 200, await response.text());
  }
  assert.equal(changes(), n); assert.deepEqual(cycle(f.id), before);
  settle(); assert.equal(cycle(f.id).status, "applied");
  assert.equal(get<{ keyframe_prompt: string }>("SELECT keyframe_prompt FROM shots WHERE id=?", f.shot.id)?.keyframe_prompt, f.shot.keyframePrompt);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
  const after = changes(); settle(); assert.equal(changes(), after);
});

test("可选字段旧误判不由 GET 修复；后台只修格式误判，真正资产缺口保留", async () => {
  for (const optional of [true, false]) {
    const f = fixture("audit_failed");
    const audit = JSON.parse(cycle(f.id).audit_json);
    audit.covered = false;
    audit.missing = [{ rejectionId: "ASSET-COVERAGE", covered: false,
      evidence: optional ? "模型输出缺少 assetGaps" : "确认道具缺少正式参考", missingInstruction: "核实缺口" }];
    run("UPDATE prompt_remediation_cycles SET audit_json=? WHERE id=?", toJson(audit), f.id);
    const before = cycle(f.id), n = changes();
    assert.equal((await api.request(`/shots/${f.shot.id}`)).status, 200);
    assert.equal(changes(), n); assert.deepEqual(cycle(f.id), before);
    settle(); assert.equal(cycle(f.id).status, optional ? "applied" : "audit_failed");
  }
});

test("后台对账尊重原流水线暂停/取消，不应用旧周期或未保存的新稿，轮转不饿死后续项目", async () => {
  const paused = fixture(), pending = fixture("ready", "用户另行改稿"), next = fixture();
  const audit = JSON.parse(cycle(pending.id).audit_json); audit.promptSha256 = hash("尚未保存的新稿");
  run("UPDATE prompt_remediation_cycles SET audit_json=? WHERE id=?", toJson(audit), pending.id);
  startEpisodePipeline(paused.episode.id, { executionMode: "keyframe-gated" });
  const parent = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", paused.episode.id)!;
  const jobId = `job-${paused.id}`;
  run(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES(?,'text','text-codex-local','{}','shot',?,?,'succeeded',?)`, jobId, paused.shot.id,
    toJson({ options: { pipelineOwner: { pipelineId: parent.id, runId: parent.run_id } } }), new Date().toISOString());
  run("UPDATE prompt_remediation_cycles SET job_id=? WHERE id=?", jobId, paused.id);
  for (const status of ["paused", "cancelled"]) {
    run("UPDATE episode_pipelines SET status=? WHERE id=?", status, parent.id);
    settle(); assert.equal(cycle(paused.id).status, "ready");
  }
  assert.equal(cycle(pending.id).status, "ready"); assert.equal(cycle(next.id).status, "applied");
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", parent.id);
  settle(); assert.equal(cycle(paused.id).status, "applied");
  const explicit = fixture();
  assert.equal((await api.request(`/shots/${explicit.shot.id}`, { method: "PATCH", headers: { "content-type": "application/json" },
    body: toJson({ keyframePrompt: explicit.shot.keyframePrompt }) })).status, 200);
  assert.equal(cycle(explicit.id).status, "applied", "显式保存仍立即对账");
});

test("项目、剧集、分镜、资产、运行状态主要业务 GET 冷热读取均不写入数据库", async () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "BOX", entityName: "匣子", itemType: "prop-master", title: "匣子" });
  const paths = ["/health", "/profiles", "/dramas", `/dramas/${f.drama.id}`, `/dramas/${f.drama.id}/dashboard`,
    `/dramas/${f.drama.id}/recap-template`, `/dramas/${f.drama.id}/management-impact`, `/dramas/${f.drama.id}/episodes`,
    `/dramas/${f.drama.id}/character-labels`, `/episodes/${f.episode.id}`, `/episodes/${f.episode.id}/nav`,
    `/episodes/${f.episode.id}/shots`, `/episodes/${f.episode.id}/cognition`, `/episodes/${f.episode.id}/pipeline`,
    `/episodes/${f.episode.id}/pipeline/preview`, `/episodes/${f.episode.id}/management-impact`,
    `/shots/${f.shot.id}`, `/shots/${f.shot.id}/continuity`, `/shots/${f.shot.id}/prop-continuity`,
    `/shots/${f.shot.id}/assets`, `/shots/${f.shot.id}/references`, `/shots/${f.shot.id}/asset-refs`,
    `/shots/${f.shot.id}/manual-video-edits`, `/shots/${f.shot.id}/refine-keyframe`,
    `/asset-items?dramaId=${f.drama.id}`, `/asset-items?dramaId=${f.drama.id}&view=summary`,
    `/asset-items?dramaId=${f.drama.id}&view=nav`, `/asset-items/${item.id}`, `/asset-items/${item.id}/candidates`,
    `/asset-items/${item.id}/rejections`, `/asset-items/${item.id}/events`,
    "/assemblies", "/assemblies/candidates", "/assembly-renders", "/assembly-subtitles", `/distribution/channels?dramaId=${f.drama.id}`,
    "/distribution/tasks", `/distribution/candidates?dramaId=${f.drama.id}`, "/pipeline-feed", "/jobs", "/jobs?view=summary", "/costs",
    "/runtime/automation", "/runtime/media-work", "/runtime/text-invocations", "/runtime/jimeng-owners"];
  for (let pass = 0; pass < 2; pass++) for (const path of paths) {
    const n = changes();
    const response = await api.request(path), body = await response.text();
    assert.equal(response.status, 200, `${path}: ${body}`);
    assert.equal(changes(), n, `${path} 不得修改业务或修复周期`);
  }
});

test("默认发行通道仅投影展示，明确保存才落库；浏览旧 B 站通道不迁移历史任务", async () => {
  const f = fixture();
  const path = `/distribution/channels?dramaId=${f.drama.id}`;
  const first = await (await api.request(path)).json() as any;
  assert.equal(first.channels.length, 4);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM distribution_channels WHERE drama_id=?", f.drama.id)?.n, 0);
  assert.deepEqual(await (await api.request(path)).json(), first, "默认投影 ID 和时间稳定");
  const saved = await api.request(`/distribution/channels/bilibili?dramaId=${f.drama.id}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: toJson({ accountLabel: "人工账号", enabled: false }),
  });
  assert.equal(saved.status, 200, await saved.text());
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM distribution_channels WHERE drama_id=?", f.drama.id)?.n, 1);
  run("UPDATE distribution_channels SET config_json=? WHERE drama_id=?", toJson({ hashtags: ["保留旧标签"], platformOptions: { configurationVersion: 0 } }), f.drama.id);
  const before = get("SELECT * FROM distribution_channels WHERE drama_id=?", f.drama.id), n = changes();
  const channels = (await (await api.request(path)).json() as any).channels;
  assert.equal(changes(), n); assert.deepEqual(get("SELECT * FROM distribution_channels WHERE drama_id=?", f.drama.id), before);
  assert.equal(channels.find((c: any) => c.platform === "bilibili").accountLabel, "人工账号");
  assert.equal(channels.find((c: any) => c.platform === "bilibili").enabled, false);
  assert.equal((await api.request("/distribution/channels?dramaId=missing")).status, 404);
});

test("已有总装、失败任务、字幕和回顾的详情读取不对账、不改稿、不触发迁移或恢复", async () => {
  const f = fixture(), at = new Date().toISOString(), assemblyId = `asm_${f.id}`, renderId = `rnd_${f.id}`;
  const trackId = `sub_${f.id}`, taskId = `dst_${f.id}`, editId = `edt_${f.id}`;
  run("INSERT INTO assemblies(id,episode_id,title,edl_json,created_at,updated_at) VALUES(?,?,'已有总装',?,?,?)",
    assemblyId, f.episode.id, toJson({ version: 1, clips: [], excludedShotIds: [] }), at, at);
  run("INSERT INTO assembly_renders(id,assembly_id,status,error_json,created_at) VALUES(?,?,'failed',?,?)",
    renderId, assemblyId, toJson({ code: "TEST", message: "历史渲染失败" }), at);
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,status,created_at,updated_at) VALUES(?,?,?,'draft',?,?)",
    trackId, assemblyId, renderId, at, at);
  run("INSERT INTO assembly_recaps(id,drama_id,episode_id,kind,source_episode_id,status,created_at,updated_at) VALUES(?,?,?,'recap',?,'failed',?,?)",
    `rcp_${f.id}`, f.drama.id, f.episode.id, f.episode.id, at, at);
  run("INSERT INTO distribution_tasks(id,drama_id,platform,render_id,status,hashtags_json,platform_options_json,created_at,updated_at) VALUES(?,?,'bilibili',?,'draft',?,?,?,?)",
    taskId, f.drama.id, renderId, toJson(["人工旧标签"]), toJson({ configurationVersion: 0 }), at, at);
  run("INSERT INTO shot_video_edits(id,shot_id,status,output_asset_id,created_at,updated_at) VALUES(?,?,'failed','missing',?,?)", editId, f.shot.id, at, at);
  // Ensure pre-existing channel triggers the old migration branch if a GET regresses.
  run("INSERT INTO distribution_channels(id,drama_id,platform,config_json,created_at,updated_at) VALUES(?,?,'bilibili',?, ?,?)",
    `dch_${f.id}`, f.drama.id, toJson({ platformOptions: { configurationVersion: 0 } }), at, at);
  const beforeTask = get("SELECT * FROM distribution_tasks WHERE id=?", taskId);
  const paths = [`/assemblies/${assemblyId}`, `/assemblies/${assemblyId}/ai-messages`, `/assemblies/${assemblyId}/renders`,
    `/assemblies/${assemblyId}/subtitles`, `/assemblies/${assemblyId}/character-labels`, `/assemblies/${assemblyId}/recaps`,
    `/assembly-renders/${renderId}`, `/distribution/channels?dramaId=${f.drama.id}`, `/distribution/tasks/${taskId}`,
    `/distribution/tasks?dramaId=${f.drama.id}`, `/distribution/candidates?dramaId=${f.drama.id}&platform=bilibili`,
    `/shots/${f.shot.id}/manual-video-edits`, `/shots/${f.shot.id}/manual-video-edits/${editId}`];
  for (let pass = 0; pass < 2; pass++) for (const path of paths) {
    const n = changes(), response = await api.request(path), body = await response.text();
    assert.equal(response.status, 200, `${path}: ${body}`); assert.equal(changes(), n, path);
  }
  assert.deepEqual(get("SELECT * FROM distribution_tasks WHERE id=?", taskId), beforeTask);
  assert.equal(get<{ status: string }>("SELECT status FROM assembly_renders WHERE id=?", renderId)?.status, "failed");
});

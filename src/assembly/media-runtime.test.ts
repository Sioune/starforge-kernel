import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-media-runtime-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, nowIso, toJson } = await import("../db.ts");
const { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { listMediaWork } = await import("../runtime/media-work.ts");
const { runQc, autoTrimAssembly, repairAssemblyOutOfRange, getAssembly, saveAssemblySnapshot, queueAssemblyRender, tickAssemblyRender } = await import("./assembly.ts");
const video = join(directory, "source.mp4");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=96x128:r=12:d=2",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", video], { timeoutMs: 30_000 });
let serial = 0;
function fixture() {
  const n = ++serial, stamp = nowIso(), id = `asm_media_${n}`, shotId = `shot_media_${n}`, assetId = `asset_media_${n}`;
  run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)", `dra_media_${n}`, "非阻塞测试", stamp, stamp);
  run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,'测试',1,?,?)", `episode_media_${n}`, `dra_media_${n}`, "E01", stamp, stamp);
  run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,'SH001','测试',1,?,?)", shotId, `episode_media_${n}`, stamp, stamp);
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,duration_ms,width,height,created_at) VALUES(?,?,?,'video','video/mp4',?,1,2000,96,128,?)",
    assetId, `dra_media_${n}`, shotId, video, stamp);
  const clips = [{ id: `clip_media_${n}`, shotId, assetId, sourceInMs: 0, sourceOutMs: 2000,
    transitionIn: { type: "hard-cut" as const, durationMs: 0 }, audioEnabled: true, speed: 1 }];
  run("INSERT INTO assemblies(id,episode_id,title,edl_json,canvas_width,canvas_height,fps,created_at,updated_at) VALUES(?,?,'测试',?,96,128,12,?,?)",
    id, `episode_media_${n}`, toJson({ version: 1, clips, excludedShotIds: [] }), stamp, stamp);
  return { id, clips };
}
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("未审核和保存后清空的 QC 读为 null，不丢失剪辑或伪造通过", async () => {
  const f = fixture();
  assert.equal(getAssembly(f.id)?.qc, null);
  const report = await runQc(f.id);
  assert.equal(report?.ok, true);
  assert.deepEqual(getAssembly(f.id)?.qc, report);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1500 }] }).ok);
  assert.equal(getAssembly(f.id)?.qc, null);
  assert.equal(getAssembly(f.id)?.clips[0].sourceOutMs, 1500);
  for (const incomplete of [{}, { ok: false }, { ok: true, issues: [] }]) {
    run("UPDATE assemblies SET qc_json=? WHERE id=?", toJson(incomplete), f.id);
    assert.equal(getAssembly(f.id)?.qc, null);
    assert.equal(get<{ qc_json: string }>("SELECT qc_json FROM assemblies WHERE id=?", f.id)?.qc_json, toJson(incomplete));
  }
});

test("实际 QC 与完整渲染解码不阻塞事件循环，运行目标/阶段可见", async () => {
  const f = fixture();
  let ticks = 0;
  const pulse = setInterval(() => ticks++, 5);
  try {
    const qc = await runQc(f.id); assert.equal(qc?.ok, true);
    const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
    const result = await tickAssemblyRender(); assert.equal(result.status, "succeeded",
      get<{ error_json: string }>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)?.error_json);
    assert.ok(ticks > 3, "ffprobe / ffmpeg 执行期间主线程仍应能响应");
    assert.equal(getAssembly(f.id)?.status, "rendered");
    assert.ok(listMediaWork().some((item) => item.targetId === f.id && item.kind === "assembly-render" && item.status === "succeeded"));
  } finally { clearInterval(pulse); }
});

test("QC 期间人工保存新 EDL，旧报告不能覆盖新版本", async () => {
  const f = fixture();
  const pending = runQc(f.id);
  const edited = saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1500 }] }); assert.ok(edited.ok);
  await assert.rejects(pending, /ASSEMBLY_INPUT_CHANGED/u);
  assert.equal(getAssembly(f.id)?.clips[0].sourceOutMs, 1500);
  assert.equal(getAssembly(f.id)?.status, "draft");
});

test("硬切和淡入淡出交错的变速总装统一时间基准并生成可解码音视频", async () => {
  const f = fixture();
  const speeds = [1, 1, 1.08, 1.15, 1];
  const clips = speeds.map((speed, index) => ({ ...f.clips[0], id: `mixed-${index}`, speed,
    transitionIn: index === 2 || index === 4 ? { type: "fade" as const, durationMs: 240 } : { type: "hard-cut" as const, durationMs: 0 } }));
  assert.ok(saveAssemblySnapshot(f.id, { clips }).ok);
  assert.equal((await runQc(f.id))?.ok, true);
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  const result = await tickAssemblyRender();
  assert.equal(result.status, "succeeded", get<{ error_json: string }>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)?.error_json);
  const receipt = get<{ output_path: string }>("SELECT output_path FROM assembly_renders WHERE id=?", queued.render.id)!;
  const probe = JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", receipt.output_path], { timeoutMs: 30_000 })).stdout);
  assert.ok(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === "video"));
  assert.ok(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === "audio"));
  const expected = speeds.reduce((sum, speed) => sum + 2 / speed, 0) - 0.48;
  assert.ok(Math.abs(Number(probe.format.duration) - expected) < 0.2, `expected ${expected}, got ${probe.format.duration}`);
});

test("技术修剪期间人工修改 EDL，旧检测不得写回", async () => {
  const f = fixture();
  const pending = autoTrimAssembly(f.id);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceInMs: 300 }] }).ok);
  await assert.rejects(pending, /ASSEMBLY_INPUT_CHANGED/u);
  assert.equal(getAssembly(f.id)?.clips[0].sourceInMs, 300);
});

test("排队后 EDL 已更新的渲染失败但不能把新版标为失败", async () => {
  const f = fixture();
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1400 }] }).ok);
  const result = await tickAssemblyRender(); assert.equal(result.status, "failed");
  assert.equal(getAssembly(f.id)?.status, "draft");
  assert.match(get<{ error_json: string }>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)!.error_json, /ASSEMBLY_INPUT_CHANGED/u);
});

test("越界修复只按源视频边界求交，保留速度/转场/静音/顺序/排除与有效人工区间", async () => {
  const f = fixture();
  const clips = [{ ...f.clips[0], id: "manual-second", sourceInMs: 700, sourceOutMs: 2600,
    speed: 1.6, audioEnabled: false, transitionIn: { type: "fade", durationMs: 180 } },
    { ...f.clips[0], id: "manual-first", sourceInMs: 50, sourceOutMs: 650 }];
  const original = { version: 1, clips, excludedShotIds: ["manual-excluded"] };
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(original), f.id);
  const repaired = await repairAssemblyOutOfRange(f.id);
  assert.equal(repaired.ok, true); assert.equal(repaired.changed, true); assert.equal(repaired.changes.length, 1);
  const updated = JSON.parse(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", f.id)!.edl_json);
  assert.deepEqual(updated, { ...original, clips: [{ ...clips[0], sourceOutMs: 2000 }, clips[1]] });
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM assembly_edl_history WHERE assembly_id=?", f.id)!.count, 1);
});

test("越界片段交集不足 400ms 不凭空移入其他内容，也不保存部分修复", async () => {
  const f = fixture();
  const clips = [{ ...f.clips[0], sourceInMs: 1900, sourceOutMs: 2800 }];
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson({ version: 1, clips }), f.id);
  const repaired = await repairAssemblyOutOfRange(f.id);
  assert.equal(repaired.ok, false); assert.equal(repaired.changed, false);
  assert.match(repaired.reason ?? "", /400ms/u);
  assert.equal(getAssembly(f.id)!.clips[0].sourceOutMs, 2800);
});

test("边界核对期间人工编辑 EDL，修复不可覆盖新版", async () => {
  const f = fixture();
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson({ version: 1, clips: [{ ...f.clips[0], sourceOutMs: 2600 }] }), f.id);
  const pending = repairAssemblyOutOfRange(f.id);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceInMs: 300 }] }).ok);
  await assert.rejects(pending, /ASSEMBLY_INPUT_CHANGED/u);
  assert.equal(getAssembly(f.id)!.clips[0].sourceInMs, 300);
});

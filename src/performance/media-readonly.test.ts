import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-media-readonly-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_BGM_DIR = join(directory, "bgm");
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = join(directory, "posters");
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db, get, run, ASSET_DIR, projectAssetDir, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { api } = await import("../api.ts");
const { queueRecapRender } = await import("../assembly/recap.ts");
const { BGM_DIR } = await import("../assembly/feature-bgm.ts");
const { performanceSnapshot } = await import("./metrics.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const changes = () => get<{ n: number }>("SELECT total_changes() n")!.n;
let seq = 0;
const content = Buffer.from("0123456789abcdef".repeat(2048));
function write(path: string, bytes = content) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); return path; }
function fixture() {
  const n = ++seq, at = new Date().toISOString();
  const drama = createDrama({ title: `读取边界${n}` });
  const previous = createEpisode({ dramaId: drama.id, code: "E01", title: "前集", ord: 1 });
  const episode = createEpisode({ dramaId: drama.id, code: "E02", title: "本集", ord: 2 });
  const next = createEpisode({ dramaId: drama.id, code: "E03", title: "后集", ord: 3 });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "室内" });
  const asm = `asm_read_${n}`, render = `rnd_read_${n}`, subtitle = `sub_read_${n}`;
  const file = write(join(directory, String(n), "media.mp4"));
  const custom = write(join(projectAssetDir(drama.id), "bgm", asm, "custom.wav"));
  write(join(BGM_DIR, "bgm2.wav"));
  run(`INSERT INTO assemblies(id,episode_id,title,status,edl_json,bgm_mode,bgm_custom_path,bgm_custom_name,created_at,updated_at)
    VALUES(?,?,?,'rendered',?,'custom',?,'人工BGM.wav',?,?)`, asm, episode.id, "总装", toJson({ clips: [] }), custom, at, at);
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,created_at) VALUES(?,?,'succeeded',?,?)", render, asm, file, at);
  run(`INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,status,output_path,srt_path,ass_path,created_at,updated_at)
    VALUES(?,?,?,'succeeded',?,?,?,?,?)`, subtitle, asm, render, file, file, file, at, at);
  for (const kind of ["recap", "preview"] as const) {
    const sourceShot = createShot({ episodeId: kind === "recap" ? previous.id : next.id, code: "SH001", title: "来源镜" });
    const source = write(join(directory, String(n), `${kind}-source.png`));
    const image = createShotAsset({ dramaId: drama.id, shotId: sourceShot.id, kind: "image", mime: "image/png",
      path: source, bytes: content.length, sha256: `${n}-${kind}` });
    selectAsset(sourceShot.id, image.id);
    const queued = queueRecapRender(episode.id, kind, { coverMs: 0 });
    assert.ok(queued.ok, JSON.stringify(queued));
    // Test HTTP reads of an output independently of its unchanged source file.
    run("UPDATE assembly_recaps SET status='succeeded',output_path=? WHERE id=?", file, queued.segment.id);
  }
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", path: file, mime: "video/mp4", bytes: content.length, sha256: `read${n}` });
  const evidence = write(join(ASSET_DIR, "assembly-director", asm, "analysis", "frame.jpg"));
  const reference = write(join(directory, String(n), "reference.jpg"));
  const upload = write(join(directory, String(n), "upload.jpg"));
  const taskId = `job_read_${n}`;
  const taskFile = write(join(ASSET_DIR, "jimeng-browser", "tasks", `${taskId}.json`), Buffer.from(toJson({
    id: taskId, state: "completed", options: {}, referenceImages: [{ index: 1, path: reference, uploadPath: upload }], createdAt: at, updatedAt: at,
  })));
  return { drama, previous, episode, next, shot, asm, render, subtitle, file, custom, asset, evidence, reference, upload, taskId, taskFile,
    paths: [`/assets/${asset.id}/file`, `/assembly-renders/${render}/file?download=1`,
      ...["video", "srt", "ass"].map(kind => `/assembly-subtitles/${subtitle}/file?kind=${kind}&download=1`),
      ...["recap", "preview"].map(kind => `/assemblies/${asm}/recaps/${kind}/file`),
      `/assemblies/${asm}/bgm/file`, `/assemblies/${asm}/bgm/file?mode=default`,
      `/assemblies/${asm}/director-evidence/analysis/frame.jpg`,
      `/browser-automation/jimeng/tasks/${taskId}/references/1`, `/browser-automation/jimeng/tasks/${taskId}/references/1?source=original`] };
}
async function readonly(path: string, init: RequestInit, expected: number) {
  const before = changes();
  const response = await api.request(path, init);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, expected, `${init.method ?? "GET"} ${path}: ${bytes.toString().slice(0, 300)}`);
  assert.equal(changes(), before, `${path}: GET/HEAD不得修改数据库，包括技术恢复/业务事件`);
  return { response, bytes };
}

test("十二类媒体路径冷热 Range/HEAD/304 读取只读且限量；字幕下载保留中文名称", async () => {
  const f = fixture(), originalTask = readFileSync(f.taskFile, "utf8");
  for (let pass = 0; pass < 2; pass++) for (const path of f.paths) {
    const count = performanceSnapshot().mediaBytes;
    const { response, bytes } = await readonly(path, { headers: { range: "bytes=7-17" } }, 206);
    assert.deepEqual(bytes, content.subarray(7, 18));
    assert.equal(response.headers.get("content-range"), `bytes 7-17/${content.length}`);
    assert.equal(performanceSnapshot().mediaBytes - count, 11, "实际文件I/O不得整文件读入");
    const head = await readonly(path, { method: "HEAD", headers: { "x-kernel-pipeline-id": "old-parent", "x-kernel-pipeline-run": "old-run" } }, 200);
    assert.equal(head.bytes.length, 0); assert.equal(head.response.headers.get("content-length"), String(content.length));
    const etag = response.headers.get("etag")!;
    assert.equal((await readonly(path, { headers: { "if-none-match": etag } }, 304)).bytes.length, 0);
    assert.equal(performanceSnapshot().mediaBytes - count, 11, "HEAD和304不得读取正文");
    await readonly(path, { headers: { range: "bytes=999999-" } }, 416);
    if (/kind=(srt|ass)/.test(path)) assert.match(response.headers.get("content-disposition")!, /filename\*=UTF-8''%/);
  }
  assert.equal(readFileSync(f.taskFile, "utf8"), originalTask, "即梦旧任务缺省字段只能只读投影，不能回写迁移");
});

test("文件原位替换和删除立即反映，不恢复任务、不撤销优选、不伪造产物", async () => {
  const f = fixture(); run("UPDATE assets SET selected=1 WHERE id=?", f.asset.id);
  const paths = [f.paths[0], f.paths[1], ...f.paths.slice(2, 7)];
  const etags = new Map<string, string>();
  for (const path of paths) etags.set(path, (await readonly(path, { method: "HEAD" }, 200)).response.headers.get("etag")!);
  writeFileSync(f.file, "new");
  for (const path of paths) {
    const { bytes, response } = await readonly(path, { headers: { "if-none-match": etags.get(path)!, "if-range": etags.get(path)!, range: "bytes=0-0" } }, 200);
    assert.equal(bytes.toString(), "new"); assert.notEqual(response.headers.get("etag"), etags.get(path));
  }
  rmSync(f.file);
  for (const path of paths) for (const method of ["GET", "HEAD"]) await readonly(path, { method }, 404);
  assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", f.asset.id)?.selected, 1);
  assert.equal(get<{ status: string }>("SELECT status FROM assembly_renders WHERE id=?", f.render)?.status, "succeeded");
  writeFileSync(f.file, "");
  for (const path of paths) assert.equal((await readonly(path, {}, 200)).bytes.length, 0);
});

test("失效回顾来源、错误类型、缺失资源和损坏路径只报告，不通过GET修复", async () => {
  const f = fixture();
  run("UPDATE assembly_recaps SET source_episode_id=? WHERE episode_id=? AND kind='recap'", f.next.id, f.episode.id);
  const bad: Array<[string, number]> = [
    [`/assemblies/${f.asm}/recaps/recap/file`, 409],
    [`/assemblies/${f.asm}/recaps/unknown/file`, 400],
    [`/assembly-subtitles/${f.subtitle}/file?kind=bad`, 400],
    [`/assemblies/${f.asm}/bgm/file?mode=bad`, 400],
    [`/assemblies/missing/bgm/file`, 404],
    [`/assemblies/${f.asm}/director-evidence/analysis/missing.jpg`, 404],
    [`/assets/missing/file`, 404], [`/assets/missing/thumbnail`, 404],
    [`/assembly-renders/missing/file`, 404], [`/assembly-subtitles/missing/file`, 404],
    [`/browser-automation/jimeng/tasks/${f.taskId}/references/99`, 404],
  ];
  // Subtitle existsSync previously let directories through to readFile, producing a 500.
  run("UPDATE assembly_subtitle_tracks SET srt_path=? WHERE id=?", directory, f.subtitle);
  bad.push([`/assembly-subtitles/${f.subtitle}/file?kind=srt`, 404]);
  rmSync(f.custom);
  bad.push([`/assemblies/${f.asm}/bgm/file`, 409]);
  for (let pass = 0; pass < 2; pass++) for (const [path, status] of bad)
    for (const method of ["GET", "HEAD"]) await readonly(path, { method }, status);
});

test("缩略图仅生成派生缓存：并发单飞、热读复用、换文件重算、缺源不回写业务", async () => {
  const f = fixture(), source = join(directory, String(seq), "source.png");
  const generate = async (color: string) => captureObservedProcess(FFMPEG_EXECUTABLE,
    ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x120`, "-frames:v", "1", source], { timeoutMs: 30_000 });
  await generate("red");
  const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", path: source, mime: "image/png", bytes: 100, sha256: "thumbnail" });
  const path = `/assets/${asset.id}/thumbnail?size=256`;
  const results = await Promise.all(Array.from({ length: 3 }, () => readonly(path, {}, 200)));
  assert.ok(results[0].bytes.length > 100);
  assert.deepEqual(results[0].bytes, results[1].bytes);
  const root = join(ASSET_DIR, "derived", "thumbnails");
  assert.equal(readdirSync(root).filter(x => x.endsWith(".jpg")).length, 1);
  const sampleCount = () => performanceSnapshot().localWorkers.find(x => x.kind === "thumbnail")?.samples;
  const samples = sampleCount();
  await readonly(path, { method: "HEAD" }, 200); await readonly(path, {}, 200);
  assert.equal(sampleCount(), samples, "热读不可启动媒体进程");
  await generate("blue");
  const changed = await readonly(path, {}, 200);
  assert.notDeepEqual(changed.bytes, results[0].bytes);
  rmSync(source); await readonly(path, {}, 503);
  assert.equal(readdirSync(root).filter(x => x.endsWith(".jpg")).length, 2);
});

test("发行封面正常/失效/缺失只读；分镜规划GET不拼版、不建任务", async () => {
  const f = fixture(), at = new Date().toISOString(), id = `dst_read_${seq}`;
  const poster = Buffer.alloc(24); poster.write("PNG", 1, "ascii"); poster.writeUInt32BE(300, 16); poster.writeUInt32BE(400, 20);
  const path = write(join(directory, "posters", "E02_本集_3x4.png"), poster);
  run(`INSERT INTO distribution_tasks(id,drama_id,platform,render_id,status,cover_path,created_at,updated_at)
    VALUES(?,?,'kuaishou',?,'draft',?,?,?)`, id, f.drama.id, f.render, path, at, at);
  const urls = [`/distribution/tasks/${id}/cover`, `/distribution/renders/${f.render}/cover`];
  for (const url of urls) {
    assert.deepEqual((await readonly(url, { headers: { range: "bytes=0-3" } }, 206)).bytes, poster.subarray(0, 4));
    await readonly(url, { method: "HEAD" }, 200);
  }
  poster.writeUInt32BE(400, 16); poster.writeUInt32BE(300, 20); writeFileSync(path, poster);
  for (const url of urls) await readonly(url, {}, 404);
  rmSync(path); for (const url of urls) await readonly(url, {}, 404);
  const { seedProfilesIfEmpty } = await import("../providers/seed.ts"); seedProfilesIfEmpty();
  for (const url of ["/reference-host", "/profiles/text-codex-local/validate", `/shots/${f.shot.id}/reference-packing?capability=image&profileId=image-codex-local`,
    `/shots/${f.shot.id}/reference-packing?capability=video&profileId=video-jimeng-browser`, `/shots/${f.shot.id}/refine-keyframe`]) {
    for (const method of ["GET", "HEAD"]) await readonly(url, { method }, 200);
  }
  await readonly(`/shots/${f.shot.id}/reference-packing?capability=bad`, {}, 400);
  await readonly(`/shots/${f.shot.id}/prop-continuity/removal?propName=不存在`, {}, 409);
});

test("自托管参考下载只读流式、保持公开缓存/CORS；路径校验和文件失效不上传或续期", async () => {
  const { Hono } = await import("hono");
  const { selfHostedReferenceResponse, REF_DIR } = await import("../reference-host.ts");
  const app = new Hono(); app.get("/ref/:file", c => selfHostedReferenceResponse(c.req.raw, c.req.param("file")));
  const name = "readonly-reference.png", path = write(join(REF_DIR, name));
  const n = changes(), before = performanceSnapshot().mediaBytes;
  const response = await app.request(`/ref/${name}`, { headers: { range: "bytes=5-9" } });
  assert.equal(response.status, 206); assert.deepEqual(Buffer.from(await response.arrayBuffer()), content.subarray(5, 10));
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "public, max-age=86400, immutable");
  const head = await app.request(`/ref/${name}`, { method: "HEAD" }); assert.equal(head.status, 200); assert.equal((await head.arrayBuffer()).byteLength, 0);
  const cached = await app.request(`/ref/${name}`, { headers: { "if-none-match": response.headers.get("etag")! } }); assert.equal(cached.status, 304);
  assert.equal(performanceSnapshot().mediaBytes - before, 5);
  for (const invalid of ["x.png", "../outside.png", "nested/file.png", "reference.html", "..%2Foutside.png"]) {
    assert.equal((await selfHostedReferenceResponse(new Request("http://test/ref"), invalid)).status, 400);
  }
  rmSync(path); assert.equal((await app.request(`/ref/${name}`)).status, 404);
  assert.equal(changes(), n); assert.deepEqual(readdirSync(REF_DIR), []);
});

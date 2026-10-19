import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");

// A real, locally encoded 3:4 PNG with four distinguishable panels. No image
// provider, browser, Python or FFmpeg is needed to manufacture this fixture.
function fourPanels(): Buffer {
  const width = 600, height = 800, pixels = Buffer.alloc(height * (1 + width * 3));
  const colors = [[180, 40, 30], [30, 140, 60], [30, 60, 180], [180, 130, 30]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = colors[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)]!;
    for (let c = 0; c < 3; c++) pixels[y * (1 + width * 3) + 1 + x * 3 + c] = color[c]!;
  }
  function chunk(type: string, content: Buffer) {
    const bytes = Buffer.concat([Buffer.from(type), content]); let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4); length.writeUInt32BE(content.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, bytes, checksum]);
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

test("实际server interval在页面关闭且镜头被scope排除时自动审核人工产图，不续跑或重置4/4预算", { timeout: 65_000 }, async () => {
  const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-manual-qc-server-"));
  const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory,
    KERNEL_MEDIA_RESOURCE_DB: join(directory, "private-media.sqlite"), KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
    KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
  const { db, get, all, run, toJson, newId, nowIso } = await import("../db.ts");
  const { createDrama, createEpisode, createShot, getShot } = await import("../domain.ts");
  (await import("../providers/seed.ts")).seedProfilesIfEmpty();
  const { startEpisodePipeline, getEpisodePipeline, keyframeInputSignature } = await import("./episode-pipeline.ts");
  let child: ReturnType<typeof spawn> | undefined, logs = "";
  try {
    const drama = createDrama({ title: "真实服务人工QC隔离验收", enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.image-attempt-limit": "4" } });
    const episode = createEpisode({ dramaId: drama.id, code: "E16", title: "未来禁令" });
    const shot = createShot({ episodeId: episode.id, code: "SH004", title: "空房", prompt: "无人空房，关闭的窗户始终关闭。",
      keyframePrompt: "左上：空房窗户关闭。右上：机位靠近。左下：窗户保持关闭。右下：空房窗户关闭。",
      keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({ position, role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "无人空房窗户关闭。" })),
      specJson: toJson({ firstFrame: "无人空房窗户关闭", lastFrame: "无人空房窗户仍关闭" }) });
    const parent = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", runScope: "production", autoReviewEnabled: true,
      textProfileId: "text-codex-local", imageProfileId: "image-codex-local" })!;
    run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
    getEpisodePipeline(episode.id, true);
    const childId = newId("spipe"), at = nowIso(), signature = keyframeInputSignature(getShot(shot.id)!);
    const generations = Array.from({ length: 4 }, () => {
      const id = newId("job");
      run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,cost_micros,created_at,finished_at)
        VALUES(?,?,'image','image-codex-local','{}','shot',?,?,'succeeded','{}',1234,?,?)`, id, drama.id, shot.id,
      toJson({ prompt: "历史自动四格", options: { pipelineOwner: { pipelineId: parent.id, runId: parent.runId, shotNodeId: childId } } }), at, at);
      return { jobId: id, inputSignature: signature, qc: "failed" };
    });
    const error = toJson({ code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: "原自动生图4/4已耗尽" });
    const state = { keyframeRounds: { [shot.id]: [{ id: newId("round"), imageLimit: 4, replanLimit: 4, replanBaseline: 0, startedAt: at, generations }] },
      keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } },
      keyframeBlocks: { [shot.id]: { shotId: shot.id, shotCode: shot.code, inputSignature: signature, category: "状态演化", reason: "旧修复阻断", blockedAt: at } },
      keyframeHardFailure: { shotId: shot.id, category: "状态演化", remediationSignature: signature, consecutive: 4 } };
    run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
      VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,NULL,40,'旧人工停点',?,?,?)`, childId, parent.id, shot.id, episode.id, parent.runId, toJson(parent.config), toJson(state), error, at, at);
    run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=?,error_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1,
      shotResumeFence: { runId: parent.runId, allowedCheckpointIds: ["another-checkpoint-only"] } }), error, parent.id);
    const originalJobs = all("SELECT * FROM jobs WHERE drama_id=? ORDER BY id", drama.id);
    const projection = () => ({ parent: get("SELECT run_id,status,stage,config_json,state_json,error_json,active_job_id FROM episode_pipelines WHERE id=?", parent.id),
      child: get("SELECT run_id,status,stage,config_json,state_json,error_json,active_job_id FROM episode_shot_pipelines WHERE id=?", childId) });
    const originalState = projection(), image = join(directory, "four-panels.png"), callsPath = join(directory, "adapter-calls.json"),
      releasePath = join(directory, "release-private-qc"), preload = join(directory, "mock-providers.mjs");
    writeFileSync(image, fourPanels());
    const socket = createServer(); socket.listen(0, "127.0.0.1"); await once(socket, "listening");
    const address = socket.address(); assert(address && typeof address === "object"); const port = address.port;
    await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    writeFileSync(preload, `import assert from 'node:assert/strict';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {copyFileSync,existsSync,mkdirSync,writeFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {getAdapter,listAdapters} from ${JSON.stringify(new URL("../providers/adapters/index.ts", import.meta.url).href)};
const count={image:0,qc:0,denied:0,external:0};
const save=()=>writeFileSync(${JSON.stringify(callsPath)},JSON.stringify(count));
const deny=(...args)=>{count.denied++;save();console.error('PRIVATE_RUNTIME_DENIED',args.slice(0,3));throw Error('PRIVATE_RUNTIME_UNEXPECTED_OPERATION');};
for(const adapter of listAdapters())for(const method of ['run','submit','poll'])if(adapter[method])adapter[method]=deny;
getAdapter('codex-image-agent').run=async ctx=>{count.image++;save();mkdirSync(ctx.dataDir,{recursive:true});const path=join(ctx.dataDir,'four-panels.png');copyFileSync(${JSON.stringify(image)},path);return {ok:true,output:{kind:'file',path,mime:'image/png',width:600,height:800,bytes:statSync(path).size}};};
getAdapter('codex-agent').run=async(ctx,request)=>{assert.equal(request.options?.taskRole,'keyframe-image-qc');assert.equal(request.options?.pipelineOwner,undefined);count.qc++;save();const deadline=Date.now()+20000;while(!existsSync(${JSON.stringify(releasePath)})&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));assert(existsSync(${JSON.stringify(releasePath)}),'Private QC was not released after observing its real pending/running state');return {ok:true,output:{kind:'text',text:JSON.stringify({overall:'pass',score:99,summary:'四格状态成立',hardIssues:[],warnings:[],feedback:'',propStates:[],findings:[]})}};};
const realFetch=globalThis.fetch;globalThis.fetch=(input,options)=>{const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);if(url.origin!==${JSON.stringify(`http://127.0.0.1:${port}`)}){count.external++;save();throw Error('PRIVATE_RUNTIME_EXTERNAL_FETCH');}return realFetch(input,options);};
const originalSync=cp.spawnSync.bind(cp);cp.spawnSync=(command,args,options)=>{const a=JSON.stringify(args);if(!['["-version"]','["--version"]','["-NoProfile","-Command","$PSVersionTable.PSVersion.ToString()"]'].includes(a))return deny('spawnSync',command,args);return originalSync(command,args,options);};
const originalSpawn=cp.spawn.bind(cp),ownBirth="$ErrorActionPreference = 'Stop'; $started = (Get-Process -Id "+process.pid+" -ErrorAction Stop).StartTime.ToUniversalTime(); @{ birth = 'windows:' + $started.Ticks.ToString([System.Globalization.CultureInfo]::InvariantCulture); startedAtMs = ([DateTimeOffset]$started).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress";
cp.spawn=(command,args,options)=>{const ownProbe=join(process.env.SystemRoot??process.env.SYSTEMROOT??'','System32','WindowsPowerShell','v1.0','powershell.exe');if(process.platform==='win32'&&String(command).toLowerCase()===ownProbe.toLowerCase()&&JSON.stringify(args)===JSON.stringify(['-NoLogo','-NoProfile','-NonInteractive','-Command',ownBirth]))return originalSpawn(command,args,options);return deny('spawn',command,args);};
for(const method of ['exec','execFile','execSync','execFileSync','fork'])cp[method]=(...args)=>deny(method,...args);syncBuiltinESMExports();save();
`);
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
    Object.assign(env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "private-media.sqlite"),
      HOME: directory, USERPROFILE: directory, CODEX_HOME: join(directory, "no-codex-login"), PORT: String(port), HOST: "127.0.0.1",
      KERNEL_TICK_MS: "100", KERNEL_BACKGROUND_AUTOMATION_ENABLED: "1", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
    child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, join(sourceRoot, "src", "server.ts")], { cwd: sourceRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", chunk => { logs = (logs + String(chunk)).slice(-14_000); });
    child.stderr?.on("data", chunk => { logs = (logs + String(chunk)).slice(-14_000); });
    const base = `http://127.0.0.1:${port}/api`, deadline = Date.now() + 45_000;
    const pause = () => new Promise(resolve => setTimeout(resolve, 50));
    let healthy = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try { healthy = (await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).ok; } catch { /* Server is still binding its private port. */ }
      if (healthy) break; await pause();
    }
    assert(healthy, `Private server failed to start: ${logs}`);
    assert.deepEqual(projection(), originalState, "Startup must retain the excluded exhausted checkpoint");
    const submitted = await fetch(`${base}/shots/${shot.id}/generate`, { method: "POST", headers: { "content-type": "application/json" },
      body: toJson({ capability: "image", profileId: "image-codex-local", prompt: shot.keyframePrompt }), signal: AbortSignal.timeout(5000) });
    assert.equal(submitted.status, 202, await submitted.clone().text());
    const result = await submitted.json() as { job: { id: string } };
    let visible: any, observedRunning = false;
    while (Date.now() < deadline && child.exitCode === null) {
      const response = await fetch(`${base}/shots/${shot.id}`, { signal: AbortSignal.timeout(3000) }); assert.equal(response.status, 200);
      visible = await response.json();
      if (!observedRunning && visible.manualKeyframeQcPending === true
        && visible.jobs?.some((job: any) => job.id === result.job.id && job.status === "succeeded")
        && visible.assets?.some((asset: any) => asset.jobId === result.job.id && asset.keyframeQc?.status === "running")) {
        observedRunning = true; writeFileSync(releasePath, "The real HTTP shot response exposed pending/running QC");
      }
      if (visible.assets?.some((asset: any) => asset.jobId === result.job.id && asset.keyframeQc?.status === "passed") && visible.manualKeyframeQcPending === false) break;
      await pause();
    }
    assert(observedRunning, `Actual HTTP polling must expose the succeeded image's pending/running QC before its result: ${logs}`);
    assert(visible?.assets?.some((asset: any) => asset.jobId === result.job.id && asset.keyframeQc?.status === "passed"), `Actual server interval did not review the actual generated asset: ${logs}`);
    assert.equal(visible.manualKeyframeQcPending, false); assert.equal(visible.assets.filter((asset: any) => asset.selected).length, 0);
    assert.equal(visible.jobs.find((job: any) => job.id === result.job.id)?.status, "succeeded");
    // Leave several more real intervals to expose accidental duplicate QC or continuation.
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(JSON.parse(readFileSync(callsPath, "utf8")), { image: 1, qc: 1, denied: 0, external: 0 }, logs);
    assert.deepEqual(projection(), originalState, "QC is not permission to resume, change the scope fence or replenish an exhausted round");
    assert.deepEqual(all("SELECT * FROM jobs WHERE drama_id=? AND id<>? ORDER BY id", drama.id, result.job.id), originalJobs);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE drama_id=? AND capability='image'", drama.id)!.n, 5);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM keyframe_image_qc WHERE shot_id=?", shot.id)!.n, 1);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); assert(child.kill(), "Only the exact owned server child may be stopped");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Private server did not exit")), 5000); })]); }
      finally { if (timer) clearTimeout(timer); }
    }
    db.close(); assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
    assert(basename(directory).startsWith("starforge-manual-qc-server-"));
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true });
  }
});

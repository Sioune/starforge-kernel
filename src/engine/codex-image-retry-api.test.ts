import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Use --import ./scripts/test-runtime-isolation.mjs");
const temporaryRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(temporaryRoot, "starforge-original-retry-api-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "no-real-login"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
delete process.env.KERNEL_CODEX_TEXT_EXECUTABLE; delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
const { db, get, all, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, updateShot } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { listAdapters } = await import("../providers/adapters/index.ts");
const { withJobBusinessOwner } = await import("./job-business-owner.ts");
const { createJob, getJob } = await import("./runner.ts");
const { beginCodexImageReceipt, recordCodexImageEvent, recordCodexImageExecutionError } = await import("./codex-image-receipt.ts");
const { startEpisodePipeline, getEpisodePipeline, keyframeInputSignature, tickEpisodePipelines,
  getPipelineExecutionSnapshot } = await import("../pipeline/episode-pipeline.ts");
const { api } = await import("../api.ts");
const originalSpawn = childProcess.spawn, originalFetch = globalThis.fetch;
const adapters = listAdapters().map(adapter => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
let probes = 0, probeMode = "rate", beforeProbe: (() => void) | undefined, serial = 0;
const rpcMethods: string[][] = [];

// Redirect only the explicit private node/app-server pair. The actual default
// probe still performs and parses its real collection-only JSON-RPC protocol.
const rpc = `import readline from 'node:readline';const mode=process.argv[1];
const items=mode==='tool'?[{type:'imageGeneration',status:'inProgress'}]:[];
readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
 if(r.method==='initialize')console.log(JSON.stringify({id:r.id,result:{}}));
 if(r.method==='thread/read')console.log(JSON.stringify({id:r.id,result:{thread:{id:r.params.threadId,model:'gpt-5.6-sol',status:{type:'notLoaded'}}}}));
 if(r.method==='thread/turns/list')console.log(JSON.stringify({id:r.id,result:{data:[{id:'turn-1',status:'failed',itemsView:'full',items,error:{message:'HTTP 429 Too Many Requests'}}]}}));
 if(r.method==='thread/items/list')console.log(JSON.stringify({id:r.id,result:{data:items.map(item=>({turnId:'turn-1',item}))}}));});`;
beforeEach(() => {
  probes = 0; probeMode = "rate"; beforeProbe = undefined; rpcMethods.length = 0;
  globalThis.fetch = async () => assert.fail("PRIVATE_API_TEST_FORBIDS_NETWORK");
  for (const { adapter } of adapters) {
    const deny = async (): Promise<never> => assert.fail(`PRIVATE_API_TEST_FORBIDS_PROVIDER:${adapter.id}`);
    if (adapter.run) adapter.run = deny; if (adapter.submit) adapter.submit = deny; if (adapter.poll) adapter.poll = deny;
  }
  childProcess.spawn = ((executable: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
    assert.equal(executable, process.execPath, "Never start an installed Codex or another executable");
    assert.deepEqual(args, ["app-server"], "Only the read-only native transport may run");
    probes++; beforeProbe?.();
    const child = originalSpawn(process.execPath, ["--input-type=module", "-e", rpc, probeMode], options);
    const methods: string[] = []; rpcMethods.push(methods);
    const stdin = child.stdin!, write = stdin.write.bind(stdin);
    stdin.write = ((...args: unknown[]) => {
      for (const line of String(args[0]).trim().split("\n")) if (line) methods.push(JSON.parse(line).method);
      return Reflect.apply(write, undefined, args) as boolean;
    }) as typeof stdin.write;
    return child;
  }) as unknown as typeof childProcess.spawn;
  syncBuiltinESMExports();
});
afterEach(() => {
  childProcess.spawn = originalSpawn; syncBuiltinESMExports(); globalThis.fetch = originalFetch;
  for (const saved of adapters) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
  for (const methods of rpcMethods) {
    assert.deepEqual(methods.slice(0, 3), ["initialize", "initialized", "thread/read"]);
    for (const method of methods) assert.match(method, /^(initialize|initialized|thread\/(read|turns\/list|items\/list))$/u, `不允许的 RPC：${method}`);
  }
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  run("UPDATE episode_pipelines SET status='paused'");
});
after(() => {
  db.close(); assert.equal(dirname(directory), temporaryRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-original-retry-api-")); rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const n = ++serial, at = nowIso();
  const drama = createDrama({ title: `Private checkpoint API ${n}`, enginePreferences: { automationMode: "codex",
    "kernel.engine.pipeline.image-attempt-limit": "8" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E17", title: "Private original" });
  const shot = createShot({ episodeId: episode.id, code: "SH006", title: "Private", prompt: "空房间。", keyframePrompt: "空房间，四格无人物。",
    keyframePanels: ["左上", "右上", "左下", "右下"].map((position, index) => ({ position,
      role: ["First", "过渡1", "过渡2", "Last"][index]!, description: "空房间。" })) });
  const profile = upsertProfile({ id: `private-retry-api-${n}`, capability: "image", label: "Private read-only RPC", adapter: "codex-image-agent",
    config: { model: "gpt-5.6-sol", codexExecutable: process.execPath } });
  const parent = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", runScope: "production" })!;
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id);
  const childId = newId("spipe"), source = keyframeInputSignature(shot);
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,error_json,created_at,updated_at) VALUES(?,?,?,?,?,'running','generate-keyframes',?,'{}',NULL,0.5,'Private',NULL,?,?)`,
  childId, parent.id, shot.id, episode.id, parent.runId, toJson(parent.config), at, at);
  const made = withJobBusinessOwner({ pipelineId: parent.id, runId: parent.runId, shotNodeId: childId }, () => createJob({
    capability: "image", targetType: "shot", targetId: shot.id, profileId: profile.id,
    request: { prompt: shot.keyframePrompt, options: { taskRole: "keyframe-image", keyframeSourceSignature: source } } }));
  assert(made.ok); const id = made.job.id;
  const state = { activeAction: "keyframe-image", activeTargetId: shot.id, keyframeRemediationAttempts: { [shot.id]: { attempts: 2 } },
    keyframeRounds: { [shot.id]: [{ id: newId("round"), imageLimit: 8, replanBaseline: 2, generations: [
      { jobId: "private-paid-1", inputSignature: source, qc: "failed" }, { jobId: "private-paid-2", inputSignature: source, qc: "failed" },
      { jobId: id, inputSignature: source }] }] } };
  const error = { code: "CODEX_IMAGE_RETRY_SOURCE_CHANGED", message: "Private legacy classifier failure", retryable: true };
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?", parent.id);
  run("UPDATE episode_shot_pipelines SET status='attention',active_job_id=?,state_json=?,error_json=? WHERE id=?", id, toJson(state), toJson(error), childId);
  run("UPDATE jobs SET status='failed',attempt=1,finished_at=?,error_json=? WHERE id=?", at, toJson(error), id);
  const job = get<{ input_json: string; profile_snapshot_json: string }>("SELECT input_json,profile_snapshot_json FROM jobs WHERE id=?", id)!;
  const receipt = beginCodexImageReceipt({ profile: JSON.parse(job.profile_snapshot_json), jobId: id, jobAttempt: 1, dataDir: directory,
    signal: new AbortController().signal, fetch: globalThis.fetch, log: () => {} }, JSON.parse(job.input_json), "gpt-5.6-sol");
  recordCodexImageEvent(receipt, { type: "thread.started", thread_id: `private-api-thread-${n}` });
  recordCodexImageEvent(receipt, { type: "turn.failed", error: { message: "HTTP 429 Too Many Requests" } });
  recordCodexImageExecutionError(receipt, "HTTP 429 Too Many Requests");
  const capture = () => ({ parent: get<Record<string, unknown>>("SELECT * FROM episode_pipelines WHERE id=?", parent.id),
    child: get<Record<string, unknown>>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId), job: get<Record<string, unknown>>("SELECT * FROM jobs WHERE id=?", id) });
  const checkpoint = { runId: parent.runId, checkpointId: childId, checkpointUpdatedAt: at };
  return { id, parent, episode, shot, childId, state, capture, checkpoint };
}
const request = async (id: string, body: unknown) => {
  const response = await api.request(`/jobs/${id}/retry-unsubmitted-image`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  let parsed: { ok: boolean; error?: { code: string }; result?: { status: string } };
  try { parsed = JSON.parse(text); } catch { assert.equal(response.status, 500); parsed = { ok: false }; }
  return { response, body: parsed };
};

test("真实HTTP原子原任务恢复：先只读线程证明，再一次恢复检查点与同job许可，原3/8/输入/费用不变", async () => {
  const f = fixture(), before = f.capture();
  beforeProbe = () => { const observed = f.capture(); assert.equal(observed.child!.status, "attention"); assert.equal(observed.job!.status, "failed"); };
  const result = await request(f.id, { checkpoint: f.checkpoint }); assert.equal(result.response.status, 202); assert.equal(result.body.result?.status, "requeued");
  const after = f.capture(); assert.equal(after.parent!.status, "running"); assert.equal(after.child!.status, "running"); assert.equal(after.job!.status, "queued");
  for (const key of ["id", "attempt", "input_json", "profile_snapshot_json", "created_at", "cost_micros"]) assert.equal(after.job![key], before.job![key]);
  const state = JSON.parse(String(after.child!.state_json)); assert.deepEqual(state.keyframeRounds, f.state.keyframeRounds);
  assert.deepEqual(state.keyframeRemediationAttempts, f.state.keyframeRemediationAttempts);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.shot.id).length, 1); assert.equal(all("SELECT id FROM assets WHERE shot_id=?", f.shot.id).length, 0);
  assert.equal(probes, 1); assert.equal((await request(f.id, { checkpoint: f.checkpoint })).body.result?.status, "pending"); assert.equal(probes, 1);
  let jobReads = 0;
  globalThis.fetch = async input => {
    const url = new URL(String(input)); assert.equal(url.origin, "http://private-retry-api.invalid");
    assert.equal(url.pathname, `/api/jobs/${f.id}`); jobReads++;
    return api.request(url.pathname.replace(/^\/api/u, ""));
  };
  await tickEpisodePipelines("http://private-retry-api.invalid");
  const deadline = Date.now() + 5000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(lane => lane.active === 0)); assert.equal(jobReads, 1);
  const polled = f.capture(); assert.equal(polled.child!.status, "running"); assert.equal(polled.child!.error_json, null);
  assert.equal(polled.child!.active_job_id, f.id); assert.equal(polled.job!.status, "queued");
  assert.equal(JSON.parse(String(polled.child!.state_json)).keyframeRounds[f.shot.id][0].generations.length, 3);
});

test("无checkpoint维持旧行为：原attention不得隐式解锁，也不能付费重试", async () => {
  const f = fixture(), before = f.capture(), result = await request(f.id, {});
  assert.equal(result.response.status, 409); assert.deepEqual(f.capture(), before); assert.equal(probes, 1);
});

test("真实HTTP拒绝缺失/未知/超长/非文本checkpoint字段，且无原生probe或业务写入", async () => {
  const f = fixture(), before = f.capture();
  for (const body of [null, [], { profileId: "override" }, { checkpoint: null }, { checkpoint: {} },
    { checkpoint: { ...f.checkpoint, runId: 123 } }, { checkpoint: { ...f.checkpoint, runId: "x".repeat(101) } },
    { checkpoint: { ...f.checkpoint, model: "changed" } }]) assert.equal((await request(f.id, body)).response.status, 400);
  assert.equal(probes, 0); assert.deepEqual(f.capture(), before);
});

test("过期checkpoint token不得恢复父子，也不得排队旧job", async () => {
  const f = fixture(), before = f.capture(), result = await request(f.id, { checkpoint: { ...f.checkpoint, checkpointUpdatedAt: "old-time" } });
  assert.equal(result.response.status, 409); assert.deepEqual(f.capture(), before);
});

test("原线程已启动图像工具时保留原attention与失败记录，不先恢复检查点", async () => {
  const f = fixture(), before = f.capture(); probeMode = "tool";
  assert.equal((await request(f.id, { checkpoint: f.checkpoint })).response.status, 409);
  assert.deepEqual(f.capture(), before); assert.equal(probes, 1);
});

test("异步原线程proof期间人工改输入保留新输入并拒绝原子恢复", async () => {
  const f = fixture(), before = f.capture();
  beforeProbe = () => { updateShot(f.shot.id, { prompt: "人工已经改稿。" }); };
  assert.equal((await request(f.id, { checkpoint: f.checkpoint })).response.status, 409);
  assert.deepEqual(f.capture(), before); assert.equal(getShot(f.shot.id)!.prompt, "人工已经改稿。");
});

test("job许可SQL失败必须回滚已恢复父子；原job/轮次/费用均原样保留", async () => {
  const f = fixture(), before = f.capture();
  let reached = 0; db.function("private_retry_write_seen", () => { reached++; return 1; });
  const originalError = console.error;
  console.error = value => { assert.equal((value as Error).message, "PRIVATE_RETRY_COMMIT_REFUSED"); };
  db.exec(`CREATE TRIGGER private_retry_block BEFORE UPDATE OF status ON jobs WHEN NEW.id='${f.id}' AND NEW.status='queued'
    BEGIN SELECT private_retry_write_seen(); SELECT RAISE(ABORT,'PRIVATE_RETRY_COMMIT_REFUSED'); END`);
  try { const result = await request(f.id, { checkpoint: f.checkpoint }); assert(result.response.status >= 400); assert.equal(reached, 1); assert.deepEqual(f.capture(), before); }
  finally { console.error = originalError; db.exec("DROP TRIGGER private_retry_block"); }
});

test("原检查点真实lane仍在读旧失败回执时拒绝原子恢复，不能抢占运行中的检查点", async () => {
  const f = fixture();
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", f.parent.id);
  run("UPDATE episode_shot_pipelines SET status='running' WHERE id=?", f.childId);
  let entered!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async input => {
    const url = new URL(String(input)); assert.equal(url.origin, "http://private-retry-api.invalid");
    assert.equal(url.pathname, `/api/jobs/${f.id}`); entered(); await gate;
    return api.request(url.pathname.replace(/^\/api/u, ""));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await tickEpisodePipelines("http://private-retry-api.invalid");
    await Promise.race([arrived, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Private lane did not reach its read")), 5000); })]);
    clearTimeout(timer);
    assert(getPipelineExecutionSnapshot().lanes.some(lane => lane.active > 0));
    run("UPDATE episode_shot_pipelines SET status='attention' WHERE id=?", f.childId);
    const before = f.capture(), result = await request(f.id, { checkpoint: { ...f.checkpoint, checkpointUpdatedAt: before.child!.updated_at } });
    assert.equal(result.response.status, 409); assert.equal(result.body.error?.code, "PIPELINE_CHECKPOINT_BUSY"); assert.deepEqual(f.capture(), before);
  } finally {
    clearTimeout(timer); release(); const deadline = Date.now() + 5000;
    while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert(getPipelineExecutionSnapshot().lanes.every(lane => lane.active === 0));
  }
});

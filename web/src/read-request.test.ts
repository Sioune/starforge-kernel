import assert from "node:assert/strict";
import { test } from "node:test";
import { api, withPageReads } from "./api.ts";

test("续跑请求携带当前通道及样片模型，不只传执行方式", async () => {
  const original = globalThis.fetch;
  const config = { executionMode: "end-to-end" as const, textProfileId: "text-codex-local",
    imageProfileId: "image-codex-local", videoProfileId: "video-jimeng-browser", jimengModel: "Seedance 2.5 (样片模式)" as const };
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "/api/episodes/eps_resume/pipeline/resume");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(String(init?.body)), config);
    return Response.json({ ok: true, pipeline: { config } });
  };
  try { assert.deepEqual((await api.resumeEpisodePipeline("eps_resume", config)).pipeline.config, config); }
  finally { globalThis.fetch = original; }
});

test("仅继续此镜携带原轮次和检查点版本，不误调用整集续跑或传通道特批", async () => {
  const original = globalThis.fetch;
  const checkpoint = { runId: "prun_original", checkpointId: "spipe_original", checkpointUpdatedAt: "2026-10-01T00:00:00.000Z" };
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "/api/episodes/eps_original/pipeline/shots/sht_original/resume");
    assert.equal(init?.method, "POST"); assert.deepEqual(JSON.parse(String(init?.body)), checkpoint);
    return Response.json({ ok: true, pipeline: { runId: checkpoint.runId } });
  };
  try { assert.equal((await api.resumeEpisodeShotPipeline("eps_original", "sht_original", checkpoint)).pipeline.runId, checkpoint.runId); }
  finally { globalThis.fetch = original; }
});

test("同一路由 GET 合并，页面拥有的请求离页可取消且不影响全局读取",async()=>{
  const original=globalThis.fetch;
  const requests:Array<{signal:AbortSignal|undefined;resolve:(r:Response)=>void}>=[];
  globalThis.fetch=(_input,init)=>new Promise((resolve,reject)=>{
    const signal=init?.signal??undefined;
    requests.push({signal,resolve});signal?.addEventListener("abort",()=>reject(new DOMException("cancelled","AbortError")),{once:true});
  });
  try {
    const shared1=api.health(),shared2=api.health();assert.equal(requests.length,1);
    const controller=new AbortController();const local=withPageReads(controller.signal,()=>api.health());assert.equal(requests.length,2);
    controller.abort();await assert.rejects(local,{name:"AbortError"});
    requests[0].resolve(Response.json({ok:true,status:"ok"}));assert.deepEqual(await shared1,await shared2);
  } finally { globalThis.fetch=original; }
});
test("写入期间晚到的 GET 不可复活旧缓存或覆盖新的在途请求",async()=>{
  const original=globalThis.fetch;
  const requests:Array<{path:string;resolve:(r:Response)=>void}>=[];
  globalThis.fetch=(input)=>new Promise(resolve=>requests.push({path:String(input),resolve}));
  try {
    const before=api.profilesByCapability("text");
    const write=api.pauseEpisodePipeline("eps_perf");
    const after=api.profilesByCapability("text");assert.equal(requests.length,3);
    requests[1].resolve(Response.json({ok:true,pipeline:null}));await write;
    requests[0].resolve(Response.json({ok:true,profiles:[{id:"old"}]}));await before;
    const same=api.profilesByCapability("text");assert.equal(requests.length,3);
    requests[2].resolve(Response.json({ok:true,profiles:[{id:"new"}]}));assert.equal((await after).profiles[0].id,"new");assert.deepEqual(await same,await after);
    assert.equal((await api.profilesByCapability("text")).profiles[0].id,"new");
  } finally { globalThis.fetch=original; }
});

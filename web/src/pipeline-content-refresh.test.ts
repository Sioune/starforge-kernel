import assert from "node:assert/strict";
import { test } from "node:test";
import { api, withPageReads, type EpisodePipeline } from "./api.ts";
import { PipelineContentReadTracker } from "./pipeline-content-refresh.ts";

test("状态心跳和错误文本变化不重读剧本，真实文本/优选版本改变才重读",async()=>{
  const tracker=new PipelineContentReadTracker();
  const pipeline={contentVersion:"content-1",status:"attention",updatedAt:"old",message:"等待人工"} as EpisodePipeline;
  let reads=0;const read=async()=>{reads++;return {};};
  await tracker.refresh(pipeline,read,"eps_tracker_heartbeat");
  await tracker.refresh({...pipeline,updatedAt:"new",message:"后续心跳",progress:.9},read,"eps_tracker_heartbeat");assert.equal(reads,1);
  await tracker.refresh({...pipeline,contentVersion:"content-2"},read,"eps_tracker_heartbeat");assert.equal(reads,2);
  await tracker.refresh({...pipeline,contentVersion:"content-2"},read,"eps_tracker_heartbeat");assert.equal(reads,2);
});

test("旧后端兼容只看业务产物变化，换剧集也必须确认独立首次正文",async()=>{
  const tracker=new PipelineContentReadTracker();
  const pipeline={runId:"run1",stage:"generate-videos",counts:{shots:9,videos:6},outputs:{assemblyId:null,masterRenderId:null,subtitleTrackId:null},
    shotCheckpoints:[{shotId:"shot1",stage:"generate-videos",activeJobId:"job1"}]} as unknown as EpisodePipeline;
  let reads=0;const read=async()=>{reads++;return {};};
  await tracker.refresh(pipeline,read,"eps_tracker_legacy");
  await tracker.refresh({...pipeline,message:"status",updatedAt:"heartbeat"},read,"eps_tracker_legacy");assert.equal(reads,1);
  await tracker.refresh({...pipeline,counts:{...pipeline.counts,videos:7}},read,"eps_tracker_legacy");assert.equal(reads,2);
  const changedEpisode=new PipelineContentReadTracker();assert.equal(changedEpisode.confirmed(pipeline),false);
  await changedEpisode.refresh(pipeline,read,"eps_tracker_other_legacy");assert.equal(reads,3);
});

test("状态轮询等待正文读组完成，正文暂时失败不吞掉真实内容变化",async()=>{
  const tracker=new PipelineContentReadTracker();let reads=0,finish!:(value:unknown)=>void;
  const original={contentVersion:"old"} as EpisodePipeline,current={contentVersion:"new"} as EpisodePipeline;
  await tracker.refresh(original,async()=>({}),"eps_tracker_failed_read");
  await tracker.refresh(current,async()=>{reads++;return undefined;}, "eps_tracker_failed_read");
  const pending=tracker.refresh(current,()=>{reads++;return new Promise(resolve=>{finish=resolve;});}, "eps_tracker_failed_read");
  let complete=false;void pending.then(()=>{complete=true;});await Promise.resolve();assert.equal(complete,false);
  finish({episode:{id:"current"}});await pending;
  await tracker.refresh(current,async()=>{reads++;return {};}, "eps_tracker_failed_read");assert.equal(reads,2);
});

test("新内容版本清除真实正文缓存并重新读取相关组，同版本心跳保留缓存且不读", async () => {
  const original = globalThis.fetch, episodeId = "eps_tracker_cached_body", otherId = "eps_tracker_unrelated";
  const counts = new Map<string, number>(); let revision = "old";
  globalThis.fetch = async input => {
    const path = String(input); counts.set(path, (counts.get(path) ?? 0) + 1);
    return path.startsWith("/api/profiles") ? Response.json({ ok: true, profiles: [] })
      : Response.json({ ok: true, episode: { id: path.includes(otherId) ? otherId : episodeId, dramaId: "dra_tracker", sourceScript: revision }, shots: [] });
  };
  try {
    const path = `/api/episodes/${episodeId}`, nav = `${path}/nav`;
    const tracker = new PipelineContentReadTracker();
    let returned = "", groups = 0;
    const read = async () => { groups++; const [body] = await Promise.all([api.episode(episodeId), api.episodeNav(episodeId)]); returned = body.episode.sourceScript; return body; };
    await tracker.refresh({ contentVersion: "v1" } as EpisodePipeline,read,episodeId);
    await api.episode(otherId); await api.profilesByCapability("audio");
    revision = "new";
    await tracker.refresh({ contentVersion: "v2" } as EpisodePipeline, read, episodeId);
    assert.equal(returned, "new"); assert.equal(counts.get(path), 2); assert.equal(counts.get(nav), 2);
    await tracker.refresh({ contentVersion: "v2", message: "heartbeat" } as EpisodePipeline, read, episodeId);
    await api.episode(episodeId); await api.episode(otherId); await api.profilesByCapability("audio");
    assert.equal(groups, 2); assert.equal(counts.get(path), 2);
    assert.equal(counts.get(`/api/episodes/${otherId}`), 1); assert.equal(counts.get("/api/profiles?capability=audio"), 1);
  } finally { globalThis.fetch = original; }
});

test("新内容版本废弃旧in-flight正文，路由取消不阻断另一订阅者的fresh读取", async () => {
  const original = globalThis.fetch, episodeId = "eps_tracker_pending_body", controller = new AbortController();
  const pending: Array<{ signal?: AbortSignal; resolve: (value: Response) => void }> = [];
  globalThis.fetch = (_input, options) => new Promise(resolve => pending.push({ signal: options?.signal ?? undefined, resolve }));
  try {
    const tracker = new PipelineContentReadTracker();
    await tracker.refresh({ contentVersion: "v1" } as EpisodePipeline,async()=>({}),episodeId);
    const old = api.episode(episodeId);
    let accepted = "";
    const refreshed = tracker.refresh({ contentVersion: "v2" } as EpisodePipeline, async () => {
      const body = await withPageReads(controller.signal, () => api.episode(episodeId)); accepted = body.episode.sourceScript; return body;
    }, episodeId);
    const shared = api.episode(episodeId); assert.equal(pending.length, 2);
    controller.abort(); await assert.rejects(refreshed, { name: "AbortError" });
    assert.equal(pending[1].signal?.aborted, false);
    pending[1].resolve(Response.json({ ok: true, episode: { id: episodeId, sourceScript: "new" }, shots: [] }));
    assert.equal((await shared).episode.sourceScript, "new");
    pending[0].resolve(Response.json({ ok: true, episode: { id: episodeId, sourceScript: "old" }, shots: [] }));
    assert.equal((await old).episode.sourceScript, "new"); assert.equal(accepted, "");
    let retries = 0;
    const retry = tracker.refresh({ contentVersion: "v2" } as EpisodePipeline, async () => { retries++; return api.episode(episodeId); }, episodeId);
    assert.equal(pending.length, 3, "cancelled body cannot acknowledge the new version");
    pending[2].resolve(Response.json({ ok: true, episode: { id: episodeId, sourceScript: "new" }, shots: [] }));
    await retry; assert.equal(retries, 1);
  } finally { globalThis.fetch = original; }
});

for (const initial of [null, {contentVersion:"v2"} as EpisodePipeline]) test(`首个${initial ? "版本" : "空流水线"}也废弃离页期间的真实旧缓存，失败后仍会重试`,async()=>{
  const original=globalThis.fetch,id=`eps_tracker_initial_${initial?"version":"null"}`;let calls=0,revision="old",returned="";
  globalThis.fetch=async()=>{calls++;return Response.json({ok:true,episode:{id,sourceScript:revision},shots:[]});};
  try {
    await api.episode(id);revision="new";assert.equal((await api.episode(id)).episode.sourceScript,"old");
    const tracker=new PipelineContentReadTracker();assert.equal(tracker.confirmed(initial),false);
    assert.equal(await tracker.refresh(initial,async()=>undefined,id),false);assert.equal(tracker.confirmed(initial),false);
    await tracker.refresh(initial,async()=>{const value=await api.episode(id);returned=value.episode.sourceScript;return value;},id);
    assert.equal(returned,"new");assert.equal(calls,2);assert.equal(tracker.confirmed(initial),true);
    await tracker.refresh(initial,async()=>{throw new Error("unchanged version must not reread");},id);
  } finally { globalThis.fetch=original; }
});

test("首次同版本慢读共享一次确认，较新版本完成后旧晚到回执不能倒退确认",async()=>{
  const tracker=new PipelineContentReadTracker(),a={contentVersion:"v1"} as EpisodePipeline,b={contentVersion:"v2"} as EpisodePipeline;
  let calls=0,finishA!:(value:unknown)=>void,finishB!:(value:unknown)=>void;
  const first=tracker.refresh(a,()=>{calls++;return new Promise(resolve=>{finishA=resolve;});},"eps_tracker_order");
  const same=tracker.refresh(a,async()=>{calls++;return {};},"eps_tracker_order");assert.equal(first,same);assert.equal(calls,1);
  const newer=tracker.refresh(b,()=>{calls++;return new Promise(resolve=>{finishB=resolve;});},"eps_tracker_order");
  finishB({episode:{id:"current"}});assert.equal(await newer,true);
  finishA({episode:{id:"old"}});assert.equal(await first,false);assert.equal(tracker.confirmed(a),false);assert.equal(tracker.confirmed(b),true);
  await tracker.refresh(b,async()=>{calls++;return {};},"eps_tracker_order");assert.equal(calls,2);
});

test("首次确认取消或异常不吞掉版本，下一次状态观察仍会重试",async()=>{
  const tracker=new PipelineContentReadTracker(),pipeline={contentVersion:"first"} as EpisodePipeline;let calls=0;
  await assert.rejects(tracker.refresh(pipeline,async()=>{calls++;throw new DOMException("cancelled","AbortError");},"eps_tracker_initial_abort"),{name:"AbortError"});
  assert.equal(tracker.confirmed(pipeline),false);
  assert.equal(await tracker.refresh(pipeline,async()=>{calls++;return undefined;},"eps_tracker_initial_abort"),false);
  assert.equal(tracker.confirmed(pipeline),false);
  assert.equal(await tracker.refresh(pipeline,async()=>{calls++;return {};},"eps_tracker_initial_abort"),true);assert.equal(calls,3);
});

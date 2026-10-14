import assert from "node:assert/strict";
import { test } from "node:test";
import { api, withPageReads, type EpisodePipeline } from "./api.ts";
import { PipelineContentReadTracker } from "./pipeline-content-refresh.ts";

test("状态心跳和错误文本变化不重读剧本，真实文本/优选版本改变才重读",()=>{
  const tracker=new PipelineContentReadTracker();
  const pipeline={contentVersion:"content-1",status:"attention",updatedAt:"old",message:"等待人工"} as EpisodePipeline;
  tracker.seed(pipeline);
  assert.equal(tracker.changed({...pipeline,updatedAt:"new",message:"后续心跳",progress:.9}),false);
  assert.equal(tracker.changed({...pipeline,contentVersion:"content-2"}),true);
  assert.equal(tracker.changed({...pipeline,contentVersion:"content-2"}),false);
});

test("旧后端兼容只看业务产物变化，换剧集使用独立首次快照",()=>{
  const tracker=new PipelineContentReadTracker();
  const pipeline={runId:"run1",stage:"generate-videos",counts:{shots:9,videos:6},outputs:{assemblyId:null,masterRenderId:null,subtitleTrackId:null},
    shotCheckpoints:[{shotId:"shot1",stage:"generate-videos",activeJobId:"job1"}]} as unknown as EpisodePipeline;
  tracker.seed(pipeline);assert.equal(tracker.changed({...pipeline,message:"status",updatedAt:"heartbeat"}),false);
  assert.equal(tracker.changed({...pipeline,counts:{...pipeline.counts,videos:7}}),true);
  assert.equal(new PipelineContentReadTracker().changed(pipeline),false);
});

test("状态轮询等待正文读组完成，正文暂时失败不吞掉真实内容变化",async()=>{
  const tracker=new PipelineContentReadTracker();let reads=0,finish!:(value:unknown)=>void;
  const original={contentVersion:"old"} as EpisodePipeline,current={contentVersion:"new"} as EpisodePipeline;
  tracker.seed(original);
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
    await api.episode(episodeId); await api.episodeNav(episodeId);
    await api.episode(otherId); await api.profilesByCapability("audio");
    const tracker = new PipelineContentReadTracker(); tracker.seed({ contentVersion: "v1" } as EpisodePipeline);
    revision = "new";
    let returned = "", groups = 0;
    const read = async () => { groups++; const [body] = await Promise.all([api.episode(episodeId), api.episodeNav(episodeId)]); returned = body.episode.sourceScript; return body; };
    await tracker.refresh({ contentVersion: "v2" } as EpisodePipeline, read, episodeId);
    assert.equal(returned, "new"); assert.equal(counts.get(path), 2); assert.equal(counts.get(nav), 2);
    await tracker.refresh({ contentVersion: "v2", message: "heartbeat" } as EpisodePipeline, read, episodeId);
    await api.episode(episodeId); await api.episode(otherId); await api.profilesByCapability("audio");
    assert.equal(groups, 1); assert.equal(counts.get(path), 2);
    assert.equal(counts.get(`/api/episodes/${otherId}`), 1); assert.equal(counts.get("/api/profiles?capability=audio"), 1);
  } finally { globalThis.fetch = original; }
});

test("新内容版本废弃旧in-flight正文，路由取消不阻断另一订阅者的fresh读取", async () => {
  const original = globalThis.fetch, episodeId = "eps_tracker_pending_body", controller = new AbortController();
  const pending: Array<{ signal?: AbortSignal; resolve: (value: Response) => void }> = [];
  globalThis.fetch = (_input, options) => new Promise(resolve => pending.push({ signal: options?.signal ?? undefined, resolve }));
  try {
    const old = api.episode(episodeId);
    const tracker = new PipelineContentReadTracker(); tracker.seed({ contentVersion: "v1" } as EpisodePipeline);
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

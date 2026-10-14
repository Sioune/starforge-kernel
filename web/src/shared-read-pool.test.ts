import assert from "node:assert/strict";
import { test } from "node:test";
import { SharedReadPool } from "./shared-read-pool.ts";
import { ApiReadDependencies } from "./api-invalidation.ts";

test("多个页面共享GET，各自取消；最后订阅者离开才取消传输，不缓存忽略取消的晚到结果", async () => {
  const pool = new SharedReadPool(), a = new AbortController(), b = new AbortController();
  const pending: Array<{signal:AbortSignal;resolve:(value:string)=>void}> = [];
  const work = (signal:AbortSignal) => new Promise<string>(resolve=>pending.push({signal,resolve}));
  const first=pool.read("same",work,{signal:a.signal,cacheMs:1000});
  const second=pool.read("same",work,{signal:b.signal,cacheMs:1000});
  assert.equal(pending.length,1);a.abort();await assert.rejects(first,{name:"AbortError"});assert.equal(pending[0].signal.aborted,false);
  b.abort();await assert.rejects(second,{name:"AbortError"});assert.equal(pending[0].signal.aborted,true);
  const third=pool.read("same",work,{cacheMs:1000});assert.equal(pending.length,2);
  pending[0].resolve("old");pending[1].resolve("new");assert.equal(await third,"new");
  assert.equal(await pool.read("same",work),"new");assert.equal(pending.length,2);
});

test("精准失效只重读受影响数据，持续写入不能让过期GET无限重试",async()=>{
  const pool=new SharedReadPool();let providerReads=0;
  await pool.read("profiles",async()=>++providerReads,{cacheMs:1000});
  pool.invalidate(key=>key==="episode");assert.equal(await pool.read("profiles",async()=>++providerReads),1);
  let attempts=0;
  await assert.rejects(pool.read("episode",async()=>{attempts++;pool.invalidate(key=>key==="episode");return "stale";}),
    error=>(error as Error&{code:string}).code==="READ_SUPERSEDED");assert.equal(attempts,3);
});

test("写后旧GET即便失败也只接受当前版本重读，不能把旧错误回填界面",async()=>{
  const pool=new SharedReadPool();let rejectOld!:(reason:Error)=>void,calls=0;
  const work=async()=>{calls++;return calls===1 ? new Promise<string>((_,reject)=>{rejectOld=reject;}) : "current";};
  const pending=pool.read("episode",work);pool.invalidate(key=>key==="episode");rejectOld(new Error("old-read-error"));
  assert.equal(await pending,"current");assert.equal(calls,2);
});

test("镜头与总装保存按已知归属失效，不影响无关剧集和组合",()=>{
  const dependencies=new ApiReadDependencies();
  dependencies.remember({episode:{id:"eps_a",dramaId:"dra_a"}});dependencies.remember({episode:{id:"eps_b",dramaId:"dra_b"}});
  dependencies.remember({shot:{id:"sht_a",episodeId:"eps_a"}});dependencies.remember({shot:{id:"sht_b",episodeId:"eps_b"}});
  dependencies.remember({assembly:{id:"asm_a",episodeId:"eps_a",dramaId:"dra_a"}});
  dependencies.remember({assembly:{id:"asm_same_drama",episodeId:"eps_other",dramaId:"dra_a"}});
  dependencies.remember({assembly:{id:"asm_b",episodeId:"eps_b",dramaId:"dra_b"}});
  const affected=dependencies.affected("/api/shots/sht_a");
  assert.equal(affected("/api/shots/sht_a"),true);assert.equal(affected("/api/episodes/eps_a/nav"),true);
  assert.equal(affected("/api/shots/sht_b"),false);assert.equal(affected("/api/episodes/eps_b"),false);
  assert.equal(affected("/api/dramas/dra_b/dashboard"),false);assert.equal(affected("/api/profiles?capability=text"),false);
  assert.equal(affected("/api/pipeline-feed"),true);
  const labelSave=dependencies.affected("/api/assemblies/asm_a/character-labels/batch");
  assert.equal(labelSave("/api/assemblies/asm_a/status"),true);assert.equal(labelSave("/api/assemblies/asm_b/status"),false);
  assert.equal(labelSave("/api/shots/sht_a"),false);
  assert.equal(labelSave("/api/assemblies/asm_same_drama/character-labels"),true);
  assert.equal(labelSave("/api/assemblies/asm_b/character-labels"),false);
});

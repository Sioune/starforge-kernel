import assert from "node:assert/strict";
import { test } from "node:test";
import { api, withPageReads, WriteResultUnknownError } from "./api.ts";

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
    const controller=new AbortController();const local=withPageReads(controller.signal,()=>api.health());assert.equal(requests.length,1);
    controller.abort();await assert.rejects(local,{name:"AbortError"});
    assert.equal(requests[0].signal!.aborted,false,"离页不能取消仍有全局订阅者的传输");
    requests[0].resolve(Response.json({ok:true,status:"ok"}));assert.deepEqual(await shared1,await shared2);
  } finally { globalThis.fetch=original; }
});
test("相关写入开始和完成均失效旧读，晚到响应重读后才可应用",async()=>{
  const original=globalThis.fetch;
  const requests:Array<{path:string;resolve:(r:Response)=>void}>=[];
  globalThis.fetch=(input)=>new Promise(resolve=>requests.push({path:String(input),resolve}));
  try {
    const before=api.drama("dra_read_fence");
    const write=api.updateDrama("dra_read_fence",{title:"new"});
    const after=api.drama("dra_read_fence");assert.equal(requests.length,3);
    requests[1].resolve(Response.json({ok:true,drama:{id:"dra_read_fence",title:"new"}}));await write;
    requests[0].resolve(Response.json({ok:true,drama:{id:"dra_read_fence",title:"old"},episodes:[]}));
    requests[2].resolve(Response.json({ok:true,drama:{id:"dra_read_fence",title:"during-write"},episodes:[]}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.length,4,"两个过期订阅者应共享同一次当前版本重读");
    requests[3].resolve(Response.json({ok:true,drama:{id:"dra_read_fence",title:"new"},episodes:[]}));
    assert.equal((await before).drama.title,"new");assert.deepEqual(await before,await after);
    assert.equal((await api.drama("dra_read_fence")).drama.title,"new");assert.equal(requests.length,4);
  } finally { globalThis.fetch=original; }
});

test("保存人物标注不清空无关供应商缓存；未确认写入不自动重放",async()=>{
  const original=globalThis.fetch;let profileCalls=0,writes=0;
  globalThis.fetch=async(input)=>{
    if(String(input).startsWith("/api/profiles")){profileCalls++;return Response.json({ok:true,profiles:[]});}
    writes++;throw new DOMException("deadline","TimeoutError");
  };
  try{
    await api.profilesByCapability("audio");
    await assert.rejects(api.saveCharacterLabels("asm_timeout",{labels:[],expectedUpdatedAt:{}}),error=>
      error instanceof WriteResultUnknownError && error.code==="WRITE_RESULT_UNKNOWN");
    await api.profilesByCapability("audio");assert.equal(profileCalls,1);assert.equal(writes,1);
  }finally{globalThis.fetch=original;}
});

test("通知使用摘要发行接口，批量人物标注携带所有乐观版本且只提交一次",async()=>{
  const original=globalThis.fetch;let requests=0;
  globalThis.fetch=async(input,init)=>{
    requests++;
    if(init?.method==="GET"){assert.equal(String(input),"/api/distribution/tasks?view=summary");return Response.json({ok:true,tasks:[]});}
    assert.equal(String(input),"/api/assemblies/asm_batch/character-labels/batch");assert.equal(init?.method,"PATCH");
    assert.deepEqual(JSON.parse(String(init.body)),{labels:[{id:"lbl_a",characterName:"甲"}],expectedUpdatedAt:{lbl_a:"old"}});
    assert.ok(init.signal);return Response.json({ok:true,saved:1,labels:[{id:"lbl_a",characterName:"甲",updatedAt:"new"}]});
  };
  try{
    await api.distributionTaskFeed();
    assert.equal((await api.saveCharacterLabels("asm_batch",{labels:[{id:"lbl_a",characterName:"甲"}],expectedUpdatedAt:{lbl_a:"old"}})).saved,1);
    assert.equal(requests,2);
  }finally{globalThis.fetch=original;}
});

test("媒体导出和关键帧质检保留原长操作生命周期，仅批量标注显式增加30秒截止且不重放",async t=>{
  const original=globalThis.fetch,deadlines:number[]=[],signals:Array<AbortSignal|null|undefined>=[];
  t.mock.method(AbortSignal,"timeout",(milliseconds:number)=>{deadlines.push(milliseconds);return new AbortController().signal;});
  globalThis.fetch=async(input,init)=>{
    signals.push(init?.signal);
    if(String(input).endsWith("/batch"))throw new DOMException("deadline","TimeoutError");
    return Response.json({ok:true,upscale:{},qc:{}});
  };
  try{
    await api.exportLatestAssemblyFeature("asm_long_export");
    await api.runKeyframeImageQc("sht_long_qc","ast_long_qc");
    assert.deepEqual(deadlines,[]);assert.ok(signals.every(signal=>signal===undefined));
    await assert.rejects(api.saveCharacterLabels("asm_bounded_save",{labels:[],expectedUpdatedAt:{}}),error=>
      error instanceof WriteResultUnknownError && error.code==="WRITE_RESULT_UNKNOWN");
    assert.deepEqual(deadlines,[30_000]);assert.equal(signals.length,3);assert.ok(signals[2]);
  }finally{globalThis.fetch=original;}
});

test("人物写入收到不透明502或不完整成功回执只进入结果核对，不重放；明确409仍保留业务冲突",async()=>{
  const original=globalThis.fetch;let writes=0,reads=0;
  const modes=["opaque","bad-json","missing-labels","missing-saved","missing-target","conflict"];
  for(const mode of modes){
    globalThis.fetch=async(_input,init)=>{
      if(init?.method==="GET"){reads++;return Response.json({ok:true,labels:[]});}
      writes++;
      if(mode==="opaque")return new Response("gateway unavailable",{status:502});
      if(mode==="bad-json")return new Response("broken receipt",{status:200});
      if(mode==="missing-labels")return Response.json({ok:true,saved:1});
      if(mode==="missing-saved")return Response.json({ok:true,labels:[]});
      if(mode==="missing-target")return Response.json({ok:true,saved:1,labels:[]});
      return Response.json({ok:false,error:{code:"CHARACTER_LABEL_CONFLICT",message:"冲突"}},{status:409});
    };
    try{
      await assert.rejects(api.saveCharacterLabels(`asm_receipt_${mode}`,{labels:mode==="missing-target"?[{id:"lbl_expected"}]:[],expectedUpdatedAt:{}}),error=>mode==="conflict"
        ? (error as Error&{code:string}).code==="CHARACTER_LABEL_CONFLICT" : error instanceof WriteResultUnknownError);
      if(mode!=="conflict")await api.characterLabels(`asm_receipt_${mode}`);
    }finally{globalThis.fetch=original;}
  }
  assert.equal(writes,6);assert.equal(reads,5);
  globalThis.fetch=async()=>new Response("gateway unavailable",{status:502});
  try{await assert.rejects(api.health(),error=>!(error instanceof WriteResultUnknownError));}finally{globalThis.fetch=original;}
});

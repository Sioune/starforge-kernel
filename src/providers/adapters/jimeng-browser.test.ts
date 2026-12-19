import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-jimeng-resolve-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { assignJimengWorkerSlot, canManuallyResolveJimengTask, expectedJimengVideoPixels, getJimengBrowserTask, jimengBrowserAdapter, jimengResolutionForModel, jimengVisibleModelKey, normalizeJimengBrowserModel, updateJimengBrowserTask, validateJimengGenerationPatch } = await import("./jimeng-browser.ts");
const { db } = await import("../../db.ts");
const { resumeJimengBrowserTask, claimJimengBrowserTask, releaseJimengBrowserTask } = await import('./jimeng-browser.ts');
const { canResumeJimengPreparation } = await import('../../shared/jimeng-recovery.ts');

test('上传入口无法确认时仅允许明确未提交任务人工续接',()=>{
 const task={state:'awaiting_manual',error:'提交前准备失败：JIMENG_UPLOAD_CONTROL_UNCERTAIN: 当前编辑器上传入口不唯一。已用尽自动恢复次数',automation:{checkpoint:'model_selected'}};
 assert.equal(canResumeJimengPreparation(task),true);
 assert.equal(canResumeJimengPreparation({...task,error:'提交前准备失败：JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库面板身份不可确认'}),true);
 for(const patch of [{submissionAttempt:{}},{submittedAt:'2026-11-25'},{boundRecord:{}},{confirmationDecision:'manual_required'},{state:'paused'},{state:'cancelled'},{automation:{checkpoint:'submitted'}}])
  assert.equal(canResumeJimengPreparation({...task,...patch}),false);
});

test('仅明确未提交且素材对账失败的任务可记录用户确认并续接', async()=>{
 const id='job_user_confirmed_empty_library';
 const previous=process.env.KERNEL_JIMENG_AUTO_TAKEOVER;process.env.KERNEL_JIMENG_AUTO_TAKEOVER='1';
 try { await jimengBrowserAdapter.submit!({profile:{id:'video-jimeng-browser',label:'fixture',capability:'video',adapter:'jimeng-browser',enabled:true,priority:1,config:{model:'Seedance 2.5 (样片模式)'},transfer:{dataClasses:['prompt'],payloadShape:'multipart'},features:{}},jobId:id,dataDir:testDataDir,fetch,signal:new AbortController().signal,log:()=>{}},{prompt:'fixture',referenceImages:[]}); } finally { if(previous===undefined)delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER;else process.env.KERNEL_JIMENG_AUTO_TAKEOVER=previous; }
 const blocked=updateJimengBrowserTask(id,{state:'awaiting_manual',error:'提交前准备失败：JIMENG_LIBRARY_MATCH_UNCERTAIN: 素材未核对'})!;
 assert.equal(resumeJimengBrowserTask(id,'stale',true).ok,false);
 const resumed=resumeJimengBrowserTask(id,blocked.updatedAt,true); assert.equal(resumed.ok,true);
 if(resumed.ok) assert.equal(resumed.task.automation.preparationResumes?.at(-1)?.userConfirmedNoLibraryUploads,true);
 assert.equal(resumeJimengBrowserTask(id,blocked.updatedAt,true).ok,false);
 updateJimengBrowserTask(id,{state:'cancelled'});
});

test('参考面板点击超时有原任务显式续接入口；同版本只续接一次，付费及人工裁决不重投', async()=>{
 const id='job_upload_resume';
 const previous=process.env.KERNEL_JIMENG_AUTO_TAKEOVER;process.env.KERNEL_JIMENG_AUTO_TAKEOVER='1';
 try{await jimengBrowserAdapter.submit!({profile:{id:'video-jimeng-browser',label:'隔离',capability:'video',adapter:'jimeng-browser',enabled:true,priority:1,config:{model:'Seedance 2.5 (样片模式)'},transfer:{dataClasses:['prompt'],payloadShape:'multipart'},features:{}},jobId:id,dataDir:testDataDir,fetch,signal:new AbortController().signal,log:()=>{}},{prompt:'保留的原视频提示词',referenceImages:[]});}
 finally{if(previous===undefined)delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER;else process.env.KERNEL_JIMENG_AUTO_TAKEOVER=previous;}
 assignJimengWorkerSlot(id,'A');
 for(let i=0;i<3;i++){
  updateJimengBrowserTask(id,{state:'blocked_interference'});
  const claim=claimJimengBrowserTask(id,'isolated-upload',300,'A');assert.equal(claim.ok,true);
  if(claim.ok)releaseJimengBrowserTask(id,claim.leaseToken);
 }
 const error='提交前准备失败：locator.click: Timeout 5000ms exceeded.\nCall log:\n - waiting for locator(\'[data-content-generator-references="true"]:visible\').locator(\'[class*="expand-entry-"]\')\n。已用尽自动恢复次数';
 const blocked=updateJimengBrowserTask(id,{state:'awaiting_manual',error})!;
 assert.equal(canResumeJimengPreparation(blocked),true);
 for(const patch of [{submissionAttempt:{}},{submittedAt:'2026-10-06'},{boundRecord:{}},{confirmationDecision:'manual_required'},{state:'paused'},{state:'cancelled'},{error:'提交前准备失败：locator.click: Timeout 5000ms exceeded. 生成提交按钮'},{error:error.replace('expand-entry-','submit-button-')},{error:'提交前准备失败：平台审核拒绝'}])
  assert.equal(canResumeJimengPreparation({...blocked,...patch}),false);
 const profile={id:'video-jimeng-browser',label:'隔离',adapter:'jimeng-browser',capability:'video'};
 db.prepare("INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,remote_task_id,created_at) VALUES (?,'video','video-jimeng-browser',?,'shot','fixture-shot',?,'running',?,?)").run(id,JSON.stringify(profile),JSON.stringify({prompt:blocked.prompt}),id,new Date().toISOString());
 const count=Number((db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as {n:number}).n);
 const {api}=await import('../../api.ts');
 const post=()=>api.request(`/browser-automation/jimeng/tasks/${id}/resume`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({expectedUpdatedAt:blocked.updatedAt})});
 assert.equal((await post()).status,202);assert.equal((await post()).status,409);
 const restored=getJimengBrowserTask(id)!;
 assert.equal(restored.state,'awaiting_browser');assert.equal(restored.workerSlot,'A');assert.equal(restored.promptSha256,blocked.promptSha256);
 assert.deepEqual(restored.referenceImages,blocked.referenceImages);assert.equal(restored.submissionAttempt,undefined);
 assert.deepEqual(restored.automation.preparationResumes?.map(r=>[r.previousAttempts,r.previousError]),[[3,error]]);
 assert.equal(Number((db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as {n:number}).n),count);
});

test('创作入口技术拦停仅显式按原版本恢复；付费、风控、人工裁决和旧请求均不复活', async()=>{
 const id='job_preparation_resume';
 const previous=process.env.KERNEL_JIMENG_AUTO_TAKEOVER;process.env.KERNEL_JIMENG_AUTO_TAKEOVER='1';
 try{await jimengBrowserAdapter.submit!({profile:{id:'video-jimeng-browser',label:'隔离',capability:'video',adapter:'jimeng-browser',enabled:true,priority:1,config:{model:'Seedance 2.5 (样片模式)'},transfer:{dataClasses:['prompt'],payloadShape:'multipart'},features:{}},jobId:id,dataDir:testDataDir,fetch,signal:new AbortController().signal,log:()=>{}},{prompt:'原提示词',referenceImages:[]});}
 finally{if(previous===undefined)delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER;else process.env.KERNEL_JIMENG_AUTO_TAKEOVER=previous;}
 for(let i=0;i<3;i++){
  updateJimengBrowserTask(id,{state:'blocked_interference'});
  const claim=claimJimengBrowserTask(id,'isolated-controller');assert.equal(claim.ok,true);
  if(claim.ok)releaseJimengBrowserTask(id,claim.leaseToken);
 }
 const blocked=updateJimengBrowserTask(id,{state:'awaiting_manual',error:'提交前准备失败：JIMENG_CREATE_ENTRY_UNCERTAIN: 未唯一定位截图确认的创作入口。已用尽自动恢复次数'})!;
 assert.equal(canResumeJimengPreparation(blocked),true);
 assert.equal(resumeJimengBrowserTask(id).ok,false);
 assert.equal(resumeJimengBrowserTask(id,'stale').ok,false);
 const resumed=resumeJimengBrowserTask(id,blocked.updatedAt);
 assert.equal(resumed.ok,true);
 if(!resumed.ok)return;
 assert.equal(resumed.task.state,'awaiting_browser');
 assert.equal(resumed.task.automation.stageAttempt,0);
 assert.equal(resumed.task.promptSha256,blocked.promptSha256);
 assert.equal(resumed.task.automation.preparationResumes?.[0]?.previousAttempts,3);
 assert.equal(resumeJimengBrowserTask(id,blocked.updatedAt).ok,false,'Repeated POST is not another budget reset');
 for(const patch of [{submittedAt:new Date().toISOString()},{submissionAttempt:{}},{boundRecord:{}},{state:'cancelled'},{state:'paused'},{error:'用户要求人工处理'},{error:'提交前准备失败：平台风控拒绝'},{automation:{checkpoint:'submitted'}}]){
  assert.equal(canResumeJimengPreparation({...blocked,...patch}),false);
 }
 const lease=claimJimengBrowserTask(id,'still-alive');assert.equal(lease.ok,true);
 const leased=updateJimengBrowserTask(id,{state:'awaiting_manual',error:blocked.error})!;
 assert.equal(resumeJimengBrowserTask(id,leased.updatedAt).ok,false,'Live lease never overlaps');
 if(lease.ok)releaseJimengBrowserTask(id,lease.leaseToken);
 const latest=getJimengBrowserTask(id)!;
 const profile={id:'video-jimeng-browser',label:'隔离',adapter:'jimeng-browser',capability:'video'};
 db.prepare("INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,remote_task_id,created_at) VALUES (?,'video','video-jimeng-browser',?,'shot','fixture-shot',?,'running',?,?)").run(id,JSON.stringify(profile),JSON.stringify({prompt:'原提示词',options:{pipelineOwner:{pipelineId:'missing-parent',runId:'old-run'}}}),id,new Date().toISOString());
 const {api}=await import('../../api.ts');
 const post=(body:unknown)=>api.request(`/browser-automation/jimeng/tasks/${id}/resume`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await post({expectedUpdatedAt:latest.updatedAt})).status,409,'Cancelled/missing parent stays cancelled');
 db.prepare("UPDATE jobs SET input_json=? WHERE id=?").run(JSON.stringify({prompt:'原提示词'}),id);
 const view=await api.request(`/jobs/${id}`);const displayed=await view.json() as {job:{status:string;browserAttention:boolean;browserError:string}};
 assert.equal(displayed.job.status,'running','DB status not rewritten for display');assert.equal(displayed.job.browserAttention,true);assert.equal(displayed.job.browserError,blocked.error);
 assert.equal(getJimengBrowserTask(id)?.state,'awaiting_manual','GET does not resume');
 assert.equal((await post({expectedUpdatedAt:'old-page'})).status,409);
 assert.equal((await post({expectedUpdatedAt:latest.updatedAt})).status,202);
 assert.equal((await post({expectedUpdatedAt:latest.updatedAt})).status,409,'Lost response cannot repeatedly reset budget');
});

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test('独立命名回执单独保存，不覆盖付费提交；其他任务、默认组或无原结果的回执拒绝', async () => {
  const previous = process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
  process.env.KERNEL_JIMENG_AUTO_TAKEOVER = '1';
  try { await jimengBrowserAdapter.submit!({
    profile: { id: 'video-jimeng-browser', label: '隔离测试', capability: 'video', adapter: 'jimeng-browser', enabled: true,
      priority: 1, config: { model: 'Seedance 2.5 (样片模式)' }, transfer: { dataClasses: ['prompt'], payloadShape: 'multipart' }, features: {} },
    jobId: 'job_conversation_test', dataDir: testDataDir, fetch, signal: new AbortController().signal, log: () => {},
  }, { prompt: '只测试任务包及命名回执', referenceImages: [], options: { browserModel: 'Seedance 2.5 (样片模式)' } }); }
  finally { if (previous === undefined) delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER; else process.env.KERNEL_JIMENG_AUTO_TAKEOVER = previous; }
  const task = getJimengBrowserTask('job_conversation_test');
  assert.ok(task);
  const witness = { version: 1 as const, jobId: task.id, beforeNames: ['默认创作'], desiredName: `🤖 E05 SH003 · ${task.id}`, createdAt: new Date().toISOString(), reused: false };
  const workspace = { version: 1 as const, jobId: task.id, name: witness.desiredName, pageUrl: 'https://jimeng.jianying.com/ai-tool/generate?workspace=owned-A', verifiedAt: new Date().toISOString() };
  const saved = updateJimengBrowserTask(task.id, { conversationWitness: witness, conversationWorkspace: workspace, conversationRenamedAt: workspace.verifiedAt });
  assert.deepEqual(saved?.automation.conversationWorkspace, workspace);
  assert.equal(saved?.submissionAttempt, undefined, 'naming cannot masquerade as paid submission');
  assert.equal(saved?.automation.checkpoint, 'task_created');
  assert.equal(saved?.browserModel, task.browserModel);
  assert.throws(() => validateJimengGenerationPatch(task, { conversationWorkspace: { ...workspace, jobId: 'job_foreign' } }), /WORKSPACE_INVALID/);
  assert.throws(() => validateJimengGenerationPatch(task, { conversationWorkspace: { ...workspace, pageUrl: 'https://jimeng.jianying.com/ai-tool/generate?workspace=0' } }), /WORKSPACE_INVALID/);
  assert.throws(() => validateJimengGenerationPatch(task, { conversationWorkspace: { ...workspace, pageUrl: 'https://jimeng.jianying.com/ai-tool/generate' } }), /WORKSPACE_INVALID/);
  const paid = { ...saved!, submittedAt: new Date().toISOString() };
  assert.throws(() => validateJimengGenerationPatch(paid, { conversationWorkspace: workspace }), /WORKSPACE_INVALID/);
  assert.throws(() => validateJimengGenerationPatch(paid, { conversationWitness: { ...witness, beforeNames: [] } }), /WITNESS_INVALID/);
});

test("需要人工处理与超时失败的任务都允许人工结案", () => {
  assert.equal(canManuallyResolveJimengTask("awaiting_manual"), true);
  assert.equal(canManuallyResolveJimengTask("failed"), true);
});

test("仍在自动化流程中的任务不允许人工结案", () => {
  const blocked = [
    "awaiting_browser", "filling", "auto_confirming", "awaiting_confirmation",
    "submitted", "awaiting_collection", "collecting_result",
    "blocked_setup", "blocked_interference", "paused", "cancelled", "completed",
  ] as const;
  for (const state of blocked) {
    assert.equal(canManuallyResolveJimengTask(state), false, `${state} 不应允许人工结案`);
  }
});

test("样片模式与普通 2.5 严格区分，兼容网页半角和中文全角显示", () => {
  assert.equal(normalizeJimengBrowserModel("Seedance 2.5 (样片模式)"), "Seedance 2.5 (样片模式)");
  assert.equal(normalizeJimengBrowserModel("即梦 Seedance 2.5（样片模式）"), "Seedance 2.5 (样片模式)");
  assert.equal(normalizeJimengBrowserModel("选择模型： 即梦 Seedance 2.5 (样片模式) by Seed"), "Seedance 2.5 (样片模式)");
  assert.equal(normalizeJimengBrowserModel("即梦 Seedance 2.5"), "Seedance 2.5");
  assert.equal(normalizeJimengBrowserModel("即梦 Seedance 2.6 Flash"), "Seedance 2.6 Flash");
  assert.equal(jimengResolutionForModel("Seedance 2.6 Flash"), "720P");
  assert.notEqual(jimengVisibleModelKey("即梦 Seedance 2.5"), jimengVisibleModelKey("即梦 Seedance 2.5 (样片模式)"));
  assert.equal(jimengResolutionForModel("Seedance 2.5 (样片模式)"), "480P");
  assert.equal(jimengResolutionForModel("Seedance 2.5"), "720P");
  assert.equal(expectedJimengVideoPixels({ resolution: "480P", aspectRatio: "3:4" }), 480 * 640);
  assert.equal(expectedJimengVideoPixels({ resolution: "480P", aspectRatio: "1:1" }), 480 * 480);
  assert.equal(expectedJimengVideoPixels({ resolution: "720P", aspectRatio: "3:4" }), 1280 * 720);
});

test("选择样片模式只建立 480P 网页任务包，不触发提交", async () => {
  const previous = process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
  process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "1";
  try {
    const result = await jimengBrowserAdapter.submit!({
      profile: {
        id: "video-jimeng-browser", label: "即梦测试", capability: "video", adapter: "jimeng-browser",
        enabled: true, priority: 1, config: { model: "Seedance 2.0 mini" },
        transfer: { dataClasses: ["prompt"], payloadShape: "multipart" }, features: {},
      },
      jobId: "job_sample_mode_test", dataDir: testDataDir, fetch, signal: new AbortController().signal,
      log: () => {},
    }, { prompt: "只测试任务包", referenceImages: [], options: {
      browserModel: "Seedance 2.5 (样片模式)", aspectRatio: "3:4", durationSeconds: 10,
    } });
    assert.equal(result.ok, true);
    const task = getJimengBrowserTask("job_sample_mode_test");
    assert.equal(task?.state, "awaiting_browser");
    assert.equal(task?.browserModel, "Seedance 2.5 (样片模式)");
    assert.equal(task?.options.resolution, "480P");
    assert.equal(task?.options.generationMode, "视频生成");
    assert.equal(assignJimengWorkerSlot(task!.id, "A")?.workerSlot, "A");
    assert.equal(assignJimengWorkerSlot(task!.id, "B"), undefined, "已绑定任务不能因无活跃租约就换工作位");
    assert.equal(getJimengBrowserTask(task!.id)?.workerSlot, "A");
  } finally {
    if (previous == null) delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
    else process.env.KERNEL_JIMENG_AUTO_TAKEOVER = previous;
  }
});


test('上传技术修复限定未付费自动准备；提交身份、人工确认、平台拒绝与已有修复标记均保留',async()=>{
 const {canRepairJimengUploadPreparation,JIMENG_UPLOAD_REPAIR_VERSION}=await import('../../shared/jimeng-recovery.ts');
 const base={state:'awaiting_manual',error:'提交前准备失败：JIMENG_UPLOAD_INPUT_UNAVAILABLE: 原输入缺失',confirmationPolicy:{mode:'auto-below-limit'},automation:{checkpoint:'model_selected'}};
 assert.equal(canRepairJimengUploadPreparation(base),true);
 const timeout={...base,error:'提交前准备失败：JIMENG_REFERENCE_UPLOAD_TIMEOUT: serial 上传超时，0/1。已用尽自动恢复次数',
  uploadAudit:{receivedCount:0},automation:{...base.automation,uploadedReferenceCount:0}};
 assert.equal(canRepairJimengUploadPreparation(timeout),true);assert.equal(canResumeJimengPreparation(timeout),true);
 for(const patch of [{uploadAudit:{receivedCount:6}},{automation:{...timeout.automation,uploadedReferenceCount:6}},
  {automation:{...timeout.automation,referenceLayoutVersion:JIMENG_UPLOAD_REPAIR_VERSION}},
  {automation:{...timeout.automation,uploadRepair:{version:JIMENG_UPLOAD_REPAIR_VERSION}}},
  {error:'提交前准备失败：JIMENG_REFERENCE_UPLOAD_TIMEOUT: serial 上传超时，6/13'},
  {error:'提交前准备失败：JIMENG_OTHER_TIMEOUT: serial 上传超时，0/1'}])assert.equal(canRepairJimengUploadPreparation({...timeout,...patch}),false);
 for(const patch of [{state:'paused'},{state:'cancelled'},{state:'failed'},{submittedAt:'paid'}, {submissionAttempt:{}},{boundRecord:{}},
  {confirmationDecision:'manual_required'},{confirmationPolicy:{mode:'manual'}},{error:'即梦明确拒绝此镜：平台规则'},
  {error:'等待人工批准费用'},{automation:{checkpoint:'submitted'}},
  {automation:{...base.automation,uploadRepair:{version:JIMENG_UPLOAD_REPAIR_VERSION}}}])assert.equal(canRepairJimengUploadPreparation({...base,...patch}),false);
});

test('旧提交控件缺失仅获一次版本修复；真实换页、歧义、付费与人工预算均不覆盖',async()=>{
 const {canRepairJimengSubmissionPreparation,JIMENG_SUBMISSION_REPAIR_VERSION}=await import('../../shared/jimeng-recovery.ts');
 const message='提交前准备失败：JIMENG_SUBMIT_CONTEXT_LOST: 编辑器未就绪（结果详情 0、参考编辑器 1、模式 视频生成、参数入口 1、提交入口 0）；从原任务重新准备';
 const base={state:'awaiting_manual',error:message,confirmationPolicy:{mode:'auto-below-limit'},automation:{checkpoint:'prompt_filled'}};
 assert.equal(canRepairJimengSubmissionPreparation(base),true);
 for(const patch of [{state:'paused'},{state:'cancelled'},{state:'failed'},{state:'awaiting_confirmation'},
  {submittedAt:'paid'},{submissionAttempt:{}},{boundRecord:{}},{confirmationDecision:'manual_required'},
  {confirmationPolicy:{mode:'manual'}},{automation:{checkpoint:'model_selected'}},
  {automation:{...base.automation,submissionContextVersion:JIMENG_SUBMISSION_REPAIR_VERSION}},
  {automation:{...base.automation,submissionRepair:{version:JIMENG_SUBMISSION_REPAIR_VERSION}}},
  {error:message.replace('结果详情 0','结果详情 1')},{error:message.replace('参考编辑器 1','参考编辑器 2')},
  {error:message.replace('模式 视频生成','模式 Agent 模式')},{error:message.replace('参数入口 1','参数入口 0')},
  {error:message.replace('提交入口 0','提交入口 2')},{error:'页面预计需要500积分，超过原预算'},
  {error:'JIMENG_PLATFORM_REFUSED: 明确拒绝'}, {error:message.replace('JIMENG_SUBMIT_CONTEXT_LOST','JIMENG_OTHER')}])
  assert.equal(canRepairJimengSubmissionPreparation({...base,...patch}),false);
});

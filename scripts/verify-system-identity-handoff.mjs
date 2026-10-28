import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from './release-source-fingerprint.mjs';
const arg = key => process.argv[process.argv.indexOf(key)+1];
const root=resolve(import.meta.dirname,'..'),port=18928,origin=`http://127.0.0.1:${port}`;
if(process.argv.includes('--child')){
  const directory=resolve(arg('--data'));
  assert.match(relative(resolve(tmpdir()),directory),/^starforge-identity-browser-[^/\\]+$/);
  Object.assign(process.env,{NODE_ENV:'test',KERNEL_DATA_DIR:directory,KERNEL_MEDIA_RESOURCE_DB:join(directory,'resources.sqlite'),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED:'0',KERNEL_DISTRIBUTION_AUTOMATION_ENABLED:'0',KERNEL_JIMENG_AUTO_TAKEOVER:'0',
    KERNEL_SERVE_WEB:'1',KERNEL_WEB_DIST_DIR:join(root,'dist/web'),HOST:'127.0.0.1',PORT:String(port)});
  const originalFetch=globalThis.fetch;globalThis.fetch=(input,init)=>{
    assert.equal(new URL(typeof input==='string'||input instanceof URL?input:input.url).origin,origin,'External calls forbidden');return originalFetch(input,init);};
  const {db,newId,toJson}=await import('../src/db.ts');
  if(arg('--child')==='prepare'){
    (await import('../src/providers/seed.ts')).seedProfilesIfEmpty();
    const {createDrama,createEpisode,createShot}=await import('../src/domain.ts');
    const {createAssetItem}=await import('../src/assets/asset-items.ts');
    const {addShotAssetRef}=await import('../src/assets/shot-refs.ts');
    const {assetDiscoveryInput,assetDiscoveryRequest}=await import('../src/assets/runtime-asset-discovery.ts');
    const {createJob}=await import('../src/engine/runner.ts');
    const {startEpisodePipeline,getEpisodePipeline}=await import('../src/pipeline/episode-pipeline.ts');
    const fixtures=[];
    for(const pending of [false,true]){
      const drama=createDrama({title:`身份保存浏览器隔离 ${pending}`,enginePreferences:{automationMode:'codex'}});
      const episode=createEpisode({dramaId:drama.id,code:'TEST',title:'确认后自动接续'});
      const story=pending?'旧纸平放在桌上，四角完整可见。':'旧纸平放在桌上，四角完整可见；旧账册放在桌案右侧。';
      const shot=createShot({episodeId:episode.id,code:'SH007',title:'实体对应',prompt:story,specJson:toJson({firstFrame:story,lastFrame:story})});
      const item=createAssetItem({dramaId:drama.id,kind:'prop',entityCode:'PAPER',entityName:'八世记录',itemType:'prop-master',title:'八世记录形制锚点'});
      addShotAssetRef({shotId:shot.id,itemId:item.id});
      const targets=[item.id],names=[item.entityName];
      if(!pending){const second=createAssetItem({dramaId:drama.id,kind:'prop',entityCode:'BOOK',entityName:'旧账册',itemType:'prop-master',title:'旧账册形制锚点'});
        addShotAssetRef({shotId:shot.id,itemId:second.id});targets.push(second.id);names.push(second.entityName);}
      const parent=startEpisodePipeline(episode.id,{executionMode:'keyframe-gated',autoReviewEnabled:false,textProfileId:'text-codex-local'});
      getEpisodePipeline(episode.id,true);const nodeId=newId('spipe'),at=new Date().toISOString();
      const input=assetDiscoveryInput(shot.id,'已挂载道具名称待核','mounted',undefined,false,targets),request=assetDiscoveryRequest(input);
      const made=createJob({capability:'text',targetType:'shot',targetId:shot.id,profileId:'text-codex-local',request:{...request,options:{...request.options,
        pipelineOwner:{pipelineId:parent.id,runId:parent.runId,shotNodeId:nodeId}}}});assert(made.ok);
      db.prepare("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?").run(toJson({kind:'text',text:toJson({decision:'needs-decision',reason:'待人工确认旧纸对应记录资产',entities:[],corrections:[]})}),at,made.job.id);
      const error={code:'ASSET_DISCOVERY_DECISION',message:'旧纸与记录资产身份待确认'};
      let state={activeAction:'asset-discovery',activeTargetId:shot.id,assetDiscovery:{input}},jobId=made.job.id;
      if(pending){
        const other=createAssetItem({dramaId:drama.id,kind:'prop',entityCode:'OTHER',entityName:'其他木匣',itemType:'prop-master',title:'其他木匣'});
        const work=createJob({capability:'text',targetType:'asset-item',targetId:other.id,profileId:'text-codex-local',request:{prompt:'Fixture only; never execute',options:{taskRole:'asset-brief',assetBriefTask:true}}});assert(work.ok,JSON.stringify(work));
        jobId=work.job.id;state={activeAction:'asset-brief',activeTargetId:other.id,independentAssetPreparation:{itemId:other.id,startedAt:at,
          suspended:{stage:'prepare-assets',activeJobId:made.job.id,activeAction:'asset-discovery',activeTargetId:shot.id,assetDiscovery:{input},error,message:'原身份待决定'}}};
      }
      db.prepare("UPDATE episode_pipelines SET status=?,stage='prepare-assets',state_json=? WHERE id=?").run(pending?'running':'attention',toJson({shotSchedulerVersion:1}),parent.id);
      getEpisodePipeline(episode.id,true);
      db.prepare(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'prepare-assets',?,?,?,?,?,?,?,?)`).run(nodeId,parent.id,shot.id,episode.id,parent.runId,pending?'running':'attention',toJson(parent.config),toJson(state),jobId,.2,'原身份待决定',pending?null:toJson(error),at,at);
      fixtures.push({pending,names,story,dramaId:drama.id,episodeId:episode.id,shotId:shot.id,nodeId,originalJobId:made.job.id,activeJobId:jobId});
    }
    writeFileSync(join(directory,'fixtures.json'),JSON.stringify(fixtures));db.close();process.disconnect?.();
  }else await import('../src/server.ts');
}else{
  assert(process.argv.includes('--out'));const output=resolve(arg('--out'));mkdirSync(output,{recursive:true});
  const directory=mkdtempSync(join(tmpdir(),'starforge-identity-browser-')),fingerprint=releaseSourceFingerprint(root);
  const launch=mode=>fork(import.meta.filename,['--child',mode,'--data',directory],{cwd:root,windowsHide:true,execArgv:[],stdio:['ignore','pipe','pipe','ipc']});
  let log='',server,browser,db;const record=child=>{for(const stream of [child.stdout,child.stderr])stream.on('data',x=>{log=(log+x).slice(-16000)});};
  const wait=async(fn,label)=>{const end=Date.now()+15000;while(!await fn()){assert(Date.now()<end,label);await delay(30);}};
  try{
    const prepare=launch('prepare');record(prepare);await new Promise((ok,fail)=>{prepare.once('error',fail);prepare.once('exit',code=>code===0?ok():fail(Error(log)))});
    server=launch('serve');record(server);await wait(async()=>{assert.equal(server.exitCode,null,log);try{return (await fetch(origin+'/api/health')).ok}catch{return false}},'Private server startup');
    db=new DatabaseSync(join(directory,'kernel.sqlite'),{readOnly:true});
    const {chromium}=await import(pathToFileURL(process.env.STARFORGE_TEST_PLAYWRIGHT??'C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'));
    browser=await chromium.launch({headless:true,executablePath:process.env.STARFORGE_TEST_CHROMIUM??'C:/Program Files/Google/Chrome/Application/chrome.exe'});
    const results=[];
    for(const fixture of JSON.parse(readFileSync(join(directory,'fixtures.json')))){
      const context=await browser.newContext({viewport:{width:1440,height:1100}}),page=await context.newPage(),writes=[],errors=[];
      await context.addInitScript(id=>localStorage.setItem('kernel.dramaId',id),fixture.dramaId);
      await context.route('**/*',async route=>{const request=route.request(),url=new URL(request.url());assert.equal(url.origin,origin);
        if(!['GET','HEAD'].includes(request.method())){assert.equal(url.pathname,`/api/episodes/${fixture.episodeId}/pipeline/shots/${fixture.shotId}/identity-decision`);writes.push(request.postDataJSON());}
        await route.continue();});page.on('pageerror',e=>errors.push(e.message));
      const original=db.prepare('SELECT * FROM jobs WHERE id=?').get(fixture.originalJobId);
      await page.goto(`${origin}/#/shot/${fixture.shotId}`);const card=page.locator('.identity-decision-card');await card.waitFor();
      const expandedTasks=page.locator('button[aria-controls="global-task-center"][aria-expanded="true"]');
      if(await expandedTasks.count())await expandedTasks.click();
      const save=card.getByRole('button',{name:'保存选择并自动继续本镜',exact:true});assert(await save.isDisabled());
      assert.equal(await card.locator('select[aria-label="八世记录 对应画面原文"]').count(),0,'Passage must be readable without opening a dropdown');
      assert(await card.getByText('待人工确认旧纸对应记录资产',{exact:true}).isVisible(),'Actual refusal must be visible without expanding details');
      for(const name of fixture.names){
        const field=card.getByRole('group',{name:`${name} 对应画面原文`,exact:true});
        assert(await field.getByText(fixture.story,{exact:true}).isVisible(),'Full authored passage is visible');
        assert.equal(await field.locator('input:checked').count(),0,'Never infer an answer');
      }
      if(!fixture.pending){assert.equal(await card.getByLabel('本次核验的具体原因',{exact:true}).count(),1,'Batch refusal shown once');
        await page.setViewportSize({width:760,height:1100});assert(await card.getByRole('group',{name:'八世记录 对应画面原文',exact:true}).isVisible());
        assert(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Narrow card must wrap full passages');
        await card.screenshot({path:join(output,'readable-narrow-card.png')});await page.setViewportSize({width:1440,height:1100});}
      await card.screenshot({path:join(output,`before-${fixture.pending?'pending':'continued'}.png`)});
      for(const name of fixture.names){
        const question=card.locator('.identity-question').filter({has:page.getByRole('group',{name:`${name} 对应画面原文`,exact:true})});
        const confirm=question.getByRole('button',{name:'确认是同一实体',exact:true});assert(await confirm.isDisabled());
        await question.getByLabel(`${name} 原文 1`,{exact:true}).check();await confirm.click();
      }
      const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/identity-decision'));
      await save.click();assert.equal((await response).status(),202);
      await page.getByRole('status').filter({hasText:'选择已保存'}).first().waitFor();
      await page.reload();await page.getByRole('status').filter({hasText:'身份选择已保存'}).first().waitFor();
      assert.equal(writes.length,1,'Reload cannot re-submit an accepted decision');assert.equal(errors.length,0,JSON.stringify(errors));
      const node=db.prepare('SELECT * FROM episode_shot_pipelines WHERE id=?').get(fixture.nodeId),state=JSON.parse(node.state_json);
      assert.deepEqual(db.prepare('SELECT * FROM jobs WHERE id=?').get(fixture.originalJobId),original);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM shot_identity_decisions WHERE shot_id=?').get(fixture.shotId).n,1);
      if(fixture.pending){assert(state.humanIdentityPending);assert.equal(node.active_job_id,fixture.activeJobId,'Independent work keeps its original execution slot');
        const feed=await(await fetch(origin+'/api/pipeline-feed')).json();const entry=feed.pipelines.find(p=>p.episodeId===fixture.episodeId).checkpoints.find(c=>c.id===fixture.nodeId);
        assert.equal(entry.messageInfo.attention,false);assert.match(entry.messageInfo.summary,/已保存/);
      }else{assert.equal(node.status,'running');assert.notEqual(node.active_job_id,fixture.originalJobId);assert(state.humanIdentityRecovery);}
      await page.screenshot({path:join(output,`saved-${fixture.pending?'pending':'continued'}.png`),fullPage:true});
      results.push({pending:fixture.pending,acceptedWrites:writes.length,reloadPreservesSavedStatus:true,originalJobUnchanged:true});await context.close();
    }
    assertReleaseSourceUnchanged(root,fingerprint);writeFileSync(join(output,'result.json'),JSON.stringify({passed:true,productionTouched:false,modelCalls:0,sourceFingerprint:fingerprint,results},null,2));console.log(JSON.stringify({passed:true,results}));
  }finally{writeFileSync(join(output,'server.log'),log);await browser?.close();db?.close();if(server&&server.exitCode===null){const ended=new Promise(done=>server.once('exit',done));server.kill();await ended;}}
}

import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {after,test} from "node:test";
const dir=mkdtempSync(join(tmpdir(),"starforge-location-quote-"));process.env.KERNEL_DATA_DIR=dir;
const {db}=await import("../db.ts");
const {parseAssetDiscovery}=await import("./runtime-asset-discovery.ts");
const {needsMountedEvidenceAudit}=await import("./mounted-evidence-audit.ts");
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
function fixture(){
  const first="顾长风站在侧墙铜管前，观察石柱后的刻记。",camera="85mm近景沿侧墙铜管推向石柱，焦点落在刻记。";
  const confirmed=JSON.stringify({description:`起始画面：${first}摄影：${camera}`,narrative:{firstFrame:first,beats:[],lastFrame:first}});
  const input:any={shotId:"shot",episodeId:"episode",inputSignature:"input",episodeSignature:"episode",purpose:"inventory",trigger:"清点",confirmed,
    mounted:[{itemId:"room",name:"皇城地下火药库",kind:"location",itemType:"location-master",ready:true}],
    library:[{name:"皇城地下火药库",kind:"location",itemType:"location-master",aliases:[],status:"approved"}],
    scene:{shotId:"shot",previousShotId:"previous",signature:"scene",relation:"continuous",current:confirmed,
      previous:JSON.stringify({narrative:{firstFrame:"皇城地下火药库内的侧墙铜管清晰可见。"}}),
      candidates:[{itemId:"room",name:"皇城地下火药库",kind:"location",itemType:"location-master",entityCode:"ROOM",aliases:[],distinctFrom:[]}]}};
  const report={decision:"covered",reason:"沿用原场景",corrections:[],entities:[{kind:"location",name:"皇城地下火药库",quote:camera,visual:"沿用原空间",reason:"连续场景"}]};
  return {input,report,first,camera};
}
test("连续场景摄影引文转为已有 First 原文，仅进入独立核验，不批准身份或图片",()=>{
  const f=fixture();assert.throws(()=>parseAssetDiscovery(JSON.stringify(f.report),f.input),/逐字出场依据/);
  const parsed=parseAssetDiscovery(JSON.stringify(f.report),f.input,true);
  assert.equal(parsed.entities[0]!.quote,f.first);assert.deepEqual(parsed.evidenceRepairs,[{kind:"location",name:"皇城地下火药库",original:f.camera,replacement:f.first}]);
  assert(needsMountedEvidenceAudit(f.input,parsed));
  assert.throws(()=>parseAssetDiscovery(JSON.stringify(parsed),f.input),/逐字出场依据/);
});
for(const scenario of ["different-id","new-scene","missing-mount","duplicate-mount","distinct","dialogue-only","no-visual-overlap","non-location"])
test(`场景引文规范化不能推测新身份或采纳不可见来源：${scenario}`,()=>{
  const f=fixture();
  if(scenario==="different-id")f.input.scene.candidates[0].itemId="other-room";
  if(scenario==="new-scene")f.input.scene.relation="new-scene";
  if(scenario==="missing-mount")f.input.mounted=[];
  if(scenario==="duplicate-mount")f.input.mounted.push({...f.input.mounted[0],itemId:"second-room"});
  if(scenario==="distinct")f.input.scene.candidates[0].distinctFrom=["另一火药库"];
  if(scenario==="dialogue-only"){f.input.confirmed=f.input.confirmed.replace("摄影：","台词：");f.input.scene.current=f.input.confirmed;}
  if(scenario==="no-visual-overlap"){
    f.input.confirmed=f.input.confirmed.replaceAll(f.first,"两人静坐。" );f.input.scene.current=f.input.confirmed;
  }
  if(scenario==="non-location"){f.report.entities[0]!.kind="prop";f.input.library[0].kind="prop";f.input.mounted[0].kind="prop";}
  assert.throws(()=>parseAssetDiscovery(JSON.stringify(f.report),f.input,true),/逐字出场依据/);
});

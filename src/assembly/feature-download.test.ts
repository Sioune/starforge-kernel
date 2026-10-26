import assert from "node:assert/strict";
import {after,test} from "node:test";
import {mkdtempSync,readFileSync,rmSync,existsSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";import {join} from "node:path";
const directory=mkdtempSync(join(tmpdir(),"starforge-feature-download-"));process.env.KERNEL_DATA_DIR=directory;
const {db}=await import("../db.ts");
const {FFMPEG_EXECUTABLE,FFPROBE_EXECUTABLE}=await import("../system-tools.ts");
const {captureObservedProcess}=await import("../runtime/process-watchdog.ts");
const {mediaInputFileVersion}=await import("./render-input-version.ts");
const {prepareFeatureDownload,currentFeatureDownload}=await import("./feature-download.ts");
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
const ff=async(args:string[])=>captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-nostdin","-y",...args],{timeoutMs:30000});
const packets=async(path:string)=>JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams","v:0","-show_packets","-show_entries","packet=pts,dts,duration,size,data_hash","-show_data_hash","sha256","-of","json",path],{timeoutMs:30000})).stdout).packets;
async function fixture(codec="flac"){
 const path=join(directory,`source-${codec}-${Date.now()}.mp4`);
 await ff(["-f","lavfi","-i","color=c=blue:s=128x192:r=24:d=1","-f","lavfi","-i","sine=frequency=440:duration=1","-c:v","libx264","-qp","0","-c:a",codec,"-strict","-2","-shortest",path]);
 return {id:"original",inputVersion:"frozen",path,file:mediaInputFileVersion(path),width:128,height:192,durationMs:1000,createdAt:"2026-10-26"};
}
test("FLAC母版的下载版为AAC，视频编码包与时钟逐个不变，母版不动且可复用",async()=>{
 const feature=await fixture(),original=readFileSync(feature.path),output=join(directory,"download","compatible.mp4");let checks=0;
 const download=await prepareFeatureDownload(feature,output,()=>{checks++;},()=>{});
 assert(checks>=2);assert.notEqual(download.path,feature.path);assert.deepEqual(await packets(download.path),await packets(feature.path));assert.deepEqual(readFileSync(feature.path),original);
 const probe=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams","a:0","-show_entries","stream=codec_name,codec_tag_string","-of","json",download.path],{timeoutMs:30000})).stdout);
 assert.equal(probe.streams[0].codec_name,"aac");assert.equal(probe.streams[0].codec_tag_string,"mp4a");
 const saved={...feature,download};assert.equal(currentFeatureDownload(saved),output);
 assert.deepEqual(await prepareFeatureDownload(saved,join(directory,"unused.mp4"),()=>{},()=>{}),download);assert(!existsSync(join(directory,"unused.mp4")));
 writeFileSync(output,"replaced");assert.equal(currentFeatureDownload(saved),undefined);
});
test("AAC原音轨不再压缩；输入失效或导出期间被修改时拒绝回写并清理自有半成品",async()=>{
 const source=await fixture("aac"),unused=join(directory,"no-extra.mp4"),download=await prepareFeatureDownload(source,unused,()=>{},()=>{});
 assert.equal(download.path,source.path);assert(!existsSync(unused));
 writeFileSync(source.path,"replaced");assert.equal(currentFeatureDownload({...source,download}),undefined);
 await assert.rejects(()=>prepareFeatureDownload(source,unused,()=>{},()=>{}),/原待超分文件已变化/);
 const lossless=await fixture(),original=readFileSync(lossless.path),partial=join(directory,"cancelled.mp4");let checks=0;
 await assert.rejects(()=>prepareFeatureDownload(lossless,partial,()=>{if(++checks===2)throw new Error("INPUT_CHANGED");},()=>{}),/INPUT_CHANGED/);
 assert(!existsSync(partial));assert.deepEqual(readFileSync(lossless.path),original);
 const occupied=join(directory,"occupied.mp4");writeFileSync(occupied,"user-file");
 await assert.rejects(()=>prepareFeatureDownload(lossless,occupied,()=>{},()=>{}));assert.equal(readFileSync(occupied,"utf8"),"user-file");
});

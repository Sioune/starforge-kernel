import { basename, extname } from "node:path";
import { statSync } from "node:fs";
import { all, get, toJson } from "../db.ts";
import { assemblyBgmPath } from "./feature-bgm.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { readUpscaleState, receiptFileCurrent, writeUpscaleState, upscaleUploadFeature, type FeatureReceipt, type FeatureSoundtrack } from "./upscale-state.ts";

/** Only explicit soundtrack controls may replace a returned video's sound. */
export function assemblyBgmSettings(id: string) {
  const row=get<{include_bgm:number;bgm_mode:string;bgm_custom_path:string|null;bgm_volume_db:number;bgm_ducking:number}>("SELECT * FROM assemblies WHERE id=?",id);
  if(!row?.include_bgm)return {enabled:false as const};
  // Missing content remains a visible error during render preflight, never a default fallback.
  let path:string|null=null;
  try{path=assemblyBgmPath(id);}catch{path=row.bgm_mode==="custom"?row.bgm_custom_path:null;}
  return {enabled:true as const,mode:row.bgm_mode,path,file:mediaInputFileVersion(path),volumeDb:row.bgm_volume_db,ducking:Boolean(row.bgm_ducking)};
}

/** Historical feature exports encode their original master name. Do not use the latest master or edited EDL. */
function originalSource(id:string,feature:FeatureReceipt):FeatureSoundtrack["source"]|undefined {
  if(feature.soundtrack)return feature.soundtrack.source;
  const matches=all<{id:string;output_path:string;duration_ms:number;finished_at:string}>(
    "SELECT * FROM assembly_renders WHERE assembly_id=? AND status='succeeded' AND output_path IS NOT NULL",id).filter(r=>{
      const stem=basename(r.output_path,extname(r.output_path));
      try{return basename(feature.path).startsWith(stem+"_480P待超分正片_")
        && Math.abs(r.duration_ms-feature.durationMs)<=200 && r.finished_at<=feature.createdAt
        && statSync(r.output_path).mtimeMs<=Date.parse(feature.createdAt)
        && statSync(r.output_path).ctimeMs<=Date.parse(feature.createdAt); }catch{return false;}
    });
  if(matches.length!==1)return undefined;
  const r=matches[0];return {renderId:r.id,path:r.output_path,file:mediaInputFileVersion(r.output_path),durationMs:r.duration_ms};
}

export function rememberUpscaleSoundtrackEdit(id:string,before:unknown) {
  const state=readUpscaleState(id);
  if(!state.feature || toJson(before)===toJson(assemblyBgmSettings(id)))return;
  const feature=upscaleUploadFeature(id) ?? state.feature;
  writeUpscaleState(id,{...state,soundtrackEdit:{featureId:feature.id,source:originalSource(id,feature)}});
}

/** Downloadable pre-upscale media and returned media have separate frozen inputs. */
export function featureSoundtrackPlan(id:string,feature=readUpscaleState(id).feature,onlyExplicit=false) {
  const state=readUpscaleState(id);
  if(!feature)return null;
  const bgm=assemblyBgmSettings(id);
  const explicit=state.soundtrackEdit?.featureId===feature.id;
  // Recover already-saved custom selections from before this fix. Content-addressed
  // uploads created after the feature prove a later user soundtrack selection.
  let historicalCustom=false;
  if(!feature.soundtrack && bgm.enabled && bgm.mode==="custom") {
    try{historicalCustom=!bgm.path || statSync(bgm.path).birthtimeMs>Date.parse(feature.createdAt);}catch{historicalCustom=true;}
  }
  if((onlyExplicit || !feature.soundtrack) && !explicit && !historicalCustom)return null;
  if(feature.soundtrack && toJson(feature.soundtrack.bgm)===toJson(bgm))return null;
  const source=feature.soundtrack?.source ?? (explicit ? state.soundtrackEdit?.source : undefined) ?? originalSource(id,feature);
  return {policy:"explicit-bgm-from-frozen-dialogue-v1",bgm,source,sourceFile:mediaInputFileVersion(source?.path)};
}

export function upscaleSoundtrackPlan(id:string) {
  return featureSoundtrackPlan(id,upscaleUploadFeature(id) ?? readUpscaleState(id).feature,true);
}

export function assertFeatureSoundtrackPlan(id:string,feature:FeatureReceipt,durationMs=feature.durationMs,onlyExplicit=false) {
  const plan=featureSoundtrackPlan(id,feature,onlyExplicit);
  if(!plan)return null;
  if(!plan.source || !receiptFileCurrent(plan.source) || Math.abs(plan.source.durationMs-durationMs)>200)
    throw new Error("BGM_SOURCE_UNAVAILABLE：更换音乐需要这份超分正片对应的原始对白母版；原母版缺失、已变化或时长不符。请恢复对应母版，或上传已使用新音乐的720P正片；不会叠加旧音乐或改用当前剪辑。");
  if(plan.bgm.enabled)assemblyBgmPath(id);
  return plan;
}

export function assertUpscaleSoundtrackPlan(id:string,durationMs:number) {
  const feature=upscaleUploadFeature(id) ?? readUpscaleState(id).feature;
  return feature ? assertFeatureSoundtrackPlan(id,feature,durationMs,true) : null;
}

import { db, get, nowIso, run } from "../db.ts";
import { getAsset, getEpisode, getShot, type Asset } from "../domain.ts";
import { holdAutomaticShot } from "../pipeline/manual-shot-hold.ts";

export class VideoUploadRemovalError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, message: string, httpStatus = 409) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/** 兼容已有回传视频，但不把人工精剪或供应商产物误判为上传文件。 */
export function isExternalUploadedVideo(asset: Asset): boolean {
  return asset.kind === "video" && !asset.jobId && Boolean(asset.shotId)
    && !get("SELECT id FROM shot_video_edits WHERE output_asset_id=? LIMIT 1", asset.id)
    && !get("SELECT id FROM assets WHERE id=? AND asset_item_id IS NOT NULL", asset.id);
}

export type VideoUploadRemoval = {
  assetId: string;
  wasSelected: boolean;
  duplicate: boolean;
  filePreserved: true;
  assemblyAffected: boolean;
  pipelinePaused: boolean;
  shotHeld?: boolean;
};

/**
 * 删除指从本镜候选中移除，不清理磁盘文件。
 * 历史总装/精剪引用可继续读取归档文件；不能再优选、精剪或复用为本镜候选。
 */
export function removeExternalUploadedVideo(shotId: string, assetId: string): VideoUploadRemoval {
  db.exec("BEGIN IMMEDIATE");
  try {
    const shot = getShot(shotId);
    const dramaId = shot ? getEpisode(shot.episodeId)?.dramaId : undefined;
    if (!shot || !dramaId) throw new VideoUploadRemovalError("SHOT_NOT_FOUND", "分镜不存在", 404);
    const removed = get<{ shot_id: string; was_selected: number }>(
      "SELECT shot_id,was_selected FROM shot_video_upload_removals WHERE asset_id=?", assetId);
    if (removed) {
      if (removed.shot_id !== shotId) throw new VideoUploadRemovalError("VIDEO_UPLOAD_NOT_FOUND", "找不到本镜的外部回传视频", 404);
      db.exec("COMMIT");
      return { assetId, wasSelected: removed.was_selected === 1, duplicate: true, filePreserved: true,
        assemblyAffected: false, pipelinePaused: false };
    }
    const asset = getAsset(assetId);
    if (!asset || asset.shotId !== shotId || asset.dramaId !== dramaId) {
      throw new VideoUploadRemovalError("VIDEO_UPLOAD_NOT_FOUND", "找不到本镜的外部回传视频", 404);
    }
    if (!isExternalUploadedVideo(asset)) {
      throw new VideoUploadRemovalError("NOT_EXTERNAL_VIDEO_UPLOAD", "此删除入口仅适用于外部回传视频，不删除生成或人工精剪成果");
    }
    const activeEdit = get<{ id: string }>(`SELECT e.id FROM shot_video_edits e,json_each(e.segments_json) segment
      WHERE e.status IN ('queued','running') AND json_extract(segment.value,'$.assetId')=? LIMIT 1`, assetId);
    if (activeEdit) throw new VideoUploadRemovalError("VIDEO_UPLOAD_IN_USE", "此视频正在用于人工精剪合成，请等待完成后再删除");
    if (get("SELECT id FROM shot_references WHERE asset_id=? LIMIT 1", assetId)) {
      throw new VideoUploadRemovalError("VIDEO_UPLOAD_IN_USE", "此视频仍被挂作参考素材，请先移除对应参考引用");
    }
    const assemblyAffected = Boolean(get(`SELECT a.id FROM assemblies a,json_each(a.edl_json,'$.clips') clip
      WHERE json_extract(clip.value,'$.assetId')=? LIMIT 1`, assetId));
    if (get(`SELECT r.id FROM assembly_renders r JOIN assemblies a ON a.id=r.assembly_id,
      json_each(a.edl_json,'$.clips') clip WHERE r.status IN ('queued','running')
      AND json_extract(clip.value,'$.assetId')=? LIMIT 1`, assetId)) {
      throw new VideoUploadRemovalError("VIDEO_UPLOAD_IN_USE", "此视频正在用于总装渲染，请等待完成或取消渲染后再删除");
    }
    const now = nowIso();
    run("INSERT INTO shot_video_upload_removals (asset_id,shot_id,drama_id,was_selected,removed_at) VALUES (?,?,?,?,?)",
      assetId, shotId, dramaId, asset.selected ? 1 : 0, now);
    // 不删除资产行：旧精剪、总装、QC 和历史审计仍保留有效的文件/资产编号。
    run("UPDATE assets SET shot_id=NULL,selected=0 WHERE id=?", assetId);
    run("UPDATE asset_rejections SET resolved=1 WHERE target_type='shot' AND target_id=? AND asset_id=?", shotId, assetId);
    run("UPDATE shots SET updated_at=? WHERE id=?", now, shotId);
    // 人工删除优选不能让流水线立即自动补片花费；保留原检查点和在途任务。
    const shotHeld = asset.selected && holdAutomaticShot(shot.episodeId, shotId,
      { kind: "video", assetId, reason: `${shot.code} 外部优选视频已删除` });
    const paused = asset.selected && !shotHeld ? run(`UPDATE episode_pipelines SET status='paused',updated_at=?,
      message=? WHERE episode_id=? AND status='running'`, now,
      `${shot.code} 外部优选视频已删除；请重新优选后从检查点继续，未自动补片`, shot.episodeId) : undefined;
    db.exec("COMMIT");
    return { assetId, wasSelected: asset.selected, duplicate: false, filePreserved: true,
      assemblyAffected, pipelinePaused: Boolean(paused && Number(paused.changes)), shotHeld };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

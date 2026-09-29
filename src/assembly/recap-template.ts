import { all, fromJson, get, nowIso, run } from "../db.ts";
import { isRecapTemplateId, recapTemplate } from "../shared/recap-template.ts";

export class RecapTemplateError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 409) { super(message); this.code = code; this.status = status; }
}
export function dramaRecapTemplate(dramaId: string) {
  const row = get<{ recap_template_id: string }>("SELECT recap_template_id FROM dramas WHERE id=?", dramaId);
  if (!row) throw new RecapTemplateError("DRAMA_NOT_FOUND", "漫剧不存在", 404);
  return recapTemplate(row.recap_template_id);
}

/** 只写独立的包装设置；切换供应商或制作契约不会冲掉模板。 */
export function setDramaRecapTemplate(dramaId: string, templateId: unknown) {
  if (!isRecapTemplateId(templateId)) throw new RecapTemplateError("RECAP_TEMPLATE_INVALID", "请选择原版、科幻版或古风版", 400);
  const row = get("SELECT id FROM dramas WHERE id=?", dramaId);
  if (!row) throw new RecapTemplateError("DRAMA_NOT_FOUND", "漫剧不存在", 404);
  const current = dramaRecapTemplate(dramaId);
  if (current.id === templateId) return { template: current, changed: false, affectedSegments: 0 };
  // 同剧任意一集的在途包装 / 交付均保护，避免异步渲染混用两个模板。
  const busy = get(`SELECT id FROM assembly_recaps WHERE drama_id=? AND status IN ('queued','running')
    UNION ALL SELECT t.id FROM assembly_subtitle_tracks t JOIN assemblies a ON a.id=t.assembly_id
      JOIN episodes e ON e.id=a.episode_id WHERE e.drama_id=? AND t.status IN ('queued','running')
    UNION ALL SELECT p.id FROM episode_pipelines p JOIN episodes e ON e.id=p.episode_id
      WHERE e.drama_id=? AND p.status='running' AND p.stage IN
        ('assembly-package','render-master','generate-subtitles','render-subtitles','delivery-qc') LIMIT 1`, dramaId, dramaId, dramaId);
  if (busy) throw new RecapTemplateError("RECAP_TEMPLATE_BUSY", "本剧正在生成片头片尾或交付成片，请完成或暂停流水线、等待渲染结束后再切换全剧模板");
  run("UPDATE dramas SET recap_template_id=?,updated_at=? WHERE id=?", templateId, nowIso(), dramaId);
  const next = recapTemplate(templateId);
  const count = all<{ source_manifest_json: string }>("SELECT source_manifest_json FROM assembly_recaps WHERE drama_id=? AND status='succeeded'", dramaId)
    .filter(item => {
      const manifest = fromJson<{ template?: { id?: string; version?: number } }>(item.source_manifest_json, {});
      return (manifest.template?.id ?? "original") !== next.id || (manifest.template && manifest.template.version !== next.version);
    }).length;
  return { template: next, changed: true, affectedSegments: count };
}

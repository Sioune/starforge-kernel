import { all, db, get, nowIso, run } from "../db.ts";

export type EpisodeManagementImpact = {
  episode: { id: string; dramaId: string; code: string; title: string };
  shots: number;
  assets: number;
  assemblies: number;
  renders: number;
  subtitles: number;
  distributionTasks: number;
  jobs: number;
  activeTasks: number;
  blockers: string[];
  canReset: boolean;
  canDelete: boolean;
};

export type DramaManagementImpact = {
  drama: { id: string; title: string };
  episodes: number;
  shots: number;
  assets: number;
  assemblies: number;
  renders: number;
  subtitles: number;
  distributionTasks: number;
  jobs: number;
  activeTasks: number;
  blockers: string[];
  canReset: boolean;
  canDelete: boolean;
};

export class EpisodeManagementError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EpisodeManagementError";
    this.code = code;
  }
}

export class DramaManagementError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DramaManagementError";
    this.code = code;
  }
}

type IdRow = { id: string };

function placeholders(length: number): string {
  return Array.from({ length }, () => "?").join(",");
}

function count(sql: string, ...params: unknown[]): number {
  return Number(get<{ total: number }>(sql, ...params)?.total ?? 0);
}

function episodeTargets(episodeId: string): {
  shotIds: string[];
  assemblyIds: string[];
  renderIds: string[];
  subtitleIds: string[];
  allIds: string[];
} {
  const shotIds = all<IdRow>("SELECT id FROM shots WHERE episode_id=?", episodeId).map((row) => row.id);
  const assemblyIds = all<IdRow>("SELECT id FROM assemblies WHERE episode_id=?", episodeId).map((row) => row.id);
  const renderIds = assemblyIds.length > 0
    ? all<IdRow>(`SELECT id FROM assembly_renders WHERE assembly_id IN (${placeholders(assemblyIds.length)})`, ...assemblyIds).map((row) => row.id)
    : [];
  const subtitleIds = assemblyIds.length > 0
    ? all<IdRow>(`SELECT id FROM assembly_subtitle_tracks WHERE assembly_id IN (${placeholders(assemblyIds.length)})`, ...assemblyIds).map((row) => row.id)
    : [];
  return {
    shotIds,
    assemblyIds,
    renderIds,
    subtitleIds,
    allIds: [episodeId, ...shotIds, ...assemblyIds, ...renderIds, ...subtitleIds],
  };
}

export function getEpisodeManagementImpact(episodeId: string): EpisodeManagementImpact | null {
  const episode = get<{ id: string; drama_id: string; code: string; title: string }>(
    "SELECT id,drama_id,code,title FROM episodes WHERE id=?",
    episodeId,
  );
  if (!episode) return null;
  const targets = episodeTargets(episodeId);
  const assetCount = targets.shotIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM assets WHERE shot_id IN (${placeholders(targets.shotIds.length)})`,
      ...targets.shotIds,
    )?.total ?? 0)
    : 0;
  const renderCount = targets.assemblyIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM assembly_renders WHERE assembly_id IN (${placeholders(targets.assemblyIds.length)})`,
      ...targets.assemblyIds,
    )?.total ?? 0)
    : 0;
  const subtitleCount = targets.assemblyIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM assembly_subtitle_tracks WHERE assembly_id IN (${placeholders(targets.assemblyIds.length)})`,
      ...targets.assemblyIds,
    )?.total ?? 0)
    : 0;
  const distributionCount = targets.renderIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM distribution_tasks WHERE render_id IN (${placeholders(targets.renderIds.length)})`,
      ...targets.renderIds,
    )?.total ?? 0)
    : 0;
  const jobCount = Number(get<{ total: number }>(
    `SELECT COUNT(*) AS total FROM jobs WHERE target_id IN (${placeholders(targets.allIds.length)})`,
    ...targets.allIds,
  )?.total ?? 0);
  const activeJobs = Number(get<{ total: number }>(
    `SELECT COUNT(*) AS total FROM jobs WHERE target_id IN (${placeholders(targets.allIds.length)}) AND status IN ('queued','running')`,
    ...targets.allIds,
  )?.total ?? 0);
  const activePipeline = Number(get<{ total: number }>(
    "SELECT COUNT(*) AS total FROM episode_pipelines WHERE episode_id=? AND status='running'",
    episodeId,
  )?.total ?? 0);
  const activeRenders = targets.assemblyIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM assembly_renders WHERE assembly_id IN (${placeholders(targets.assemblyIds.length)}) AND status IN ('queued','running')`,
      ...targets.assemblyIds,
    )?.total ?? 0)
    : 0;
  const activeSubtitles = targets.assemblyIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM assembly_subtitle_tracks WHERE assembly_id IN (${placeholders(targets.assemblyIds.length)}) AND status IN ('queued','running')`,
      ...targets.assemblyIds,
    )?.total ?? 0)
    : 0;
  const activeAssemblyAutomation = targets.assemblyIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM assembly_automation_runs WHERE assembly_id IN (${placeholders(targets.assemblyIds.length)}) AND status='running'`,
      ...targets.assemblyIds,
    )?.total ?? 0)
    : 0;
  const activeQc = targets.shotIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT
         (SELECT COUNT(*) FROM video_identity_qc WHERE shot_id IN (${placeholders(targets.shotIds.length)}) AND status IN ('pending','running')) +
         (SELECT COUNT(*) FROM keyframe_image_qc WHERE shot_id IN (${placeholders(targets.shotIds.length)}) AND status IN ('pending','running')) AS total`,
      ...targets.shotIds,
      ...targets.shotIds,
    )?.total ?? 0)
    : 0;
  const activeRemediations = targets.shotIds.length > 0
    ? Number(get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM prompt_remediation_cycles
        WHERE shot_id IN (${placeholders(targets.shotIds.length)})
          AND status IN ('queued','running','audit_retry','assets_pending')`,
      ...targets.shotIds,
    )?.total ?? 0)
    : 0;
  const activeTasks = activeJobs + activePipeline + activeRenders + activeSubtitles
    + activeAssemblyAutomation + activeQc + activeRemediations;
  const blockers: string[] = [];
  if (activeTasks > 0) blockers.push(`仍有 ${activeTasks} 项后台任务或流水线正在排队/执行，请先取消或等待完成。`);
  if (distributionCount > 0) blockers.push(`已有 ${distributionCount} 条发行任务绑定本集成片；为保护平台记录，禁止重置或删除。`);

  return {
    episode: { id: episode.id, dramaId: episode.drama_id, code: episode.code, title: episode.title },
    shots: targets.shotIds.length,
    assets: assetCount,
    assemblies: targets.assemblyIds.length,
    renders: renderCount,
    subtitles: subtitleCount,
    distributionTasks: distributionCount,
    jobs: jobCount,
    activeTasks,
    blockers,
    canReset: blockers.length === 0,
    canDelete: blockers.length === 0,
  };
}

export function getDramaManagementImpact(dramaId: string): DramaManagementImpact | null {
  const drama = get<{ id: string; title: string }>("SELECT id,title FROM dramas WHERE id=?", dramaId);
  if (!drama) return null;
  const episodes = count("SELECT COUNT(*) AS total FROM episodes WHERE drama_id=?", dramaId);
  const shots = count(
    "SELECT COUNT(*) AS total FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE e.drama_id=?",
    dramaId,
  );
  const assets = count("SELECT COUNT(*) AS total FROM assets WHERE drama_id=?", dramaId);
  const assemblies = count(
    "SELECT COUNT(*) AS total FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE e.drama_id=?",
    dramaId,
  );
  const renders = count(
    `SELECT COUNT(*) AS total FROM assembly_renders r
      JOIN assemblies a ON a.id=r.assembly_id JOIN episodes e ON e.id=a.episode_id
     WHERE e.drama_id=?`,
    dramaId,
  );
  const subtitles = count(
    `SELECT COUNT(*) AS total FROM assembly_subtitle_tracks st
      JOIN assemblies a ON a.id=st.assembly_id JOIN episodes e ON e.id=a.episode_id
     WHERE e.drama_id=?`,
    dramaId,
  );
  const distributionTasks = count("SELECT COUNT(*) AS total FROM distribution_tasks WHERE drama_id=?", dramaId);
  const jobs = count("SELECT COUNT(*) AS total FROM jobs WHERE drama_id=?", dramaId);
  const activeJobs = count("SELECT COUNT(*) AS total FROM jobs WHERE drama_id=? AND status IN ('queued','running')", dramaId);
  const activePipelines = count(
    `SELECT COUNT(*) AS total FROM episode_pipelines p
      JOIN episodes e ON e.id=p.episode_id WHERE e.drama_id=? AND p.status='running'`,
    dramaId,
  );
  const activeRenders = count(
    `SELECT COUNT(*) AS total FROM assembly_renders r
      JOIN assemblies a ON a.id=r.assembly_id JOIN episodes e ON e.id=a.episode_id
     WHERE e.drama_id=? AND r.status IN ('queued','running')`,
    dramaId,
  );
  const activeSubtitles = count(
    `SELECT COUNT(*) AS total FROM assembly_subtitle_tracks st
      JOIN assemblies a ON a.id=st.assembly_id JOIN episodes e ON e.id=a.episode_id
     WHERE e.drama_id=? AND st.status IN ('queued','running')`,
    dramaId,
  );
  const activeAssemblyAutomation = count(
    `SELECT COUNT(*) AS total FROM assembly_automation_runs ar
      JOIN assemblies a ON a.id=ar.assembly_id JOIN episodes e ON e.id=a.episode_id
     WHERE e.drama_id=? AND ar.status='running'`,
    dramaId,
  );
  const activeQc = count(
    `SELECT
       (SELECT COUNT(*) FROM video_identity_qc q JOIN shots s ON s.id=q.shot_id JOIN episodes e ON e.id=s.episode_id
         WHERE e.drama_id=? AND q.status IN ('pending','running')) +
       (SELECT COUNT(*) FROM keyframe_image_qc q JOIN shots s ON s.id=q.shot_id JOIN episodes e ON e.id=s.episode_id
         WHERE e.drama_id=? AND q.status IN ('pending','running')) AS total`,
    dramaId,
    dramaId,
  );
  const activeRemediations = count(
    `SELECT COUNT(*) AS total FROM prompt_remediation_cycles c
      JOIN shots s ON s.id=c.shot_id JOIN episodes e ON e.id=s.episode_id
     WHERE e.drama_id=? AND c.status IN ('queued','running','audit_retry','assets_pending')`,
    dramaId,
  );
  const activeTasks = activeJobs + activePipelines + activeRenders + activeSubtitles
    + activeAssemblyAutomation + activeQc + activeRemediations;
  const blockers: string[] = [];
  if (activeTasks > 0) blockers.push(`全剧仍有 ${activeTasks} 项后台任务或流水线正在排队/执行，请先取消或等待完成。`);
  if (distributionTasks > 0) blockers.push(`全剧已有 ${distributionTasks} 条发行任务；为保护平台记录，禁止重置或删除。`);
  return {
    drama,
    episodes,
    shots,
    assets,
    assemblies,
    renders,
    subtitles,
    distributionTasks,
    jobs,
    activeTasks,
    blockers,
    canReset: blockers.length === 0,
    canDelete: blockers.length === 0,
  };
}

function requireManageable(episodeId: string, confirmCode: string): EpisodeManagementImpact {
  const impact = getEpisodeManagementImpact(episodeId);
  if (!impact) throw new EpisodeManagementError("EPISODE_NOT_FOUND", "剧集不存在");
  if (confirmCode.trim() !== impact.episode.code) {
    throw new EpisodeManagementError("EPISODE_CONFIRMATION_MISMATCH", `请输入剧集编号 ${impact.episode.code} 以确认操作`);
  }
  if (impact.blockers.length > 0) {
    throw new EpisodeManagementError("EPISODE_MANAGEMENT_BLOCKED", impact.blockers.join(" "));
  }
  return impact;
}

function requireManageableDrama(dramaId: string, confirmTitle: string): DramaManagementImpact {
  const impact = getDramaManagementImpact(dramaId);
  if (!impact) throw new DramaManagementError("DRAMA_NOT_FOUND", "漫剧不存在");
  if (confirmTitle.trim() !== impact.drama.title) {
    throw new DramaManagementError("DRAMA_CONFIRMATION_MISMATCH", `请输入完整剧名“${impact.drama.title}”以确认操作`);
  }
  if (impact.blockers.length > 0) {
    throw new DramaManagementError("DRAMA_MANAGEMENT_BLOCKED", impact.blockers.join(" "));
  }
  return impact;
}

function detachEpisodeAssets(shotIds: string[]): number {
  if (shotIds.length === 0) return 0;
  return Number(run(
    `UPDATE assets SET shot_id=NULL,selected=0 WHERE shot_id IN (${placeholders(shotIds.length)})`,
    ...shotIds,
  ).changes);
}

function removeShotRejections(shotIds: string[]): void {
  if (shotIds.length === 0) return;
  run(
    `DELETE FROM asset_rejections WHERE target_type='shot' AND target_id IN (${placeholders(shotIds.length)})`,
    ...shotIds,
  );
}

function archiveJobTargets(targetIds: string[], episodeId: string, operation: "reset" | "delete"): void {
  run(
    `UPDATE jobs SET target_type=?,target_id=? WHERE target_id IN (${placeholders(targetIds.length)})`,
    operation === "reset" ? "episode-reset-archive" : "deleted-episode-archive",
    episodeId,
    ...targetIds,
  );
}

export function resetEpisodeForManagement(
  episodeId: string,
  confirmCode: string,
): { impact: EpisodeManagementImpact; detachedAssets: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const impact = requireManageable(episodeId, confirmCode);
    const targets = episodeTargets(episodeId);
    const detachedAssets = detachEpisodeAssets(targets.shotIds);
    removeShotRejections(targets.shotIds);
    archiveJobTargets(targets.allIds, episodeId, "reset");
    run("DELETE FROM assemblies WHERE episode_id=?", episodeId);
    run("DELETE FROM shots WHERE episode_id=?", episodeId);
    run("DELETE FROM episode_cognition_plans WHERE episode_id=?", episodeId);
    run("DELETE FROM character_familiarity_ledger WHERE episode_id=?", episodeId);
    run(
      `UPDATE episode_pipelines
          SET run_id='',status='cancelled',stage='resplit',state_json='{}',active_job_id=NULL,
              progress=0,message='剧集已在管理页重置；原始剧本保留，等待重新拆镜。',error_json=NULL,
              updated_at=?,started_at=NULL,finished_at=?
        WHERE episode_id=?`,
      nowIso(), nowIso(), episodeId,
    );
    run("UPDATE episodes SET updated_at=? WHERE id=?", nowIso(), episodeId);
    db.exec("COMMIT");
    return { impact, detachedAssets };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function deleteEpisodeForManagement(
  episodeId: string,
  confirmCode: string,
): { impact: EpisodeManagementImpact; detachedAssets: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const impact = requireManageable(episodeId, confirmCode);
    const targets = episodeTargets(episodeId);
    const detachedAssets = detachEpisodeAssets(targets.shotIds);
    removeShotRejections(targets.shotIds);
    archiveJobTargets(targets.allIds, episodeId, "delete");
    run("DELETE FROM episodes WHERE id=?", episodeId);
    db.exec("COMMIT");
    return { impact, detachedAssets };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function resetDramaForManagement(
  dramaId: string,
  confirmTitle: string,
): { impact: DramaManagementImpact; detachedAssets: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const impact = requireManageableDrama(dramaId, confirmTitle);
    const episodeIds = all<IdRow>("SELECT id FROM episodes WHERE drama_id=?", dramaId).map((row) => row.id);
    let detachedAssets = 0;
    for (const episodeId of episodeIds) {
      const targets = episodeTargets(episodeId);
      detachedAssets += detachEpisodeAssets(targets.shotIds);
      removeShotRejections(targets.shotIds);
      archiveJobTargets(targets.allIds, episodeId, "reset");
      run("DELETE FROM assemblies WHERE episode_id=?", episodeId);
      run("DELETE FROM shots WHERE episode_id=?", episodeId);
      run("DELETE FROM episode_cognition_plans WHERE episode_id=?", episodeId);
      run("DELETE FROM character_familiarity_ledger WHERE episode_id=?", episodeId);
      const now = nowIso();
      run(
        `UPDATE episode_pipelines
            SET run_id='',status='cancelled',stage='resplit',state_json='{}',active_job_id=NULL,
                progress=0,message='整部剧已在管理页重置；原始剧本保留，等待重新拆镜。',error_json=NULL,
                updated_at=?,started_at=NULL,finished_at=?
          WHERE episode_id=?`,
        now, now, episodeId,
      );
      run("UPDATE episodes SET updated_at=? WHERE id=?", now, episodeId);
    }
    run("UPDATE dramas SET updated_at=? WHERE id=?", nowIso(), dramaId);
    db.exec("COMMIT");
    return { impact, detachedAssets };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function deleteDramaForManagement(
  dramaId: string,
  confirmTitle: string,
): { impact: DramaManagementImpact; detachedAssets: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const impact = requireManageableDrama(dramaId, confirmTitle);
    const detachedAssets = Number(run(
      "UPDATE assets SET drama_id=NULL,job_id=NULL,shot_id=NULL,selected=0 WHERE drama_id=?",
      dramaId,
    ).changes);
    run("DELETE FROM dramas WHERE id=?", dramaId);
    db.exec("COMMIT");
    return { impact, detachedAssets };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

import { all, fromJson, get, newId, nowIso, run, toJson } from "./db.ts";

export type Drama = {
  id: string; title: string; description: string;
  /** 该剧统一的画面比例，视频与关键帧总图都用它 */
  aspectRatio: string;
  /** 视频提交前是否对参考图做人脸局部井字预处理 */
  faceGridEnabled: boolean;
  createdAt: string; updatedAt: string;
};
export type Episode = {
  id: string; dramaId: string; code: string; title: string; ord: number;
  synopsis: string; sourceScript: string; seasonNo: number | null; seasonLabel: string; sourceKey: string;
  /** 该集是否已有成功渲染的总装成片。 */
  assemblyComplete: boolean;
  durationMs: number; createdAt: string; updatedAt: string;
};
export type ShotPanel = {
  /** 固定为 左上 / 右上 / 左下 / 右下 */
  position: string;
  /** 固定为 First / 过渡1 / 过渡2 / Last */
  role: string;
  description: string;
};
export type Shot = {
  id: string; episodeId: string; code: string; title: string; ord: number;
  durationMs: number; prompt: string; negativePrompt: string;
  /** AI 写的关键帧总图提示词（一张 2×2 四宫格总图） */
  keyframePrompt: string;
  /** 四格结构化拆解，用于界面复核与重新拼装生成提示词 */
  keyframePanels: ShotPanel[];
  /** AI 写的生视频提示词（动作与运镜） */
  videoPrompt: string;
  /** 生成/保存这份视频提示词时选择的视频模型。 */
  videoPromptModel: string;
  specJson: string; createdAt: string; updatedAt: string;
};
export type Asset = {
  id: string; jobId: string | null; shotId: string | null; kind: string; mime: string; path: string;
  bytes: number; width: number | null; height: number | null; durationMs: number | null;
  sha256: string; selected: boolean; createdAt: string;
};

type DramaRow = {
  id: string; title: string; description: string; aspect_ratio: string; face_grid_enabled: number;
  created_at: string; updated_at: string;
};
type EpisodeRow = {
  id: string; drama_id: string; code: string; title: string; ord: number;
  synopsis: string; source_script: string; season_no: number | null; season_label: string; source_key: string;
  assembly_status?: string | null;
  duration_ms: number; created_at: string; updated_at: string;
};
type ShotRow = {
  id: string; episode_id: string; code: string; title: string; ord: number; duration_ms: number;
  prompt: string; negative_prompt: string; spec_json: string;
  keyframe_prompt: string; keyframe_panels_json: string; video_prompt: string; video_prompt_model: string; created_at: string; updated_at: string;
};
type AssetRow = {
  id: string; job_id: string | null; shot_id: string | null; kind: string; mime: string; path: string;
  bytes: number; width: number | null; height: number | null; duration_ms: number | null;
  sha256: string; selected: number; created_at: string;
};

const drama = (r: DramaRow): Drama => ({
  id: r.id, title: r.title, description: r.description,
  aspectRatio: r.aspect_ratio ?? "3:4",
  faceGridEnabled: r.face_grid_enabled === 1,
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const episode = (r: EpisodeRow): Episode => ({
  id: r.id, dramaId: r.drama_id, code: r.code, title: r.title, ord: r.ord,
  synopsis: r.synopsis, sourceScript: r.source_script,
  seasonNo: r.season_no, seasonLabel: r.season_label, sourceKey: r.source_key,
  assemblyComplete: r.assembly_status === "rendered",
  durationMs: Number(r.duration_ms ?? 0),
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const shot = (r: ShotRow): Shot => ({
  id: r.id, episodeId: r.episode_id, code: r.code, title: r.title, ord: r.ord,
  durationMs: r.duration_ms, prompt: r.prompt, negativePrompt: r.negative_prompt,
  specJson: r.spec_json ?? "",
  keyframePrompt: r.keyframe_prompt ?? "",
  keyframePanels: fromJson<ShotPanel[]>(r.keyframe_panels_json, []),
  videoPrompt: r.video_prompt ?? "",
  videoPromptModel: r.video_prompt_model ?? "",
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const asset = (r: AssetRow): Asset => ({
  id: r.id, jobId: r.job_id, shotId: r.shot_id, kind: r.kind, mime: r.mime, path: r.path,
  bytes: r.bytes, width: r.width, height: r.height, durationMs: r.duration_ms,
  sha256: r.sha256, selected: r.selected === 1, createdAt: r.created_at,
});

// ── 漫剧 ──────────────────────────────────────────────────────────
export function listDramas(): Drama[] {
  return all<DramaRow>("SELECT * FROM dramas ORDER BY updated_at DESC").map(drama);
}
export function createDrama(input: { title: string; description?: string; aspectRatio?: string; faceGridEnabled?: boolean }): Drama {
  const now = nowIso();
  const id = newId("dra");
  run(
    "INSERT INTO dramas (id, title, description, aspect_ratio, face_grid_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id, input.title, input.description ?? "", input.aspectRatio ?? "3:4", input.faceGridEnabled ? 1 : 0, now, now,
  );
  return drama(get<DramaRow>("SELECT * FROM dramas WHERE id=?", id)!);
}
export function getDrama(id: string): Drama | undefined {
  const row = get<DramaRow>("SELECT * FROM dramas WHERE id=?", id);
  return row ? drama(row) : undefined;
}
export function updateDrama(id: string, input: { title?: string; description?: string; aspectRatio?: string; faceGridEnabled?: boolean }): Drama | undefined {
  const current = getDrama(id);
  if (!current) return undefined;
  run(
    "UPDATE dramas SET title=?, description=?, aspect_ratio=?, face_grid_enabled=?, updated_at=? WHERE id=?",
    input.title ?? current.title, input.description ?? current.description,
    input.aspectRatio ?? current.aspectRatio,
    input.faceGridEnabled === undefined ? (current.faceGridEnabled ? 1 : 0) : (input.faceGridEnabled ? 1 : 0),
    nowIso(), id,
  );
  return getDrama(id);
}
export function deleteDrama(id: string) {
  run("DELETE FROM dramas WHERE id=?", id);
}

// ── 剧集 ──────────────────────────────────────────────────────────
export function listEpisodes(dramaId: string): Episode[] {
  return all<EpisodeRow>(
    `SELECT e.*, a.status AS assembly_status
       FROM episodes e
       LEFT JOIN assemblies a ON a.episode_id=e.id
      WHERE e.drama_id=?
      ORDER BY e.ord ASC`,
    dramaId,
  ).map(episode);
}
export function createEpisode(input: {
  dramaId: string; code?: string; title: string; ord?: number;
  synopsis?: string; sourceScript?: string; seasonNo?: number | null;
  seasonLabel?: string; sourceKey?: string; durationMs?: number;
}): Episode {
  const now = nowIso();
  const id = newId("eps");
  const next = get<{ v: number }>(
    "SELECT COALESCE(MAX(ord), 0) + 1 AS v FROM episodes WHERE drama_id=?", input.dramaId,
  )?.v ?? 1;
  const ord = input.ord ?? next;
  const code = input.code?.trim() || `E${String(ord).padStart(2, "0")}`;
  run(
    `INSERT INTO episodes
       (id, drama_id, code, title, ord, synopsis, source_script, season_no, season_label, source_key, duration_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, input.dramaId, code, input.title, ord,
    input.synopsis ?? "", input.sourceScript ?? "",
    input.seasonNo ?? null, input.seasonLabel ?? "", input.sourceKey ?? "",
    Math.max(0, Math.round(input.durationMs ?? 0)),
    now, now,
  );
  return episode(get<EpisodeRow>("SELECT * FROM episodes WHERE id=?", id)!);
}
export function getEpisode(id: string): Episode | undefined {
  const row = get<EpisodeRow>(
    `SELECT e.*, a.status AS assembly_status
       FROM episodes e
       LEFT JOIN assemblies a ON a.episode_id=e.id
      WHERE e.id=?`,
    id,
  );
  return row ? episode(row) : undefined;
}
export function updateEpisode(id: string, input: {
  title?: string; code?: string; ord?: number; synopsis?: string; sourceScript?: string;
}): Episode | undefined {
  const current = getEpisode(id);
  if (!current) return undefined;
  run(
    "UPDATE episodes SET title=?, code=?, ord=?, synopsis=?, source_script=?, updated_at=? WHERE id=?",
    input.title ?? current.title, input.code ?? current.code, input.ord ?? current.ord,
    input.synopsis ?? current.synopsis, input.sourceScript ?? current.sourceScript,
    nowIso(), id,
  );
  return getEpisode(id);
}
export function deleteEpisode(id: string) {
  run("DELETE FROM episodes WHERE id=?", id);
}

// ── 分镜 ──────────────────────────────────────────────────────────
export function listShots(episodeId: string): Shot[] {
  return all<ShotRow>("SELECT * FROM shots WHERE episode_id=? ORDER BY ord ASC", episodeId).map(shot);
}
export function createShot(input: {
  episodeId: string; code?: string; title: string; ord?: number; durationMs?: number;
  prompt?: string; negativePrompt?: string; specJson?: string;
  keyframePrompt?: string; keyframePanels?: ShotPanel[]; videoPrompt?: string; videoPromptModel?: string;
}): Shot {
  const now = nowIso();
  const id = newId("sht");
  const next = get<{ v: number }>(
    "SELECT COALESCE(MAX(ord), 0) + 1 AS v FROM shots WHERE episode_id=?", input.episodeId,
  )?.v ?? 1;
  const ord = input.ord ?? next;
  const code = input.code?.trim() || `SH${String(ord).padStart(3, "0")}`;
  run(
    `INSERT INTO shots (id, episode_id, code, title, ord, duration_ms, prompt, negative_prompt, spec_json,
                          keyframe_prompt, keyframe_panels_json, video_prompt, video_prompt_model, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, input.episodeId, code, input.title, ord, input.durationMs ?? 5000,
    input.prompt ?? "", input.negativePrompt ?? "", input.specJson ?? "",
    input.keyframePrompt ?? "", toJson(input.keyframePanels ?? []), input.videoPrompt ?? "", input.videoPromptModel ?? "", now, now,
  );
  return shot(get<ShotRow>("SELECT * FROM shots WHERE id=?", id)!);
}
export function getShot(id: string): Shot | undefined {
  const row = get<ShotRow>("SELECT * FROM shots WHERE id=?", id);
  return row ? shot(row) : undefined;
}
export function updateShot(id: string, input: Partial<Omit<Shot, "id" | "episodeId" | "createdAt" | "updatedAt">>): Shot | undefined {
  const current = getShot(id);
  if (!current) return undefined;
  run(
    `UPDATE shots SET code=?, title=?, ord=?, duration_ms=?, prompt=?, negative_prompt=?,
                        keyframe_prompt=?, keyframe_panels_json=?, video_prompt=?, video_prompt_model=?, updated_at=?
     WHERE id=?`,
    input.code ?? current.code, input.title ?? current.title, input.ord ?? current.ord,
    input.durationMs ?? current.durationMs, input.prompt ?? current.prompt,
    input.negativePrompt ?? current.negativePrompt,
    input.keyframePrompt ?? current.keyframePrompt,
    toJson(input.keyframePanels ?? current.keyframePanels),
    input.videoPrompt ?? current.videoPrompt,
    input.videoPromptModel ?? current.videoPromptModel,
    nowIso(), id,
  );
  return getShot(id);
}
export function deleteShot(id: string) {
  run("DELETE FROM shots WHERE id=?", id);
}

// ── 产物 ──────────────────────────────────────────────────────────
export function listAssets(shotId: string): Asset[] {
  return all<AssetRow>(
    "SELECT * FROM assets WHERE shot_id=? ORDER BY created_at DESC", shotId,
  ).map(asset);
}
export function getAsset(id: string): Asset | undefined {
  const row = get<AssetRow>("SELECT * FROM assets WHERE id=?", id);
  return row ? asset(row) : undefined;
}
/** 同一分镜同一类型的产物里选中一个（用于优选关键帧/镜头） */
export function selectAsset(shotId: string, assetId: string) {
  const target = getAsset(assetId);
  if (!target || target.shotId !== shotId) return false;
  run("UPDATE assets SET selected=0 WHERE shot_id=? AND kind=?", shotId, target.kind);
  run("UPDATE assets SET selected=1 WHERE id=?", assetId);
  return true;
}
export function selectedAssets(shotId: string, kind: string): Asset | undefined {
  const row = get<AssetRow>(
    "SELECT * FROM assets WHERE shot_id=? AND kind=? AND selected=1 LIMIT 1", shotId, kind,
  );
  return row ? asset(row) : undefined;
}
/** 登记系统外制作、回传到某一分镜的成片候选。 */
export function createShotAsset(input: {
  id?: string;
  shotId: string;
  kind: string;
  mime: string;
  path: string;
  bytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  sha256: string;
}): Asset {
  const id = input.id ?? newId("ast");
  run(
    `INSERT INTO assets (id, job_id, shot_id, kind, mime, path, bytes, width, height, duration_ms, sha256, selected, created_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    id, input.shotId, input.kind, input.mime, input.path, input.bytes,
    input.width ?? null, input.height ?? null, input.durationMs ?? null, input.sha256, nowIso(),
  );
  return getAsset(id)!;
}

/** 左侧分镜导航用：快速判断该分镜是否已有某类优选产物。 */
export function hasSelectedAsset(shotId: string, kind: string): boolean {
  return Boolean(get<{ id: string }>(
    "SELECT id FROM assets WHERE shot_id=? AND kind=? AND selected=1 LIMIT 1",
    shotId, kind,
  ));
}

// ── 参考图（挂在分镜上，供图生图使用）──────────────────────────────
export type ShotReference = {
  id: string;
  shotId: string;
  role: string;
  label: string;
  assetId: string | null;
  path: string | null;
  mime: string;
  publicUrl: string;
  createdAt: string;
};

type ShotReferenceRow = {
  id: string;
  shot_id: string;
  role: string;
  label: string;
  asset_id: string | null;
  created_at: string;
  path: string | null;
  mime: string | null;
  public_url: string | null;
};

const shotReference = (r: ShotReferenceRow): ShotReference => ({
  id: r.id,
  shotId: r.shot_id,
  role: r.role,
  label: r.label,
  assetId: r.asset_id,
  path: r.path,
  mime: r.mime ?? "",
  publicUrl: r.public_url ?? "",
  createdAt: r.created_at,
});

export function listShotReferences(shotId: string): ShotReference[] {
  return all<ShotReferenceRow>(
    `SELECT r.id, r.shot_id, r.role, r.label, r.asset_id, r.created_at,
            a.path, a.mime, a.public_url
       FROM shot_references r
       LEFT JOIN assets a ON a.id = r.asset_id
      WHERE r.shot_id = ?
      ORDER BY r.created_at ASC`,
    shotId,
  ).map(shotReference);
}

export function addShotReference(input: {
  shotId: string;
  assetId: string;
  role: string;
  label?: string;
}): ShotReference | undefined {
  const asset = getAsset(input.assetId);
  if (!asset) return undefined;
  const id = newId("ref");
  run(
    "INSERT INTO shot_references (id, shot_id, role, label, asset_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, input.shotId, input.role, input.label ?? "", input.assetId, nowIso(),
  );
  return listShotReferences(input.shotId).find((r) => r.id === id);
}

export function removeShotReference(shotId: string, referenceId: string): boolean {
  const row = get<{ id: string }>(
    "SELECT id FROM shot_references WHERE id=? AND shot_id=?", referenceId, shotId,
  );
  if (!row) return false;
  run("DELETE FROM shot_references WHERE id=?", referenceId);
  return true;
}

/** 登记一个外部上传的素材（不属于任何分镜，供参考图使用） */
export function createUploadedAsset(input: {
  kind: string;
  mime: string;
  path: string;
  bytes: number;
  width?: number;
  height?: number;
  sha256?: string;
}): Asset {
  const id = newId("ast");
  run(
    `INSERT INTO assets (id, job_id, shot_id, kind, mime, path, bytes, width, height, duration_ms, sha256, selected, created_at)
     VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?)`,
    id, input.kind, input.mime, input.path, input.bytes,
    input.width ?? null, input.height ?? null, input.sha256 ?? "", nowIso(),
  );
  return getAsset(id)!;
}

/** 把分镜的参考图整理成生成请求需要的形状 */
export function generationReferences(shotId: string): {
  role: string; path?: string; url?: string; title: string; itemType: string; logicalId: string;
}[] {
  return listShotReferences(shotId)
    .filter((r) => Boolean(r.path || r.publicUrl))
    .map((r) => ({
      role: r.role,
      path: r.path ?? undefined,
      url: r.publicUrl || undefined,
      title: r.label || "临时参考图",
      itemType: "manual-reference",
      logicalId: r.id,
    }));
}

/**
 * 用重新拆分的分镜替换整集分镜。
 *
 * 数据保护：默认拒绝——只要该集已有分镜产出过素材（图/视频），就直接返回拦截信息，
 * 由调用方决定是否强制。因为素材按 shot_id 级联，直接删除会连带毁掉已生成的内容。
 *
 * force = true 时也不直接销毁产出：先把素材的 shot_id 置空（脱离旧分镜）再删分镜，
 * 这样图仍在库里，只是暂时不挂在任何分镜上，避免不可逆的数据丢失。
 */
export type ReplaceBlockedInfo = {
  shots: { code: string; title: string; assets: number }[];
  totalAssets: number;
};

export function replaceEpisodeShots(
  episodeId: string,
  shots: {
    title: string;
    durationMs: number;
    prompt: string;
    negativePrompt?: string;
    specJson?: string;
  }[],
  options: { force?: boolean } = {},
): { ok: true; created: number; removed: number; detachedAssets: number }
  | { ok: false; error: string; blocked?: ReplaceBlockedInfo } {
  const existing = listShots(episodeId);
  const withAssets = existing
    .map((s) => ({ shot: s, assets: listAssets(s.id) }))
    .filter((row) => row.assets.length > 0);

  if (withAssets.length > 0 && !options.force) {
    const info: ReplaceBlockedInfo = {
      shots: withAssets.map((row) => ({
        code: row.shot.code,
        title: row.shot.title,
        assets: row.assets.length,
      })),
      totalAssets: withAssets.reduce((n, row) => n + row.assets.length, 0),
    };
    const codes = info.shots.map((s) => s.code).slice(0, 5).join('、');
    return {
      ok: false,
      error:
        '该集已有 ' + withAssets.length + ' 个分镜产出过素材（' + codes + '），共 ' +
        info.totalAssets + ' 张。直接替换会丢掉这些产出，需要你明确确认。',
      blocked: info,
    };
  }

  run('BEGIN IMMEDIATE');
  let detached = 0;
  try {
    if (withAssets.length > 0) {
      // 关键：把素材从旧分镜上摘下来，而不是级联删除
      for (const row of withAssets) {
        for (const asset of row.assets) {
          run('UPDATE assets SET shot_id=NULL WHERE id=?', asset.id);
          detached += 1;
        }
      }
    }
    for (const s of existing) run('DELETE FROM shots WHERE id=?', s.id);
    shots.forEach((s, index) => {
      createShot({
        episodeId,
        code: 'SH' + String(index + 1).padStart(3, '0'),
        title: s.title,
        ord: index + 1,
        durationMs: s.durationMs,
        prompt: s.prompt,
        negativePrompt: s.negativePrompt ?? '',
        specJson: s.specJson ?? '',
      });
    });
    run('COMMIT');
  } catch (error) {
    run('ROLLBACK');
    return { ok: false, error: '替换失败：' + String(error) };
  }
  return { ok: true, created: shots.length, removed: existing.length, detachedAssets: detached };
}

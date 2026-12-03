/**
 * 素材库卫生：两个工作位共用同一个即梦上传历史。
 *
 * 历史里堆积同名 `NN-reference.jpg` 时，选图无法唯一核对（v7 直接报
 * JIMENG_LIBRARY_MATCH_UNCERTAIN）；同时两个工作位并行准备会互相污染勾选。
 * 这里提供两件小事：
 *  1) 只清理"没人再用"的逐镜参考副本（纯函数可单测）；
 *  2) 准备阶段串行锁，保证同一时刻只有一个工作位在整理素材库。
 */

/** 逐镜参考图的固定命名（上传时由内核按 01..15 生成）。 */
export const REFERENCE_MATERIAL_NAME = /^\d{1,3}-reference\.(jpg|jpeg|png|webp)$/iu;

/**
 * 选出可以从"我上传的"里删掉的素材 id。
 * keepIds：仍被未完成任务引用的 id（不能删）；inFlight：正被当前任务使用的 id。
 */
export function selectStaleLibraryAssets(cards, { keepIds = [], pattern = REFERENCE_MATERIAL_NAME, limit = 200 } = {}) {
  const keep = new Set((keepIds ?? []).map(String));
  const stale = [];
  for (const card of cards ?? []) {
    const id = String(card?.assetId ?? '');
    if (!id) continue;
    const name = String(card?.name ?? '').trim();
    if (!pattern.test(name)) continue;
    if (keep.has(id)) continue;
    stale.push({ assetId: id, name });
    if (stale.length >= limit) break;
  }
  return stale;
}

/**
 * 由"未完成任务"计算必须保留的素材 id：
 * 已提交/取片中的任务仍可能在原会话里重新生成，不能删它的附件来源。
 */
export function keepIdsForActiveTasks(tasks) {
  const keep = new Set();
  for (const task of tasks ?? []) {
    const state = String(task?.state ?? '');
    if (['completed', 'cancelled', 'failed'].includes(state)) continue;
    const attempt = task?.submissionAttempt;
    if (!attempt) continue;
    for (const id of attempt.referenceAssetIds ?? []) keep.add(String(id));
    for (const item of attempt.references ?? []) if (item?.assetId) keep.add(String(item.assetId));
  }
  return [...keep];
}

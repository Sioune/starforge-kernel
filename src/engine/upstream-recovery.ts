/**
 * 上游额度/鉴权恢复后的自动接续。
 *
 * Codex（及其他文本/图片通道）因为额度用完、429、AuthRequired、模型列表刷新超时等原因失败时，
 * 流水线会把分镜检查点停成 attention，之后即使额度恢复也不会再自己动。
 * 这里做一个有界看护：识别"上游暂时不可用"类卡点，按退避时间自动重新接续，
 * 成功即恢复正常推进，失败则逐步拉长间隔，不会无限重刷、也不跳过内容审核。
 */
import { all, get, nowIso, run, toJson } from "../db.ts";

/** 明确表示"等上游恢复"，与内容/人工决策类错误区分开。 */
const UPSTREAM_CODES = new Set([
  "CODEX_RUN_FAILED",
  "CODEX_TIMEOUT",
  "AUTHENTICATION",
  "UPSTREAM_UNAVAILABLE",
  "RATE_LIMITED",
  "CODEX_IMAGE_RATE_LIMITED",
  "TEXT_EXECUTION_FAILED",
  "CHECKPOINT_STALLED",
]);

const UPSTREAM_MESSAGE = /quota|额度|usage limit|insufficient|rate limit|429|AuthRequired|authentication|failed to refresh available models|transport|request timed out|ECONNRESET|ETIMEDOUT|socket hang up|upstream|检查点超过 45 分钟/i;

export function isUpstreamBlocked(error: unknown): boolean {
  const value = (error ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof value.code === "string" ? value.code : "";
  const message = typeof value.message === "string" ? value.message : "";
  if (UPSTREAM_CODES.has(code)) return true;
  return UPSTREAM_MESSAGE.test(message);
}

/** 退避：3 分钟后开始，逐次拉长，最长 3 小时。 */
export const UPSTREAM_BACKOFF_MS = [3 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000, 180 * 60_000];
export const UPSTREAM_MAX_ATTEMPTS = 8;

export function upstreamBackoffMs(attempts: number): number {
  return UPSTREAM_BACKOFF_MS[Math.min(Math.max(0, attempts), UPSTREAM_BACKOFF_MS.length - 1)]!;
}

function ensureTable(): void {
  run(`CREATE TABLE IF NOT EXISTS upstream_recovery (
    target_id TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    next_at TEXT NOT NULL,
    last_code TEXT,
    last_message TEXT,
    updated_at TEXT NOT NULL)`);
}

type RecoveryRow = { target_id: string; attempts: number; next_at: string };

function bookkeeping(targetId: string): RecoveryRow | undefined {
  return get<RecoveryRow>("SELECT target_id, attempts, next_at FROM upstream_recovery WHERE target_id=?", targetId);
}

function schedule(targetId: string, attempts: number, code: string, message: string): void {
  run(`INSERT INTO upstream_recovery(target_id, attempts, next_at, last_code, last_message, updated_at)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(target_id) DO UPDATE SET attempts=excluded.attempts, next_at=excluded.next_at,
      last_code=excluded.last_code, last_message=excluded.last_message, updated_at=excluded.updated_at`,
    targetId, attempts, new Date(Date.now() + upstreamBackoffMs(attempts)).toISOString(), code, message.slice(0, 400), nowIso());
}

export function clearUpstreamRecovery(targetId: string): void {
  run("DELETE FROM upstream_recovery WHERE target_id=?", targetId);
}

type AttentionShot = { id: string; episode_id: string; run_id: string; scope_shot_id: string; updated_at: string;
  error_json: string | null; message: string | null; parent_status: string; parent_stage: string };

function attentionShots(): AttentionShot[] {
  return all<AttentionShot>(`SELECT c.id, c.episode_id, c.run_id, c.scope_shot_id, c.updated_at, c.error_json,
      c.message, p.status AS parent_status, p.stage AS parent_stage
    FROM episode_shot_pipelines c JOIN episode_pipelines p ON p.id = c.parent_pipeline_id
    WHERE c.status='attention' AND p.status IN ('attention','running')`);
}

function shotBusy(shotId: string): boolean {
  return Boolean(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=?
    AND status IN ('queued','running')`, shotId)?.n);
}

/**
 * 扫描并自动接续"等上游恢复"的检查点；返回重新接续的个数。
 * 只处理有明确上游错误、且没有在跑任务的镜头，其余（内容决策、人工暂停）一律不动。
 */
export async function tickUpstreamRecovery(resumeShot: (episodeId: string, shotId: string,
  options: { runId: string; checkpointId: string; checkpointUpdatedAt: string }) => Promise<unknown>,
  now = Date.now()): Promise<number> {
  ensureTable();
  let resumed = 0;
  for (const shot of attentionShots()) {
    let error: unknown = null;
    try { error = JSON.parse(shot.error_json ?? "null"); } catch { error = null; }
    const blocked = isUpstreamBlocked(error) || (!error && isUpstreamBlocked({ message: shot.message ?? "" }));
    if (!blocked) continue;
    if (shotBusy(shot.scope_shot_id)) continue;
    const book = bookkeeping(shot.id);
    if (book && Date.parse(book.next_at) > now) continue;
    if (book && book.attempts >= UPSTREAM_MAX_ATTEMPTS) continue;
    const attempts = (book?.attempts ?? 0) + 1;
    try {
      // 额度失败留下的"阻塞回执"必须先清掉，否则接续只会重放同一条旧错误。
      clearQuotaBlockers(shot.id, String((error as { message?: string } | null)?.message ?? shot.message ?? ""), now);
      await resumeShot(shot.episode_id, shot.scope_shot_id, { runId: shot.run_id,
        checkpointId: shot.id, checkpointUpdatedAt: shot.updated_at });
      schedule(shot.id, attempts, "UPSTREAM_RECOVERY_ATTEMPT", `第 ${attempts} 次自动接续`);
      resumed += 1;
      console.log(`[内核] 上游恢复：自动接续 ${shot.scope_shot_id}（第 ${attempts} 次）`);
    } catch (failure) {
      const code = String((failure as { code?: string }).code ?? "UPSTREAM_RECOVERY_FAILED");
      const message = failure instanceof Error ? failure.message : String(failure);
      schedule(shot.id, attempts, code, message);
      console.log(`[内核] 上游恢复：${shot.scope_shot_id} 接续失败（${code}），${Math.round(upstreamBackoffMs(attempts) / 60000)} 分钟后重试`);
    }
  }
  return resumed;
}

/**
 * 父流水线层面：整集停在"上游失败"、但下面已经没有可接续的分镜检查点时，
 * 重新触发一次调度（不重建已有成果，只让调度器复核当前状态）。
 */
export async function tickUpstreamRecoveryParent(resumePipeline: (episodeId: string) => unknown,
  now = Date.now()): Promise<number> {
  ensureTable();
  const rows = all<{ id: string; episode_id: string; run_id: string; error_json: string | null; message: string | null }>(
    "SELECT id, episode_id, run_id, error_json, message FROM episode_pipelines WHERE status='attention'");
  let resumed = 0;
  for (const row of rows) {
    let error: unknown = null;
    try { error = JSON.parse(row.error_json ?? "null"); } catch { error = null; }
    if (!isUpstreamBlocked(error)) continue;
    // A parent that stopped scheduling leaves its child checkpoints idle with no job.
    // If nothing is actually running, the scheduler stalled and may be re-triggered.
    const busy = get<{ n: number }>(`SELECT COUNT(*) n FROM episode_shot_pipelines
      WHERE parent_pipeline_id=? AND active_job_id IS NOT NULL`, row.id)?.n ?? 0;
    if (busy > 0) continue;
    // No child is still waiting for a person: the parent only carries a stale upstream error,
    // so clear it in place instead of restarting the whole episode.
    const stranded = get<{ n: number }>(`SELECT COUNT(*) n FROM episode_shot_pipelines
      WHERE parent_pipeline_id=? AND status='attention'`, row.id)?.n ?? 0;
    if (stranded === 0 && row.run_id) {
      const changed = run(`UPDATE episode_pipelines SET status='running', error_json=NULL, message=?, updated_at=?
        WHERE id=? AND run_id=? AND status='attention'`,
        "上游额度/网络已恢复，子检查点继续推进；父检查点自动刷新为运行中", nowIso(), row.id, row.run_id);
      if (Number(changed.changes ?? 0) > 0) {
        resumed += 1;
        console.log(`[内核] 上游恢复：整集 ${row.episode_id} 的旧上游错误已自动清除`);
      }
      continue;
    }
    const book = bookkeeping(`pipeline:${row.id}`);
    if (book && Date.parse(book.next_at) > now) continue;
    const attempts = (book?.attempts ?? 0) + 1;
    try {
      resumePipeline(row.episode_id);
      schedule(`pipeline:${row.id}`, attempts, "UPSTREAM_RECOVERY_ATTEMPT", `父流水线第 ${attempts} 次自动接续`);
      resumed += 1;
      console.log(`[内核] 上游恢复：重新调度整集 ${row.episode_id}（第 ${attempts} 次）`);
    } catch (failure) {
      const code = String((failure as { code?: string }).code ?? "UPSTREAM_RECOVERY_FAILED");
      schedule(`pipeline:${row.id}`, attempts, code, failure instanceof Error ? failure.message : String(failure));
    }
  }
  return resumed;
}

/** 从"try again at 8:37 PM / 20:37 / retry after 90 minutes"里解析额度恢复时间。 */
export function parseQuotaRetryAt(message: string, now = new Date()): Date | null {
  const text = String(message ?? "");
  const clock = /try again at (\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(text);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2]);
    const meridiem = (clock[3] ?? "").toUpperCase();
    if (meridiem === "PM" && hour < 12) hour += 12;
    if (meridiem === "AM" && hour === 12) hour = 0;
    if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) {
      const at = new Date(now);
      at.setHours(hour, minute, 0, 0);
      if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
      return at;
    }
  }
  const iso = /try again at (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/i.exec(text);
  if (iso) {
    const at = new Date(`${iso[1]}T${iso[2]}:00`);
    if (!Number.isNaN(at.getTime())) return at;
  }
  const minutes = /retry after (\d+)\s*(?:minutes?|mins?|分钟)/i.exec(text);
  if (minutes) return new Date(now.getTime() + Number(minutes[1]) * 60_000);
  return null;
}

/**
 * 清理"额度失败"留下的阻塞回执：只有额度明确恢复（或没写恢复时间）才清，
 * 否则仍按退避等待，避免在额度未恢复时反复提交付费任务。
 */
export function clearQuotaBlockers(checkpointId: string, message: string, now = Date.now()): boolean {
  const retryAt = parseQuotaRetryAt(message, new Date(now));
  if (retryAt && retryAt.getTime() > now) return false;
  const row = get<{ id: string; state_json: string }>(
    "SELECT id, state_json FROM episode_shot_pipelines WHERE id=?", checkpointId);
  if (!row) return false;
  let state: Record<string, unknown>;
  try { state = JSON.parse(row.state_json ?? "{}") as Record<string, unknown>; } catch { return false; }
  let changed = false;
  if ("blockedJobReceipt" in state) { delete state.blockedJobReceipt; changed = true; }
  const issues = state.recoveryIssues as Record<string, { code?: string; status?: string }> | undefined;
  if (issues) for (const key of Object.keys(issues)) {
    const code = String(issues[key]?.code ?? "");
    if (isUpstreamBlocked({ code, message: String((issues[key] as { message?: string } | undefined)?.message ?? "") })) {
      delete issues[key];
      changed = true;
    }
  }
  const discovery = state.assetDiscovery as Record<string, unknown> | undefined;
  if (discovery && "outputRepair" in discovery) { delete discovery.outputRepair; changed = true; }
  if (!changed) return false;
  run("UPDATE episode_shot_pipelines SET state_json=?, updated_at=? WHERE id=?", JSON.stringify(state), nowIso(), checkpointId);
  return true;
}

/** 供状态接口/日志使用：当前等待上游恢复的检查点数。 */
export function upstreamRecoveryPending(): number {
  ensureTable();
  return Number(get<{ n: number }>("SELECT COUNT(*) n FROM upstream_recovery WHERE next_at > ?", nowIso())?.n ?? 0);
}

export { toJson };

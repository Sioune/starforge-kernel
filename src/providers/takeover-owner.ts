import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { all, db, get, run, toJson, fromJson } from "../db.ts";
import { powershellExecutable } from "../system-tools.ts";
import type { JimengBrowserTask, JimengWorkerSlot } from "./adapters/jimeng-browser.ts";
import { jimengPreparationIssue } from "../engine/jimeng-input-eligibility.ts";

export type TakeoverProcessIdentity = { pid: number; birth: string };
export type TakeoverProcessProbe =
  | { state: "alive"; identity: TakeoverProcessIdentity }
  | { state: "dead" }
  | { state: "unknown"; reason: string };
export type TakeoverWorker = { slot: JimengWorkerSlot; cdpPort: number; profileDir: string };
export type TakeoverAction = "prepare" | "submit" | "collect";
export type TakeoverTask = Pick<JimengBrowserTask, "id" | "state" | "workerSlot" | "submittedAt" | "submissionAttempt" | "boundRecord" | "automation" | "confirmationDecision">;
export type TakeoverDependencies = {
  now?: () => number;
  probeProcess?: (pid: number) => Promise<TakeoverProcessProbe>;
  ownerIdentity?: TakeoverProcessIdentity;
};
type AttemptRow = {
  id: string; task_id: string; slot: JimengWorkerSlot; owner_token: string;
  worker_json: string; action: TakeoverAction; status: "reserved" | "running" | "finished";
  parent_pid: number; parent_birth: string; child_pid: number | null; child_birth: string | null;
  attempt: number; failure_streak: number; created_at: number; updated_at: number;
  finished_at: number | null; cooldown_until: number; exit_code: number | null; error: string | null;
};
export type TakeoverReservation = {
  attemptId: string; taskId: string; worker: TakeoverWorker; action: TakeoverAction;
  attempt: number; ownerToken: string;
};
export type TakeoverReservationResult = { ok: true; reservation: TakeoverReservation }
  | { ok: false; reason: "ineligible" | "wrong_worker" | "worker_config_conflict" | "owner_unknown" | "owner_alive" | "cooldown" | "worker_unhealthy" | "raced"; detail: string };
export type TakeoverWorkerHealth = {
  worker: TakeoverWorker; status: "ready" | "offline" | "login-required" | "unknown";
  detail: string; observedAt: number; retryAfter: number;
};
let schemaReady = false;
let selfIdentity: Promise<TakeoverProcessProbe> | undefined;
const ACTIVE = "('reserved','running')";
const nowFor = (deps: TakeoverDependencies) => deps.now?.() ?? Date.now();

export function ensureTakeoverOwnerSchema(): void {
  if (schemaReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS jimeng_takeover_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, slot TEXT NOT NULL, owner_token TEXT NOT NULL,
    worker_json TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL,
    parent_pid INTEGER NOT NULL, parent_birth TEXT NOT NULL, child_pid INTEGER, child_birth TEXT,
    attempt INTEGER NOT NULL, failure_streak INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
    cooldown_until INTEGER NOT NULL DEFAULT 0, exit_code INTEGER, error TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_jimeng_takeover_active_task ON jimeng_takeover_attempts(task_id)
    WHERE status IN ('reserved','running');
  CREATE UNIQUE INDEX IF NOT EXISTS idx_jimeng_takeover_active_slot ON jimeng_takeover_attempts(slot)
    WHERE status IN ('reserved','running');
  CREATE TABLE IF NOT EXISTS jimeng_takeover_worker_health (
    slot TEXT PRIMARY KEY, worker_json TEXT NOT NULL, health_json TEXT NOT NULL
  );`);
  schemaReady = true;
}

/** PID alone is not ownership: a recycled PID with a different OS creation timestamp is dead to us.
 * Access failures are unknown, never permission to launch a second browser controller. */
export function probeTakeoverProcess(pid: number): Promise<TakeoverProcessProbe> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve({ state: "dead" });
  const command = `$ErrorActionPreference='Stop';try{$taskProcess=[System.Diagnostics.Process]::GetProcessById(${pid});` +
    `[pscustomobject]@{state='alive';pid=$taskProcess.Id;birth=$taskProcess.StartTime.ToUniversalTime().Ticks.ToString()}|ConvertTo-Json -Compress}` +
    `catch [System.ArgumentException]{'{"state":"dead"}'}catch{'{"state":"unknown"}'}`;
  return new Promise((resolve) => {
    execFile(powershellExecutable("KERNEL_JIMENG_POWERSHELL"), ["-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true, timeout: 5_000, maxBuffer: 16_384 }, (error, stdout) => {
        if (error) { resolve({ state: "unknown", reason: "无法读取接管进程身份，保留占用且不重复启动" }); return; }
        try {
          const value = JSON.parse(String(stdout).replace(/^\uFEFF/u, "").trim()) as { state?: string; pid?: number; birth?: string };
          if (value.state === "dead") { resolve({ state: "dead" }); return; }
          if (value.state === "alive" && value.pid === pid && value.birth) {
            resolve({ state: "alive", identity: { pid, birth: String(value.birth) } }); return;
          }
        } catch { /* fail closed */ }
        resolve({ state: "unknown", reason: "接管进程身份读取结果不完整，保留占用且不重复启动" });
      });
  });
}

const submittedCheckpoints = new Set(["submitted", "conversation_renamed", "result_watch_installed", "result_detected", "result_collected"]);
export function hasJimengSubmission(task: TakeoverTask): boolean {
  return Boolean(task.submissionAttempt || task.submittedAt || task.boundRecord || submittedCheckpoints.has(task.automation.checkpoint)
    || ["submitted", "awaiting_collection", "collecting_result", "completed"].includes(task.state));
}

/** Submission evidence takes precedence even when an old task's state regressed to filling. */
export function jimengTakeoverAction(task: TakeoverTask): TakeoverAction | null {
  if (["completed", "failed", "cancelled", "paused", "awaiting_manual"].includes(task.state)) return null;
  if (hasJimengSubmission(task)) return "collect";
  if (jimengPreparationIssue(task.id)) return null;
  if (["awaiting_confirmation", "auto_confirming"].includes(task.state)) return task.confirmationDecision === "manual_required" ? null : "submit";
  return ["awaiting_browser", "filling", "blocked_setup", "blocked_interference"].includes(task.state) ? "prepare" : null;
}

function sameWorker(a: TakeoverWorker, b: TakeoverWorker): boolean {
  return a.slot === b.slot && a.cdpPort === b.cdpPort && a.profileDir === b.profileDir;
}
export function validateJimengTakeoverWorkers(workers: TakeoverWorker[]): string | null {
  if (workers.length > 2) return "即梦工作位不得超过 A/B 两个";
  for (const [index, worker] of workers.entries()) {
    if (!["A", "B"].includes(worker.slot) || !Number.isInteger(worker.cdpPort) || worker.cdpPort < 1 || worker.cdpPort > 65535 || !worker.profileDir.trim()) return "工作位端口或 Profile 配置无效";
    const profile = worker.profileDir.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
    if (workers.slice(0, index).some((prior) => prior.slot === worker.slot || prior.cdpPort === worker.cdpPort
      || prior.profileDir.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase() === profile)) return "A/B 必须使用各自独立的工作位、CDP 端口和 Chrome Profile";
  }
  return null;
}
const reservationFor = (row: AttemptRow): TakeoverReservation => ({ attemptId: row.id, taskId: row.task_id,
  worker: fromJson(row.worker_json, {} as TakeoverWorker), action: row.action, attempt: row.attempt, ownerToken: row.owner_token });
const backoff = (failureStreak: number, action: TakeoverAction) => action === "prepare" ? 60_000
  : Math.min(30 * 60_000, 5 * 60_000 * 2 ** Math.min(10, Math.max(0, failureStreak - 1)));

/** A finished attempt's retry deadline belongs to its task, not its Chrome
 * slot. Inspecting it neither releases an owner nor changes the original task. */
export function isJimengTakeoverTaskCoolingDown(taskId: string, now = Date.now()): boolean {
  ensureTakeoverOwnerSchema();
  const previous = get<{ cooldown_until: number }>(
    "SELECT cooldown_until FROM jimeng_takeover_attempts WHERE task_id=? ORDER BY attempt DESC LIMIT 1", taskId);
  return Boolean(previous && previous.cooldown_until > now);
}

/** Only the captured attempt token may finish this record; late exits cannot unlock a newer owner. */
export function finishJimengTakeover(reservation: TakeoverReservation, outcome: { exitCode: number | null; error?: string }, deps: TakeoverDependencies = {}): boolean {
  ensureTakeoverOwnerSchema();
  const row = get<AttemptRow>(`SELECT * FROM jimeng_takeover_attempts WHERE id=? AND owner_token=? AND status IN ${ACTIVE}`,
    reservation.attemptId, reservation.ownerToken);
  if (!row) return false;
  const at = nowFor(deps), failures = outcome.exitCode === 0 ? 0 : row.failure_streak + 1;
  return Boolean(run(`UPDATE jimeng_takeover_attempts SET status='finished',exit_code=?,error=?,failure_streak=?,
    updated_at=?,finished_at=?,cooldown_until=? WHERE id=? AND owner_token=? AND status IN ${ACTIVE}`,
    outcome.exitCode, outcome.error ?? null, failures, at, at, failures ? at + backoff(failures, row.action) : 0,
    row.id, reservation.ownerToken).changes);
}

/** No timeout can evict a living or unreadable process. Before binding a child, the parent owns a
 * stdin-gated wrapper; parent death closes that pipe, so an unregistered wrapper cannot touch Chrome. */
export async function recoverJimengTakeoverOwners(deps: TakeoverDependencies = {}, scope?: { taskId: string; slot: JimengWorkerSlot }): Promise<number> {
  ensureTakeoverOwnerSchema();
  let recovered = 0;
  const probe = deps.probeProcess ?? probeTakeoverProcess;
  // A free slot must not wait on another slot's OS probe. A full diagnostic recovery
  // still checks both concurrently; unreadable owners remain occupied.
  const rows = scope ? all<AttemptRow>(`SELECT * FROM jimeng_takeover_attempts WHERE status IN ${ACTIVE} AND (task_id=? OR slot=?)`, scope.taskId, scope.slot)
    : all<AttemptRow>(`SELECT * FROM jimeng_takeover_attempts WHERE status IN ${ACTIVE}`);
  await Promise.all(rows.map(async row => {
    const pid = row.child_pid ?? row.parent_pid, birth = row.child_birth ?? row.parent_birth;
    let result: TakeoverProcessProbe;
    try { result = await probe(pid); } catch { return; }
    if (result.state === "unknown" || (result.state === "alive" && result.identity.birth === birth)) return;
    // Owner/attempt/status fencing also protects a reservation that was bound while this probe ran.
    const at = nowFor(deps), failures = row.failure_streak + 1;
    recovered += Number(run(`UPDATE jimeng_takeover_attempts SET status='finished',exit_code=NULL,error=?,failure_streak=?,
      updated_at=?,finished_at=?,cooldown_until=? WHERE id=? AND owner_token=? AND status=? AND child_pid IS ? AND child_birth IS ?`,
      "原接管进程已退出或 PID 已复用；保留原网页任务与提交标记，退避后恢复原检查点", failures, at, at, at + backoff(failures, row.action),
      row.id, row.owner_token, row.status, row.child_pid, row.child_birth).changes);
  }));
  return recovered;
}

export function recordJimengWorkerHealth(worker: TakeoverWorker, input: Omit<TakeoverWorkerHealth, "worker" | "observedAt" | "retryAfter"> & { retryAfterMs?: number }, deps: TakeoverDependencies = {}): TakeoverWorkerHealth {
  ensureTakeoverOwnerSchema();
  const at = nowFor(deps);
  const health: TakeoverWorkerHealth = { worker, status: input.status, detail: input.detail, observedAt: at,
    retryAfter: input.status === "ready" ? 0 : at + Math.max(0, Math.min(30 * 60_000, input.retryAfterMs ?? 60_000)) };
  run(`INSERT INTO jimeng_takeover_worker_health(slot,worker_json,health_json) VALUES (?,?,?)
    ON CONFLICT(slot) DO UPDATE SET worker_json=excluded.worker_json,health_json=excluded.health_json`, worker.slot, toJson(worker), toJson(health));
  return health;
}

export function jimengWorkerHealth(worker: TakeoverWorker): TakeoverWorkerHealth | null {
  ensureTakeoverOwnerSchema();
  const row = get<{ worker_json: string; health_json: string }>("SELECT * FROM jimeng_takeover_worker_health WHERE slot=?", worker.slot);
  return row && sameWorker(fromJson(row.worker_json, {} as TakeoverWorker), worker) ? fromJson(row.health_json, null) : null;
}

/** Uses two unique indexes: concurrent pumps cannot reserve the same task OR the same Chrome slot. */
export async function reserveJimengTakeover(task: TakeoverTask, worker: TakeoverWorker, deps: TakeoverDependencies = {}): Promise<TakeoverReservationResult> {
  ensureTakeoverOwnerSchema();
  const action = jimengTakeoverAction(task);
  if (validateJimengTakeoverWorkers([worker])) return { ok: false, reason: "worker_config_conflict", detail: "工作位端口或 Profile 配置无效" };
  if (!action) return { ok: false, reason: "ineligible", detail: "任务已终止、暂停或等待人工，不能启动接管" };
  if (task.workerSlot && task.workerSlot !== worker.slot) return { ok: false, reason: "wrong_worker", detail: "保留任务既有工作位；不跨 A/B 配置迁移已有会话" };
  await recoverJimengTakeoverOwners(deps, { taskId: task.id, slot: worker.slot });
  const active = get<AttemptRow>(`SELECT * FROM jimeng_takeover_attempts WHERE (task_id=? OR slot=?) AND status IN ${ACTIVE} LIMIT 1`, task.id, worker.slot);
  if (active) return { ok: false, reason: "owner_alive", detail: `已有接管所有者 ${active.id}，冷却到期也不重复启动` };
  const otherWorkers = all<AttemptRow>(`SELECT * FROM jimeng_takeover_attempts WHERE status IN ${ACTIVE}`)
    .map((row) => fromJson(row.worker_json, {} as TakeoverWorker));
  if (validateJimengTakeoverWorkers([...otherWorkers, worker])) return { ok: false, reason: "worker_config_conflict", detail: "已有接管工作位占用相同 CDP 端口或 Profile，禁止跨工作位串单" };
  const previous = get<AttemptRow>("SELECT * FROM jimeng_takeover_attempts WHERE task_id=? ORDER BY attempt DESC LIMIT 1", task.id);
  if (previous && !sameWorker(fromJson(previous.worker_json, {} as TakeoverWorker), worker)) {
    return { ok: false, reason: "worker_config_conflict", detail: "原任务的工作位端口或独立 Profile 已变化；必须先人工确认原会话位置，禁止接管器静默换配置" };
  }
  if (previous && previous.cooldown_until > nowFor(deps)) return { ok: false, reason: "cooldown", detail: "原任务仍在失败退避期；不重复启动或提交" };
  const health = jimengWorkerHealth(worker);
  if (health && health.status !== "ready" && health.retryAfter > nowFor(deps)) return { ok: false, reason: "worker_unhealthy", detail: health.detail };
  let identity = deps.ownerIdentity;
  if (!identity) {
    selfIdentity ??= probeTakeoverProcess(process.pid);
    const own = await selfIdentity;
    if (own.state === "alive") identity = own.identity;
    else { selfIdentity = undefined; return { ok: false, reason: "owner_unknown", detail: "无法确认内核进程创建身份，未启动接管" }; }
  }
  const at = nowFor(deps), id = `jta_${randomUUID()}`, ownerToken = randomUUID();
  const result = run(`INSERT OR IGNORE INTO jimeng_takeover_attempts
    (id,task_id,slot,owner_token,worker_json,action,status,parent_pid,parent_birth,attempt,failure_streak,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'reserved',?,?,?,?,?,?)`, id, task.id, worker.slot, ownerToken, toJson(worker), action,
    identity.pid, identity.birth, (previous?.attempt ?? 0) + 1, previous?.failure_streak ?? 0, at, at);
  if (!Number(result.changes)) return { ok: false, reason: "raced", detail: "其他调度回合已取得该任务或工作位，未重复启动" };
  return { ok: true, reservation: reservationFor(get<AttemptRow>("SELECT * FROM jimeng_takeover_attempts WHERE id=?", id)!) };
}

/** Call after spawn, BEFORE writing anything to wrapper stdin. Failure must close stdin/kill only
 * this unstarted wrapper. Do not send the READY line until the durable PID+birth bind succeeds. */
export async function bindJimengTakeoverProcess(reservation: TakeoverReservation, pid: number, deps: TakeoverDependencies = {}): Promise<{ ok: true; identity: TakeoverProcessIdentity; startupLine: string } | { ok: false; reason: string }> {
  ensureTakeoverOwnerSchema();
  const probe = await (deps.probeProcess ?? probeTakeoverProcess)(pid);
  if (probe.state !== "alive") return { ok: false, reason: "接管子进程尚未取得可核对的 PID+创建时间，禁止打开浏览器" };
  const changed = run(`UPDATE jimeng_takeover_attempts SET status='running',child_pid=?,child_birth=?,updated_at=?
    WHERE id=? AND owner_token=? AND status='reserved' AND child_pid IS NULL`, probe.identity.pid, probe.identity.birth, nowFor(deps),
    reservation.attemptId, reservation.ownerToken);
  return Number(changed.changes)
    ? { ok: true, identity: probe.identity, startupLine: `STARFORGE_JIMENG_READY:${reservation.attemptId}\n` }
    : { ok: false, reason: "接管启动所有权已变化，旧 wrapper 不得继续" };
}

/** Read-only diagnostics; never expose owner tokens. */
export function listJimengTakeoverOwners() {
  ensureTakeoverOwnerSchema();
  return all<AttemptRow>(`SELECT * FROM jimeng_takeover_attempts WHERE status IN ${ACTIVE} ORDER BY created_at`)
    .map((row) => ({ attemptId: row.id, taskId: row.task_id, worker: fromJson(row.worker_json, {} as TakeoverWorker),
      action: row.action, status: row.status, attempt: row.attempt,
      parent: { pid: row.parent_pid, birth: row.parent_birth }, child: row.child_pid ? { pid: row.child_pid, birth: row.child_birth } : null,
      createdAt: row.created_at, updatedAt: row.updated_at }));
}

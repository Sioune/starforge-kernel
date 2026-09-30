import { createHash, randomUUID } from "node:crypto";
import { all, get, run, toJson } from "../db.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition } from "../engine/job-business-owner.ts";
import { birthMatches, readProcessBirth } from "../engine/process-identity.ts";
import { mediaExecutionContext } from "./media-context.ts";
import { beginMediaProcessTiming, interruptMediaProcessTimings } from "./media-process-metrics.ts";

export type MediaWorkStatus = {
  id: string; kind: string; targetId: string; inputVersion: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  phase: string; progress: number; startedAt: string; heartbeatAt: string; finishedAt?: string; error?: string;
};
type Row = { id: string; work_key: string; kind: string; target_id: string; input_version: string;
  status: MediaWorkStatus["status"]; phase: string; progress: number; owner_token: string; owner_pid: number;
  owner_birth: string | null; child_processes_json: string; created_at: string; heartbeat_at: string; finished_at: string | null; error: string | null };
const ownerToken = randomUUID();
let birth: ReturnType<typeof readProcessBirth> | undefined;
const active = new Map<string, Promise<unknown>>();
const error = (code: string, message: string) => Object.assign(new Error(message), { code, retryable: code === "MEDIA_WORK_BUSY" });
export function listMediaWork(): MediaWorkStatus[] {
  // Reads never recover, dispatch or update a lease.
  return all<Row>(`SELECT * FROM media_work_runs WHERE status='running'
    OR id IN (SELECT id FROM media_work_runs WHERE status<>'running' ORDER BY created_at DESC LIMIT 30)
    ORDER BY created_at,id`).map(row => ({ id: row.id, kind: row.kind, targetId: row.target_id,
    inputVersion: row.input_version, status: row.status, phase: row.phase, progress: row.progress,
    startedAt: row.created_at, heartbeatAt: row.heartbeat_at,
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}), ...(row.error ? { error: row.error } : {}) }));
}
async function ownerAlive(row: Row): Promise<boolean> {
  if (!Number.isSafeInteger(row.owner_pid) || row.owner_pid <= 0) return true;
  try { process.kill(row.owner_pid, 0); }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
  if (row.owner_pid === process.pid && row.owner_token === ownerToken) return true;
  const observed = await readProcessBirth(row.owner_pid);
  // A stale heartbeat or inaccessible PID is not proof of death.
  return !observed || !row.owner_birth || observed.birth === row.owner_birth;
}
async function interruptIfDead(row: Row): Promise<boolean> {
  if (await ownerAlive(row)) return false;
  // A crashed Node owner may leave ffmpeg running. Do not race its output file.
  let children: Array<{ pid: number; registeredAt: number }>;
  try {
    const parsed: unknown = JSON.parse(row.child_processes_json);
    if (!Array.isArray(parsed)) return false;
    children = parsed;
  } catch { return false; } // Corrupt receipt is not evidence that no child remains.
  for (const child of children) {
    if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0 || !Number.isFinite(child.registeredAt)) return false;
    try { process.kill(child.pid, 0); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") continue; return false; }
    if (birthMatches(null, child.registeredAt, await readProcessBirth(child.pid)) !== false) return false;
  }
  const changed = Number(run(`UPDATE media_work_runs SET status='interrupted',finished_at=?,error=?
    WHERE id=? AND owner_token=? AND status='running' AND heartbeat_at=?`, new Date().toISOString(),
    "本地执行进程已结束；保留记录，由原业务检查点重接，不自动提交外部生成", row.id, row.owner_token, row.heartbeat_at).changes) > 0;
  if (changed) interruptMediaProcessTimings(row.id, row.heartbeat_at);
  return changed;
}
export async function recoverInterruptedMediaWork(): Promise<number> {
  let count = 0;
  for (const row of all<Row>("SELECT * FROM media_work_runs WHERE status='running'"))
    if (await interruptIfDead(row)) count++;
  return count;
}
/** Fence a business/file commit after its last awaited I/O. */
export function assertMediaWorkCurrent(): void { mediaExecutionContext.getStore()?.assertCurrent(); }

export function withMediaWork<T>(kind: string, targetId: string, inputVersion: string,
  work: (progress: (phase: string, progress?: number) => void) => Promise<T>, guard?: () => void): Promise<T> {
  inputVersion = createHash("sha256").update(inputVersion).digest("hex");
  const key = createHash("sha256").update(JSON.stringify([kind, targetId, inputVersion])).digest("hex");
  const existing = active.get(key); if (existing) return existing as Promise<T>;
  const businessOwner = currentJobBusinessOwner(), parent = mediaExecutionContext.getStore();
  const promise = (async () => {
    const selfBirth = await (birth ??= readProcessBirth(process.pid));
    const old = get<Row>("SELECT * FROM media_work_runs WHERE kind=? AND target_id=? AND status='running'", kind, targetId);
    if (old && !await interruptIfDead(old)) throw error("MEDIA_WORK_BUSY", "同一目标的媒体任务仍由其他执行器或其子进程持有；请等待原任务，不重复执行");
    const id = randomUUID(), stamp = new Date().toISOString();
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent.signal, controller.signal]) : controller.signal;
    const assertOwner = () => {
      parent?.assertCurrent();
      guard?.();
      const disposition = jobBusinessOwnerDisposition(businessOwner);
      if (disposition !== "runnable") throw error(disposition === "waiting" ? "MEDIA_WORK_PAUSED" : "MEDIA_WORK_CANCELLED",
        "媒体任务所属流水线已暂停、取消或切换代次；保留原检查点");
    };
    assertOwner();
    try {
      run(`INSERT INTO media_work_runs(id,work_key,kind,target_id,input_version,status,phase,owner_token,owner_pid,owner_birth,business_owner_json,created_at,heartbeat_at)
        VALUES(?,?,?,?,?,'running','starting',?,?,?,?,?,?)`, id, key, kind, targetId, inputVersion, ownerToken,
        process.pid, selfBirth?.birth ?? null, businessOwner ? toJson(businessOwner) : null, stamp, stamp);
    } catch (e) {
      if (get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=? AND status='running'", kind, targetId))
        throw error("MEDIA_WORK_BUSY", "相同媒体任务刚被另一执行器接管；未重复执行");
      throw e;
    }
    const assertCurrent = () => {
      assertOwner();
      if (signal.aborted) throw error("MEDIA_WORK_CANCELLED", "本地媒体执行已中止");
      if (!get("SELECT id FROM media_work_runs WHERE id=? AND owner_token=? AND status='running'", id, ownerToken))
        throw error("MEDIA_WORK_SUPERSEDED", "本地媒体执行回执已失效，禁止旧结果回写");
    };
    const progress = (phase: string, fraction?: number) => {
      assertCurrent();
      run(`UPDATE media_work_runs SET phase=?,progress=COALESCE(?,progress),heartbeat_at=?
        WHERE id=? AND owner_token=? AND status='running'`, phase,
        fraction === undefined ? null : Math.max(0, Math.min(1, fraction)), new Date().toISOString(), id, ownerToken);
    };
    const children = new Map<number, { pid: number; registeredAt: number }>();
    const saveChildren = () => run("UPDATE media_work_runs SET child_processes_json=? WHERE id=? AND owner_token=? AND status='running'",
      toJson([...children.values()]), id, ownerToken);
    const childStarted = (pid: number) => {
      assertCurrent();
      const releaseParent = parent?.childStarted(pid);
      children.set(pid, { pid, registeredAt: Date.now() });
      try { saveChildren(); }
      catch (e) { children.delete(pid); releaseParent?.(); throw e; }
      return () => {
        children.delete(pid);
        try { saveChildren(); } catch (e) { controller.abort(e); }
        releaseParent?.();
      };
    };
    let heartbeatAt = Date.now();
    const heartbeat = setInterval(() => {
      try {
        assertCurrent();
        if (Date.now() - heartbeatAt >= 5000) {
          run("UPDATE media_work_runs SET heartbeat_at=? WHERE id=? AND owner_token=? AND status='running'", new Date().toISOString(), id, ownerToken);
          heartbeatAt = Date.now();
        }
      } catch (e) { controller.abort(e); }
    }, 500);
    heartbeat.unref();
    try {
      const result = await mediaExecutionContext.run({ signal, assertCurrent, phase: phase => progress(phase), childStarted,
        beginProcess: (executable, units) => beginMediaProcessTiming(id, ownerToken, executable, units) }, () => work(progress));
      assertCurrent();
      run("UPDATE media_work_runs SET status='succeeded',progress=1,finished_at=?,heartbeat_at=? WHERE id=? AND owner_token=? AND status='running'",
        new Date().toISOString(), new Date().toISOString(), id, ownerToken);
      return result;
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      const status = signal.aborted || /CANCELLED|PAUSED|SUPERSEDED/.test(code) ? "cancelled" : "failed";
      run("UPDATE media_work_runs SET status=?,error=?,finished_at=?,heartbeat_at=? WHERE id=? AND owner_token=? AND status='running'",
        status, e instanceof Error ? e.message : String(e), new Date().toISOString(), new Date().toISOString(), id, ownerToken);
      throw e;
    } finally {
      clearInterval(heartbeat);
      const receipt = get<{ heartbeat_at: string }>("SELECT heartbeat_at FROM media_work_runs WHERE id=? AND owner_token=?", id, ownerToken);
      if (receipt) interruptMediaProcessTimings(id, receipt.heartbeat_at);
    }
  })().finally(() => { active.delete(key); });
  active.set(key, promise); return promise;
}

import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { ASSET_DIR, all, db, get, run, toJson } from "../db.ts";
import { getAdapter } from "../providers/adapters/index.ts";
import { getProfile, resolveSecretValue } from "../providers/registry.ts";
import { automationModeForDramaId, profileAllowedForMode } from "../workflow/automation-mode.ts";
import type { AdapterResult, ProviderProfile, SyncOutput, WorkerRequest } from "../providers/types.ts";
import { currentProviderLease, ensureProviderAccountLeaseSchema, isProviderOwnerAlive, providerAccountKey,
  recoverDeadProviderLeases, releaseProviderLease, renewProviderLease, tryAcquireProviderLease,
  withProviderLeaseContext, providerProcessToken, cancelProviderLeaseRequest } from "./provider-account-lease.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition } from "./job-business-owner.ts";
import { installRecoveryRevision } from "../performance/recovery-recheck.ts";

export type DurableInvokeScope = { dramaId?: string; targetType?: string; targetId?: string; taskRole?: string; idempotencyKey?: string };
export type DurableInvokeResult =
  | { ok: true; text: string; profileLabel: string; callId?: string }
  | { ok: false; error: { code: string; message: string; retryable?: boolean; rateLimit?: { nextCheckAt: string } }; callId?: string };
type Status = "queued" | "running" | "interrupted" | "succeeded" | "failed" | "cancelled";
type CallRow = {
  id: string; request_key: string; account_key: string; idempotency_key: string | null; scope_json: string;
  profile_json: string; request_json: string; status: Status; attempt: number;
  owner_id: string | null; process_id: number | null; process_token: string | null; lease_id: string | null;
  created_at: number; started_at: number | null; heartbeat_at: number | null; finished_at: number | null;
  queue_deadline_at: number; execution_deadline_at: number | null; deadline_at: number;
  timeout_ms: number; max_attempts: number; result_json: string | null; adapter_settled_at: number | null;
  retry_authorized_at: number | null; superseded_by: string | null;
  recovery_next_at: number | null;
};
const OWNER = randomUUID();
const activeControllers = new Map<string, AbortController>();
const activeExecutions = new Map<string, Promise<void>>();
let initialized = false;
const POLL_MS = 100;
const HEARTBEAT_MS = 5_000;
const MAX_ATTEMPTS = 2;

export function ensureDurableInvokeSchema(): void {
  if (initialized) return;
  ensureProviderAccountLeaseSchema();
  db.exec(`CREATE TABLE IF NOT EXISTS durable_text_invocations (
    id TEXT PRIMARY KEY, request_key TEXT NOT NULL, account_key TEXT, idempotency_key TEXT, scope_json TEXT NOT NULL,
    profile_json TEXT NOT NULL, request_json TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
    owner_id TEXT, process_id INTEGER, process_token TEXT, lease_id TEXT, created_at INTEGER NOT NULL, started_at INTEGER,
    heartbeat_at INTEGER, finished_at INTEGER, queue_deadline_at INTEGER NOT NULL, execution_deadline_at INTEGER,
    deadline_at INTEGER NOT NULL, timeout_ms INTEGER NOT NULL, max_attempts INTEGER NOT NULL,
    result_json TEXT, adapter_settled_at INTEGER, retry_authorized_at INTEGER, superseded_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_durable_text_request ON durable_text_invocations(request_key,status,created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_text_active_request ON durable_text_invocations(request_key)
    WHERE status IN ('queued','running','interrupted');
  CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_text_idempotency ON durable_text_invocations(idempotency_key) WHERE idempotency_key IS NOT NULL;`);
  const columns = all<{ name: string }>("PRAGMA table_info(durable_text_invocations)");
  for (const name of ["account_key", "process_token"]) {
    if (!columns.some((column) => column.name === name)) db.exec(`ALTER TABLE durable_text_invocations ADD COLUMN ${name} TEXT`);
  }
  if (!columns.some((column) => column.name === "retry_authorized_at")) db.exec("ALTER TABLE durable_text_invocations ADD COLUMN retry_authorized_at INTEGER");
  if (!columns.some((column) => column.name === "superseded_by")) db.exec("ALTER TABLE durable_text_invocations ADD COLUMN superseded_by TEXT");
  if (!columns.some((column) => column.name === "recovery_next_at")) db.exec("ALTER TABLE durable_text_invocations ADD COLUMN recovery_next_at INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS idx_durable_text_activity ON durable_text_invocations(status,process_id,adapter_settled_at)");
  installRecoveryRevision(db);
  initialized = true;
}

const failure = (code: string, message: string, retryable = true): DurableInvokeResult => ({ ok: false, error: { code, message, retryable } });
/** Preserve the public adapter error taxonomy used by existing retry/review callers. */
function executionTimeout(profile: ProviderProfile): DurableInvokeResult {
  const code = profile.adapter === "codex-agent" ? "CODEX_TIMEOUT"
    : profile.adapter === "deepseek-chat" ? "REQUEST_TIMEOUT" : "TEXT_INVOKE_TIMEOUT";
  return failure(code, "文本调用超过实际执行时限，已请求停止；排队时间未计入模型等待时限，原执行停止后才释放账号名额。");
}
const json = <T>(text: string): T => JSON.parse(text) as T;
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const digest = (value: unknown) => createHash("sha256").update(stable(value)).digest("hex");
function rowFor(id: string): CallRow | undefined { return get<CallRow>("SELECT * FROM durable_text_invocations WHERE id=?", id); }

/** Profiles use the existing secret vault. Reject accidental inline credentials instead of persisting them. */
function hasInlineCredential(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, entry]) => {
    if (/^(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|authorization|password|client[-_]?secret|secret[-_]?key|secret|token)$/iu.test(key)
      && entry !== undefined && entry !== null && entry !== "") return true;
    if (/(?:url|endpoint)$/iu.test(key) && typeof entry === "string") {
      try {
        const url = new URL(entry);
        if (url.username || url.password || [...url.searchParams.keys()].some((part) => /^(?:api_?key|key|token|password|secret)$/iu.test(part))) return true;
      } catch { /* Not a URL; regular configuration value. */ }
    }
    return hasInlineCredential(entry);
  });
}

function finish(id: string, result: DurableInvokeResult, owner?: string, status: Status = result.ok ? "succeeded" : "failed"): void {
  run(`UPDATE durable_text_invocations SET status=?,result_json=?,finished_at=? WHERE id=?
    AND status IN ('queued','running','interrupted')${owner ? " AND owner_id=?" : ""}`,
    status, toJson(result), Date.now(), id, ...(owner ? [owner] : []));
  cancelProviderLeaseRequest(id);
}

/** Record interruption, don't replay orphan model work at server startup. Only matching callers may reattach. */
export function recoverInterruptedTextInvocations(): number {
  ensureDurableInvokeSchema();
  recoverDeadProviderLeases();
  let recovered = 0;
  for (const row of all<CallRow>("SELECT * FROM durable_text_invocations WHERE status='running'")) {
    if (row.process_id && isProviderOwnerAlive(row.process_id, row.process_token)) continue;
    const result = failure("TEXT_INVOKE_INTERRUPTED", "文本调用执行进程已退出；输入保留，等待原业务以同一输入重接。");
    recovered += Number(run(`UPDATE durable_text_invocations SET status='interrupted',result_json=?,owner_id=NULL,
      process_id=NULL,process_token=NULL,lease_id=NULL,adapter_settled_at=? WHERE id=? AND status='running' AND owner_id IS ?`,
    toJson(result), Date.now(), row.id, row.owner_id).changes);
  }
  return recovered;
}

export function listDurableTextInvocations(options: { limit?: number; activeOnly?: boolean; dramaId?: string } = {}) {
  // Initialization/recovery belongs to server startup or an explicit invocation,
  // not the status page (which would otherwise register a provider lease owner).
  if (!get("SELECT name FROM sqlite_master WHERE type='table' AND name='durable_text_invocations'")) return [];
  const clauses = [options.activeOnly ? "status IN ('queued','running','interrupted')" : "",
    options.dramaId ? "json_extract(scope_json,'$.dramaId')=?" : ""].filter(Boolean);
  const rows = all<CallRow>(`SELECT id,status,attempt,scope_json,created_at,started_at,heartbeat_at,finished_at,
      queue_deadline_at,execution_deadline_at,deadline_at,adapter_settled_at,process_id,retry_authorized_at,superseded_by,recovery_next_at,
      json_object('id',json_extract(profile_json,'$.id'),'label',json_extract(profile_json,'$.label'),
        'adapter',json_extract(profile_json,'$.adapter')) AS profile_json,
      CASE WHEN json_extract(result_json,'$.ok')=0 THEN result_json ELSE NULL END AS result_json
    FROM durable_text_invocations ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
    ORDER BY created_at DESC LIMIT ?`, ...(options.dramaId ? [options.dramaId] : []), Math.max(1, Math.min(500, options.limit ?? 50)));
  return rows.map((row) => ({ id: row.id, status: row.status, attempt: row.attempt, scope: json<DurableInvokeScope>(row.scope_json),
    profile: json<Pick<ProviderProfile, "id" | "label" | "adapter">>(row.profile_json), createdAt: row.created_at,
    startedAt: row.started_at, heartbeatAt: row.heartbeat_at, finishedAt: row.finished_at,
    queueDeadlineAt: row.queue_deadline_at, executionDeadlineAt: row.execution_deadline_at, deadlineAt: row.deadline_at,
    adapterSettledAt: row.adapter_settled_at, processId: row.process_id,
    retryAuthorizedAt: row.retry_authorized_at, supersededBy: row.superseded_by, recoveryNextAt: row.recovery_next_at,
    error: row.result_json ? (json<Exclude<DurableInvokeResult, { ok: true }>>(row.result_json)).error : undefined }));
}

export function getDurableTextInvocationResult(id: string): DurableInvokeResult | null {
  ensureDurableInvokeSchema();
  const row = rowFor(id);
  return row?.result_json && (row.status === "succeeded" || row.status === "failed" || row.status === "cancelled")
    ? { ...json<DurableInvokeResult>(row.result_json), callId: row.id } : null;
}

export function cancelDurableTextInvocation(id: string): boolean {
  ensureDurableInvokeSchema();
  const result = failure("TEXT_INVOKE_CANCELLED", "文本调用已取消，保留已有业务产物。", false);
  const changed = run(`UPDATE durable_text_invocations SET status='cancelled',result_json=?,finished_at=?
    WHERE id=? AND status IN ('queued','running','interrupted')`, toJson(result), Date.now(), id);
  if (Number(changed.changes)) activeControllers.get(id)?.abort();
  if (Number(changed.changes)) cancelProviderLeaseRequest(id);
  return Number(changed.changes) === 1;
}

/** Explicit user action only: permit one new business invocation, without executing or reviving the cancelled call. */
export function authorizeDurableTextRetry(id: string): boolean {
  ensureDurableInvokeSchema();
  return Number(run(`UPDATE durable_text_invocations SET retry_authorized_at=COALESCE(retry_authorized_at,?)
    WHERE id=? AND status='cancelled' AND superseded_by IS NULL`, Date.now(), id).changes) === 1;
}

function execute(row: CallRow, profile: ProviderProfile): boolean {
  if (activeExecutions.has(row.id)) return true;
  if (row.status !== "queued") return false;
  if (Date.now() >= row.queue_deadline_at || Date.now() >= row.deadline_at) {
    finish(row.id, failure("TEXT_INVOKE_QUEUE_TIMEOUT", "文本调用等待账号名额超过排队时限；未调用模型，可从原业务重试。"));
    return false;
  }
  const current = getProfile(profile.id);
  if (!current?.enabled || current.adapter !== profile.adapter || current.capability !== "text") {
    finish(row.id, failure("TEXT_INVOKE_PROFILE_CHANGED", "原文本组合已禁用、删除或改变适配器；不会切换其他供应商执行。", false));
    return false;
  }
  if (row.account_key && providerAccountKey(profile) !== row.account_key) {
    finish(row.id, failure("TEXT_INVOKE_ACCOUNT_CHANGED", "排队期间账号凭据或账号归组改变；保留原记录，不改用新账号执行。", false));
    return false;
  }
  const scope = json<DurableInvokeScope>(row.scope_json);
  const ownedRequest = json<WorkerRequest>(row.request_json);
  const ownerState = () => jobBusinessOwnerDisposition(ownedRequest.options?.pipelineOwner,
    scope.targetType && scope.targetId ? { type: scope.targetType, id: scope.targetId } : undefined);
  if (ownerState() === "cancelled") {
    finish(row.id, failure("PIPELINE_JOB_CANCELLED", "文本调用所属流水线已取消或换代，未开始或继续模型执行。", false), undefined, "cancelled");
    return false;
  }
  if (ownerState() === "waiting") { cancelProviderLeaseRequest(row.id); return false; }
  if (scope.dramaId && !profileAllowedForMode(automationModeForDramaId(scope.dramaId), "text", profile)) {
    finish(row.id, failure("AUTOMATION_MODE_CHANGED", "项目运行模式已改变；原文本组合不属于当前模式，不执行也不跨模式回退。", false));
    return false;
  }
  const lease = tryAcquireProviderLease(profile, { ownerId: OWNER, taskId: row.id, taskKind: "text-invocation" });
  if (!lease) return false;
  const now = Date.now(), executionDeadline = Math.min(row.deadline_at, now + row.timeout_ms);
  const claimed = run(`UPDATE durable_text_invocations SET status='running',attempt=attempt+1,owner_id=?,process_id=?,process_token=?,lease_id=?,
      started_at=?,heartbeat_at=?,execution_deadline_at=?,result_json=NULL,adapter_settled_at=NULL WHERE id=? AND status='queued'`,
    OWNER, process.pid, providerProcessToken(), lease.id, now, now, executionDeadline, row.id);
  if (Number(claimed.changes) !== 1) { releaseProviderLease(lease); return false; }
  const controller = new AbortController();
  activeControllers.set(row.id, controller);
  const deadline = setTimeout(() => {
    finish(row.id, executionTimeout(profile), OWNER);
    controller.abort();
  }, Math.max(1, executionDeadline - Date.now()));
  deadline.unref?.();
  const heartbeat = setInterval(() => {
    if (ownerState() === "cancelled") {
      finish(row.id, failure("PIPELINE_JOB_CANCELLED", "文本调用所属流水线已取消或換代，已请求停止原调用。", false), OWNER, "cancelled");
    }
    const latest = rowFor(row.id);
    if (!latest || latest.status !== "running" || latest.owner_id !== OWNER) controller.abort();
    renewProviderLease(lease);
    run("UPDATE durable_text_invocations SET heartbeat_at=? WHERE id=? AND owner_id=?", Date.now(), row.id, OWNER);
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  // Keep the account lease until the adapter actually settles, even if the caller has timed out.
  const task = Promise.resolve().then(async () => {
    try {
      const adapter = getAdapter(profile.adapter);
      if (!adapter?.run) { finish(row.id, failure("ADAPTER_UNAVAILABLE", "文本适配器不可执行", false), OWNER); return; }
      const result: AdapterResult<SyncOutput> = await withProviderLeaseContext(lease, () => adapter.run!({
        profile, secret: resolveSecretValue(profile), dataDir: ASSET_DIR, fetch, signal: controller.signal,
        log: () => { run("UPDATE durable_text_invocations SET heartbeat_at=? WHERE id=? AND owner_id=?", Date.now(), row.id, OWNER); },
      }, json<WorkerRequest>(row.request_json)));
      const output: DurableInvokeResult = !result.ok ? { ok: false, error: result.error }
        : result.output.kind !== "text" || !result.output.text ? failure("NOT_TEXT", "该组合没有返回文本")
          : { ok: true, text: result.output.text, profileLabel: profile.label };
      finish(row.id, output, OWNER);
    } catch (error) { finish(row.id, failure("INVOKE_FAILED", String(error)), OWNER); }
    finally {
      clearTimeout(deadline); clearInterval(heartbeat);
      run("UPDATE durable_text_invocations SET adapter_settled_at=? WHERE id=? AND owner_id=?", Date.now(), row.id, OWNER);
      releaseProviderLease(lease); activeControllers.delete(row.id); activeExecutions.delete(row.id);
    }
  });
  activeExecutions.set(row.id, task);
  return true;
}

/** Compatible await facade. This is persistent local invocation, NOT a normal jobs worker. */
export async function invokeDurableText(input: { profile: ProviderProfile; request: WorkerRequest; timeoutMs: number;
  queueTimeoutMs?: number; scope?: DurableInvokeScope; signal?: AbortSignal }): Promise<DurableInvokeResult> {
  ensureDurableInvokeSchema();
  const businessOwner = currentJobBusinessOwner();
  if (businessOwner) input = { ...input, request: { ...input.request,
    options: { ...input.request.options, pipelineOwner: businessOwner } } };
  if (hasInlineCredential(input.profile.config) || hasInlineCredential(input.request.options)) {
    return failure("TEXT_INVOKE_INLINE_SECRET", "文本调用配置包含内联凭据，未保存或执行；请使用供应商组合的专用密钥设置。", false);
  }
  const accountKey = providerAccountKey(input.profile);
  if (currentProviderLease()?.accountKey === accountKey) {
    return failure("TEXT_INVOKE_NESTED_ACCOUNT_WAIT", "同一账号执行期间不能嵌套等待另一次文本调用；请由业务任务拆分后续阶段。", false);
  }
  const scope = input.scope ?? {};
  const evidence = (input.request.referenceImages ?? []).map((ref) => {
    if (!ref.path) return null;
    try { const stat = statSync(ref.path); return [ref.path, stat.size, stat.mtimeMs]; }
    catch { return [ref.path, "missing"]; }
  });
  const requestKey = digest({ profile: input.profile, accountKey, request: input.request, evidence, scope });
  const idempotencyKey = scope.idempotencyKey ? digest({ key: scope.idempotencyKey, dramaId: scope.dramaId,
    targetType: scope.targetType, targetId: scope.targetId, taskRole: scope.taskRole }) : null;
  recoverInterruptedTextInvocations();
  let row = idempotencyKey
    ? get<CallRow>("SELECT * FROM durable_text_invocations WHERE idempotency_key=?", idempotencyKey)
    : get<CallRow>("SELECT * FROM durable_text_invocations WHERE request_key=? AND status IN ('queued','running','interrupted','cancelled') AND superseded_by IS NULL ORDER BY created_at DESC LIMIT 1", requestKey);
  if (row && row.request_key !== requestKey) return { ...failure("TEXT_INVOKE_INPUT_CHANGED", "同一幂等键的输入或组合已改变；请为新版本使用新的业务调用键。", false), callId: row.id };
  const queueTimeout = Number.isFinite(input.queueTimeoutMs) && input.queueTimeoutMs! > 0 ? input.queueTimeoutMs! : 60 * 60_000;
  if (row?.status === "cancelled" && row.retry_authorized_at && !row.superseded_by) {
    // Synchronous savepoint + conditional update serialize consumption across server processes.
    // The old adapter may still be exiting; its existing account lease is intentionally kept.
    const previousId = row.id, id = `inv_${randomUUID()}`, now = Date.now();
    db.exec("SAVEPOINT durable_explicit_retry");
    try {
      const claimed = run(`UPDATE durable_text_invocations SET superseded_by=?,idempotency_key=NULL
        WHERE id=? AND status='cancelled' AND retry_authorized_at IS NOT NULL AND superseded_by IS NULL`, id, previousId);
      if (Number(claimed.changes) === 1) {
        run(`INSERT INTO durable_text_invocations (id,request_key,account_key,idempotency_key,scope_json,profile_json,request_json,
          status,attempt,created_at,queue_deadline_at,deadline_at,timeout_ms,max_attempts)
          VALUES (?,?,?,?,?,?,?,'queued',0,?,?,?,?,?)`, id, requestKey, accountKey, idempotencyKey,
          toJson(scope), toJson(input.profile), toJson(input.request), now, now + queueTimeout,
          now + queueTimeout + MAX_ATTEMPTS * input.timeoutMs, input.timeoutMs, MAX_ATTEMPTS);
      }
      const successorId = rowFor(previousId)?.superseded_by;
      row = successorId ? rowFor(successorId) : rowFor(previousId);
      db.exec("RELEASE SAVEPOINT durable_explicit_retry");
    } catch (error) {
      db.exec("ROLLBACK TO SAVEPOINT durable_explicit_retry");
      db.exec("RELEASE SAVEPOINT durable_explicit_retry");
      throw error;
    }
  }
  if (!row) {
    const id = `inv_${randomUUID()}`, now = Date.now();
    run(`INSERT OR IGNORE INTO durable_text_invocations (id,request_key,account_key,idempotency_key,scope_json,profile_json,request_json,
      status,attempt,created_at,queue_deadline_at,deadline_at,timeout_ms,max_attempts)
      VALUES (?,?,?,?,?,?,?,'queued',0,?,?,?,?,?)`, id, requestKey, accountKey, idempotencyKey, toJson(scope), toJson(input.profile), toJson(input.request),
      now, now + queueTimeout, now + queueTimeout + MAX_ATTEMPTS * input.timeoutMs, input.timeoutMs, MAX_ATTEMPTS);
    row = rowFor(id) ?? (idempotencyKey
      ? get<CallRow>("SELECT * FROM durable_text_invocations WHERE idempotency_key=?", idempotencyKey)
      : get<CallRow>("SELECT * FROM durable_text_invocations WHERE request_key=? AND status IN ('queued','running','interrupted')", requestKey))!;
    if (!row) return failure("TEXT_INVOKE_RESERVATION_FAILED", "无法建立持久文本调用记录，请稍后重试。");
    if (row.request_key !== requestKey) return { ...failure("TEXT_INVOKE_INPUT_CHANGED", "同一业务调用键已经关联其他输入版本。", false), callId: row.id };
  }
  if (row.status === "interrupted") {
    if (row.attempt >= row.max_attempts || Date.now() >= row.deadline_at) {
      const request = json<WorkerRequest>(row.request_json);
      const owner = request.options?.pipelineOwner;
      const disposition = jobBusinessOwnerDisposition(owner,
        scope.targetType && scope.targetId ? { type: scope.targetType, id: scope.targetId } : undefined);
      if (owner && disposition === "cancelled") {
        finish(row.id, failure("PIPELINE_JOB_CANCELLED", "原文本调用所属流水线已取消或换代，不恢复执行。", false), undefined, "cancelled");
      } else if (owner) {
        // Exhausting the fast restart window is a technical wait, not a creative
        // decision. Only the matching business caller can resume this same row;
        // startup never dispatches it, and each further crash gets a longer delay.
        const now = Date.now();
        const next = row.recovery_next_at ?? now + Math.min(30 * 60_000, 5 * 60_000 * Math.max(1, row.attempt - row.max_attempts + 1));
        run("UPDATE durable_text_invocations SET recovery_next_at=COALESCE(recovery_next_at,?) WHERE id=? AND status='interrupted'", next, row.id);
        if (disposition !== "runnable" || now < next) {
          const result = failure("TEXT_INVOKE_RECOVERY_BACKOFF", disposition === "waiting"
            ? "原流水线已暂停或等待确认；文本调用保留，未继续模型执行。"
            : `文本调用多次被进程中断，已转为低频恢复；下次可检查时间 ${new Date(next).toISOString()}，原输入和尝试次数保留。`);
          run("UPDATE durable_text_invocations SET result_json=? WHERE id=? AND status='interrupted'", toJson(result), row.id);
          cancelProviderLeaseRequest(row.id);
          return { ...result, callId: row.id };
        }
        run(`UPDATE durable_text_invocations SET status='queued',queue_deadline_at=?,deadline_at=?,
          recovery_next_at=NULL,result_json=NULL WHERE id=? AND status='interrupted' AND recovery_next_at<=?`,
          now + queueTimeout, now + queueTimeout + input.timeoutMs, row.id, now);
      } else {
        finish(row.id, failure("TEXT_INVOKE_RECOVERY_EXHAUSTED", "文本调用中断恢复达到上限；原输入与诊断已保留，未再次调用模型。", false));
      }
    } else {
      run("UPDATE durable_text_invocations SET status='queued',queue_deadline_at=?,result_json=NULL WHERE id=? AND status='interrupted'",
        Math.min(row.deadline_at, Date.now() + queueTimeout), row.id);
    }
  }
  for (;;) {
    if (input.signal?.aborted) return { ...failure("TEXT_INVOKE_WAITER_ABORTED", "本次等待已中断；持久调用仍可由原业务重接，未自动取消共享执行。", false), callId: row.id };
    const result = getDurableTextInvocationResult(row.id);
    if (result) return result;
    const latest = rowFor(row.id);
    if (!latest) return failure("TEXT_INVOKE_REMOVED", "持久文本调用记录已移除", false);
    if (latest.status === "interrupted") return { ...failure("TEXT_INVOKE_INTERRUPTED", "文本调用已中断；请由原业务重新附接。"), callId: row.id };
    if (latest.status === "running" && Date.now() >= (latest.execution_deadline_at ?? latest.deadline_at)) {
      finish(latest.id, executionTimeout(json<ProviderProfile>(latest.profile_json)), latest.owner_id ?? undefined);
      activeControllers.get(latest.id)?.abort();
      continue;
    }
    execute(latest, json<ProviderProfile>(latest.profile_json));
    // A live call cannot be reclaimed solely because it stopped heartbeating.
    if (latest.status === "running" && latest.process_id && !isProviderOwnerAlive(latest.process_id, latest.process_token)) {
      recoverInterruptedTextInvocations();
      return { ...failure("TEXT_INVOKE_INTERRUPTED", "文本执行进程已退出，请以原业务检查点重接。"), callId: row.id };
    }
    const execution = activeExecutions.get(latest.id);
    await Promise.race([new Promise((resolve) => setTimeout(resolve, POLL_MS)), ...(execution ? [execution] : [])]);
  }
}

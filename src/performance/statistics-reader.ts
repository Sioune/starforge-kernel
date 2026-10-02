import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { DATA_DIR } from "../db.ts";
import type { queryExecutionMetrics } from "./automation-metrics-query.ts";
import { costSummaryRevision, type CostSummary } from "../costs.ts";

type Snapshot = ReturnType<typeof queryExecutionMetrics>;
type CostResult = { revision: number; summary: CostSummary };
type Result = Snapshot | CostResult;
type Pending = { resolve(value: Result): void; reject(error: Error): void };
let worker: Worker | undefined, sequence = 0;
const pending = new Map<number, Pending>();
const inFlight = new Map<string, Promise<Result>>();
let cachedCosts: CostResult | undefined;

function getWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL("./statistics-worker.ts", import.meta.url), { workerData: { path: join(DATA_DIR, "kernel.sqlite") },
    // Test preloaders create their own writable fixtures. The worker must never
    // run them or inherit a shell/provider runtime initializer.
    execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 } });
  worker = created;
  created.on("message", ({ id, value, error }) => {
    const request = pending.get(id); if (!request) return;
    pending.delete(id); if (error) request.reject(new Error(error)); else request.resolve(value);
  });
  const fail = (error: Error) => {
    if (worker !== created) return;
    worker = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear(); inFlight.clear();
  };
  created.on("error", fail);
  created.on("exit", code => fail(new Error(`只读统计进程已结束 (${code})，可刷新重试`)));
  created.unref();
  return created;
}

/** Display-only, no cache across completed requests, no main-thread fallback on
 * failure. Concurrent identical requests coalesce; other scopes remain separate.
 * A bounded queue prevents long history reads from exhausting memory. */
function readStatistics(kind: "metrics" | "costs", dramaId?: string, now = Date.now()): Promise<Result> {
  const key = JSON.stringify([kind, dramaId ?? null]);
  const active = inFlight.get(key); if (active) return active.then(value => structuredClone(value));
  if (pending.size >= 32) return Promise.reject(new Error("统计读取队列繁忙，请稍后刷新"));
  const id = ++sequence;
  const promise = new Promise<Result>((resolve, reject) => {
    try { const instance = getWorker(); pending.set(id, { resolve, reject }); instance.postMessage({ id, kind, dramaId, now }); }
    catch (error) { pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
  });
  inFlight.set(key, promise);
  promise.finally(() => { if (inFlight.get(key) === promise) inFlight.delete(key); }).catch(() => {});
  return promise.then(value => structuredClone(value));
}

export async function readExecutionMetrics(dramaId?: string, now = Date.now()): Promise<Snapshot> {
  return await readStatistics("metrics", dramaId, now) as Snapshot;
}

/** Cache only a committed worker snapshot paired with its own revision. A write
 * during calculation invalidates reuse, rather than tagging old totals as new. */
export async function readCostSummary(): Promise<CostSummary> {
  const version = costSummaryRevision();
  if (cachedCosts?.revision === version) return structuredClone({ ...cachedCosts.summary, generatedAt: new Date().toISOString() });
  const result = await readStatistics("costs") as CostResult;
  if (costSummaryRevision() === result.revision) cachedCosts = result;
  return structuredClone(result.summary);
}

export async function closeStatisticsReader(): Promise<void> {
  const current = worker; if (current) await current.terminate();
}

import { AsyncLocalStorage } from "node:async_hooks";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { createHash } from "node:crypto";

type Sample = { ms: number; sqlMs: number; sql: number; memoHits: number; yieldWaitMs?: number; yields?: number;
  requestAgeMs?: number; parent?: Sample; finished?: boolean };
const scope = new AsyncLocalStorage<Sample>();
const routes = new Map<string, Sample[]>();
const workers = new Map<string, number[]>();
const background = new Map<string, Sample[]>();
const synchronousWork = new Map<string, number[]>();
const sqlQueries = new Map<string, { template: string; samples: number[] }>();
const sqlLabels = new Map<string, { key: string; template: string }>();
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();
const startedAt = Date.now();
let mediaBytes = 0;
export function measuredSql<T>(work: () => T, sql?: string): T {
  const sample = scope.getStore();
  if ((!sample || sample.finished) && !sql) return work();
  const start=performance.now();
  try { return work(); } finally {
    const ms = performance.now()-start;
    if (sample && !sample.finished) for (let current: Sample | undefined = sample; current; current = current.parent) {
      if (!current.finished) { current.sql++; current.sqlMs+=ms; }
    }
    if (sql) {
      let label = sqlLabels.get(sql);
      if (!label) {
        // Never include parameters or SQL string literals in diagnostic output.
        const template = sql.replace(/'(?:''|[^'])*'/gu, "?").replace(/\s+/gu, " ").trim().slice(0, 1600);
        label = { key: createHash("sha256").update(sql).digest("hex").slice(0, 16), template };
        if (sqlLabels.size >= 512) sqlLabels.delete(sqlLabels.keys().next().value!);
        sqlLabels.set(sql, label);
      }
      const entry = sqlQueries.get(label.key) ?? { template: label.template, samples: [] };
      entry.samples.push(ms); if (entry.samples.length > 200) entry.samples.shift();
      if (!sqlQueries.has(label.key) && sqlQueries.size >= 200) sqlQueries.delete(sqlQueries.keys().next().value!);
      sqlQueries.set(label.key, entry);
    }
  }
}
export function memoHit() { const sample=scope.getStore(); if (sample && !sample.finished)
  for (let current: Sample | undefined = sample; current; current = current.parent) if (!current.finished) current.memoHits++; }
export function countMediaBytes(bytes: number) { mediaBytes += bytes; }
export function recordWorker(kind: string, ms: number) {
  const list=workers.get(kind) ?? []; list.push(ms); if (list.length>200) list.shift(); workers.set(kind,list);
}
/** Only the synchronous call itself is timed. An async worker's lifetime or a
 * yielded scheduler's wall clock must never be reported as thread monopolization. */
export function measureSyncWork<T>(kind: string, work: () => T): T {
  const start = performance.now();
  try { return work(); } finally {
    const samples = synchronousWork.get(kind) ?? []; samples.push(performance.now() - start);
    if (samples.length > 200) samples.shift(); synchronousWork.set(kind, samples);
  }
}
/** Mark only an explicit scheduling yield. Other async/model waits stay in wall
 * time; subtracting this value is not a CPU-time estimate. */
export function beginBackgroundYield(): () => void {
  const sample = scope.getStore(), start = performance.now();
  if (!sample || sample.finished) return () => {};
  const samples: Sample[] = [];
  for (let current: Sample | undefined = sample; current; current = current.parent) {
    if (!current.finished) { current.yields = (current.yields ?? 0) + 1; samples.push(current); }
  }
  let ended = false;
  return () => { if (!ended) for (const current of samples) if (!current.finished)
    current.yieldWaitMs = (current.yieldWaitMs ?? 0) + performance.now() - start; ended = true; };
}
export async function measureApi<T>(route: string, work: () => Promise<T>, requestStartedAt?: string | null): Promise<T> {
  const claimedStart = Number(requestStartedAt), age = Date.now() - claimedStart;
  const sample: Sample={ms:0,sqlMs:0,sql:0,memoHits:0,
    // Optional same-machine browser timestamp is display diagnostics only. It
    // includes transport/queueing and clock skew, never authorization or a timeout.
    ...(requestStartedAt && Number.isFinite(claimedStart) && age >= 0 && age <= 120_000 ? { requestAgeMs: age } : {})};
  const start=performance.now();
  try { return await scope.run(sample,work); }
  finally {
    sample.finished = true;
    sample.ms=performance.now()-start;
    // Route template only. No prompts, credentials, query strings or project data.
    const key=route.replace(/(?:dra|eps|sht|sho|shot|ait|itm|ast|job|asm|rnd|dst|rec|sub)_[A-Za-z0-9_-]+/g,":id");
    if (!routes.has(key) && routes.size>=200) routes.delete(routes.keys().next().value!);
    const samples=routes.get(key) ?? []; samples.push(sample); if(samples.length>200) samples.shift(); routes.set(key,samples);
  }
}
export async function measureBackground<T>(kind: string, work: () => Promise<T> | T): Promise<T> {
  const sample: Sample = { ms: 0, sqlMs: 0, sql: 0, memoHits: 0, parent: scope.getStore() };
  const start = performance.now();
  try { return await scope.run(sample, work); }
  finally {
    sample.finished = true; sample.ms = performance.now() - start;
    const samples = background.get(kind) ?? []; samples.push(sample);
    if (samples.length > 200) samples.shift(); background.set(kind, samples);
  }
}
const p95 = (values: number[]) => { const sorted=values.slice().sort((a,b)=>a-b); return Math.round((sorted[Math.max(0,Math.ceil(sorted.length*.95)-1)] ?? 0)*100)/100; };
export function performanceSnapshot() {
  return { startedAt:new Date(startedAt).toISOString(), uptimeSeconds:Math.round((Date.now()-startedAt)/1000),
    eventLoop:{p95Ms:Number.isFinite(loop.percentile(95)) ? loop.percentile(95)/1e6 : 0, maxMs:loop.max/1e6},
    memory:{rssBytes:process.memoryUsage().rss, heapUsedBytes:process.memoryUsage().heapUsed}, mediaBytes,
    api:[...routes].map(([route,list])=>({route,samples:list.length,p95Ms:p95(list.map(s=>s.ms)),
      requestAgeSamples:list.filter(s=>s.requestAgeMs !== undefined).length,
      requestAgeP95Ms:p95(list.flatMap(s=>s.requestAgeMs === undefined ? [] : [s.requestAgeMs])),
      sqlP95Ms:p95(list.map(s=>s.sqlMs)),sqlP95:p95(list.map(s=>s.sql)),memoHitsP95:p95(list.map(s=>s.memoHits))})),
    localWorkers:[...workers].map(([kind,list])=>({kind,samples:list.length,p95Ms:p95(list)})),
    synchronousWork:[...synchronousWork].map(([kind,list])=>({kind,samples:list.length,p95Ms:p95(list),maxMs:Math.max(...list)})),
    sqlQueries:[...sqlQueries].map(([key,entry])=>({key,template:entry.template,samples:entry.samples.length,
      p95Ms:p95(entry.samples),maxMs:Math.max(...entry.samples)})).sort((a,b)=>b.p95Ms-a.p95Ms).slice(0,20),
    background:[...background].map(([kind,list])=>({kind,samples:list.length,p95Ms:p95(list.map(s=>s.ms)),
      explicitYieldWaitP95Ms:p95(list.map(s=>s.yieldWaitMs ?? 0)),explicitYieldsP95:p95(list.map(s=>s.yields ?? 0)),
      sqlP95Ms:p95(list.map(s=>s.sqlMs)),sqlP95:p95(list.map(s=>s.sql)),memoHitsP95:p95(list.map(s=>s.memoHits))})),
    attribution:"Handler wall time, synchronous work, explicit yield waiting and SQL are separate. Optional request age includes browser-to-handler transport/queueing and clock skew; it is not an exact OS queue timestamp. Model/platform waits are job lifecycle, not synchronous blocking." };
}

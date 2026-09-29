import { AsyncLocalStorage } from "node:async_hooks";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

type Sample = { ms: number; sqlMs: number; sql: number; memoHits: number; finished?: boolean };
const scope = new AsyncLocalStorage<Sample>();
const routes = new Map<string, Sample[]>();
const workers = new Map<string, number[]>();
const background = new Map<string, Sample[]>();
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();
const startedAt = Date.now();
let mediaBytes = 0;
export function measuredSql<T>(work: () => T): T {
  const sample = scope.getStore();
  if (!sample || sample.finished) return work();
  const start=performance.now();
  try { return work(); } finally { sample.sql++; sample.sqlMs+=performance.now()-start; }
}
export function memoHit() { const sample=scope.getStore(); if (sample && !sample.finished) sample.memoHits++; }
export function countMediaBytes(bytes: number) { mediaBytes += bytes; }
export function recordWorker(kind: string, ms: number) {
  const list=workers.get(kind) ?? []; list.push(ms); if (list.length>200) list.shift(); workers.set(kind,list);
}
export async function measureApi<T>(route: string, work: () => Promise<T>): Promise<T> {
  const sample: Sample={ms:0,sqlMs:0,sql:0,memoHits:0};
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
  const sample: Sample = { ms: 0, sqlMs: 0, sql: 0, memoHits: 0 };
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
    api:[...routes].map(([route,list])=>({route,samples:list.length,p95Ms:p95(list.map(s=>s.ms)),sqlP95Ms:p95(list.map(s=>s.sqlMs)),sqlP95:p95(list.map(s=>s.sql)),memoHitsP95:p95(list.map(s=>s.memoHits))})),
    localWorkers:[...workers].map(([kind,list])=>({kind,samples:list.length,p95Ms:p95(list)})),
    background:[...background].map(([kind,list])=>({kind,samples:list.length,p95Ms:p95(list.map(s=>s.ms)),
      sqlP95Ms:p95(list.map(s=>s.sqlMs)),sqlP95:p95(list.map(s=>s.sql)),memoHitsP95:p95(list.map(s=>s.memoHits))})),
    attribution:"API / synchronous SQL / event-loop delay / local media worker are separate; model and platform wait are job lifecycle, not page load time." };
}

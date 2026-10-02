import { queryTargetTimeTotals, type StatisticsReader, type TargetTimeTotal } from "./automation-metrics-query.ts";

/** Worker-only cache, used inside its committed read-only transaction. Values
 * are bound to that snapshot's exact project revision, never a later version. */
export function createClosedWaitCache(read: StatisticsReader) {
  const cache = new Map<string, { version: number; rows: TargetTimeTotal[]; bytes: number }>();
  let bytes = 0;
  return (dramaId?: string): TargetTimeTotal[] => {
    const key = dramaId ? `drama:${dramaId}` : "all";
    const version = read.get<{ version: number }>("SELECT version FROM closed_wait_summary_revision WHERE scope=?", key)?.version ?? 0;
    const cached = cache.get(key);
    if (cached?.version === version) {
      cache.delete(key); cache.set(key, cached); return structuredClone(cached.rows);
    }
    const rows = queryTargetTimeTotals(read, dramaId, "closed");
    if (cached) { cache.delete(key); bytes -= cached.bytes; }
    const size = Buffer.byteLength(JSON.stringify(rows)) + Buffer.byteLength(key) + 64;
    if (size <= 256 * 1024) {
      cache.set(key, { version, rows: structuredClone(rows), bytes: size }); bytes += size;
      while (cache.size > 8 || bytes > 256 * 1024) {
        const first = cache.keys().next().value!; bytes -= cache.get(first)!.bytes; cache.delete(first);
      }
    }
    return rows;
  };
}

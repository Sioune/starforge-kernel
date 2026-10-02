import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { queryExecutionMetrics, type StatisticsReader } from "./automation-metrics-query.ts";
import { queryCostSummary } from "./cost-query.ts";
import { createClosedWaitCache } from "./closed-wait-cache.ts";

if (!parentPort) throw new Error("Statistics worker requires a parent");
const database = new DatabaseSync(workerData.path, { readOnly: true });
database.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=100;");
const reader: StatisticsReader = {
  all: <T>(sql: string, ...params: unknown[]) => database.prepare(sql).all(...params as never[]) as T[],
  get: <T>(sql: string, ...params: unknown[]) => database.prepare(sql).get(...params as never[]) as T | undefined,
};
const closedHistory = createClosedWaitCache(reader);
parentPort.on("message", ({ id, kind, dramaId, now }: { id: number; kind: "metrics" | "costs"; dramaId?: string; now: number }) => {
  try {
    // All component queries share one committed snapshot, not ten different
    // points in time. Readers do not block WAL writers or run startup repairs.
    database.exec("BEGIN");
    const value = kind === "costs" ? { revision: reader.get<{ version: number }>("SELECT version FROM cost_summary_revision WHERE id=1")!.version,
      summary: queryCostSummary(reader) } : queryExecutionMetrics(reader, dramaId, now, closedHistory);
    database.exec("COMMIT"); parentPort!.postMessage({ id, value });
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});

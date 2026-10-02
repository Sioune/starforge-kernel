import { all, db } from "./db.ts";
import { queryCostSummary, type CostSummary } from "./performance/cost-query.ts";
export type { CostSummary, CostCurrencyAmount, CostMetrics, CostGroup } from "./performance/cost-query.ts";

const revision = db.prepare("SELECT version FROM cost_summary_revision WHERE id=1");
export function costSummaryRevision(): number { return (revision.get() as { version: number }).version; }
let cachedCosts: { version: number; value: CostSummary } | undefined;

/** Synchronous diagnostics/transaction readers retain original semantics. HTTP
 * display uses the read-only statistics worker, never this cold main-thread scan. */
export function summarizeCosts(): CostSummary {
  const version = costSummaryRevision(), canCache = !db.isTransaction;
  // Rolled-back revisions may be reused with different uncommitted facts.
  if (canCache && cachedCosts?.version === version) return structuredClone({ ...cachedCosts.value, generatedAt: new Date().toISOString() });
  const result = queryCostSummary({ all });
  if (canCache) cachedCosts = { version, value: result };
  return structuredClone(result);
}

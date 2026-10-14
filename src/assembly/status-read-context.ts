import { AsyncLocalStorage } from "node:async_hooks";
import { databaseVersion, withReadContext } from "../db.ts";

type ReadScope = { active: boolean; entries: Map<string, { version: string; value: unknown }> };
const reads = new AsyncLocalStorage<ReadScope>();

/** One synchronous status observation, never a cache across requests or awaits.
 * Rendering/submission guards outside this unit always re-read current files. */
export function withAssemblyStatusReads<T>(work: () => T): T {
  const run = () => {
    const result = work();
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new TypeError("Assembly status reads must be synchronous");
    return result;
  };
  if (reads.getStore()?.active) return run();
  const scope: ReadScope = { active: true, entries: new Map() };
  return reads.run(scope, () => {
    try { return withReadContext(run); }
    finally { scope.active = false; scope.entries.clear(); }
  });
}

export function assemblyStatusMemo<T>(key: string, work: () => T): T {
  const scope = reads.getStore();
  if (!scope?.active) return work();
  const version = databaseVersion(), hit = scope.entries.get(key);
  if (hit?.version === version) return structuredClone(hit.value) as T;
  const value = work();
  scope.entries.set(key, { version: databaseVersion(), value: structuredClone(value) });
  return value;
}

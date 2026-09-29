import { setImmediate } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { db, withReadContext } from "../db.ts";

const revision = db.prepare("SELECT version FROM scheduling_input_revision WHERE id=1");
const cached = new Map<string, { revision: number; expiresAt: number; value: unknown }>();

/** Only scheduling facts, never submission authorization. Actual generation still validates
 * current inputs. A short expiry rechecks external filesystem changes without DB writes. */
export function schedulingRead<T>(key: string, work: () => T): T {
  // Never retain uncommitted facts: rollback can reuse a revision number later.
  // Older supported Node versions without this property conservatively skip the cache.
  if ((db as typeof db & { isTransaction?: boolean }).isTransaction !== false) return withReadContext(work);
  const version = (revision.get() as { version: number }).version;
  const hit = cached.get(key);
  if (hit?.revision === version && hit.expiresAt > Date.now()) return structuredClone(hit.value) as T;
  const value = withReadContext(work);
  if ((revision.get() as { version: number }).version === version) {
    if (cached.size >= 512) cached.delete(cached.keys().next().value!);
    cached.set(key, { revision: version, expiresAt: Date.now() + 5000, value: structuredClone(value) });
  }
  return value;
}

/** Let sockets and timers run between bounded pieces of a large scheduling round. */
export function schedulingYield(budgetMs = 20): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < budgetMs) return undefined;
    return setImmediate().then(() => { since = performance.now(); });
  };
}

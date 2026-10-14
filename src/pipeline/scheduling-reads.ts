import { setImmediate } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { db, withReadContext } from "../db.ts";
import { beginBackgroundYield } from "../performance/metrics.ts";

const revision = db.prepare("SELECT version FROM scheduling_input_revision WHERE id=1");
const scopes = db.prepare(`SELECT scope,version FROM scheduling_scope_revision
  WHERE scope IN (SELECT value FROM json_each(?)) ORDER BY scope`);
type Dependencies = readonly string[] | (() => readonly string[]);
type ReadEntry = { revision: string; scoped: boolean; declared?: readonly string[];
  dependencies: readonly string[]; global: boolean; expiresAt: number; value: unknown };
type ReadFrame = { dependencies: Set<string>; global: boolean; expiresAt: number; cacheable: boolean };
const cached = new Map<string, ReadEntry>();
// schedulingRead is synchronous. Propagate the actual child subscriptions even when
// the child was already cached; otherwise narrowing an outer scope hides stale facts.
let active: ReadFrame | undefined;
function inherit(entry: Pick<ReadEntry, "dependencies" | "global" | "expiresAt">): void {
  if (!active) return;
  for (const dependency of entry.dependencies) active.dependencies.add(dependency);
  active.global ||= entry.global;
  active.expiresAt = Math.min(active.expiresAt, entry.expiresAt);
}
function scopeVersion(dependencies: readonly string[]): string {
  return JSON.stringify(scopes.all(JSON.stringify(dependencies)));
}

/** Only scheduling facts, never submission authorization. Actual generation still validates
 * current inputs. A short expiry rechecks external filesystem changes without DB writes. */
export function schedulingRead<T>(key: string, work: () => T, dependencies?: Dependencies): T {
  // Never retain uncommitted facts: rollback can reuse a revision number later.
  // Older supported Node versions without this property conservatively skip the cache.
  if ((db as typeof db & { isTransaction?: boolean }).isTransaction !== false) {
    if (active) active.cacheable = false;
    return withReadContext(work);
  }
  const before = (revision.get() as { version: number }).version;
  const hit = cached.get(key);
  const fixed = Array.isArray(dependencies) ? [...new Set(dependencies)].sort() : undefined;
  const matching = hit && Boolean(dependencies) === hit.scoped
    && (!fixed || JSON.stringify(fixed) === JSON.stringify(hit.declared));
  const version = matching && !hit.global ? scopeVersion(hit.dependencies) : String(before);
  if (matching && hit.revision === version && hit.expiresAt > Date.now()) {
    inherit(hit);
    return structuredClone(hit.value) as T;
  }
  // Rebuild dynamic subscriptions only on a miss. Collection/entity tokens ensure
  // adding a new reference/companion invalidates a previously empty dependency set.
  const parent = active;
  const frame: ReadFrame = { dependencies: new Set(), global: !dependencies, expiresAt: Date.now() + 5000, cacheable: true };
  active = frame;
  let value: T;
  let entry: ReadEntry | undefined;
  try {
    value = withReadContext(() => {
      const resolved = dependencies ? fixed ?? (dependencies as () => readonly string[])() : [];
      for (const dependency of resolved) frame.dependencies.add(dependency);
      return work();
    });
    const effective = [...frame.dependencies].sort();
    const scopedVersion = frame.global ? String(before) : scopeVersion(effective);
    // Read the revision last: another connection can write during dependency discovery,
    // work or version capture. Do not cache a result spanning those snapshots.
    frame.cacheable &&= (revision.get() as { version: number }).version === before;
    if (frame.cacheable) {
      entry = { revision: scopedVersion, scoped: Boolean(dependencies), declared: fixed,
        dependencies: effective, global: frame.global, expiresAt: frame.expiresAt, value: structuredClone(value) };
      if (cached.size >= 512) cached.delete(cached.keys().next().value!);
      cached.set(key, entry);
    }
  } catch (error) {
    frame.cacheable = false;
    throw error;
  } finally {
    active = parent;
    if (entry) inherit(entry);
    else if (parent) parent.cacheable = false;
  }
  return value;
}

/** Let sockets and timers run between bounded pieces of a large scheduling round. */
export function schedulingYield(budgetMs = 20): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < budgetMs) return undefined;
    const finishYield = beginBackgroundYield();
    return setImmediate().then(() => { finishYield(); since = performance.now(); });
  };
}

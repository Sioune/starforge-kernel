import { compareJimengAutomationQueue, isJimengLeaseActive, type JimengBrowserTask, type JimengWorkerSlot } from "./adapters/jimeng-browser.ts";
import { isJimengTakeoverTaskCoolingDown, jimengTakeoverAction, validateJimengTakeoverWorkers, type TakeoverWorker } from "./takeover-owner.ts";

type Dependencies = {
  workers: TakeoverWorker[];
  list: (fresh?: boolean, predicate?: (task: JimengBrowserTask) => boolean) => JimengBrowserTask[];
  get: (id: string) => JimengBrowserTask | undefined;
  assign: (id: string, slot: JimengWorkerSlot) => JimengBrowserTask | undefined;
  start: (task: JimengBrowserTask, worker: TakeoverWorker) => Promise<void>;
  onError: (error: unknown, slot?: JimengWorkerSlot) => void;
};

/** A/B share a queue snapshot, not a waiting promise. OS/startup delay in one
 * slot cannot stop subsequent rounds in the other. Durable owner claims remain
 * authoritative across processes; this map only deduplicates startup in this one. */
export function createJimengTakeoverPump(deps: Dependencies) {
  const starting = new Map<JimengWorkerSlot, Promise<void>>();
  function pump(): void {
    try {
      const issue = validateJimengTakeoverWorkers(deps.workers);
      if (issue) throw new Error(issue);
      const enabled = new Set(deps.workers.map(worker => worker.slot));
      const assigned = new Map<JimengWorkerSlot, JimengBrowserTask>();
      const unassigned: JimengBrowserTask[] = [];
      const occupied = new Set<JimengWorkerSlot>();
      // Discovery may use the watched index. Historical terminal packs cannot
      // enter admission, and copying them every three seconds stalls the API.
      // A candidate and the complete slot ownership are read fresh below.
      const snapshot = deps.list(false, task => isJimengLeaseActive(task)
        || !["completed", "failed", "cancelled", "paused", "awaiting_manual"].includes(task.state));
      // A living HTTP lease anywhere in this slot still owns the page, even
      // if another record would otherwise become this round's runnable head.
      for (const task of snapshot) if (task.workerSlot && isJimengLeaseActive(task)) occupied.add(task.workerSlot);
      for (const task of snapshot.filter(task => jimengTakeoverAction(task) !== null
        && !isJimengTakeoverTaskCoolingDown(task.id)).sort(compareJimengAutomationQueue)) {
        if (!task.workerSlot) unassigned.push(task);
        else if (enabled.has(task.workerSlot) && !assigned.has(task.workerSlot)) assigned.set(task.workerSlot, task);
        // Duplicate/disabled bindings wait in their original slot. Never move an
        // existing conversation into a different Chrome profile to fill a vacancy.
      }
      for (const worker of deps.workers) {
        if (starting.has(worker.slot) || occupied.has(worker.slot)) continue;
        let task = assigned.get(worker.slot);
        while (!task && unassigned.length) {
          const next = unassigned.shift()!;
          const persisted = deps.assign(next.id, worker.slot);
          if (persisted?.workerSlot === worker.slot) task = persisted;
        }
        if (!task || isJimengLeaseActive(task)) continue;
        const taskId = task.id;
        const work = Promise.resolve().then(async () => {
          const latest = deps.get(taskId);
          if (!latest || latest.workerSlot !== worker.slot || !jimengTakeoverAction(latest) || isJimengLeaseActive(latest)
            || isJimengTakeoverTaskCoolingDown(latest.id)) return;
          if (deps.list(true).some(other => other.workerSlot === worker.slot && isJimengLeaseActive(other))) return;
          await deps.start(latest, worker);
        }).catch(error => deps.onError(error, worker.slot)).finally(() => {
          if (starting.get(worker.slot) === work) starting.delete(worker.slot);
        });
        starting.set(worker.slot, work);
      }
    } catch (error) { deps.onError(error); }
  }
  return { pump, drain: () => Promise.all([...starting.values()]).then(() => {}) };
}

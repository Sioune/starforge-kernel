/** One in-flight options write, plus one merged trailing patch. Never retries
 * failed writes. Already-authorized changes finish for the captured old scope
 * after leaving; closed owners cannot enqueue or receive UI callbacks. */
export function createCoalescedWriter<Patch extends object>(options: {
  write: (patch: Patch) => Promise<unknown>;
  onIdle: () => void;
  onError: (error: unknown) => void;
  delayMs?: number;
}) {
  let pending: Patch | undefined, pendingOwner = 0, active = false, closed = false, generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (active || timer !== undefined || !pending) return;
    timer = setTimeout(() => { timer = undefined; void drain(); }, options.delayMs ?? 120);
  };
  const drain = async () => {
    if (active || !pending) return;
    const patch = pending, owner = pendingOwner; pending = undefined; active = true;
    try { await options.write(patch); }
    catch (error) { if (!closed && owner === generation) options.onError(error); }
    finally {
      active = false;
      if (pending) schedule();
      else if (!closed && owner === generation) options.onIdle();
    }
  };
  return {
    enqueue(patch: Patch) {
      if (closed) return;
      pending = { ...pending, ...patch }; pendingOwner = generation; schedule();
    },
    hasPending() { return active || pending !== undefined; },
    open() { closed = false; generation++; },
    close() { closed = true; generation++; if (timer !== undefined) clearTimeout(timer); timer = undefined; void drain(); },
  };
}

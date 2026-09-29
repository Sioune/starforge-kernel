/** Schedule after completion, so slow reads and advancing POSTs cannot overlap. */
export function startPolling(work: () => unknown | Promise<unknown>, delayMs: number, immediate = true): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const delay = typeof document !== "undefined" && document.hidden ? Math.max(15000, delayMs) : delayMs;
    timer = setTimeout(() => { void poll(); }, delay);
  };
  const poll = async () => {
    if (stopped) return;
    try { await work(); }
    catch { /* The page owns error presentation. Later status reads remain recoverable. */ }
    finally { if (!stopped) schedule(); }
  };
  if (immediate) void poll(); else schedule();
  return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); };
}

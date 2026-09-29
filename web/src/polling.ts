import { withPageReads } from "./api.ts";

/** Schedule after completion, so slow reads and advancing POSTs cannot overlap. */
export function startPolling(work: (signal: AbortSignal) => unknown | Promise<unknown>, delayMs: number, immediate = true): () => void {
  let stopped = false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const delay = typeof document !== "undefined" && document.hidden ? Math.max(15000, delayMs) : delayMs;
    timer = setTimeout(() => { void poll(); }, delay);
  };
  const poll = async () => {
    if (stopped) return;
    try { await withPageReads(controller.signal, () => work(controller.signal)); }
    catch { /* The page owns error presentation. Later status reads remain recoverable. */ }
    finally { if (!stopped) schedule(); }
  };
  if (immediate) void poll(); else schedule();
  return () => { stopped = true; controller.abort(); if (timer !== undefined) clearTimeout(timer); };
}

import { withPageReads } from "./api.ts";

/** One page/resource owner. Cancellation is transport-level AND a late-result fence. */
export class LatestRead {
  private generation = 0;
  private active?: AbortController;
  private closed = false;
  open() { this.closed = false; }
  close() { this.closed = true; this.generation++; this.active?.abort(); this.active = undefined; }
  async run<T>(load: () => Promise<T>, accept: (value: T) => void, reject: (error: unknown) => void,
    signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) return;
    this.active?.abort();
    const controller = new AbortController(), generation = ++this.generation;
    this.active = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const current = () => !this.closed && generation === this.generation && !combined.aborted;
    try {
      const value = await withPageReads(combined, load);
      if (current()) accept(value);
    } catch (error) { if (current()) reject(error); }
    finally {
      // Promise.all may fail while sibling reads are still pending. They belong
      // to this completed group, not to an orphan request after active clears.
      controller.abort();
      if (generation === this.generation) this.active = undefined;
    }
  }
}

/** Spread synchronous admission work across event-loop turns without awaiting jobs. */
export function createLanePump<L>(options: {
  lanes: readonly L[];
  limit: (lane: L) => number;
  dispatch: (lane: L) => Promise<unknown>;
  onError: (lane: L, error: unknown) => void;
  yieldTurn?: () => Promise<void>;
}) {
  const active = new Map<L, number>();
  const yieldTurn = options.yieldTurn ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  let pumping = false;
  let start = 0;
  return async function pump(): Promise<void> {
    if (pumping || options.lanes.length === 0) return;
    pumping = true;
    try {
      const lanes = options.lanes.map((_, i) => options.lanes[(start + i) % options.lanes.length]!);
      start = (start + 1) % lanes.length;
      // Snapshot vacancies: an idle dispatch must not be retried endlessly in this pass.
      const remaining = new Map(lanes.map(lane => [lane, Math.max(0, options.limit(lane) - (active.get(lane) ?? 0))]));
      while (lanes.some(lane => (remaining.get(lane) ?? 0) > 0)) {
        for (const lane of lanes) {
          if ((remaining.get(lane) ?? 0) <= 0) continue;
          remaining.set(lane, remaining.get(lane)! - 1);
          if ((active.get(lane) ?? 0) >= options.limit(lane)) continue;
          active.set(lane, (active.get(lane) ?? 0) + 1);
          try {
            void options.dispatch(lane).catch(error => options.onError(lane, error))
              .finally(() => active.set(lane, Math.max(0, (active.get(lane) ?? 1) - 1)));
          } catch (error) {
            active.set(lane, Math.max(0, (active.get(lane) ?? 1) - 1));
            options.onError(lane, error);
          }
          await yieldTurn();
        }
      }
    } finally {
      pumping = false;
    }
  };
}

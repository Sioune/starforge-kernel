import { AsyncLocalStorage } from "node:async_hooks";

export type MediaProcessTiming = {
  acquired: () => void;
  started: () => void;
  finished: (status: "succeeded" | "failed" | "cancelled") => void;
};
export type MediaExecutionContext = {
  signal: AbortSignal;
  assertCurrent: () => void;
  phase: (phase: string) => void;
  childStarted: (pid: number) => () => void;
  beginProcess?: (executable: string, units: number) => MediaProcessTiming;
};
export const mediaExecutionContext = new AsyncLocalStorage<MediaExecutionContext>();

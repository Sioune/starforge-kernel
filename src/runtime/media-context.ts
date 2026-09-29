import { AsyncLocalStorage } from "node:async_hooks";

export type MediaExecutionContext = {
  signal: AbortSignal;
  assertCurrent: () => void;
  phase: (phase: string) => void;
  childStarted: (pid: number) => () => void;
};
export const mediaExecutionContext = new AsyncLocalStorage<MediaExecutionContext>();

import { constants, getPriority, setPriority } from "node:os";

/** Task Scheduler's low priority must not be inherited by the HTTP/control host.
 * Only this process changes; media children keep their own lower-priority policy. */
export function ensureApiProcessPriority() {
  const before = getPriority(0), expected = constants.priority.PRIORITY_NORMAL;
  if (before !== expected) setPriority(0, expected);
  const actual = getPriority(0);
  if (actual !== expected) throw new Error(`API_PROCESS_PRIORITY_UNAVAILABLE: ${actual}`);
  return { policy: "normal" as const, actual, changed: before !== actual };
}

export function apiProcessPrioritySnapshot() {
  return { policy: "normal" as const, actual: getPriority(0), normal: getPriority(0) === constants.priority.PRIORITY_NORMAL };
}

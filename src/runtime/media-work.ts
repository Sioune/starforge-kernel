import { createHash, randomUUID } from "node:crypto";

export type MediaWorkStatus = {
  id: string; kind: string; targetId: string; inputVersion: string; status: "running" | "succeeded" | "failed";
  phase: string; progress: number; startedAt: string; heartbeatAt: string; finishedAt?: string; error?: string;
};
const entries = new Map<string, MediaWorkStatus>();
const active = new Map<string, Promise<unknown>>();
export function listMediaWork(): MediaWorkStatus[] { return [...entries.values()].map((entry) => ({ ...entry })); }
export function withMediaWork<T>(kind: string, targetId: string, inputVersion: string,
  work: (progress: (phase: string, progress?: number) => void) => Promise<T>): Promise<T> {
  inputVersion = createHash("sha256").update(inputVersion).digest("hex");
  const key = `${kind}:${targetId}:${inputVersion}`;
  const existing = active.get(key); if (existing) return existing as Promise<T>;
  const id = randomUUID(), startedAt = new Date().toISOString();
  const entry: MediaWorkStatus = { id, kind, targetId, inputVersion, status: "running", phase: "starting", progress: 0, startedAt, heartbeatAt: startedAt };
  entries.set(id, entry);
  const heartbeat = setInterval(() => { entry.heartbeatAt = new Date().toISOString(); }, 5000);
  heartbeat.unref();
  const promise = Promise.resolve().then(() => work((phase, progress) => {
    entry.phase = phase; entry.heartbeatAt = new Date().toISOString();
    if (progress !== undefined) entry.progress = Math.max(0, Math.min(1, progress));
  })).then((result) => { entry.status = "succeeded"; entry.progress = 1; return result; }, (error) => {
    entry.status = "failed"; entry.error = error instanceof Error ? error.message : String(error); throw error;
  }).finally(() => {
    clearInterval(heartbeat);
    entry.finishedAt = entry.heartbeatAt = new Date().toISOString(); active.delete(key);
    const complete = [...entries.values()].filter((item) => item.status !== "running");
    for (const old of complete.slice(0, Math.max(0, complete.length - 30))) entries.delete(old.id);
  });
  active.set(key, promise); return promise;
}

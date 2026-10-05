import type { PipelineExecutionItem } from "./api.ts";
export type PipelineAttention = { id: string; target: string; message: string; reason: string; href: string };
/** Read durable checkpoints, including those blocked before a failed Job exists. */
export function pipelineAttentionNotices(pipelines: PipelineExecutionItem[]): PipelineAttention[] {
  return pipelines.flatMap(parent => {
    if (parent.status === "paused") return [];
    const children = (parent.checkpoints ?? []).filter(child => child.status === "attention" && child.error);
    const targets = children.length ? children : parent.status === "attention" && parent.error ? [parent] : [];
    return targets.map(target => ({
      id: `${target.id}:${target.updatedAt}:${target.error!.code}`,
      target: `${parent.dramaTitle} · ${parent.episodeCode}${"shotCode" in target ? ` · ${target.shotCode}` : ""}`,
      message: target.message,
      reason: target.error!.message,
      href: "shotId" in target && target.shotId ? `#/shot/${target.shotId}` : `#/episode/${parent.episodeId}`,
    }));
  });
}
export const PIPELINE_ATTENTION_ACK_KEY = "starforge:pipeline-attention-ack:v1";
export function readAttentionAcknowledgements(storage: Pick<Storage, "getItem">): string[] {
  try { const value: unknown = JSON.parse(storage.getItem(PIPELINE_ATTENTION_ACK_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(-200) : [];
  } catch { return []; }
}

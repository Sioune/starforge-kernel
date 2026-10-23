import type { PipelineExecutionItem } from "./api.ts";
import {savedIdentityHandoff} from "./pipeline-task-entries.ts";
export type PipelineAttention = { id: string; target: string; message: string; reason: string; href: string; actionLabel?: string };
/** Read durable checkpoints, including those blocked before a failed Job exists. */
export function pipelineAttentionNotices(pipelines: PipelineExecutionItem[]): PipelineAttention[] {
  return pipelines.flatMap(parent => {
    if (parent.status === "paused") return [];
    const children = (parent.checkpoints ?? []).filter(child => (child.status === "attention" && child.error && !savedIdentityHandoff(child))||child.messageInfo?.attention);
    const waitingSaved = parent.error?.code === "ASSET_DISCOVERY_DECISION"
      && parent.checkpoints?.some(child=>savedIdentityHandoff(child)&&child.error?.message===parent.error?.message);
    const targets = children.length ? children : !waitingSaved && parent.status === "attention" && (parent.error||parent.messageInfo?.attention) ? [parent] : [];
    return targets.map(target => ({
      id: `${target.id}:${target.messageInfo?.fingerprint??target.updatedAt}:${target.error?.code??"PIPELINE_ACTION_REQUIRED"}`,
      target: `${parent.dramaTitle} · ${parent.episodeCode}${"shotCode" in target ? ` · ${target.shotCode}` : ""}`,
      message:target.messageInfo?.summary??(target.error?.code === "ASSET_DISCOVERY_DECISION" ? "本镜原文与所选资产的对应关系需要确认，打开镜头即可处理。" : target.message.slice(0,260)),
      ...(target.messageInfo?.blockers.find(b=>b.mode==="manual")?{actionLabel:target.messageInfo.blockers.find(b=>b.mode==="manual")!.actionLabel}
        :target.error?.code === "ASSET_DISCOVERY_DECISION" ? { actionLabel: "处理实体对应" } : {}),
      reason:target.messageInfo?target.messageInfo.blockers.filter(b=>b.mode==="manual").map(b=>`${b.label}：${b.message}`).join("\n"):(target.error?.message??target.message).slice(0,1000),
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

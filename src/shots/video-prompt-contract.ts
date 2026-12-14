import { createHash } from "node:crypto";
import { fromJson, get } from "../db.ts";
import { getDrama, getEpisode, getShot, updateShot, type Shot } from "../domain.ts";
import { listRejections } from "../assets/asset-items.ts";
import { planShotReferences } from "./reference-plan.ts";
import { safetyPresentationGuard } from "./image-safety-adaptation.ts";

export const VIDEO_PROMPT_VERSION = "video-dynamics-v2";
export type VideoRepairScope = "motion" | "reference" | "story" | "technical";
type ScopeRecord = { scope: VideoRepairScope; storyRevision: string };
const STORY_FIELDS = ["logline", "firstFrame", "lastFrame", "beats", "performance", "camera", "dialogue", "narration", "continuity", "actionTimeline", "physicsContract", "endFrameContract"];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

/** Only confirmed story fields are authoritative. Image prompts, panel prose and audit history are not story revisions. */
export function videoStory(shot: Shot): Record<string, unknown> {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  return {
    title: shot.title, durationMs: shot.durationMs,
    confirmedDescription: String(spec.manualPrompt || shot.prompt || ""),
    ...Object.fromEntries(STORY_FIELDS.filter((key) => spec[key] !== undefined).map((key) => [key, spec[key]])),
  };
}

export function videoStoryRevision(shot: Shot): string { return hash(videoStory(shot)); }

export function videoStoryContext(shot: Shot, aspectRatio: string): string {
  return [
    `# 当前已确认分镜（唯一剧情依据）\n${shot.code}；${shot.durationMs / 1000}秒；比例${aspectRatio}`,
    JSON.stringify(videoStory(shot), null, 2),
    safetyPresentationGuard(shot),
    "人工确认描述优先于补充字段；发现冲突必须报告，不得恢复旧动作。参考图只确定可见状态，不能凭像素或生图修正记录新增剧情。",
  ].join("\n");
}

export function validVideoRepairScope(value: unknown): value is VideoRepairScope {
  return ["motion", "reference", "story", "technical"].includes(String(value));
}

/** Scope is an explicit reviewer decision, never a keyword guess that can change the story. */
export function recordVideoRepairScope(shotId: string, rejectionId: string, scope: VideoRepairScope): void {
  const shot = getShot(shotId);
  if (!shot) return;
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const scopes = (spec.videoRejectionScopes ?? {}) as Record<string, ScopeRecord>;
  updateShot(shotId, { specJson: JSON.stringify({ ...spec, videoRejectionScopes: {
    ...scopes, [rejectionId]: { scope, storyRevision: videoStoryRevision(shot) },
  } }) });
}

export function activeVideoFeedback(shot: Shot) {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const scopes = (spec.videoRejectionScopes ?? {}) as Record<string, ScopeRecord>;
  const revision = videoStoryRevision(shot);
  return listRejections("shot", shot.id).filter((item) => item.mediaKind === "video" && !item.resolved)
    .map((item) => ({ ...item, scope: scopes[item.id]?.scope ?? "motion" as VideoRepairScope,
      outdated: Boolean(scopes[item.id]?.storyRevision && scopes[item.id].storyRevision !== revision) }));
}

/** Merge identical complaints for writing; never truncate or paste them verbatim into the submission. */
export function videoFeedbackContext(shot: Shot): string {
  const feedback = activeVideoFeedback(shot).filter((item) => item.scope === "motion" && !item.outdated);
  const unique = new Map<string, string>();
  for (const item of feedback) {
    const text = item.reason.replace(/\s+/gu, " ").trim();
    const key = text.replace(/[\s，,。.!！；;：:]/gu, "");
    if (key) unique.set(key, text);
  }
  if (!unique.size) return "";
  return [
    "# 尚未解决的视频执行问题（仅供改写与复审，不得原样附加到视频提示词）",
    ...[...unique.values()].map((text) => `- ${text}`),
    "将问题转成动作、时序、口型或运镜指令，合并同类项；与当前剧情冲突时报告冲突，不擅自改剧情。解决与否仍须验收新视频，不能因改写就自动清除驳回记录。",
  ].join("\n");
}

/** 本镜内容输入：已确认分镜、优选参考图、关键帧与有效视频驳回。
 * 全局制作规范/画幅变化不改变这些输入，不应让已核验的视频提示词失效。 */
export function videoContentSignature(shot: Shot, model = "", manifest = ""): string {
  const plan = planShotReferences(shot.id, "video");
  return hash({ version: VIDEO_PROMPT_VERSION, story: videoStory(shot), model, manifest,
    references: plan.references.map((ref) => ({ role: ref.role, uid: ref.uid, title: ref.title, path: ref.path, url: ref.url,
      sha256: ref.path ? get<{ sha256: string }>("SELECT sha256 FROM assets WHERE path=? ORDER BY created_at DESC LIMIT 1", ref.path)?.sha256 : undefined })),
    keyframe: plan.keyframe ? { id: plan.keyframe.id, sha256: plan.keyframe.sha256 } : null,
    feedback: activeVideoFeedback(shot).filter((item) => item.scope === "motion" && !item.outdated).map((item) => [item.id, item.reason, item.scope]),
  });
}

/** Capture actual selected bytes and bounded roles, not keyframe prompt text or panel descriptions. */
export function videoSourceSignature(shot: Shot, model = "", manifest = ""): string {
  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const plan = planShotReferences(shot.id, "video");
  return hash({ version: VIDEO_PROMPT_VERSION, story: videoStory(shot), model, manifest,
    contract: drama?.productionContract, aspectRatio: drama?.aspectRatio,
    references: plan.references.map((ref) => ({ role: ref.role, uid: ref.uid, title: ref.title, path: ref.path, url: ref.url,
      sha256: ref.path ? get<{ sha256: string }>("SELECT sha256 FROM assets WHERE path=? ORDER BY created_at DESC LIMIT 1", ref.path)?.sha256 : undefined })),
    keyframe: plan.keyframe ? { id: plan.keyframe.id, sha256: plan.keyframe.sha256 } : null,
    feedback: activeVideoFeedback(shot).filter((item) => item.scope === "motion" && !item.outdated).map((item) => [item.id, item.reason, item.scope]),
  });
}

export function videoPromptStamp(shot: Shot, sourceSignature: string, model = "", manifest = ""): string {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  return JSON.stringify({ ...spec, videoPromptContract: { version: VIDEO_PROMPT_VERSION,
    sourceSignature, contentSignature: videoContentSignature(shot, model, manifest), model, manifest, writtenAt: new Date().toISOString() } });
}

export function videoPromptReadiness(shot: Shot): { ready: boolean; legacy: boolean; reason: string } {
  const blockers = activeVideoFeedback(shot).filter((item) => item.scope === "reference" || item.scope === "story");
  if (blockers.length) return { ready: false, legacy: false,
    reason: "视频驳回涉及参考图或剧情；请先修复并验收对应依据、标记问题已解决，不能只改视频动作后付费提交。" };
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const stamp = spec.videoPromptContract as { sourceSignature?: string; contentSignature?: string; model?: string; manifest?: string } | undefined;
  // Existing prompts remain legacy, not silently rewritten. New prompts have strict revision checks.
  if (!stamp?.sourceSignature) {
    if (activeVideoFeedback(shot).some((item) => item.scope === "motion" && !item.outdated)) {
      return { ready: false, legacy: true, reason: "旧版提示词尚有未吸收的视频驳回，请用独立写作机制重写并复审。" };
    }
    return { ready: true, legacy: true, reason: "旧版提示词；下次重新写作将采用独立精简机制" };
  }
  if (stamp.sourceSignature !== videoSourceSignature(shot, stamp.model, stamp.manifest)) {
    // 全局制作规范或画幅更新不改变本镜的剧情/参考图/关键帧输入；旧版标记没有
    // contentSignature，保守地仍按失效处理，重新核验保存一次即可升级。
    if (stamp.contentSignature && stamp.contentSignature === videoContentSignature(shot, stamp.model, stamp.manifest)) {
      return { ready: true, legacy: false, reason: "全局制作规范或画幅已更新，但分镜剧情、参考图与关键帧未变；视频提示词继续有效" };
    }
    return { ready: false, legacy: false, reason: "已确认分镜、优选参考图或有效视频驳回已变化，请重新核验并保存或重写视频提示词。仅生图提示词文字变化不会使视频提示词失效。" };
  }
  const review = (spec.autoReview as Record<string, { status?: string }> | undefined)?.video;
  if (review?.status === "fail") return { ready: false, legacy: false, reason: "视频提示词审核尚未通过；必须改写后重新审核，不能附加审核意见直接提交。" };
  return { ready: true, legacy: false, reason: "独立视频提示词与当前分镜、参考图版本一致" };
}

export function compactVideoSafety(names: string[]): string {
  return `\n【视频参考约束】${names.length ? `人物：${[...new Set(names)].join("、")}。` : ""}身份、衣装、道具形制尺寸及空间依据已优选图，禁止分身、串脸或无依据新增。四格为先后状态，不是等长四段；按确认分镜的镜头切换执行，成片不得出现网格、边框、编号或字幕。`;
}

/** Remove only system-owned blocks; retain authored dynamics/dialogue, including legacy four-phase timelines. */
export function stripVideoSystemBlocks(prompt: string): string {
  return prompt
    .replace(/\n?【系统自动审核修正·开始】[\s\S]*?【系统自动审核修正·结束】/gu, "")
    .replace(/\n?【(?:跨镜头资产固定属性[^】]*|视频参考约束|本片视觉语言硬约束[^】]*|关键帧自检返工注意事项[^】]*|关键帧人物参考图硬约束[^】]*|关键帧人物身份锁定[^】]*)】[\s\S]*?(?=\n【|$)/gu, "")
    .replace(/\n?【关键帧自检返工注意事项结束】/gu, "").trim();
}

/**
 * 运行模式是项目级的生产通道契约。
 *
 * - codex：文本与图像内部工作流只允许 Codex 本机智能体。
 * - gemini：文本走 Antigravity 本机智能体（Gemini），图像默认走 Gemini 桌面 App；
 *   仍兼容 Antigravity 内置生图适配器（旧项目或用户显式选择）。
 * - deepseek：文本走 DeepSeek 等外部 API，图像走外部 API；禁止任何 Codex 智能体。
 *
 * 这里只保留纯常量，前端和服务端共同读取，避免两边默认组合漂移。
 */
export type AutomationMode = "codex" | "deepseek" | "gemini";

export type WorkflowPreferenceKey =
  | "kernel.engine.asset-brief.text"
  | "kernel.engine.asset-candidate.image"
  | "kernel.engine.asset-mount.text"
  | "kernel.engine.episode-resplit.text"
  | "kernel.engine.keyframe-prompt.text"
  | "kernel.engine.keyframe.image"
  | "kernel.engine.video-prompt.text"
  | "kernel.engine.pipeline.text"
  | "kernel.engine.pipeline.image"
  | "kernel.engine.assembly-director.text";

export const AUTOMATION_MODE_LABELS: Record<AutomationMode, string> = {
  codex: "Codex 纯血",
  deepseek: "DeepSeek 模式",
  gemini: "Gemini纯血",
};

/** 关键帧总图审核使用 DeepSeek 多模态；Gemini纯血与 DeepSeek 模式都走这个独立审核通道，其他文本/图像工作流保持原通道。 */
export const GEMINI_KEYFRAME_REVIEW_PROFILE_ID = "text-deepseek";
export function keyframeReviewProfileIdForMode(mode: AutomationMode, fallback: string): string {
  return mode === "codex" ? fallback : GEMINI_KEYFRAME_REVIEW_PROFILE_ID;
}

export const AUTOMATION_MODE_DEFAULTS: Record<AutomationMode, Record<WorkflowPreferenceKey, string>> = {
  codex: {
    "kernel.engine.asset-brief.text": "text-codex-local",
    "kernel.engine.asset-candidate.image": "image-codex-local",
    "kernel.engine.asset-mount.text": "text-codex-local",
    "kernel.engine.episode-resplit.text": "text-codex-local",
    "kernel.engine.keyframe-prompt.text": "text-codex-local",
    "kernel.engine.keyframe.image": "image-codex-local",
    "kernel.engine.video-prompt.text": "text-codex-local",
    "kernel.engine.pipeline.text": "text-codex-local",
    "kernel.engine.pipeline.image": "image-codex-local",
    "kernel.engine.assembly-director.text": "text-codex-local",
  },
  deepseek: {
    "kernel.engine.asset-brief.text": "text-deepseek",
    "kernel.engine.asset-candidate.image": "image-image2",
    "kernel.engine.asset-mount.text": "text-deepseek",
    "kernel.engine.episode-resplit.text": "text-deepseek",
    "kernel.engine.keyframe-prompt.text": "text-deepseek",
    "kernel.engine.keyframe.image": "image-image2",
    "kernel.engine.video-prompt.text": "text-deepseek",
    "kernel.engine.pipeline.text": "text-deepseek",
    "kernel.engine.pipeline.image": "image-image2",
    "kernel.engine.assembly-director.text": "text-deepseek",
  },
  gemini: {
    "kernel.engine.asset-brief.text": "text-antigravity-local",
    "kernel.engine.asset-candidate.image": "image-gemini-app-local",
    "kernel.engine.asset-mount.text": "text-antigravity-local",
    "kernel.engine.episode-resplit.text": "text-antigravity-local",
    "kernel.engine.keyframe-prompt.text": "text-antigravity-local",
    "kernel.engine.keyframe.image": "image-gemini-app-local",
    "kernel.engine.video-prompt.text": "text-antigravity-local",
    "kernel.engine.pipeline.text": "text-antigravity-local",
    "kernel.engine.pipeline.image": "image-gemini-app-local",
    "kernel.engine.assembly-director.text": "text-antigravity-local",
  },
};

export function resolveAutomationMode(preferences: Record<string, string> | undefined): AutomationMode {
  // 新版项目以显式 automationMode 为唯一真相。pipeline.text 只用于兼容
  // 尚未写入 automationMode 的历史项目，不能反过来覆盖用户刚选择的模式。
  if (preferences?.automationMode === "codex" || preferences?.automationMode === "deepseek" || preferences?.automationMode === "gemini") {
    return preferences.automationMode;
  }
  return preferences?.["kernel.engine.pipeline.text"] === "text-deepseek" ? "deepseek" : "codex";
}

export function modeAllowsAdapter(
  mode: AutomationMode,
  capability: "text" | "image" | "video",
  adapter: string,
): boolean {
  if (capability === "text") {
    return mode === "codex" ? adapter === "codex-agent" : mode === "gemini" ? adapter === "antigravity-agent" : adapter !== "codex-agent";
  }
  if (capability === "image") {
    return mode === "codex" ? adapter === "codex-image-agent"
      : mode === "gemini" ? adapter === "antigravity-image-agent" || adapter === "gemini-app-image-agent"
        : adapter !== "codex-image-agent";
  }
  return true;
}

export function isLocalAgentMode(mode: AutomationMode): boolean { return mode === "codex" || mode === "gemini"; }
export function isLocalTextAdapter(adapter: string | undefined): boolean { return adapter === "codex-agent" || adapter === "antigravity-agent"; }
export function isLocalImageAdapter(adapter: string | undefined): boolean {
  return adapter === "codex-image-agent" || adapter === "antigravity-image-agent" || adapter === "gemini-app-image-agent";
}

export function modeDefaultProfile(mode: AutomationMode, key: WorkflowPreferenceKey): string {
  return AUTOMATION_MODE_DEFAULTS[mode][key];
}

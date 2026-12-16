import { getDrama, getEpisode, getShot, type Drama } from "../domain.ts";
import { getAssetItem } from "../assets/asset-items.ts";
import { getProfile, listProfiles } from "../providers/registry.ts";
import type { Capability, ProviderProfile } from "../providers/types.ts";
import {
  AUTOMATION_MODE_DEFAULTS, modeAllowsAdapter, modeDefaultProfile, resolveAutomationMode,
  type AutomationMode, type WorkflowPreferenceKey,
} from "../shared/automation-mode.ts";

export type WorkflowCapability = "text" | "image";

export { resolveAutomationMode };
export type { AutomationMode, WorkflowPreferenceKey };

export function automationModeForDrama(drama: Pick<Drama, "enginePreferences"> | undefined): AutomationMode {
  return resolveAutomationMode(drama?.enginePreferences);
}

export function automationModeForDramaId(dramaId: string | null | undefined): AutomationMode {
  return automationModeForDrama(dramaId ? getDrama(dramaId) : undefined);
}

export function automationModeForEpisodeId(episodeId: string): AutomationMode {
  const episode = getEpisode(episodeId);
  return automationModeForDramaId(episode?.dramaId);
}

export function automationModeForShotId(shotId: string): AutomationMode {
  const shot = getShot(shotId);
  return automationModeForEpisodeId(shot?.episodeId ?? "");
}

export function automationModeForAssetItemId(itemId: string): AutomationMode {
  return automationModeForDramaId(getAssetItem(itemId)?.dramaId);
}

export function profileAllowedForMode(
  mode: AutomationMode,
  capability: Capability,
  profile: Pick<ProviderProfile, "adapter">,
): boolean {
  return capability === "text" || capability === "image"
    ? modeAllowsAdapter(mode, capability, profile.adapter)
    : true;
}

export function normalizeAutomationPreferences(preferences: Record<string, string> | undefined): Record<string, string> {
  const mode = resolveAutomationMode(preferences);
  const next: Record<string, string> = { ...(preferences ?? {}), automationMode: mode };
  const defaults = AUTOMATION_MODE_DEFAULTS[mode];
  for (const key of Object.keys(defaults) as WorkflowPreferenceKey[]) {
    const capability: WorkflowCapability = key.endsWith(".image") ? "image" : "text";
    const current = next[key]?.trim();
    const profile = current ? getProfile(current) : undefined;
    if (!profile || !profileAllowedForMode(mode, capability, profile)) next[key] = defaults[key];
  }
  return next;
}

/**
 * 原子切换项目运行模式：保留与模式无关的项目偏好，同时一次性覆盖整条
 * 文本/图像工作流。调用方不需要先读取再回传整份对象，避免旧快照覆盖新选择。
 */
export function switchAutomationPreferences(
  preferences: Record<string, string> | undefined,
  mode: AutomationMode,
): Record<string, string> {
  return normalizeAutomationPreferences({
    ...(preferences ?? {}),
    ...AUTOMATION_MODE_DEFAULTS[mode],
    automationMode: mode,
  });
}

/** 单项/少量偏好增量写入，避免并发下拉选择彼此覆盖整份项目配置。 */
export function patchAutomationPreferences(
  preferences: Record<string, string> | undefined,
  patch: Record<string, string>,
): Record<string, string> {
  return normalizeAutomationPreferences({ ...(preferences ?? {}), ...patch });
}
export function workflowProfileForMode(input: {
  mode: AutomationMode;
  key: WorkflowPreferenceKey;
  capability: WorkflowCapability;
  requestedProfileId?: string;
}): string {
  const requested = input.requestedProfileId?.trim();
  const requestedProfile = requested ? getProfile(requested) : undefined;
  if (requestedProfile?.enabled && profileAllowedForMode(input.mode, input.capability, requestedProfile)) {
    return requestedProfile.id;
  }

  const preferred = modeDefaultProfile(input.mode, input.key);
  const preferredProfile = getProfile(preferred);
  if (preferredProfile?.enabled && profileAllowedForMode(input.mode, input.capability, preferredProfile)) {
    return preferredProfile.id;
  }

  return listProfiles(input.capability)
    .filter((profile) => profile.enabled && profileAllowedForMode(input.mode, input.capability, profile))
    .sort((a, b) => a.priority - b.priority)[0]?.id ?? preferred;
}

export function assertWorkflowProfileAllowed(input: {
  mode: AutomationMode;
  capability: Capability;
  profileId: string;
  channelLabel: string;
}): { ok: true } | { ok: false; error: { code: string; message: string } } {
  const profile = getProfile(input.profileId);
  if (!profile) {
    return { ok: false, error: { code: "PROFILE_NOT_FOUND", message: `${input.channelLabel}组合不存在` } };
  }
  if (!profileAllowedForMode(input.mode, input.capability, profile)) {
    return {
      ok: false,
      error: {
        code: "AUTOMATION_MODE_PROFILE_MISMATCH",
        message: `当前项目运行模式为「${input.mode === "codex" ? "Codex 纯血" : input.mode === "gemini" ? "Gemini纯血" : "DeepSeek 模式"}」，${input.channelLabel}不能使用 ${profile.label}。`,
      },
    };
  }
  return { ok: true };
}

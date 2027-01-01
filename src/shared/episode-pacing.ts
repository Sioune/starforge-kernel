/**
 * 单集拆镜/成片时长的统一优先级：
 * 1) 本次请求的显式手动覆盖；
 * 2) 当前项目的生产设置（productionContract.pacing）；
 * 3) 系统默认 10–15 秒 / 目标 90 秒。
 *
 * 该文件同时被后端流水线、拆镜接口和前端面板引用，避免任一端写死旧默认值。
 */
export type EpisodePacing = {
  minSeconds: number;
  maxSeconds: number;
  targetSeconds: number;
};

export type EpisodePacingInput = Partial<Record<keyof EpisodePacing, unknown>> | null | undefined;
export type EpisodePacingProject = {
  minShotSeconds?: unknown;
  maxShotSeconds?: unknown;
  targetEpisodeSeconds?: unknown;
} | null | undefined;

export const DEFAULT_EPISODE_PACING: EpisodePacing = {
  minSeconds: 10,
  maxSeconds: 15,
  targetSeconds: 90,
};

function finiteNumber(value: unknown): number | undefined {
  let number: number;
  if (typeof value === "number") number = value;
  else if (typeof value === "string" && value.trim() !== "") number = Number(value);
  else return undefined;
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function explicitOr(value: unknown, fallback: number): number {
  const number = finiteNumber(value);
  return number !== undefined && number > 0 ? number : fallback;
}

/**
 * 解析本次实际生效的时长配置。
 * 注意：调用方若把历史流水线配置整包传进来，历史 pacing 会被误当成“显式覆盖”；
 * 重置入口必须先剔除旧 pacing，再交给本函数。
 */
export function resolveEpisodePacing(
  input?: EpisodePacingInput,
  project?: EpisodePacingProject,
  defaults: EpisodePacing = DEFAULT_EPISODE_PACING,
): EpisodePacing {
  const fallbackMin = explicitOr(defaults.minSeconds, DEFAULT_EPISODE_PACING.minSeconds);
  const fallbackMax = Math.max(fallbackMin, explicitOr(defaults.maxSeconds, DEFAULT_EPISODE_PACING.maxSeconds));
  const fallbackTarget = explicitOr(defaults.targetSeconds, DEFAULT_EPISODE_PACING.targetSeconds);

  const projectMin = explicitOr(project?.minShotSeconds, fallbackMin);
  const projectMax = Math.max(projectMin, explicitOr(project?.maxShotSeconds, fallbackMax));
  const projectTarget = explicitOr(project?.targetEpisodeSeconds, fallbackTarget);

  const minSeconds = explicitOr(input?.minSeconds, projectMin);
  const maxSeconds = Math.max(minSeconds, explicitOr(input?.maxSeconds, projectMax));
  const targetSeconds = explicitOr(input?.targetSeconds, projectTarget);
  return { minSeconds, maxSeconds, targetSeconds };
}

/** 显式覆盖判定：用于界面提示实际生效值来自“手动覆盖 / 项目设置 / 默认”。 */
export function episodePacingSource(
  input: EpisodePacingInput,
  project: EpisodePacingProject,
): "manual" | "project" | "default" {
  for (const key of ["minSeconds", "maxSeconds", "targetSeconds"] as const) {
    const value = finiteNumber(input?.[key]);
    if (value !== undefined && value > 0) return "manual";
  }
  if (!project) return "default";
  for (const key of ["minShotSeconds", "maxShotSeconds", "targetEpisodeSeconds"] as const) {
    const value = finiteNumber(project[key]);
    if (value !== undefined && value > 0) return "project";
  }
  return "default";
}

/** 只保留真正显式给出的 pacing 字段，防止 undefined 覆盖当前项目设置。 */
export function explicitPacingOverride(input?: EpisodePacingInput): Partial<EpisodePacing> {
  const override: Partial<EpisodePacing> = {};
  for (const key of ["minSeconds", "maxSeconds", "targetSeconds"] as const) {
    const value = finiteNumber(input?.[key]);
    if (value !== undefined && value > 0) override[key] = value;
  }
  return override;
}

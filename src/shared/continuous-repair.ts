/**
 * Approved progress-driven retry mode.
 *
 * Quality gates still decide pass/fail; this flag only removes fixed count
 * ceilings that used to stop otherwise repairable work. Keep the legacy
 * bounded behavior as the default for old deployments and regression tests.
 */
export function continuousRepairEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.KERNEL_PIPELINE_CONTINUOUS_REPAIR === "1";
}

export const CONTINUOUS_REPAIR_ATTEMPT_LIMIT = Number.MAX_SAFE_INTEGER;

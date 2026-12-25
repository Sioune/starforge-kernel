import { CONTINUOUS_REPAIR_ATTEMPT_LIMIT, continuousRepairEnabled } from "./continuous-repair.ts";

export const AUTOMATIC_IMAGE_LIMIT_KEY = "kernel.engine.pipeline.image-attempt-limit";
export const DEFAULT_AUTOMATIC_IMAGE_LIMIT = 4;
export const MAX_AUTOMATIC_IMAGE_LIMIT = 12;

export function parseAutomaticImageLimit(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string" || value === "") return;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 && limit <= MAX_AUTOMATIC_IMAGE_LIMIT ? limit : undefined;
}
export function automaticImageLimit(preferences: Record<string, string> = {}): number {
  if (continuousRepairEnabled()) return CONTINUOUS_REPAIR_ATTEMPT_LIMIT;
  return parseAutomaticImageLimit(preferences[AUTOMATIC_IMAGE_LIMIT_KEY]) ?? DEFAULT_AUTOMATIC_IMAGE_LIMIT;
}

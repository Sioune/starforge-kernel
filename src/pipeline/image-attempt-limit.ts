import { getDrama, getEpisode, getShot } from "../domain.ts";
import { automaticImageLimit } from "../shared/automatic-image-limit.ts";

export function imageAttemptLimitForDrama(dramaId: string | null | undefined): number {
  return automaticImageLimit(dramaId ? getDrama(dramaId)?.enginePreferences : undefined);
}
export function imageAttemptLimitForShot(shotId: string): number {
  const shot = getShot(shotId);
  return imageAttemptLimitForDrama(shot ? getEpisode(shot.episodeId)?.dramaId : undefined);
}

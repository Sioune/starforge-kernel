import { fromJson } from "../db.ts";
import type { Shot } from "../domain.ts";

/** Authored story only. Generated prompts and review advice are not identity evidence. */
export function confirmedAssetStory(shot: Shot): string {
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  return JSON.stringify({ description: shot.prompt,
    narrative: Object.fromEntries(["logline", "firstFrame", "beats", "lastFrame", "dialogue", "narration", "focusCharacters"]
      .filter(key => spec[key] !== undefined).map(key => [key, spec[key]])), focusCharacters: shot.focusCharacters });
}

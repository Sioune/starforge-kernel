/** Render the same filters used by assembly into reviewable clips, without a database or AI calls. */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { recapTemplate } from "../src/shared/recap-template.ts";
import { recapPackagingFilters } from "../src/assembly/recap-template-render.ts";
import { FFMPEG_EXECUTABLE } from "../src/system-tools.ts";

const output = resolve(process.argv[2] || "output/recap-templates-v2");
mkdirSync(output, { recursive: true });
const thumbnails = process.argv.includes("--web-thumbnails") ? resolve("web/public/recap-templates") : null;
if (thumbnails) mkdirSync(thumbnails, { recursive: true });
const render = (args: string[]) => {
  const result = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args],
    { encoding: "utf8", windowsHide: true, timeout: 90_000 });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr);
};
for (const id of ["scifi", "ancient"] as const) {
  for (const [aspect, width, height] of [["3x4", 720, 960], ["9x16", 720, 1280], ["16x9", 1280, 720]] as const) {
    for (const kind of ["recap", "preview"] as const) {
      const filters = recapPackagingFilters(recapTemplate(id), kind, { width, height, fps: 24 })!;
      const clip = join(output, `${id}-${kind}-${aspect}.mp4`);
      render(["-loop", "1", "-i", filters.backgroundPath, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
        "-vf", `${filters.background},${filters.card}`, "-t", String(filters.seconds), "-c:v", "libx264", "-crf", "18",
        "-c:a", "aac", "-movflags", "+faststart", clip]);
      render(["-ss", "0.45", "-i", clip, "-frames:v", "1", join(output, `${id}-${kind}-${aspect}.png`)]);
      if (aspect === "3x4" && thumbnails) render(["-ss", "0.45", "-i", clip, "-vf", "scale=480:640", "-frames:v", "1",
        "-c:v", "libwebp", "-quality", "86", join(thumbnails, `${id}-${kind}-v2.webp`)]);
      console.log(clip);
    }
  }
}

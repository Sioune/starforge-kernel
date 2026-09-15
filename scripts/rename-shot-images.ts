import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { all, ASSET_DIR, get, run } from "../src/db.ts";
import { getDrama, getEpisode, getShot } from "../src/domain.ts";
import { buildShotMediaPath } from "../src/assets/shot-media-naming.ts";

const rows = all<{
  id: string; job_id: string | null; shot_id: string; path: string;
  sha256: string; created_at: string;
}>(
  "SELECT id, job_id, shot_id, path, sha256, created_at FROM assets WHERE shot_id IS NOT NULL AND kind = 'image' ORDER BY created_at",
);

let renamed = 0;
let skipped = 0;
for (const asset of rows) {
  if (asset.path.includes(`${join("", "shot-media")}`)) {
    skipped += 1;
    continue;
  }
  const shot = getShot(asset.shot_id);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!shot || !episode || !drama || !existsSync(asset.path)) {
    skipped += 1;
    continue;
  }

  const destination = buildShotMediaPath({
    assetDir: ASSET_DIR,
    dramaId: drama.id,
    dramaTitle: drama.title,
    seasonNo: episode.seasonNo,
    episodeCode: episode.code,
    shotCode: shot.code,
    assetType: "KF",
    createdAt: asset.created_at,
    sha256: asset.sha256,
    assetId: asset.id,
    path: asset.path,
  });
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination)) {
    skipped += 1;
    continue;
  }
  renameSync(asset.path, destination);
  run("UPDATE assets SET path = ? WHERE id = ?", destination, asset.id);

  if (asset.job_id) {
    const job = get<{ output_json: string | null }>("SELECT output_json FROM jobs WHERE id = ?", asset.job_id);
    if (job?.output_json) {
      try {
        const output = JSON.parse(job.output_json) as Record<string, unknown>;
        if (output.path === asset.path) {
          output.path = destination;
          output.originalPath = asset.path;
          run("UPDATE jobs SET output_json = ? WHERE id = ?", JSON.stringify(output), asset.job_id);
        }
      } catch {
        // 任务历史 JSON 损坏不影响图片本身的重命名。
      }
    }
  }
  renamed += 1;
  console.log(`${asset.id}: ${asset.path} -> ${destination}`);
}

console.log(JSON.stringify({ renamed, skipped, total: rows.length }, null, 2));

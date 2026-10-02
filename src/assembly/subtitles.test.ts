import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-subtitle-rebind-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db, get, run } = await import("../db.ts");
const { getAssemblySubtitleTrack, queueAssemblySubtitleRender } = await import("./subtitles.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("queues adjusted subtitles against the latest master without regenerating the cue track", async () => {
  const now = new Date().toISOString();
  const currentEdl = JSON.stringify({ version: 1, clips: [] });
  const currentEdlHash = createHash("sha256").update(currentEdl).digest("hex");
  const oldMaster = join(testDataDir, "old-master.mp4");
  const currentMaster = join(testDataDir, "current-master.mp4");
  writeFileSync(oldMaster, "old");
  writeFileSync(currentMaster, "current");
  const cues = [{
    id: "cue_adjusted",
    kind: "dialogue",
    speaker: "林见星",
    text: "已经人工同步好的字幕",
    startMs: 1250,
    endMs: 3100,
    shotId: "shot_source",
    shotCode: "SH001",
  }];

  run("INSERT INTO dramas (id,title,created_at,updated_at) VALUES (?,?,?,?)", "dra_subtitle", "字幕测试", now, now);
  run(
    "INSERT INTO episodes (id,drama_id,code,title,ord,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    "eps_subtitle", "dra_subtitle", "E26", "字幕测试集", 26, now, now,
  );
  run(
    "INSERT INTO assemblies (id,episode_id,title,status,edl_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    "asm_subtitle", "eps_subtitle", "E26 总装", "rendered", currentEdl, now, now,
  );
  run(
    `INSERT INTO assembly_renders (id,assembly_id,status,output_path,duration_ms,source_edl_hash,created_at,finished_at)
     VALUES (?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?)`,
    "rnd_old", "asm_subtitle", "succeeded", oldMaster, 5000, "old-edl-hash", now, now,
    "rnd_current", "asm_subtitle", "succeeded", currentMaster, 5000, currentEdlHash, now, now,
  );
  run(
    `INSERT INTO assembly_subtitle_tracks
       (id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    "str_adjusted", "asm_subtitle", "rnd_old", "old-edl-hash", "draft", JSON.stringify(cues), "{}", now, now,
  );
  // This fixture explicitly represents a current-version completed master.
  const { assemblyRenderInputVersion } = await import("./render-input-version.ts");
  run("UPDATE assembly_renders SET source_input_version=? WHERE id='rnd_current'", assemblyRenderInputVersion("asm_subtitle"));

  assert.equal(getAssemblySubtitleTrack("asm_subtitle")?.stale, true);
  const queued = queueAssemblySubtitleRender("asm_subtitle");
  assert.equal(queued.ok, true);
  if (!queued.ok) return;
  assert.equal(queued.track.status, "queued");
  assert.equal(queued.track.stale, false);
  assert.equal(queued.track.sourceRenderId, "rnd_current");
  assert.equal(queued.track.cues[0]?.text, "已经人工同步好的字幕");
  assert.equal(queued.track.cues[0]?.startMs, 1250);
  const stored = get<{ source_render_id: string; source_edl_hash: string }>(
    "SELECT source_render_id,source_edl_hash FROM assembly_subtitle_tracks WHERE id=?",
    "str_adjusted",
  );
  assert.equal(stored?.source_render_id, "rnd_current");
  assert.equal(stored?.source_edl_hash, currentEdlHash);
});

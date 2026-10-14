import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-distribution-feed-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = join(directory, "posters");
const { db } = await import("../db.ts");
const { listDistributionTaskSummaries, listDistributionTasks, getDistributionTask } = await import("./distribution.ts");
const { api } = await import("../api.ts");
const stamp = new Date().toISOString();
for (const suffix of ["a", "b"]) {
  db.prepare("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)").run(`dra_feed_${suffix}`, `剧${suffix}`, stamp, stamp);
  db.prepare("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,'E01','剧集',1,?,?)").run(`eps_feed_${suffix}`, `dra_feed_${suffix}`, stamp, stamp);
  db.prepare("INSERT INTO assemblies(id,episode_id,title,delivery_mode,include_bgm,include_preview,created_at,updated_at) VALUES(?,?,'总装','upscale',0,0,?,?)").run(`asm_feed_${suffix}`, `eps_feed_${suffix}`, stamp, stamp);
  db.prepare("INSERT INTO assembly_renders(id,assembly_id,status,output_path,created_at) VALUES(?,?,'succeeded',?,?)").run(`rnd_feed_${suffix}`, `asm_feed_${suffix}`, join(directory, "missing.mp4"), stamp);
  for (const [index, platform] of ["douyin", "bilibili", "kuaishou"].entries()) {
    db.prepare(`INSERT INTO distribution_tasks(id,drama_id,platform,render_id,status,cover_path,cover_landscape_path,browser_json,priority,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?, ?,?,?,?)`).run(`dst_feed_${suffix}_${index}`, `dra_feed_${suffix}`, platform, `rnd_feed_${suffix}`,
      index === 0 ? "published" : "cancelled", join(directory, "missing.png"), null,
      JSON.stringify({ privateBrowserEvidence: "do-not-return".repeat(1000) }), index === 1 ? 1 : 0, stamp, stamp);
  }
}
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("notification summaries preserve cross-project status and pinning without browser history or validation claims", () => {
  const before = db.prepare("SELECT total_changes() n").get();
  const tasks = listDistributionTaskSummaries();
  assert.equal(tasks.length, 6); assert.equal(new Set(tasks.map(task => task.dramaId)).size, 2);
  assert(tasks.every(task => task.coverBound && !task.coverLandscapeBound));
  assert.equal(tasks.filter(task => task.pinned).length, 2);
  const json = JSON.stringify(tasks);
  assert(!json.includes("privateBrowserEvidence"));
  assert(tasks.every(task => !("cover" in task) && !("media" in task) && !("browser" in task)));
  assert.deepEqual(db.prepare("SELECT total_changes() n").get(), before);
});

test("summary filters and limits operate in SQL and cannot grant formal publication readiness", async () => {
  assert.equal(listDistributionTaskSummaries({ dramaId: "dra_feed_a", platform: "douyin", status: "published" }).length, 1);
  assert.equal(listDistributionTaskSummaries({ limit: 1 }).length, 1);
  assert.equal(getDistributionTask("dst_feed_a_0")?.media.exists, false);
  const response = await api.request("/distribution/tasks?view=summary&dramaId=dra_feed_a");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.tasks.length, 3); assert(body.tasks.every((task: { view: string }) => task.view === "summary"));
  assert.equal(db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
});

test("full list and explicit detail retain fresh readiness and poster validation", () => {
  const tasks = listDistributionTasks("dra_feed_a");
  assert.equal(tasks.length, 3);
  assert(tasks.every(task => task.media.exists === false && task.cover?.exists === false && task.cover?.valid === false));
  for (const task of tasks) assert.deepEqual(task, getDistributionTask(task.id));
});

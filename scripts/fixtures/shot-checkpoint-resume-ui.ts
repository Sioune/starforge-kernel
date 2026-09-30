// Owned disposable API/UI fixture. Workers and all outgoing generation disabled.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
const directory = mkdtempSync(join(tmpdir(), "starforge-single-shot-ui-"));
process.env.KERNEL_DATA_DIR = directory; process.env.KERNEL_MEDIA_RESOURCE_DB = join(directory, "media.sqlite");
for (const flag of ["BACKGROUND_AUTOMATION_ENABLED", "DISTRIBUTION_AUTOMATION_ENABLED", "JIMENG_AUTO_TAKEOVER"]) process.env["KERNEL_" + flag] = "0";
globalThis.fetch = async () => { throw Error("UI fixture forbids outgoing calls"); };
const { db, get, all, run, newId, toJson } = await import("../../src/db.ts");
const { createDrama, createEpisode, createShot } = await import("../../src/domain.ts");
(await import("../../src/providers/seed.ts")).seedProfilesIfEmpty();
const { startEpisodePipeline, getEpisodePipeline } = await import("../../src/pipeline/episode-pipeline.ts");
const { api } = await import("../../src/api.ts");
const drama = createDrama({ title: "单镜续跑验收" });
const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "原检查点不牵连其他镜头" });
const shots = Array.from({ length: 8 }, (_, i) => createShot({ episodeId: episode.id, code: `SH00${i + 1}`, title: "静止空景", prompt: "室内静止空景" }));
const pipeline = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", autoReviewEnabled: false })!;
run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), pipeline.id);
getEpisodePipeline(episode.id, true);
const stamp = "2026-10-01T00:00:00.000Z";
shots.forEach((shot, i) => run(`INSERT INTO episode_shot_pipelines
  (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,error_json,created_at,updated_at)
  VALUES(?,?,?,?,?,?,?,?,?,0.4,'原检查点','{"code":"ORIGINAL_BLOCK","message":"需修复原问题"}',?,?)`, newId("spipe"), pipeline.id, shot.id, episode.id, pipeline.runId,
  ["paused", "attention", "attention", "running", "completed", "paused", "cancelled", "attention"][i],
  i === 0 || i === 5 ? "keyframe-review" : "generate-keyframes", toJson(pipeline.config),
  toJson({ marker: shot.code, keyframeRemediationAttempts: { [shot.id]: { attempts: 2 } } }), stamp, stamp));
const targetId = shots[2].id;
const writes: Array<{ path: string; body: unknown }> = [];
let control = "";
const app = new Hono();
app.get("/fixture/state", c => c.json({ directory, episodeId: episode.id, shotId: targetId, runId: pipeline.runId, writes,
  parent: get("SELECT * FROM episode_pipelines WHERE id=?", pipeline.id),
  children: all("SELECT * FROM episode_shot_pipelines ORDER BY scope_shot_id"), jobs: get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n }));
app.post("/fixture/control", async c => {
  control = (await c.req.json()).outcome;
  if (control === "pause") run("UPDATE episode_pipelines SET status='paused' WHERE id=?", pipeline.id);
  return c.json({ ok: true });
});
app.use("/api/*", async (c, next) => {
  if (["GET", "HEAD"].includes(c.req.method)) return next();
  const body = await c.req.json(); writes.push({ path: c.req.path, body });
  if (c.req.method !== "POST" || c.req.path !== `/api/episodes/${episode.id}/pipeline/shots/${targetId}/resume`)
    return c.json({ ok: false, error: { code: "FIXTURE_NO_OTHER_WRITES", message: "Only the one fixture checkpoint may resume" } }, 409);
  const outcome = control; control = "";
  if (outcome === "failure") return c.json({ ok: false, error: { code: "FIXTURE_FAILED", message: "单镜续跑测试失败，请重试" } }, 500);
  if (outcome === "stale") run("UPDATE episode_shot_pipelines SET updated_at='2026-10-01T00:01:00.000Z' WHERE scope_shot_id=?", targetId);
  return next();
});
app.route("/api", api);
const web = resolve(import.meta.dirname, "../../dist/web");
app.use("/*", serveStatic({ root: web })); app.get("*", serveStatic({ path: join(web, "index.html") }));
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 8896 });
console.log(JSON.stringify({ directory, url: "http://127.0.0.1:8896" }));
process.on("SIGINT", () => server.close(() => { db.close(); process.exit(0); }));

// Disposable real-API fixture. No production database, worker, model or user browser.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
const directory = mkdtempSync(join(tmpdir(), "starforge-project-ui-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_MEDIA_RESOURCE_DB = join(directory, "media.sqlite");
for (const flag of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[flag] = "0";
globalThis.fetch = async () => { throw new Error("UI fixture forbids outgoing calls"); };
const { db, get, all } = await import("../../src/db.ts");
const { createDrama, createEpisode, createShot } = await import("../../src/domain.ts");
const { createAssetItem } = await import("../../src/assets/asset-items.ts");
(await import("../../src/providers/seed.ts")).seedProfilesIfEmpty();
const { api } = await import("../../src/api.ts");
const a = createDrama({ title: "配置隔离 A", enginePreferences: { automationMode: "codex",
  "kernel.engine.pipeline.text": "text-deepseek", "kernel.engine.episode-resplit.text": "text-deepseek",
  "kernel.engine.pipeline.jimeng-model": "Seedance 2.5 (样片模式)" } });
const b = createDrama({ title: "配置隔离 B", enginePreferences: { automationMode: "codex",
  "kernel.engine.pipeline.jimeng-model": "Seedance 2.0 mini" } });
const missing = createDrama({ title: "缺省配置 C", enginePreferences: {} });
const episode = createEpisode({ dramaId: a.id, code: "E01", title: "只读配置验收" });
const shot = createShot({ episodeId: episode.id, code: "SH001", title: "静止空景", prompt: "庭院静止空景。" });
const item = createAssetItem({ dramaId: a.id, kind: "prop", entityCode: "LAMP", entityName: "灯盏",
  title: "只读灯盏", itemType: "prop-master", prompt: "古风灯盏。" });
for (let index = 0; index < 2000; index++) createAssetItem({ dramaId: a.id, kind: "prop",
  entityCode: `LOAD-${index}`, entityName: `负载道具-${index}`, title: `负载道具-${index}`, itemType: "prop-master" });
const writes: Array<{ method: string; path: string; body: unknown }> = [];
let control: { dramaId: string; outcome: string; release?: () => void } | undefined;
const app = new Hono();
app.get("/fixture/state", c => c.json({ directory, a: a.id, b: b.id, c: missing.id, episodeId: episode.id, shotId: shot.id, itemId: item.id,
  writes, jobs: get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n,
  dramas: all<{ id: string; engine_preferences_json: string }>("SELECT id,engine_preferences_json FROM dramas ORDER BY id") }));
app.post("/fixture/control", async c => { control = await c.req.json(); return c.json({ ok: true }); });
app.post("/fixture/release", c => { control?.release?.(); return c.json({ ok: true }); });
app.use("/api/*", async (c, next) => {
  if (["GET", "HEAD"].includes(c.req.method)) return next();
  writes.push({ method: c.req.method, path: c.req.path, body: await c.req.json() });
  const match = c.req.path.match(/^\/api\/dramas\/([^/]+)\/(engine-preferences|automation-mode)$/);
  if (c.req.method !== "PATCH" || !match || ![a.id, b.id, missing.id].includes(match[1]))
    return c.json({ ok: false, error: { code: "FIXTURE_NO_GENERATION", message: "Only explicit fixture preferences may be saved" } }, 409);
  const delayed = control?.dramaId === match[1] ? control : undefined;
  if (delayed?.outcome === "failure") {
    await new Promise<void>(resolve => { delayed.release = resolve; });
    control = undefined;
    return c.json({ ok: false, error: { code: "FIXTURE_SAVE_FAILED", message: "Deliberate save failure" } }, 500);
  }
  await next();
  if (delayed) { await new Promise<void>(resolve => { delayed.release = resolve; }); control = undefined; }
});
app.route("/api", api);
const web = resolve(import.meta.dirname, "../../dist/web");
app.use("/*", serveStatic({ root: web }));
app.get("*", serveStatic({ path: join(web, "index.html") }));
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 8897 });
console.log(JSON.stringify({ directory, url: "http://127.0.0.1:8897", a: a.id, b: b.id, c: missing.id }));
process.on("SIGINT", () => server.close(() => { db.close(); process.exit(0); }));

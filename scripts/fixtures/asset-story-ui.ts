// Manual browser acceptance fixture. Fresh isolated DB; no workers, no model
// calls, no real generation. Run after build:web; loopback port only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
const directory = mkdtempSync(join(tmpdir(), "starforge-story-ui-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_MEDIA_RESOURCE_DB = join(directory, "media.sqlite");
process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED = "0";
process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED = "0";
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "0";
globalThis.fetch = async () => { throw new Error("UI fixture forbids outgoing network"); };
const { db, get } = await import("../../src/db.ts");
const { createDrama, createEpisode, createShot } = await import("../../src/domain.ts");
const { createAssetItem, approveAssetDesignBrief } = await import("../../src/assets/asset-items.ts");
const { addShotAssetRef } = await import("../../src/assets/shot-refs.ts");
const { propAssetPreparationIssue } = await import("../../src/shots/prop-continuity.ts");
(await import("../../src/providers/seed.ts")).seedProfilesIfEmpty();
const { api } = await import("../../src/api.ts");
const drama = createDrama({ title: "隔离验收：人工确认入口", enginePreferences: { automationMode: "codex" } });
const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "道具检查" });
const shot = createShot({ episodeId: episode.id, code: "SH007", title: "开匣", prompt: "苏昭宁拿出钥匙。" });
const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "KEY", entityName: "木匣钥匙", itemType: "prop-master", title: "木匣钥匙形制锚点", prompt: "古风木匣配套钥匙" });
// This acceptance starts at the candidate-generation step, after brief approval.
// Use the actual domain transition on this disposable fixture, without a model.
approveAssetDesignBrief(item.id, { prompt: item.prompt, profileLabel: "隔离测试设定" }, { approvedBy: "browser-test-fixture" });
const app = new Hono();
app.post("/fixture/mount", c => { addShotAssetRef({ shotId: shot.id, itemId: item.id }); return c.json({ ok: true }); });
app.get("/fixture/state", c => c.json({ directory, itemId: item.id, shotId: shot.id,
  jobs: get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n,
  decisions: get<{ n: number }>("SELECT COUNT(*) n FROM shot_prop_continuity_decisions")!.n,
  issue: propAssetPreparationIssue(item.id) }));
app.use("/api/*", async (c, next) => {
  const path = c.req.path;
  if (["GET", "HEAD"].includes(c.req.method)) return next();
  if (path === `/api/shots/${shot.id}/prop-continuity/approval`) return next();
  if (path === `/api/asset-items/${item.id}/generate` && propAssetPreparationIssue(item.id)) return next();
  return c.json({ ok: false, error: { code: "FIXTURE_NO_GENERATION", message: "隔离验收禁止生成或其他写操作" } }, 409);
});
app.route("/api", api);
const web = resolve(import.meta.dirname, "../../dist/web");
app.use("/*", serveStatic({ root: web }));
app.get("*", serveStatic({ path: join(web, "index.html") }));
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 8896 });
console.log(JSON.stringify({ directory, url: `http://127.0.0.1:8896/#/asset/${item.id}`, itemId: item.id, shotId: shot.id }));
process.on("SIGINT", () => server.close(() => { db.close(); process.exit(0); }));

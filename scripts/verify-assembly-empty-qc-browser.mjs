// Isolated browser and static server; only GET requests reach the production API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join, extname, sep } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(pathToFileURL(process.env.STARFORGE_TEST_PLAYWRIGHT).href);
const root = resolve("dist/web");
let origin;
const apiOrigin = "http://127.0.0.1:8788", id = "asm_gEuAfYjW";
const output = resolve(process.argv[2] ?? "browser-acceptance/assembly-empty-qc");
await mkdir(output, { recursive: true });
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, `.${new URL(req.url, origin).pathname === "/" ? "/index.html" : new URL(req.url, origin).pathname}`);
    if (!path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
    const bytes = await readFile(path);
    res.setHeader("Content-Type", ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css" })[extname(path)] ?? "application/octet-stream");
    res.end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise((done, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    origin = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.STARFORGE_TEST_CHROMIUM });
const errors = [], blockedWrites = [];
let report = {};
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (req.method() !== "GET") {
      blockedWrites.push({ method: req.method(), path: url.pathname });
      return route.fulfill({ status: 403, json: { ok: false, error: { code: "TEST_READ_ONLY", message: "只读验收" } } });
    }
    if (["media", "image", "video"].includes(req.resourceType())) return route.abort();
    const response = await fetch(apiOrigin + url.pathname + url.search);
    const body = await response.json();
    if (url.pathname === `/api/assemblies/${id}`) body.assembly.qc = report;
    return route.fulfill({ status: response.status, json: body });
  });
  await page.goto(`${origin}/#/assembly/${id}`);
  await page.getByText("当前剪辑尚无有效 QC 报告，请运行 QC 检查。", { exact: true }).waitFor();
  assert.equal(await page.getByText("当前页面加载失败，系统没有退出", { exact: true }).count(), 0);
  await page.screenshot({ path: join(output, "empty-qc.png"), fullPage: true });
  report = { ok: false, generatedAt: new Date().toISOString(), totalDurationMs: 0, clipCount: 0,
    missingShots: [], issues: [{ level: "error", code: "MISSING_SHOT", message: "验收：原有缺失素材错误应保持可见" }] };
  await page.reload();
  await page.getByText("• 验收：原有缺失素材错误应保持可见", { exact: true }).waitFor();
  assert.equal(await page.getByText("当前页面加载失败，系统没有退出", { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  const result = { passed: true, assemblyId: id, pageErrors: errors, blockedWrites,
    checks: ["legacy empty report loads", "unreviewed state stays explicit", "valid failure remains visible"], checkedAt: new Date().toISOString() };
  await writeFile(join(output, "result.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally { await browser.close(); await new Promise(r => server.close(r)); }

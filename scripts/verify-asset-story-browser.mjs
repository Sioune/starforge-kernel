// A software integration test with a fresh headless browser. It never attaches
// to a user's browser, profile, desktop, production API, or external service.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT;
if (!runtime) throw new Error("Set STARFORGE_TEST_PLAYWRIGHT to the installed Playwright index.mjs");
const { chromium } = await import(pathToFileURL(resolve(runtime)).href);
const origin = "http://127.0.0.1:8896";
const initial = await (await fetch(`${origin}/fixture/state`)).json();
assert.equal(initial.jobs, 0);
assert.equal(initial.decisions, 0);
assert.equal(initial.issue, null);
const output = resolve(process.argv[2] ?? join(initial.directory, "browser-acceptance"));
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true,
  ...(process.env.STARFORGE_TEST_CHROMIUM ? { executablePath: resolve(process.env.STARFORGE_TEST_CHROMIUM) } : {}) });
const errors = [], writes = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", request => {
    if (!["GET", "HEAD"].includes(request.method())) writes.push({ method: request.method(), url: request.url() });
  });
  await page.goto(`${origin}/#/asset/${initial.itemId}`);
  await page.getByRole("heading", { name: "木匣钥匙形制锚点", exact: true }).waitFor();
  const approval = page.getByRole("button", { name: "人工特批 SH007，按当前方案继续", exact: true });
  assert.equal(await approval.count(), 0, "Unreferenced root asset has no invented shot target");
  const generation = page.getByRole("button", { name: "Codex 生成候选", exact: true });
  await generation.waitFor();
  await page.waitForFunction(() => Array.from(document.querySelectorAll("button")).some(button => button.textContent === "Codex 生成候选" && !button.disabled));
  assert.equal(await generation.isEnabled(), true);
  await page.screenshot({ path: join(output, "01-before-mount.png"), fullPage: true });

  // The user has already opened the page when a background operation mounts
  // this prop. Do not reload the page before pressing the generation button.
  const mount = await fetch(`${origin}/fixture/mount`, { method: "POST" });
  assert.equal(mount.status, 200);
  const blocked = page.waitForResponse(response => response.url() === `${origin}/api/asset-items/${initial.itemId}/generate`);
  await generation.click();
  assert.equal((await blocked).status(), 409);
  await approval.waitFor();
  assert.equal(await approval.isEnabled(), true, "The error must leave an actionable manual control");
  await approval.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "02-blocked-with-control.png"), fullPage: true });

  // Verify refreshing/approving does not discard a manual draft, and that
  // confirmation is available without first saving aliases or prompt changes.
  const draft = "浏览器验收草稿：钥匙材质待人工微调";
  const promptInput = page.locator("label.asset-prompt-field").filter({ has: page.getByText("正向生图提示词", { exact: true }) }).locator("textarea");
  await promptInput.fill(draft);
  await approval.click();
  await page.getByText("SH007 已人工特批，道具剧情检查已解除。请使用下方生成按钮继续；本次确认未提交生图。", { exact: true }).waitFor();
  assert.equal(await promptInput.inputValue(), draft);
  assert.equal(await approval.isEnabled(), true);
  await page.getByRole("button", { name: "重新检查当前状态", exact: true }).click();
  await page.getByText("当前资产准备检查没有拦截；仍可在这里查看关联分镜并人工裁定，无需通过填写别名来解锁。", { exact: true }).waitFor();
  assert.equal(await promptInput.inputValue(), draft);
  await approval.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "03-approved-draft-preserved.png"), fullPage: true });
  const final = await (await fetch(`${origin}/fixture/state`)).json();
  assert.equal(final.jobs, 0, "Manual confirmation must not submit generation");
  assert.equal(final.decisions, 1);
  assert.equal(final.issue, null);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ observedWrites: writes }));
  // The current app shell also attempts one default-engine initialization.
  // The fixture denies that write; retain it as a separate page-read finding.
  // No other writes are allowed to escape this exact assertion.
  assert.equal(writes.length, 3);
  assert.equal(writes[0].method, "PATCH");
  assert.match(writes[0].url, /^http:\/\/127\.0\.0\.1:8896\/api\/dramas\/dra_[A-Za-z0-9_-]+\/engine-preferences$/u);
  assert.equal(writes[1].url, `${origin}/api/asset-items/${initial.itemId}/generate`);
  assert.equal(writes[2].url, `${origin}/api/shots/${initial.shotId}/prop-continuity/approval`);
  const evidence = { verifiedAt: new Date().toISOString(), passed: true, initial, final, writes, pageErrors: errors,
    checks: ["stale initial GET", "409 reveals exact enabled approval", "manual approval with unsaved draft", "refresh preserves draft", "zero generation jobs"],
    separateFinding: "App shell default-engine PATCH on page open; fixture refused it. Track under page-read acceptance.", output };
  await writeFile(join(output, "result.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally { await browser.close(); }

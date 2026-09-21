import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const playwrightPath = process.env.KERNEL_PLAYWRIGHT_PATH
  ?? join(process.env.USERPROFILE || "C:\\Users\\赵元章", "node_modules", "playwright-core", "index.js");
if (!existsSync(playwrightPath)) {
  throw new Error(`缺少浏览器只读审计运行时：${playwrightPath}`);
}
const playwrightModule = await import(pathToFileURL(playwrightPath).href);
const { chromium } = playwrightModule.default ?? playwrightModule;
if (!chromium?.connectOverCDP) {
  throw new Error(`浏览器只读审计运行时缺少 chromium.connectOverCDP：${playwrightPath}`);
}

const platforms = {
  kuaishou: {
    port: 9330,
    url: "https://cp.kuaishou.com/article/manage/video",
  },
  douyin: {
    port: 9350,
    url: "https://creator.douyin.com/creator-micro/content/manage",
  },
  bilibili: {
    port: 9360,
    url: "https://member.bilibili.com/platform/upload-manager/article",
  },
};

function parseArgs() {
  const result = {};
  for (let index = 2; index < process.argv.length; index += 1) {
    if (!process.argv[index].startsWith("--")) continue;
    const key = process.argv[index].slice(2);
    result[key] = process.argv[index + 1] && !process.argv[index + 1].startsWith("--")
      ? process.argv[++index]
      : "1";
  }
  return result;
}

function safeName(value) {
  return value.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "audit";
}

async function auditPlatform(name, config, queries, outputDir) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${config.port}`);
  try {
    const context = browser.contexts()[0];
    if (!context) throw new Error(`${name} CDP 浏览器没有可用 context`);
    const pages = context.pages();
    const page = pages[0] ?? await context.newPage();
    await page.goto(config.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(4_000);
    for (let index = 0; index < 3; index += 1) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(1_000);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const lines = bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const matchingLines = lines.filter((line) => queries.some((query) => line.includes(query)));
    const links = await page.locator("a").evaluateAll((anchors) => anchors.map((anchor) => ({
      text: (anchor.textContent || "").replace(/\s+/g, " ").trim(),
      href: anchor.href || "",
    })).filter((item) => item.text || item.href));
    const matchingLinks = links.filter((item) => queries.some((query) => item.text.includes(query)) || /\/video\/(?:BV|av)/i.test(item.href));
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const screenshotPath = join(outputDir, `${safeName(name)}-${stamp}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => null);
    return {
      platform: name,
      requestedUrl: config.url,
      pageUrl: page.url(),
      title: await page.title(),
      loginRequired: /登录|扫码登录|手机号登录/.test(bodyText) && !/作品管理|内容管理|稿件管理|笔记管理/.test(bodyText),
      matchingLines: [...new Set(matchingLines)].slice(0, 200),
      matchingLinks: matchingLinks.slice(0, 100),
      bodyPreview: lines.slice(0, 120),
      screenshotPath,
      auditedAt: new Date().toISOString(),
    };
  } finally {
    await browser.close();
  }
}

const args = parseArgs();
if (args["check-runtime"] === "1") {
  console.log(`Distribution audit runtime available: ${playwrightPath}`);
  process.exit(0);
}
if (args.platform === "xiaohongshu") {
  throw new Error("小红书已改为人工辅助发行，禁止通过审计脚本访问平台判断发布结果；请在发行中心人工反馈。");
}
const selected = args.platform && args.platform !== "all" ? [args.platform] : Object.keys(platforms);
for (const name of selected) {
  if (!platforms[name]) throw new Error(`未知平台：${name}`);
}
const queries = String(args.query || "E18,E17,E16,E15,E14,E13,E07,E06,E05,E04,E03")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const outputDir = join(process.cwd(), "logs", "distribution", "readonly-audit");
mkdirSync(outputDir, { recursive: true });

const results = [];
for (const name of selected) {
  try {
    results.push(await auditPlatform(name, platforms[name], queries, outputDir));
  } catch (error) {
    results.push({ platform: name, error: error instanceof Error ? error.message : String(error), auditedAt: new Date().toISOString() });
  }
}
console.log(JSON.stringify({ ok: results.every((item) => !item.error), queries, results }, null, 2));

/**
 * 星火内核 · 即梦素材库维护脚本
 *
 * 用途：列出/清理「我上传的」里本系统生成的参考图（NN-reference.jpg 形式），
 * 避免逐镜参考图长期堆积（平台按内容去重且只保留最近 24 条，旧条目会被自动淘汰）。
 *
 * 用法：
 *   node scripts/cleanup-jimeng-library.mjs                       # 只列清单（默认 dry-run）
 *   node scripts/cleanup-jimeng-library.mjs --confirm             # 删除匹配项
 *   node scripts/cleanup-jimeng-library.mjs --confirm --name 01-reference.jpg
 *   node scripts/cleanup-jimeng-library.mjs --cdp http://127.0.0.1:9223
 *
 * 只操作文件名形如 `NN-reference.jpg` 的素材；角色/道具等锚点图不会被删除。
 * 删除仅影响「我上传的」历史；已加入输入框的参考素材和已提交任务不受影响（平台提示）。
 */
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--') ? process.argv[index + 1] : fallback;
};
const cdp = arg('--cdp', 'http://127.0.0.1:9222');
const confirm = process.argv.includes('--confirm');
const onlyName = arg('--name', '');
const pattern = /^\d+-reference\.jpg$/iu;

const playwrightPath = 'C:/Users/赵元章/node_modules/playwright-core/index.js';
if (!existsSync(playwrightPath)) throw new Error(`找不到 playwright-core：${playwrightPath}`);
const { default: playwright } = await import(pathToFileURL(playwrightPath).href);
const { readLibraryCards, removeLibraryMaterials } = await import(
  pathToFileURL(resolve(ROOT, 'tools/jimeng/scripts/reference-upload.mjs')).href);

const browser = await playwright.chromium.connectOverCDP(cdp);
const context = browser.contexts()[0];
const page = context.pages().find(candidate => candidate.url().includes('jimeng.jianying.com')) ?? context.pages()[0];
if (!page) throw new Error('接管浏览器里没有即梦页面');

const scope = page.locator('[data-content-generator-references="true"]:visible');
if (await scope.count() !== 1) {
  await page.goto('https://jimeng.jianying.com/ai-tool/generate', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(2500);
  const create = page.getByRole('button', { name: '创作', exact: true }).and(page.locator(':visible'));
  if (await create.count() === 1) { await create.first().click({ timeout: 10000, noWaitAfter: true }); await page.waitForTimeout(3000); }
}
const trigger = page.locator('[data-content-generator-references="true"]:visible [role="button"][aria-label="资产库"]:visible');
if (await trigger.count() !== 1) throw new Error('未唯一定位素材库入口（请确认接管页面为创作页）');
if (await trigger.getAttribute('aria-expanded') !== 'true') { await trigger.click({ timeout: 15000 }); await page.waitForTimeout(2500); }
const dialog = page.locator('[role="dialog"]:visible').last();
const matches = cards => cards.filter(card => pattern.test(card.name) && (!onlyName || card.name === onlyName));
if (!confirm) {
  const cards = await readLibraryCards(dialog);
  const targets = matches(cards);
  console.log(JSON.stringify({
    cdp, dryRun: true, rendered: cards.length, matched: targets.length,
    names: [...new Set(targets.map(card => card.name))].sort(),
  }, null, 2));
} else {
  // The dialog only renders one page of cards, so delete page by page and reopen
  // the panel after each round until nothing matches or the safety cap is hit.
  let removedTotal = 0, skippedTotal = 0, rounds = 0;
  for (; rounds < 10; rounds++) {
    const cards = await readLibraryCards(dialog);
    const targets = matches(cards);
    if (!targets.length) break;
    const result = await removeLibraryMaterials(page, targets.map(card => ({ assetId: card.assetId })));
    removedTotal += result.removed; skippedTotal += result.skipped;
    console.log(JSON.stringify({ round: rounds + 1, rendered: cards.length, matched: targets.length, ...result }));
    if (!result.removed) break;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(800);
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click({ timeout: 15000 });
    await page.waitForTimeout(2500);
  }
  console.log(JSON.stringify({ cleanup: { removed: removedTotal, skipped: skippedTotal, rounds } }, null, 2));
}
await page.keyboard.press('Escape').catch(() => {});
process.exit(0);

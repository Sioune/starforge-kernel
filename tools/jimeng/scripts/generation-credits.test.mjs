import test from 'node:test';
import assert from 'node:assert/strict';
import { readGenerationCreditInfo, requiredGenerationCredits } from './generation-credits.mjs';

test('生成费用不读取顶部16700积分广告、余额、历史费用；真正确认费用仍拦截', async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<header>每月增加16700积分，余额14000积分</header>
      <div class="actual-credits-history">1000</div>
      <div hidden data-create-mode-generator="active"><span class="actual-credits-hidden">2000</span></div>
      <div data-create-mode-generator="active"><span class="actual-credits-WhzVMI">108</span><span class="original-credits-DDo8lj">144</span></div>`);
    let info = await readGenerationCreditInfo(page);
    assert.equal(requiredGenerationCredits(info, { requirePrice: true }), 108);
    assert.deepEqual(info.originalCredits, [144]);
    await page.locator('[data-create-mode-generator="active"]:visible').evaluate(node => { node.style.display = 'contents'; });
    info = await readGenerationCreditInfo(page);
    assert.equal(requiredGenerationCredits(info, { requirePrice: true }), 108, 'zero-box display:contents marker still owns the visible actual price');
    await page.evaluate(() => {
      const other = document.createElement('div'); other.dataset.createModeGenerator = 'active'; other.style.display = 'contents';
      other.innerHTML = '<span class="actual-credits-other">108</span>'; document.body.append(other);
    });
    await assert.rejects(async () => requiredGenerationCredits(await readGenerationCreditInfo(page), { requirePrice: true }), /PRICE_UNCERTAIN/, 'two visible editors are ambiguous even if prices match');
    await page.locator('[class="actual-credits-other"]').evaluate(node => node.parentElement.remove());
    await page.evaluate(() => {
      const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
      dialog.innerHTML = '余额16700积分，本次需要450积分<button>确认生成</button>'; document.body.append(dialog);
    });
    info = await readGenerationCreditInfo(page);
    assert.equal(requiredGenerationCredits(info), 450);
    assert.ok(requiredGenerationCredits(info) > 300, 'real over-limit payment remains blocked');
    await page.locator('[class="actual-credits-WhzVMI"]').evaluate(node => node.parentElement.remove());
    await assert.rejects(async () => requiredGenerationCredits(await readGenerationCreditInfo(page), { requirePrice: true }), /PRICE_UNCERTAIN/);
  } finally { await browser.close(); }
});

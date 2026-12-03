/**
 * 即梦页面上的阻断弹窗处理。
 *
 * 站点会不定时弹出公告/推广/额度提示（`.lv-modal-wrapper`），它会拦截指针事件，
 * 导致"创作"入口、素材库、提交按钮全部点不动。这里统一在点击前清场，
 * 并对"遮罩仍在但按钮可点"的极端情况提供 JS 点击兜底。
 */

const MODAL_SELECTOR = '.lv-modal-wrapper:visible, [role="dialog"]:visible';

function visibleModals(page) {
  return page.locator(MODAL_SELECTOR);
}

async function safeCount(locator) {
  return locator.count().catch(() => 0);
}

async function tryClosers(modal) {
  const closers = [
    modal.locator('.lv-modal-close-icon').last(),
    modal.locator('[aria-label="关闭"]').last(),
    modal.locator('[class*="close-icon"]').last(),
    modal.getByRole('button', { name: /关闭|取消|知道了|稍后|以后再说|暂不/ }).last(),
  ];
  for (const closer of closers) {
    if (!(await safeCount(closer))) continue;
    if (!(await closer.isVisible().catch(() => false))) continue;
    await closer.click({ timeout: 2000, noWaitAfter: true }).catch(() => {});
    return true;
  }
  return false;
}

/** 返回是否已清空阻断弹窗。 */
export async function dismissBlockingModal(page, { timeoutMs = 8000, log = () => {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt++) {
    if (!(await safeCount(visibleModals(page)))) return true;
    const modal = visibleModals(page).last();
    const closed = await tryClosers(modal);
    if (!closed) {
      await page.keyboard.press('Escape').catch(() => {});
      // 兜底：点遮罩左上角空白处关闭（多数公告弹窗支持点击外部关闭）。
      await page.mouse.click(4, 4).catch(() => {});
    }
    await page.waitForTimeout(400);
    if (!(await safeCount(visibleModals(page)))) {
      log(`已关闭阻断弹窗（第 ${attempt + 1} 次尝试）`);
      return true;
    }
  }
  return (await safeCount(visibleModals(page))) === 0;
}

/**
 * 点击"创作"入口：先清弹窗，指针点击失败时用 JS 点击兜底。
 * 返回 'pointer' | 'javascript'，便于调用方记录处置方式。
 */
export async function clickThroughModal(page, target, { timeoutMs = 8000, label = '创作' } = {}) {
  await dismissBlockingModal(page, { timeoutMs: Math.min(timeoutMs, 6000) });
  try {
    await target.click({ timeout: timeoutMs, noWaitAfter: true });
    return 'pointer';
  } catch (error) {
    await dismissBlockingModal(page, { timeoutMs: 4000 });
    const handle = await target.elementHandle().catch(() => null);
    if (!handle) throw error;
    await handle.evaluate(element => element.click());
    console.log(`[即梦] ${label} 指针点击被拦截，已改用脚本点击`);
    return 'javascript';
  }
}

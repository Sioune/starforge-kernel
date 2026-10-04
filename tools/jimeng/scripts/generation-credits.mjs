// Only the active generator and its payment confirmation may quote this job's
// price. Membership promotions, account balance and historical cards cannot.
export async function readGenerationCreditInfo(page) {
  return page.evaluate(() => {
    const visible = element => {
      const box = element.getBoundingClientRect(), style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const text = element => String(element?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const number = element => /^\d+(?:\.\d+)?$/.test(text(element)) ? Number(text(element)) : null;
    // Jimeng's active transition marker uses display:contents: its own box is
    // zero-sized even while the toolbar and actual price are visibly rendered.
    const editors = [...document.querySelectorAll('[data-create-mode-generator="active"]')]
      .filter(editor => visible(editor) || (getComputedStyle(editor).display === 'contents'
        && [...editor.querySelectorAll('[class*="actual-credits-"]')].some(visible)));
    const prices = selector => editors.length === 1 ? [...editors[0].querySelectorAll(selector)].filter(visible).map(number).filter(n => n !== null) : [];
    const actual = prices('[class*="actual-credits-"]');
    const dialogs = [...document.querySelectorAll('[role="dialog"], [class*="modal-wrapper-"]')].filter(visible)
      .filter(dialog => [...dialog.querySelectorAll('button')].filter(visible).some(button => /^(确认生成|继续生成|立即生成|确认)$/.test(text(button))));
    const labelled = dialogs.flatMap(dialog => [...text(dialog).matchAll(/(?:需要|消耗|扣除|花费|支付|使用)\s*(\d+(?:\.\d+)?)\s*积分/g)].map(match => Number(match[1])));
    const dialogActual = dialogs.flatMap(dialog => [...dialog.querySelectorAll('[class*="actual-credits-"]')].filter(visible).map(number).filter(n => n !== null));
    return { actualCredits: [...new Set(actual)], originalCredits: [...new Set(prices('[class*="original-credits-"]'))],
      maxActualCredits: actual.length === 1 ? actual[0] : null,
      labelledCredits: [...new Set([...labelled, ...dialogActual])], dialogTexts: dialogs.map(text).map(value => value.slice(0, 200)),
      priceScope: 'active-generator-and-payment-dialog' };
  });
}

export function requiredGenerationCredits(info, { requirePrice = false } = {}) {
  if (requirePrice && info.maxActualCredits === null)
    throw new Error('JIMENG_CREDIT_PRICE_UNCERTAIN: 未唯一核验本次生成费用，拒绝付费提交');
  return Math.max(info.maxActualCredits ?? 0, ...info.labelledCredits, 0);
}

import { selectStaleLibraryAssets } from "./library-hygiene.mjs";
import { clickThroughModal } from "./modal-guard.mjs";
﻿// Only operate the unique visible composer. Never invoke private React callbacks
// or a native desktop dialog shared by the two independent browser workers.
export const REFERENCE_LAYOUT_VERSION = 'owned-reference-card-layout-v7';
export function matchUniqueLibraryFingerprints(local, remote, sources, distance, maxDistance = 96, minMargin = 10, requireReciprocal = false) {
  if (remote.length!==sources.length) return undefined;
  const result=[];
  for (const [localIndex, expected] of local.entries()) {
    const ranked=remote.map((value,index)=>({index,distance:distance(expected,value)})).sort((a,b)=>a.distance-b.distance);
    const best=ranked[0], next=ranked[1];
    if (!best || best.distance>maxDistance || (next && next.distance-best.distance<minMargin)) return undefined;
    if (requireReciprocal) {
      const reverse=local.map((value,index)=>({index,distance:distance(value,remote[best.index])})).sort((a,b)=>a.distance-b.distance);
      if (reverse[0]?.index!==localIndex || (reverse[1] && reverse[1].distance-reverse[0].distance<minMargin)) return undefined;
    }
    result.push(sources[best.index]);
  }
  return new Set(result).size===result.length ? result : undefined;
}
export async function referenceComposer(page) {
  const scope = page.locator('[data-content-generator-references="true"]:visible');
  if (await scope.count() !== 1) throw new Error('JIMENG_UPLOAD_SCOPE_UNCERTAIN: 未唯一定位当前可见参考图编辑器');
  return scope;
}

export async function expandReferencePanel(page, { isCurrent = async () => true } = {}) {
  const check = async () => { if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED'); };
  await check();
  const scope = await referenceComposer(page);
  // The stacked composer mounts only the first/last preview, not the full list.
  // First reveal its normal UI expand entry, then open the materials panel.
  if (await scope.getByRole('button', { name: '收起素材面板', exact: true }).and(page.locator(':visible')).count()) return;
  // Current editor exposes exactly one expander whose own label flips between
  // 查看全部 and 收起素材面板. It only exists once references are attached, so a
  // composer without references stays untouched.
  const expander = scope.locator('[data-reference-expander="true"]');
  if (await expander.count() === 1) {
    const label = String(await expander.getAttribute('aria-label') ?? '');
    if (label === '收起素材面板') return;
    if (label !== '查看全部') throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 附件展开入口含义不明，停止操作');
    await check();
    const activated = await expander.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (!element.isConnected || !rect.width || !rect.height || style.visibility === 'hidden'
        || style.display === 'none' || element.getAttribute('aria-disabled') === 'true') return false;
      element.click();
      return true;
    });
    if (!activated) throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 素材面板入口已变化，停止操作');
    await scope.getByRole('button', { name: '收起素材面板', exact: true })
      .waitFor({ state: 'visible', timeout: 8000 })
      .catch(() => { throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 完整素材面板未打开'); });
    await check();
    return;
  }
  const stacked = scope.locator('[class*="collapsed-more-entry-"]');
  const trigger = scope.locator('[class*="reference-group-hover-trigger-"]');
  let expand = scope.locator('[class*="expand-entry-"]');
  if (!await stacked.count() && !await expand.count()) return; // Empty or truly one attachment.
  if (!await expand.count()) {
    if (await trigger.count() !== 1) throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 附件展开入口不唯一');
    await check();
    await trigger.click({ timeout: 5000 });
  }
  expand = scope.locator('[class*="expand-entry-"]');
  if (await expand.count() > 1) throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 完整素材面板入口不唯一');
  await expand.waitFor({ state: 'visible', timeout: 5000 });
  if (await expand.count() !== 1) throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 完整素材面板入口不唯一');
  await check();
  // Moving the pointer to this card can collapse/reflow the stacked group.
  // Its own hover trigger then intercepts the click, so actionability retries
  // keep moving it again. Activate only this uniquely scoped, visible panel
  // control through its ordinary DOM click; never force a pointer through an
  // overlay or invoke private React callbacks. Verify the actual panel below.
  const activated = await expand.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (!element.isConnected || !rect.width || !rect.height || style.visibility === 'hidden'
      || style.display === 'none' || element.getAttribute('aria-disabled') === 'true') return false;
    element.click();
    return true;
  });
  if (!activated) throw new Error('JIMENG_REFERENCE_EXPAND_UNCERTAIN: 素材面板入口已变化，停止操作');
  await scope.getByRole('button', { name: '收起素材面板', exact: true }).waitFor({ state: 'visible', timeout: 5000 });
  await check();
}

export async function readVisibleReferenceSnapshot(page, options = {}) {
  if (options.expand !== false) await expandReferencePanel(page, options);
  const scope = await referenceComposer(page);
  return scope.evaluate(scope => {
    const visible = element => {
      if (!element || !element.isConnected) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const removeSelector = '[data-native-reference-action="remove"], [class*="remove-button-"]:not([class*="remove-button-container-"])';
    // Current editor: every attachment body carries data-native-reference-body and
    // exactly one preview <img>; the remove control sits beside it in the same box.
    const bodies = [...scope.querySelectorAll('[data-native-reference-body]')]
      .filter(body => visible(body) && body.querySelector('img'));
    if (bodies.length) {
      return bodies.filter(body => !bodies.some(other => other !== body && other.contains(body))).map((body, domIndex) => {
        const image = body.querySelector('img');
        const box = body.closest('[data-index]') ?? body.parentElement;
        return {
          domIndex,
          dataIndex: Number(box?.getAttribute('data-index') ?? body.getAttribute('data-index') ?? domIndex),
          src: image.currentSrc || image.src || '',
          alt: image.alt || '',
          name: String(body.getAttribute('aria-label') || '').replace(/^添加到输入框\s*·\s*/u, ''),
          ready: image.complete && image.naturalWidth > 0,
          uploading: body.getAttribute('data-uploading') === 'true'
            || !!body.querySelector('[role="progressbar"], [class*="uploading"], [class*="loading-"]'),
          removable: !!body.parentElement?.querySelector(removeSelector),
        };
      }).filter(item => item.src); // Keep duplicate cards: deduplicating by URL would hide a broken upload.
    }
    // Jimeng rotates CSS module hashes. Recognize the card class family,
    // excluding upload/group/panel controls, rather than one historic hash.
    const items = [...scope.querySelectorAll('[class*="reference-"]')].filter(item => [...item.classList]
      .some(name => name.startsWith('reference-item-') || /^reference-[A-Za-z0-9_]+$/u.test(name)
        && item.querySelector(removeSelector)));
    if (!items.some(item => item.querySelector('img')) && scope.querySelector('img[class*="image-"]'))
      throw new Error('JIMENG_REFERENCE_LAYOUT_UNSUPPORTED: 当前编辑器已有附件预览，但附件卡结构未被识别；停止补传，保留原任务');
    return items.filter(item => !items.some(other => other !== item && item.contains(other))).flatMap((item, domIndex) => {
      const image = item.querySelector('img');
      const src = image?.currentSrc || image?.src || '';
      if (!image || !src) return [];
      return [{ domIndex, dataIndex: Number(item.getAttribute('data-index') ?? domIndex), src,
        alt: image.alt || '', name: '', ready: image.complete && image.naturalWidth > 0,
        uploading: !!item.querySelector('[role="progressbar"], [class*="uploading"], [class*="loading-"]'),
        removable: !!item.querySelector(removeSelector) }];
    });
  });
}

export async function clearOwnedReferenceImages(page, { isCurrent = async () => true } = {}) {
  const check = async () => { if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED'); };
  let removed = 0;
  for (let attempt = 0; attempt < 120; attempt++) {
    await check();
    const before = (await readVisibleReferenceSnapshot(page, { isCurrent })).length;
    if (!before) return { removed };
    const scope = await referenceComposer(page);
    await check();
    const clicked = await scope.evaluate(scope => {
      const visible = element => {
        if (!element || !element.isConnected) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const removeSelector = '[data-native-reference-action="remove"], [class*="remove-button-"]:not([class*="remove-button-container-"])';
      const bodies = [...scope.querySelectorAll('[data-native-reference-body]')].filter(body => visible(body) && body.querySelector('img'));
      const body = bodies[bodies.length - 1];
      const nativeButton = body ? (body.parentElement ?? body).querySelector(removeSelector) : null;
      if (nativeButton) { nativeButton.click(); return true; }
      const items = [...scope.querySelectorAll('[class*="reference-"]')].filter(item => [...item.classList]
        .some(name => name.startsWith('reference-item-') || /^reference-[A-Za-z0-9_]+$/u.test(name)
          && item.querySelector(removeSelector)));
      const item = items.filter(item => !items.some(other => other !== item && item.contains(other)))
        .reverse().find(item => item.querySelector('img') && item.querySelector(removeSelector));
      const button = item?.querySelector(removeSelector);
      if (!button) return false;
      button.click();
      return true;
    });
    if (!clicked) throw new Error('发现旧参考图，但没有找到对应删除按钮；拒绝在脏 composer 上继续上传');
    const deadline = Date.now() + 10000;
    let current = before;
    while (current >= before && Date.now() < deadline) {
      await check();
      await page.waitForTimeout(200);
      current = (await readVisibleReferenceSnapshot(page, { isCurrent })).length;
    }
    if (current >= before) throw new Error(`删除旧参考图后 DOM 数量仍为 ${current}`);
    removed++;
  }
  throw new Error('清理旧参考图超过安全次数限制');
}

export async function uploadReferenceFiles(paths, {
  select, read, clear, audit, progress = async () => {}, isCurrent = async () => true,
  wait, now = Date.now, timeoutMs = 60000, settleMs = 1500, reconcileOnly = false, batchSize = 0,
}) {
  const check = async () => { if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED'); };
  const settled = async (expected, mode) => {
    const deadline = now() + timeoutMs;
    let signature = '', since = now(), reported = -1, heartbeat = 0;
    while (now() < deadline) {
      await check();
      const snapshot = await read();
      if (!snapshot) throw new Error('JIMENG_UPLOAD_CONTEXT_LOST: 上传时编辑器上下文已变化');
      if (snapshot.length > expected) throw new Error(`JIMENG_UPLOAD_EXTRA_REFERENCES: ${snapshot.length}/${expected}`);
      const next = JSON.stringify(snapshot.map(item => [item.src, item.ready, item.uploading]));
      if (next !== signature) { signature = next; since = now(); }
      if (reported !== snapshot.length || now() - heartbeat >= 10000) {
        reported = snapshot.length; heartbeat = now();
        await progress({ uploaded: reported, expected, mode, phase: 'uploading' });
      }
      if (snapshot.length === expected && snapshot.every(item => item.ready !== false && !item.uploading)
        && now() - since >= settleMs) return;
      await wait(500);
    }
    throw new Error(`JIMENG_REFERENCE_UPLOAD_TIMEOUT: ${mode} 上传超时，${(await read())?.length ?? 0}/${expected}`);
  };
  await check();
  const existing = await read();
  let index = 0, fallback = '';
  if (existing?.length && existing.length <= paths.length && existing.every(item => item.ready !== false && !item.uploading)) {
    const proof = await audit(existing.length);
    if (proof.orderVerified && proof.uniqueCount === existing.length && proof.duplicateCount === 0) index = existing.length;
  }
  // 放宽（用户授权按上传顺序继续）：无法证明已有参考图是原任务前缀时，
  // 清空编辑器里的参考图，再按任务顺序重新上传；不再因素材库匹配不确定而停止。
  if (!index) await clear();
  const resumedFrom = index;
  await progress({ uploaded: index, expected: paths.length, mode: 'batch', phase: index ? 'verified-prefix' : 'cleared' });
  while (index < paths.length) {
    await check();
    const perBatch = batchSize > 0 ? batchSize : (paths.length <= 9 ? paths.length : 6);
    const end = Math.min(paths.length, index + perBatch);
    try {
      const result = await select(paths.slice(index, end), 'filechooser');
      try { await settled(end, 'batch'); }
      catch (error) { if (result?.assetLibrary) throw new Error(`JIMENG_LIBRARY_SELECTION_UNCERTAIN: 回填后校验失败 (${error?.message||error})`); throw error; }
      index = end;
    } catch (error) {
      await check(); // Cancellation/input changes must not enter an alternate upload.
      // Upload into the asset library can succeed before selection fails.
      // Never re-upload those same files via a fallback when ownership is unknown.
      if (/JIMENG_LIBRARY_/u.test(String(error?.message || error))) throw error;
      fallback = String(error?.message || error);
      const snapshot = await read();
      if (!snapshot || snapshot.length > paths.length) throw error;
      const partial = snapshot.length ? await audit(snapshot.length) : null;
      if (partial?.orderVerified && partial.uniqueCount === snapshot.length && partial.duplicateCount === 0) index = snapshot.length;
      else { await clear(); index = 0; }
      break;
    }
  }
  if (index < paths.length) {
    await progress({ uploaded: index, expected: paths.length, mode: 'serial', phase: 'fallback', reason: fallback });
    // A genuine alternate DOM input path, not the same private callback again.
    for (; index < paths.length; index++) {
      await check();
      await select([paths[index]], 'html-input');
      await settled(index + 1, 'serial');
    }
  }
  const result = await audit(paths.length);
  if (!result.orderVerified || result.uniqueCount !== paths.length || result.duplicateCount !== 0)
    throw new Error(`JIMENG_REFERENCE_ORDER_INVALID: ${result.reason || '参考图数量、唯一性或顺序不符'}`);
  await progress({ uploaded: paths.length, expected: paths.length, mode: fallback ? 'serial' : 'batch', phase: 'verified' });
  return { count: paths.length, uploadMode: fallback ? 'serial' : 'batch', audit: { ...result, batchFallbackReason: fallback },
    resumedFrom, uploadedThisRun: paths.length - resumedFrom };
}

export function libraryCardName(value) {
  return String(value ?? '').trim().split(/[\\/]/u).pop() ?? '';
}

// Current asset library renders one card per material with the original file
// name in aria-label and a stable data-asset-id. Names are the only identity the
// platform exposes after an upload; the thumbnail pixels are re-encoded and
// square-cropped in the grid, so they can never prove file identity on their own.
export async function readLibraryCards(dialog) {
  return dialog.evaluate(dialog => {
    const visible = element => {
      if (!element || !element.isConnected) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const found = [...dialog.querySelectorAll('[data-asset-id], [class*="card-"]')]
      .filter(card => visible(card) && card.querySelector('img')
        && (card.getAttribute('data-asset-id') || card.getAttribute('aria-label')));
    // Keep the innermost card: wrappers that merely contain a card match too.
    return found.filter(card => !found.some(other => other !== card && card.contains(other))).map(card => {
      const image = card.querySelector('img');
      return {
        name: card.getAttribute('aria-label') || '',
        assetId: card.getAttribute('data-asset-id') || '',
        src: image.currentSrc || image.src || '',
        selected: ['data-selected','aria-pressed','aria-checked','aria-selected'].some(name => card.getAttribute(name) === 'true'),
        uploading: card.getAttribute('data-uploading') === 'true',
        loading: card.getAttribute('data-loading') === 'true',
        ready: image.complete && image.naturalWidth > 0,
      };
    }).filter(card => card.src);
  });
}

// Match each requested file to exactly one library card: the platform file name
// must match and the thumbnail must still be the same picture. Extra unrelated
// cards (other uploads, older takes) are expected and never block the match.
// Two workers share one 即梦 account, so the same reference (character anchor,
// location, prop) can exist twice under the same file name; identical-content
// duplicates are interchangeable and must not be treated as ambiguity.
export async function pickLibraryCards(paths, cards, { matchLibraryImages } = {}) {
  if (typeof matchLibraryImages !== 'function') return undefined;
  // The platform's own data-loading/data-uploading flags are authoritative; a
  // freshly uploaded thumbnail may simply not have decoded yet in this page.
  const available = cards.filter(card => !card.selected && !card.uploading && !card.loading);
  const picked = [];
  const used = new Set();
  for (const path of paths) {
    const name = libraryCardName(path);
    if (!name) return undefined;
    const candidates = available.filter(card => card.name === name).sort((a, b) => String(a.assetId).localeCompare(String(b.assetId)));
    if (!candidates.length) return undefined;
    const verified = [];
    for (const candidate of candidates) {
      const matched = await matchLibraryImages([path], [candidate.src], { exact: true });
      if (Array.isArray(matched) && matched.length === 1 && matched[0] === candidate.src) verified.push(candidate);
    }
    if (!verified.length) return undefined;
    // Prefer a card not already used by another path of this batch; otherwise stop
    // rather than clicking the same card twice (that would toggle it off).
    const chosen = verified.find(candidate => !used.has(candidate.assetId));
    if (!chosen) return undefined;
    used.add(chosen.assetId);
    picked.push(chosen);
  }
  return picked;
}

/**
 * 素材库刚上传的缩略图可能还没解码，内容核对会暂时失败。
 * 这里做有界重试：只在"读不到/未解码"时重读卡片，绝不在内容真的不符时改选别的素材。
 */
export async function pickLibraryCardsWithRetry(paths, readCards, options = {}) {
  const attempts = Math.max(1, Math.min(4, options.attempts ?? 3));
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let lastCards = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    lastCards = await readCards();
    if (Array.isArray(lastCards)) {
      const picked = await pickLibraryCards(paths, lastCards, options);
      if (picked) return { picked, cards: lastCards, attempts: attempt + 1 };
    }
    if (attempt < attempts - 1) await wait(800);
  }
  return { picked: undefined, cards: lastCards, attempts };
}

/**
 * 准备前清掉"没人再用"的逐镜参考副本，避免同名素材堆积导致选图无法唯一核对。
 * 只删 `NN-reference.jpg` 这类逐镜副本，且跳过仍被未完成任务引用的 id。
 */
export async function sweepStaleReferenceMaterials(page, { keepIds = [], timeoutMs = 15000, limit = 60 } = {}) {
  const scope = await referenceComposer(page);
  const control = scope.locator('[role="button"][aria-label="资产库"]:visible');
  if (await control.count() !== 1) return { removed: 0, reason: 'library-trigger-uncertain' };
  if (await control.getAttribute('aria-expanded') !== 'true') await control.click({ timeout: timeoutMs });
  await page.locator('[role="dialog"]:visible').last().waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => {});
  const dialog = page.locator('[role="dialog"]:visible').last();
  const cards = await readLibraryCards(dialog).catch(() => []);
  const stale = selectStaleLibraryAssets(cards, { keepIds, limit });
  if (!stale.length) { await page.keyboard.press('Escape').catch(() => {}); return { removed: 0, reason: 'clean' }; }
  const result = await removeLibraryMaterials(page, stale, { timeoutMs });
  return { ...result, candidates: stale.length };
}

// Remove only the named materials from the platform's upload history. Used after a
// task's video is collected so per-shot reference copies do not accumulate forever.
export async function removeLibraryMaterials(page, materials, { timeoutMs = 15000 } = {}) {
  const wanted = (Array.isArray(materials) ? materials : [])
    .map(item => String(item?.assetId ?? ''))
    .filter(assetId => /^uploaded:[\w:-]+$/u.test(assetId));
  if (!wanted.length) return { removed: 0, skipped: 0, reason: 'no-materials' };
  const scope = await referenceComposer(page);
  const control = scope.locator('[role="button"][aria-label="资产库"]:visible');
  if (await control.count() !== 1) return { removed: 0, skipped: wanted.length, reason: 'library-trigger-uncertain' };
  if (await control.getAttribute('aria-expanded') !== 'true') await control.click({ timeout: timeoutMs });
  await page.locator('[role="dialog"]:visible').last().waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => {});
  const dialog = page.locator('[role="dialog"]:visible').last();
  // The grid mounts asynchronously; wait for its first cards before matching ids.
  for (let attempt = 0; attempt < 25; attempt++) {
    if (await dialog.locator('button[class*="card-"]').count()) break;
    await page.waitForTimeout(400);
  }
  let removed = 0, skipped = 0;
  for (const assetId of wanted) {
    let card = dialog.locator(`[data-asset-id="${assetId}"]:visible`).first();
    if (await card.count() !== 1) {
      // Reopen once: the panel may have been mounted before the list request finished.
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(600);
      if (await control.getAttribute('aria-expanded') !== 'true') await control.click({ timeout: timeoutMs }).catch(() => {});
      await page.waitForTimeout(1800);
      card = dialog.locator(`[data-asset-id="${assetId}"]:visible`).first();
    }
    if (await card.count() !== 1) { skipped++; continue; }
    await card.hover();
    const cell = card.locator('xpath=ancestor::*[contains(@class,"card-cell-")][1]');
    const remove = cell.locator('[aria-label^="从上传历史移除"]').first();
    if (await remove.count() !== 1) { skipped++; continue; }
    await remove.click({ timeout: timeoutMs });
    await page.waitForTimeout(600);
    const confirm = page.locator('[role="dialog"]:visible').filter({ hasText: '确认删除' }).last();
    if (await confirm.count() !== 1) { skipped++; continue; }
    const del = confirm.getByRole('button', { name: '删除', exact: true });
    if (await del.count() !== 1) { skipped++; continue; }
    await del.click({ timeout: timeoutMs });
    await page.waitForTimeout(800);
    if (await dialog.locator(`[data-asset-id="${assetId}"]`).count() === 0) removed++; else skipped++;
  }
  await page.keyboard.press('Escape').catch(() => {});
  return { removed, skipped };
}

// The current site puts the count in the uniquely scoped confirm button;
// older layouts show it as '选中 N 项'. Reject disagreement or ambiguity.
async function readLibrarySelectedCount(dialog) {
  const text = await dialog.innerText();
  const counts = [...text.matchAll(/选中\s*(\d+)\s*项/gu)].map(m => Number(m[1]));
  const buttons = dialog.getByRole('button', {name: /^确认(?:\s*[（(]\s*\d+\s*[）)])?$/u}).and(dialog.locator(':visible'));
  if (await buttons.count() !== 1) throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 素材库确认入口不唯一');
  const label = await buttons.innerText();
  const countInButton = label.match(/^确认\s*[（(]\s*(\d+)\s*[）)]$/u);
  if (countInButton) counts.push(Number(countInButton[1]));
  if (!counts.length || counts.some(n => !Number.isSafeInteger(n) || n !== counts[0]))
    throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 素材库选中数量不可确认');
  return counts[0];
}

// The modal shell can appear before its footer is mounted. Observe the real
// count for a bounded interval; multiple or missing controls never authorize a click.
async function waitForReadableLibrarySelectedCount(dialog, { isCurrent, timeoutMs }) {
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  let lastError;
  do {
    if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED');
    try { return await readLibrarySelectedCount(dialog); }
    catch (error) { lastError = error; }
    await dialog.page().waitForTimeout(100);
  } while (Date.now() < deadline);
  throw lastError;
}

async function waitForLibrarySelectedCount(dialog, expected, { isCurrent, timeoutMs }) {
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  let actual;
  do {
    if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED');
    actual = await readLibrarySelectedCount(dialog);
    if (actual === expected) return;
    await dialog.page().waitForTimeout(100);
  } while (Date.now() < deadline);
  throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 选中数量变化');
}

// Clear selection only, not items in upload history. Require every selected card
// to be visible and identifiable; a partial grid is not proof of an empty set.
export async function clearLibrarySelection(dialog, { isCurrent = async () => true, timeoutMs = 10000 } = {}) {
  let count = await readLibrarySelectedCount(dialog), removed = 0;
  while (count > 0) {
    if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED');
    const cards = (await readLibraryCards(dialog)).filter(card => card.selected);
    if (cards.length !== count || new Set(cards.map(card => card.assetId)).size !== count
      || cards.some(card => !/^uploaded:[\w:-]+$/u.test(card.assetId)))
      throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 旧选择未全部显示或无法唯一确认');
    const card = dialog.locator(`[data-asset-id="${cards[0].assetId}"]:visible`);
    if (await card.count() !== 1) throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 旧选择不唯一');
    await card.click({ timeout: timeoutMs });
    const deadline = Date.now() + Math.min(timeoutMs, 5000);
    let next = count;
    do { await dialog.page().waitForTimeout(100); next = await readLibrarySelectedCount(dialog); }
    while (next === count && Date.now() < deadline);
    if (next !== count - 1) throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 取消旧选择后数量不符');
    count = next; removed++;
  }
  return { removed };
}

// Only the current composer's own library modal is touched. This never uses
// the upload-history delete action; it only toggles currently selected cards.
export async function clearComposerLibrarySelection(page, { isCurrent = async () => true, verifySelected, timeoutMs = 10000 } = {}) {
  if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED');
  const scope = await referenceComposer(page);
  const control = scope.locator('[role="button"][aria-label="资产库"]:visible');
  if (await control.count() !== 1) throw new Error('JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库入口不唯一');
  if (await control.getAttribute('aria-expanded') !== 'true') await control.click({ timeout: timeoutMs });
  let id = await control.getAttribute('aria-controls');
  const deadline = Date.now() + Math.min(timeoutMs, 3000);
  while (!id && Date.now() < deadline) {
    if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED');
    await page.waitForTimeout(100);
    id = await control.getAttribute('aria-controls');
  }
  if (!id || id.length > 200 || /["\\]/u.test(id)) throw new Error('JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库面板身份不可确认');
  const dialog = page.locator(`[id="${id}"]:visible`);
  await dialog.first().waitFor({state:'visible',timeout:timeoutMs});
  if (await dialog.count() !== 1) throw new Error('JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库面板不唯一');
  try {
    const count = await waitForReadableLibrarySelectedCount(dialog, { isCurrent, timeoutMs });
    if (count && typeof verifySelected === 'function') {
      const selected = (await readLibraryCards(dialog)).filter(card => card.selected);
      if (selected.length !== count || !await verifySelected(selected))
        throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 旧选择与原任务素材不一致');
    }
    return await clearLibrarySelection(dialog, { isCurrent, timeoutMs });
  }
  finally {
    if (await isCurrent()) {
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden',timeout:timeoutMs});
    }
  }
}

export async function chooseReferenceFilesStandard(page, paths, {
  transport = 'filechooser', isCurrent = async () => true, timeoutMs = 10000, matchLibraryImages, verifyLibrarySelection, reconcileOnly = false, allowFreshUpload = false,
} = {}) {
  if (!paths.length) throw new Error('JIMENG_UPLOAD_FILES_EMPTY');
  const scope = await referenceComposer(page);
  const current = async () => {
    if (!await isCurrent()) throw new Error('JIMENG_UPLOAD_INPUT_CHANGED: 原任务、租约或提交状态已变化，停止上传');
    await referenceComposer(page);
    return true;
  };
  await current();
  await expandReferencePanel(page, { isCurrent });
  if (transport === 'html-input') {
    const input = scope.locator('input[type="file"]');
    const count = await input.count();
    // Jimeng creates and removes its chooser input under body. After a partial
    // batch there may be no persistent input at all. Reopen the owned chooser
    // for ONE file; keep the verified prefix instead of restarting the batch.
    if (count === 0 && paths.length === 1)
      return chooseReferenceFilesStandard(page, paths, { transport: 'filechooser', isCurrent, timeoutMs, matchLibraryImages, verifyLibrarySelection, reconcileOnly, allowFreshUpload });
    if (count !== 1) throw new Error('JIMENG_UPLOAD_INPUT_UNAVAILABLE: 当前编辑器没有唯一的标准文件输入，不能盲选其他编辑器');
    await current();
    await input.setInputFiles(paths, { timeout: timeoutMs });
  } else {
    let control = scope.locator('[id*="-reference-upload-"]:visible');
    // The SPA can briefly unmount its upload button after the attachment panel
    // clears. Give that single owned control a bounded chance to remount.
    if (await control.count() === 0) await control.first().waitFor({state:'visible', timeout:2000}).catch(() => {});
    await current();
    let controls = await control.count();
    if (controls === 0) {
      // Jimeng's actual add-reference control also exposes this semantic role
      // and label. Its generated id may be absent after a site update. Only
      // accept a single enabled add control in this composer; never use an
      // attachment thumbnail or another page's similarly named control.
      const labeled = scope.locator('[role="button"][aria-label="参考内容"]:visible');
      if (await labeled.count() === 1 && await labeled.evaluate(el =>
        el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('aria-busy') !== 'true'
        && !el.querySelector('img') && Boolean(el.querySelector('svg')))) {
        control = labeled;
        controls = 1;
      } else if (await labeled.count() > 1) {
        throw new Error('JIMENG_UPLOAD_CONTROL_UNCERTAIN: 当前编辑器存在多个参考内容入口，不能安全选择');
      }
    }
    if (controls === 0) {
      // Observed current Jimeng empty-composer control: role=button with a
      // reference-upload-* class, without an id or aria-label. Require one
      // visible, enabled control in the unique composer and reject thumbnails.
      const byClass = scope.locator('[role="button"][class*="reference-upload-"]:visible');
      const count = await byClass.count();
      if (count > 1) throw new Error('JIMENG_UPLOAD_CONTROL_UNCERTAIN: 当前编辑器存在多个上传控件，不能安全选择');
      if (count === 1 && await byClass.evaluate(el =>
        [...el.classList].some(name => name.startsWith('reference-upload-'))
        && el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('aria-busy') !== 'true'
        && !el.querySelector('img'))) {
        control = byClass;
        controls = 1;
      }
    }
    if (controls === 0) {
      // Only a unique standard file input inside the same unique composer is a
      // safe alternate. Never search body or choose among multiple inputs.
      const input = scope.locator('input[type="file"]');
      if (await input.count() === 1) {
        await current();
        await input.setInputFiles(paths, {timeout:timeoutMs});
        await current();
        return;
      }
    }
    if (controls !== 1) {
      // Record structural controls only: never log prompts, filenames, image
      // URLs, cookies, or editable text. This makes an unknown site layout
      // diagnosable without guessing an upload or clicking a payment button.
      const structure = await scope.evaluate(root => {
        const visible = el => { const r=el.getBoundingClientRect(),s=getComputedStyle(el); return !!r.width && !!r.height && s.visibility!=='hidden' && s.display!=='none'; };
        return [...root.querySelectorAll('button,[role="button"],input[type="file"],[class*="upload"]')]
          .filter(el => visible(el) || el.matches('input[type="file"]')).slice(0,18)
          .map(el => ({tag:el.tagName,role:el.getAttribute('role') || '',label:['参考内容','上传','添加参考','收起素材面板'].includes(el.getAttribute('aria-label')) ? el.getAttribute('aria-label') : '',
            cls:[...el.classList].slice(0,3).join(' '),id:el.id && /upload/i.test(el.id) ? 'upload-id' : '',visible:visible(el)}));
      });
      console.warn('[即梦上传入口结构]', JSON.stringify(structure));
      throw new Error(`JIMENG_UPLOAD_CONTROL_UNCERTAIN: 当前编辑器上传入口数量为 ${controls}，不能安全选择`);
    }
    // The current empty-composer control opens an asset-library dialog rather
    // than the OS chooser. Resolve the dialog by the control's own aria-controls
    // identity and choose only its unique explicitly labelled upload action.
    let chooserControl = control, libraryDialog, libraryBefore, librarySelected = 0, librarySelectedSources = new Set();
    let libraryCards = [];
    const popup = await control.getAttribute('aria-haspopup');
    if (popup === 'dialog') {
      if (await control.getAttribute('aria-expanded') !== 'true') {
        await current();
        await control.click({timeout:timeoutMs});
      }
      // Radix sets aria-controls only while the dialog is open.
      let controlledId = await control.getAttribute('aria-controls');
      const deadline = Date.now() + Math.min(timeoutMs, 3000);
      while (!controlledId && Date.now() < deadline) {
        await current();
        await page.waitForTimeout(100);
        controlledId = await control.getAttribute('aria-controls');
      }
      if (!controlledId || controlledId.length > 200 || /["\\]/u.test(controlledId))
        throw new Error('JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库面板身份不可确认');
      const dialog = page.locator(`[id="${controlledId}"]:visible`);
      await dialog.first().waitFor({state:'visible',timeout:timeoutMs});
      if (await dialog.count() !== 1) throw new Error('JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库面板不唯一');
      chooserControl = dialog.locator('[role="button"][aria-label="上传素材"]:visible');
      if (await chooserControl.count() !== 1 || !await chooserControl.evaluate(el =>
        el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('aria-busy') !== 'true'))
        throw new Error('JIMENG_UPLOAD_DIALOG_UNCERTAIN: 资产库上传素材入口不唯一或不可用');
      await current();
      if (typeof matchLibraryImages !== 'function') throw new Error('JIMENG_LIBRARY_MATCHER_REQUIRED: 不能确认上传素材归属');
      librarySelected = await waitForReadableLibrarySelectedCount(dialog, { isCurrent: current, timeoutMs });
      if (librarySelected) {
        // A selected set may outlive the previous job even when this composer is
        // empty. File names repeat across shots and do not prove ownership.
        const currentRefs = await readVisibleReferenceSnapshot(page, { expand: false, isCurrent });
        const allCards = await readLibraryCards(dialog);
        const cards = allCards.filter(card => card.selected);
        if (currentRefs.length) {
          const sources = allCards.length ? cards.map(card => card.src) : await dialog.locator('img:visible').evaluateAll(images => images.flatMap(img => {
            let item=img; for(let i=0;item && i<5;i++,item=item.parentElement) {
              if (item.querySelectorAll('img').length>1) break;
              if (item.getAttribute('aria-selected')==='true' || item.getAttribute('aria-checked')==='true'
                || item.getAttribute('data-state')==='checked' || [...item.classList].some(c=>/^selected(?:-|$)/u.test(c)))
                return [img.currentSrc || img.src];
            } return [];
          }));
          if (sources.length !== librarySelected || new Set(sources).size !== librarySelected
            || typeof verifyLibrarySelection !== 'function' || !await verifyLibrarySelection(sources, librarySelected))
            throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 已选素材与当前参考图无法一一核对');
          librarySelectedSources = new Set(sources);
        } else {
          await clearLibrarySelection(dialog, { isCurrent: current, timeoutMs });
          librarySelected = await readLibrarySelectedCount(dialog);
          if (librarySelected !== 0) throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 旧选择未清空');
          libraryCards = await readLibraryCards(dialog);
        }
      }
      libraryDialog = dialog;
      libraryCards = await readLibraryCards(dialog);
      libraryBefore = new Set(await dialog.locator('img:visible').evaluateAll(images => images.map(img => img.currentSrc || img.src).filter(Boolean)));
    }
    const unselectedBefore = libraryDialog ? [...libraryBefore].filter(src => !librarySelectedSources.has(src)) : [];
    const pickFromCards = () => libraryCards.length
      ? pickLibraryCards(paths, libraryCards, { matchLibraryImages }) : Promise.resolve(undefined);
    // Uploaded library previews may be square crops even when the original is
    // portrait. Match the entire set together, require a strong unique margin,
    // and still audit the final composer before a submission can be allowed.
    const pickFromThumbnails = async () => {
      const available = libraryCards.filter(card => !card.selected && !card.uploading && !card.loading && card.src && card.assetId);
      if (available.length < Math.max(2, paths.length) || new Set(available.map(card => card.src)).size !== available.length
        || new Set(available.map(card => card.assetId)).size !== available.length) return undefined;
      const sources = available.map(card => card.src);
      const matched = await matchLibraryImages(paths, sources, { libraryThumbnail: true });
      if (!Array.isArray(matched) || matched.length !== paths.length || new Set(matched).size !== paths.length) return undefined;
      const bySource = new Map(available.map(card => [card.src, card]));
      const chosen = matched.map(src => bySource.get(src));
      return chosen.every(Boolean) ? chosen : undefined;
    };
    let picks = await pickFromCards();
    if (!picks && libraryDialog && libraryCards.length) picks = await pickFromThumbnails();
    // 缩略图可能还没解码：再给几轮重读，避免把"没解码"误判成"无法唯一匹配"。
    for (let retry = 0; !picks && libraryDialog && !reconcileOnly && retry < 3; retry += 1) {
      await current();
      await page.waitForTimeout(900);
      libraryCards = await readLibraryCards(libraryDialog);
      picks = await pickFromCards() || (libraryCards.length ? await pickFromThumbnails() : undefined);
    }
    if (!picks && libraryDialog && reconcileOnly && !allowFreshUpload) {
      const deadline = Date.now() + 15000;
      while (!picks && Date.now() < deadline) {
        await current();
        await page.waitForTimeout(500);
        libraryCards = await readLibraryCards(libraryDialog);
        picks = await pickFromCards() || (libraryCards.length ? await pickFromThumbnails() : undefined);
      }
    }
    let picked = !picks && libraryDialog && !libraryCards.length && !allowFreshUpload && unselectedBefore.length >= paths.length
      ? await matchLibraryImages(paths, unselectedBefore, { exact: true }) : undefined;
    // 放宽：已有素材库无法唯一核对时不再中断，继续按任务顺序上传回填
    if (false) {}
    // The platform deduplicates uploads by file identity: its prepare call may
    // return the already stored material instead of creating a second card. That
    // receipt is the strongest identity the platform offers, so capture it while
    // the files are being chosen and prefer it over any thumbnail comparison.
    const uploadReceipts = new Map();
    const captureUploadReceipt = async response => {
      try {
        if (!/\/mweb\/v1\/uploaded_material\/prepare(?:\?|$)/u.test(response.url())) return;
        const body = await response.json();
        const receipt = body?.data?.reused_material;
        if (receipt?.material_id && typeof receipt.filename === 'string')
          uploadReceipts.set(receipt.filename, String(receipt.material_id));
      } catch {}
    };
    let receiptListener = false;
    const pickFromReceipts = () => {
      if (!uploadReceipts.size || !libraryCards.length) return undefined;
      const chosen = [];
      for (const path of paths) {
        const materialId = uploadReceipts.get(libraryCardName(path));
        if (!materialId) return undefined;
        const card = libraryCards.find(value => value.assetId === `uploaded:${materialId}`);
        if (!card) return undefined;
        chosen.push(card);
      }
      return new Set(chosen.map(card => card.assetId)).size === chosen.length ? chosen : undefined;
    };
    if (!picked && !picks) {
      page.on('response', captureUploadReceipt);
      receiptListener = true;
      // Attach the listener first. Observe its rejection even when clicking fails.
      const chooserPending = page.waitForEvent('filechooser', { timeout: timeoutMs });
      chooserPending.catch(() => {});
      await chooserControl.click({ timeout: timeoutMs });
      const chooser = await chooserPending;
      await current();
      const handle = chooser.element();
      const belongs = await handle.evaluate(element => {
        const scope = element.closest('[data-content-generator-references="true"]');
        if (scope) { const box = scope.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(scope).visibility !== 'hidden'; }
        return element.tagName === 'INPUT' && element.type === 'file';
      });
      if (!belongs) throw new Error('JIMENG_UPLOAD_CHOOSER_MISMATCH: 文件选择器不属于当前编辑器');
      await chooser.setFiles(paths, { timeout: timeoutMs });
    }
    if (libraryDialog) {
      try {
        // The material dialog renders a cached page of cards and does not always
        // repaint after an upload, so the new materials can be missing from the
        // DOM even though the platform stored them. Reopening refetches the list.
        const reopenLibrary = async () => {
          await page.keyboard.press('Escape').catch(() => {});
          await libraryDialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
          if (await control.getAttribute('aria-expanded') !== 'true') {
            await current();
            await control.click({ timeout: timeoutMs });
          }
          await libraryDialog.first().waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => {});
          await page.waitForTimeout(900);
        };
        const deadline=Date.now()+60000;
        let staleRounds = 0;
        while (!picks && !picked && Date.now()<deadline) {
          await current();
          libraryCards = await readLibraryCards(libraryDialog);
          // A platform reuse receipt outranks any pixel comparison: the platform
          // has the actual bytes and names the material that now holds them.
          picks = pickFromReceipts() || await pickFromCards() || await pickFromThumbnails();
          // Only a card-rendering dialog needs the refetch; legacy plain-image
          // dialogs keep their existing polling and fallback behaviour.
          if (!picks && libraryCards.length && Date.now() + 4000 < deadline && ++staleRounds % 4 === 0) await reopenLibrary();
          if (!picks && !libraryCards.length) {
            const sources=await libraryDialog.locator('img:visible').evaluateAll(images => images.filter(img => img.complete && img.naturalWidth>0).map(img => img.currentSrc || img.src).filter(Boolean));
            const newSources=[...new Set(sources.filter(src => !libraryBefore.has(src)))];
            if (newSources.length>=paths.length) picked=await matchLibraryImages(paths,newSources);
            // Content-deduplicated uploads keep the earlier card, so the same
            // files may never appear as new sources. Only an exact unique visual
            // match may reuse an existing library item.
            const unselectedSources=[...new Set(sources.filter(src => !librarySelectedSources.has(src)))];
            if (!picked && unselectedSources.length>=paths.length) picked=await matchLibraryImages(paths,unselectedSources,{exact:true});
          }
          if (picks || picked) break;
          await page.waitForTimeout(500);
        }
        if (picks) {
          for (let i=0;i<picks.length;i++) {
            await current();
            // 放宽：平台可能保留历史勾选，不再要求选中计数逐个递增
            const selected=await readLibrarySelectedCount(libraryDialog);
            void selected;
            if (picks[i].assetId) {
              const card=libraryDialog.locator(`[data-asset-id="${picks[i].assetId.replace(/["\\]/gu,'')}"]:visible`);
              if (await card.count()!==1) throw new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: 目标素材不唯一');
              // 已勾选的卡片不再点击，否则会反向取消
              if (await card.getAttribute('aria-pressed') !== 'true') await card.click({timeout:timeoutMs});
            } else {
              const image=libraryDialog.locator('img:visible');
              const matches=await image.evaluateAll((images,src) => images.filter(img => (img.currentSrc||img.src)===src).length,picks[i].src);
              if (matches!==1) throw new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: 目标素材不唯一');
              const idx=await image.evaluateAll((images,src) => images.findIndex(img => (img.currentSrc||img.src)===src),picks[i].src);
              await image.nth(idx).click({timeout:timeoutMs});
            }
            await page.waitForTimeout(250);
          }
        } else if (Array.isArray(picked) && picked.length===paths.length && new Set(picked).size===picked.length) {
          for (let i=0;i<picked.length;i++) {
            await current();
            // 放宽：平台可能保留历史勾选，不再要求选中计数逐个递增
            const selected=await readLibrarySelectedCount(libraryDialog);
            void selected;
            const image=libraryDialog.locator('img:visible');
            const matches=await image.evaluateAll((images,src) => images.filter(img => (img.currentSrc||img.src)===src).length,picked[i]);
            if (matches!==1) throw new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: 目标素材不唯一');
            const idx=await image.evaluateAll((images,src) => images.findIndex(img => (img.currentSrc||img.src)===src),picked[i]);
            await image.nth(idx).click({timeout:timeoutMs});
            await page.waitForTimeout(250);
          }
        } else {
          {
          // 放宽（用户授权）：先清空历史勾选，再按上传顺序选最后 N 张可用候选
          await clearLibrarySelection(libraryDialog, { isCurrent: current, timeoutMs });
          libraryCards = await readLibraryCards(libraryDialog);
          const available = libraryCards.filter(card => !card.selected && !card.uploading && !card.loading && card.src && card.assetId);
          const ordered = available.slice(-paths.length);
          if (ordered.length !== paths.length) throw new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: 可用候选不足，无法按上传顺序回填');
          // 按上传顺序点选；不再要求选中计数逐个递增（平台会保留/合并部分选中状态）
          for (const cardInfo of ordered) {
            await current();
            const card = libraryDialog.locator(`[data-asset-id="${cardInfo.assetId.replace(/["\\]/gu, '')}"]:visible`);
            if (await card.count() !== 1) throw new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: 目标素材不唯一');
            if (await card.getAttribute('aria-pressed') !== 'true') await card.click({ timeout: timeoutMs });
            await page.waitForTimeout(250);
          }
        }
        }
        const selected=await readLibrarySelectedCount(libraryDialog);
        // 放宽：按上传顺序回填时允许计数与基线不同（平台可能保留历史选中），只要覆盖本任务数量
        // 放宽：只要求确实选中了素材；最终以编辑器回填审计为准
        if (selected === 0) throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 没有选中任何素材');
        const confirm=libraryDialog.getByRole('button',{name:/^确认(?:\s*[（(]\s*\d+\s*[）)])?$/u}).and(page.locator(':visible'));
        if (await confirm.count()!==1 || !await confirm.isEnabled()) throw new Error('JIMENG_LIBRARY_SELECTION_UNCERTAIN: 确认入口不可用');
        await current(); await confirm.click({timeout:timeoutMs});
        await libraryDialog.waitFor({state:'hidden',timeout:timeoutMs});
      } catch (error) {
        if (/JIMENG_LIBRARY_/.test(String(error?.message||error))) throw error;
        throw new Error(`JIMENG_LIBRARY_SELECTION_UNCERTAIN: 资产库回填未确认，保留原任务 (${error?.message||error})`);
      } finally {
        if (receiptListener) page.off('response', captureUploadReceipt);
      }
    }
    if (receiptListener) page.off('response', captureUploadReceipt);
    if (libraryDialog) return {
      assetLibrary: true,
      selectedAssetIds: Array.isArray(picks) ? picks.map(card => card.assetId).filter(Boolean) : [],
      // A file chooser or a newly visible card does not prove ownership: Jimeng
      // can deduplicate against a material outside the visible page. Preserve
      // all selected library materials unless exclusive creation is proven.
      cleanupAssetIds: [],
    };
  }
  await current();
}

export function preparationFailurePatch(task, error, command = 'prepare') {
  const reason = String(error?.message || error).slice(0, 1200);
  // Submit can fail before durable intent (e.g. stale SPA history). Report
  // technical failures through the same bounded recovery as preparation,
  // never turn a budget/manual confirmation or a paid attempt into a retry.
  const preIntentSubmit = command === 'submit'
    && ['awaiting_confirmation', 'auto_confirming'].includes(task?.state)
    && task?.confirmationDecision !== 'manual_required'
    && /^(?:JIMENG_|提交前(?:提示词|参考图|附件|模型|配置)|没有找到(?:画幅\/分辨率按钮|生成提交按钮|提示词输入框|可核验的提示词输入框)|生成模式实际为)/u.test(reason);
  if (!task || task.submissionAttempt || task.submittedAt || task.boundRecord
    || ['submitted', 'conversation_renamed', 'result_watch_installed', 'result_detected', 'result_collected'].includes(task.automation?.checkpoint)
    || (!['filling', 'blocked_setup', 'blocked_interference'].includes(task.state) && !preIntentSubmit)) return null;
  // Library upload may already have succeeded. Any uncertainty after entering
  // that path needs review, not another automatic upload on the next tick.
  const libraryUncertain = /^JIMENG_LIBRARY_/u.test(reason);
  const exhausted = task.automation.stageAttempt >= task.automation.maxStageAttempts || libraryUncertain;
  return {
    state: exhausted ? 'awaiting_manual' : 'blocked_interference',
    error: `提交前准备失败：${reason}。${libraryUncertain ? '素材库结果待核对；停止自动补传，保留原任务和素材。' : exhausted ? '已用尽自动恢复次数；保留原任务和素材，等待处理，其他队列继续。' : '约 1 分钟后从原任务自动恢复；尚未付费提交。'}`,
  };
}

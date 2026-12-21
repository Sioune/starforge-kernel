import { selectGenerationRecord } from './generation-identity.mjs';

// Home retains the previous workspace query after a SPA navigation. That
// parameter is not evidence that its fresh composer belongs to that workspace.
function isFreshComposerUrl(value) {
  const url = new URL(value);
  return url.origin === 'https://jimeng.jianying.com' && (url.pathname === '/ai-tool/home'
    || url.pathname === '/ai-tool/generate' && ['', '0'].includes(url.searchParams.get('workspace') ?? ''));
}

async function openSubmissionWorkspaceRow(page, name, isCurrent = async () => true) {
  const row = () => page.locator('[class*="workspace-row-"]:visible')
    .filter({ hasText: new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'u') });
  const click = async () => {
    if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
    if (await row().count() !== 1) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS');
    const title = row().getByText(name, { exact: true });
    // The sidebar now nests conversations under collapsible project-section
    // headers. A transparent toggle can intercept Playwright's hit-target
    // check even though the row is visible; force the DOM click (same event,
    // no hit-test) so a row inside a transitioning section still opens.
    // The sidebar now nests conversations under collapsible project-section
    // headers. A transparent toggle can intercept Playwright's hit-target
    // check even though the row is visible; dispatch the row's DOM click to
    // activate its React handler without the hit-test.
    await (await title.count() === 1 ? title : row()).evaluate(element => element.click());
  };
  const fromHome = new URL(page.url()).pathname === '/ai-tool/home';
  await click();
  if (fromHome) {
    // On Home the first sidebar click can only mount /generate and discard the
    // requested selection. Reacquire that same title once, only in the empty
    // generator route; never retry a click in a different private workspace.
    await page.waitForFunction(name => {
      const active = [...document.querySelectorAll('[class*="workspace-row-active-"]')]
        .some(row => row.textContent.trim() === name && row.getBoundingClientRect().width > 0);
      const url = new URL(location.href), id = url.searchParams.get('workspace');
      return active || url.origin === 'https://jimeng.jianying.com' && url.pathname === '/ai-tool/generate' && (!id || id === '0');
    }, name, { timeout: 8000 });
    if (!await row().and(page.locator('[class*="workspace-row-active-"]')).count()) {
      if (!isFreshComposerUrl(page.url()) || new URL(page.url()).pathname !== '/ai-tool/generate')
        throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
      await row().waitFor({ state: 'visible', timeout: 8000 });
      await click();
    }
  }
  await row().and(page.locator('[class*="workspace-row-active-"]')).waitFor({ state: 'visible', timeout: 8000 });
}

// This function is serialized into the browser. Only read rendered records;
// never treat a composer, a loading animation or same-prompt history as a result.
export function readGenerationRecords({ expectedPrompt, boundRecordKey, expectedReferenceCount }) {
  const normalize = value => String(value ?? '').replace(/\s+/gu, '');
  const records = [...document.querySelectorAll('[data-generated-record-key]')];
  const candidates = [];
  for (const [recordIndex, record] of records.entries()) {
    const recordKey = record.getAttribute('data-generated-record-key') || '';
    if (!recordKey || record.querySelector('.ProseMirror')) continue;
    const rect = record.getBoundingClientRect(), computed = getComputedStyle(record);
    if (rect.width <= 0 || rect.height <= 0 || ['hidden', 'collapse'].includes(computed.visibility)) continue;
    if (boundRecordKey) {
      // A durable nonce-bound UUID is ownership. UI text may be truncated,
      // folded, or reformatted after generation; do not re-gate it on text.
      if (recordKey !== boundRecordKey) continue;
    } else {
      if (!/video-record|image-record/.test(String(record.className ?? ''))) continue;
      const visiblePrompt = normalize(record.querySelector('[class*="prompt-vizNeD"], [class*="prompt-value-container-"]')?.textContent);
      const exact = visiblePrompt === expectedPrompt || normalize(record.textContent).includes(expectedPrompt)
        || [...record.querySelectorAll('span, p, div')].some(element => normalize(element.textContent) === expectedPrompt);
      if (!expectedPrompt || !exact) continue;
    }
    const style = record.querySelector('[class*="record-reference-"]')?.getAttribute('style') || '';
    candidates.push({ recordIndex, recordKey,
      handoffKey: record.getAttribute('data-generated-record-handoff-key') || '',
      promptMatch: boundRecordKey ? 'bound-record' : 'exact',
      referenceCount: Number(style.match(/--reference-count:\s*(\d+)/)?.[1] ?? 0), expectedReferenceCount,
      referenceSources: [...record.querySelectorAll('[class*="record-reference-"] img')]
        .map(image => image.currentSrc || image.src || '').filter(src => /^https?:/.test(src)),
      videos: [...record.querySelectorAll('video')].map((video, videoIndex) => ({ videoIndex,
        src: video.currentSrc || video.src || '', duration: Number(video.duration || 0), readyState: Number(video.readyState || 0),
      })).filter(video => /^https?:|^blob:/.test(video.src)),
    });
  }
  return candidates;
}

export async function readTaskGenerationRecords(page, task) {
  return page.evaluate(readGenerationRecords, { expectedPrompt: String(task.prompt ?? '').replace(/\s+/gu, ''),
    expectedReferenceCount: task.referenceImages.length, boundRecordKey: task.boundRecord?.recordKey });
}

export async function readSubmissionWorkspaceName(page) {
  const active = page.locator('[class*="workspace-row-active-"]:visible');
  if (await active.count() !== 1) return undefined;
  const name = (await active.innerText()).trim();
  return name && name.length <= 256 ? name : undefined;
}

export async function readSubmissionWorkspaceNames(page) {
  return [...new Set((await page.locator('[class*="workspace-row-"]:visible').allInnerTexts()).map(name => name.trim()).filter(Boolean))];
}

const renderedGenerationKeys = page => page.evaluate(() => [...new Set([...document.querySelectorAll('[data-generated-record-key]')]
  .filter(element => { const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    return !element.querySelector('.ProseMirror') && rect.width > 0 && rect.height > 0
      && !['hidden', 'collapse'].includes(style.visibility); })
  .map(element => element.getAttribute('data-generated-record-key')).filter(Boolean))]);

async function saveHandoff(task, patch, persist, isCurrent) {
  if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  const saved = await persist(patch);
  if (saved?.id !== task.id || saved.submissionAttempt?.nonce !== task.submissionAttempt.nonce
    || (patch.boundRecord && saved.boundRecord?.recordKey !== patch.boundRecord.recordKey)
    || (patch.workPageFingerprint && saved.automation?.workPageFingerprint !== patch.workPageFingerprint)
    || (patch.conversationLocator && JSON.stringify(saved.automation?.conversationLocator) !== JSON.stringify(patch.conversationLocator)))
    throw new Error('JIMENG_SUBMISSION_HANDOFF_NOT_SAVED: 原会话或结果身份保存失败，仅回收不重新提交');
  Object.assign(task, saved);
}

// Immediately after this task's original paid click, the SPA may still show
// its blank home/composer for several seconds. Capture the asynchronous handoff
// BEFORE releasing the worker. Home-origin submissions can create a new sidebar
// conversation without navigating the composer. Only that single newly appeared
// title, witnessed immediately before payment, may be opened; never scan history.
export async function captureSubmittedConversation(page, task, { persist, isCurrent, beforeNames, recovering = false, timeoutMs = 60000, intervalMs = 500 } = {}) {
  if (!task.submissionAttempt || task.submissionAttempt.jobId !== task.id) throw new Error('JIMENG_RESULT_IDENTITY_REQUIRED');
  const witness = task.automation?.conversationWitness;
  const witnessed = witness?.version === 1 && witness.jobId === task.id && Array.isArray(witness.beforeNames)
    && witness.desiredName?.endsWith(` · ${task.id}`);
  const deadline = Date.now() + timeoutMs;
  let observedUrl;
  let openedFreshName;
  let deferredLocator;
  const beforeNavigationKeys = new Set();
  const originalUrl = new URL(task.submissionAttempt.pageUrl);
  const handoffWindow = recovering && JSON.stringify(beforeNames) === JSON.stringify(task.submissionAttempt.workspaceNames) ? 600000 : 120000;
  const immediateHomeHandoff = witnessed && witness.reused === false && !task.boundRecord
    && Array.isArray(beforeNames) && beforeNames.every(name => typeof name === 'string')
    && task.submissionAttempt.baselineRecordKeys.length === 0 && isFreshComposerUrl(originalUrl.href)
    && Number.isFinite(Date.parse(task.submittedAt)) && Date.now() - Date.parse(task.submittedAt) <= handoffWindow;
  do {
    if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 原提交归属或状态已改变');
    const record = selectGenerationRecord(task, (await readTaskGenerationRecords(page, task))
      .filter(candidate => !beforeNavigationKeys.has(candidate.recordKey)));
    const patch = {};
    const url = new URL(page.url());
    if (url.origin !== 'https://jimeng.jianying.com') throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 已离开原提交页面');
    if (observedUrl && observedUrl !== url.href) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 提交后原会话被切换');
    const name = await readSubmissionWorkspaceName(page);
    const workspaceId = url.searchParams.get('workspace');
    const owned = task.automation?.conversationWorkspace;
    const staleHomeWorkspace = url.pathname === '/ai-tool/home' && originalUrl.pathname === '/ai-tool/home'
      && workspaceId === originalUrl.searchParams.get('workspace');
    const privateObserved = !staleHomeWorkspace && workspaceId && workspaceId !== '0' && name && name !== '默认创作'
      && (owned?.pageUrl === url.href || (witnessed && (!witness.beforeNames.includes(name) || name === witness.desiredName)));
    let recordOwned = privateObserved;
    if (openedFreshName) {
      if (name !== openedFreshName) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 新提交会话被切换');
      // The selected sidebar can update before its feed. Bind/save only once
      // this new conversation renders the unique exact prompt and all references.
      const keys = await renderedGenerationKeys(page);
      // Current Jimeng can keep /generate unchanged after selecting its new
      // conversation. The witnessed fresh row and its unique new exact card
      // prove the paid handoff; a private URL is optional navigation metadata.
      recordOwned = name === openedFreshName && record
        && record.referenceCount === task.referenceImages.length && keys.length === 1 && keys[0] === record.recordKey;
    }
    if (privateObserved && (!recovering || recordOwned)) {
      observedUrl = url.href;
      if (task.automation?.workPageFingerprint !== observedUrl) patch.workPageFingerprint = observedUrl;
      if (!task.automation?.conversationLocator?.pageUrl) patch.conversationLocator = {
        ...(task.automation?.conversationLocator ?? deferredLocator ?? { version: 1, jobId: task.id, submissionNonce: task.submissionAttempt.nonce,
          name, observedAt: new Date().toISOString() }), pageUrl: observedUrl,
      };
    }
    // While the sidebar/feed settles, an old selected title may still be on
    // screen. Do not bind its matching history card as this new paid result.
    if (record && !task.boundRecord && (!witnessed || recordOwned)) patch.boundRecord = { recordKey: record.recordKey,
      handoffKey: record.handoffKey, submissionNonce: task.submissionAttempt.nonce };
    if (Object.keys(patch).length) {
      await saveHandoff(task, patch, persist, isCurrent);
    }
    if (task.boundRecord && (!witnessed || observedUrl || (openedFreshName && recordOwned))) return { bound: true, pageUrl: observedUrl };
    if (!openedFreshName && !observedUrl && isFreshComposerUrl(url.href) && immediateHomeHandoff
      && Date.now() - Date.parse(task.submittedAt) <= handoffWindow) {
      const freshNames = [...new Set(await readSubmissionWorkspaceNames(page))]
        .filter(value => value !== '默认创作' && !beforeNames.includes(value) && !witness.beforeNames.includes(value));
      if (freshNames.length > 1) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS: 提交后出现多个新会话，不能猜测原结果');
      if (freshNames.length === 1) {
        const freshName = freshNames[0];
        const escaped = freshName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const row = page.locator('[class*="workspace-row-"]:visible').filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`, 'u') });
        if (await row.count() !== 1) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS');
        for (const key of await renderedGenerationKeys(page)) beforeNavigationKeys.add(key);
        // Persist the witnessed new sidebar title before any click. A process
        // crash, delayed route or later optional rename cannot lose this handoff.
        const newLocator = { version: 1, jobId: task.id, submissionNonce: task.submissionAttempt.nonce,
          name: freshName, observedAt: new Date().toISOString() };
        if (recovering) { deferredLocator = newLocator;if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED'); }
        else await saveHandoff(task, { conversationLocator: newLocator }, persist, isCurrent);
        if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
        await openSubmissionWorkspaceRow(page, freshName, isCurrent);
        openedFreshName = freshName;
        continue;
      }
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  } while (Date.now() <= deadline);
  return { bound: Boolean(task.boundRecord), pageUrl: observedUrl, pending: true };
}

// Navigating history does not submit anything. Once bound, search only for the
// same UUID in this worker's account; unrelated prompts can never authorize a take.
export async function restoreGenerationWorkspace(page, task, { persist, isCurrent, preferredName, verifyRecordReferences } = {}) {
  if (!task.submissionAttempt) throw new Error('JIMENG_RESULT_IDENTITY_REQUIRED: 缺少原提交身份，拒绝猜测会话');
  if (preferredName !== undefined && (!task.boundRecord || typeof preferredName !== 'string' || !preferredName.trim() || preferredName.length > 256))
    throw new Error('JIMENG_RESULT_IDENTITY_REQUIRED: 定向回收必须已有原付费结果编号');
  if (isCurrent && !await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  // A verified rename has its own receipt. The paid submission remains immutable.
  const workspace = task.automation?.conversationWorkspace;
  const locator = task.automation?.conversationLocator;
  if (locator && (locator.version !== 1 || locator.jobId !== task.id || locator.submissionNonce !== task.submissionAttempt.nonce))
    throw new Error('JIMENG_RESULT_IDENTITY_MISMATCH: 会话定位回执不属于原提交');
  const ownedWorkspace = workspace?.version === 1 && workspace.jobId === task.id && workspace.name?.endsWith(` · ${task.id}`)
    && (!workspace.recordKey || (workspace.recordKey === task.boundRecord?.recordKey && workspace.submissionNonce === task.submissionAttempt.nonce));
  let originalUrl = task.submissionAttempt.pageUrl;
  const creationWitness = task.automation?.conversationWitness;
  const witnessedCreation = creationWitness?.jobId === task.id && creationWitness.desiredName?.endsWith(` · ${task.id}`);
  let observedIndependentWorkspace = false;
  if (locator?.pageUrl) {
    originalUrl = locator.pageUrl;
    observedIndependentWorkspace = true;
  }
  if (!locator?.pageUrl && (task.boundRecord || witnessedCreation) && task.automation?.workPageFingerprint) {
    const observed = new URL(task.automation.workPageFingerprint, originalUrl);
    if (observed.origin === 'https://jimeng.jianying.com' && observed.searchParams.get('workspace')
      && observed.searchParams.get('workspace') !== '0') {
      originalUrl = observed.href;
      observedIndependentWorkspace = Boolean(witnessedCreation);
    }
  }
  // A before-payment rename receipt can refer to the composer workspace. The
  // paid handoff may subsequently create another workspace; its nonce-bound
  // locator must take precedence over that older naming receipt.
  const url = new URL(locator?.pageUrl ?? (ownedWorkspace ? workspace.pageUrl : originalUrl));
  if (url.origin !== 'https://jimeng.jianying.com') throw new Error('原提交会话不属于即梦');
  const searchDeadline = Date.now() + 90000; // Bounded below the durable worker lease; never wander indefinitely.
  const readBound = async () => {
    if (!task.boundRecord || !(await readTaskGenerationRecords(page, task)).length) return false;
    await page.evaluate(key => {
      const record = [...document.querySelectorAll('[data-generated-record-key]')]
        .find(element => element.getAttribute('data-generated-record-key') === key && !element.querySelector('.ProseMirror'));
      record?.scrollIntoView({ block: 'center' });
    }, task.boundRecord.recordKey);
    await page.waitForTimeout(300);
    return true;
  };
  // The submitted worker can still be displaying its exact bound UUID even
  // when the SPA has no independent URL. Keep that feed instead of resetting
  // it to the home page and relying on a mutable conversation title.
  if (locator && !locator.pageUrl && !ownedWorkspace && new URL(page.url()).origin === url.origin && await readBound()) return true;
  // Recover an already rendered paid card before resetting its feed or opening
  // history. A temporary title can be gone while the original video is on screen.
  // The same full-prompt/reference/nonce and ambiguity checks still apply.
  if (locator && !locator.pageUrl && !ownedWorkspace && !task.boundRecord
    && new URL(page.url()).origin === url.origin && (await readTaskGenerationRecords(page, task)).length
    && await recoverRenamedSubmissionWorkspace(page, task, { persist, isCurrent, verifyRecordReferences })) return true;
  await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // The conversation feed renders after the shell; give the paid record time to
  // appear before deciding it is missing.
  await page.waitForTimeout(4000);
  if (await readBound()) return true;
  // The first result can appear after the submission response was saved. Stay
  // in the original observed private workspace, never bind same-prompt history
  // after switching back to a stale shared-default label.
  if (!task.boundRecord && observedIndependentWorkspace
    && new URL(page.url()).origin === url.origin && new URL(page.url()).searchParams.get('workspace') === url.searchParams.get('workspace')) return true;
  if (!task.boundRecord && !locator && witnessedCreation && task.submissionAttempt.workspaceNames && persist && isCurrent
    && isFreshComposerUrl(page.url())) {
    const handoff = await captureSubmittedConversation(page, task, { persist, isCurrent,
      beforeNames: task.submissionAttempt.workspaceNames, recovering: true, timeoutMs: 45000 });
    if (handoff.bound || task.automation?.conversationLocator?.pageUrl) return true;
  }
  const rows = () => page.locator('[class*="workspace-row-"]:visible');
  const names = async () => (await rows().allInnerTexts()).map(text => text.trim());
  const exactRow = name => rows().filter({ hasText: new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'u') });
  const settleBound = async () => {
    // React marks the selected conversation before its asynchronous feed loads.
    // A fixed 600 ms sleep was shorter than production feed requests.
    const deadline = Math.min(Date.now() + 8000, searchDeadline);
    do {
      if (await readBound()) return true;
      await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    return false;
  };
  const visit = async name => {
    const row = exactRow(name);
    if (await row.count() !== 1) return { located: false, found: false };
    const beforeWorkspaceId = new URL(page.url()).searchParams.get('workspace');
    const beforeName = await readSubmissionWorkspaceName(page);
    // Never keep a list index across a render: the sidebar can reorder/shrink.
    if (isCurrent && !await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
    await openSubmissionWorkspaceRow(page, name, isCurrent);
    if (await readSubmissionWorkspaceName(page) !== name) throw new Error('JIMENG_WORKSPACE_SWITCH_FAILED: 原会话切换未确认');
    if (!task.boundRecord) {
      if (locator && name === locator.name) {
        await page.waitForFunction(({ beforeWorkspaceId, alreadyOwn }) => { const id = new URL(location.href).searchParams.get('workspace');
          return id && id !== '0' && (alreadyOwn || id !== beforeWorkspaceId); }, { beforeWorkspaceId, alreadyOwn: beforeName === name }, { timeout: 8000 });
        const actualUrl = new URL(page.url());
        if (actualUrl.origin !== 'https://jimeng.jianying.com') throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
        if (persist && isCurrent && !locator.pageUrl) await saveHandoff(task, {
          conversationLocator: { ...locator, pageUrl: actualUrl.href }, workPageFingerprint: actualUrl.href,
        }, persist, isCurrent);
      }
      return { located: true, found: true };
    }
    if (await settleBound()) return { located: true, found: true };
    // Histories may be virtualized. Load older records without touching composer.
    if (task.boundRecord) for (let index = 0; index < 4 && Date.now() < searchDeadline; index++) {
      const moved = await page.evaluate(() => {
        const record = document.querySelector('[data-generated-record-key]');
        for (let node = record?.parentElement; node && node !== document.body; node = node.parentElement) {
          if (node.scrollHeight > node.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
            if (node.scrollTop <= 0) return false;
            node.scrollTop = 0; return true;
          }
        }
        return false;
      });
      if (!moved) break;
      await page.waitForTimeout(400);
      if (await settleBound()) return { located: true, found: true };
    }
    return { located: true, found: false };
  };
  const witness = task.automation?.conversationWitness;
  const witnessedName = task.boundRecord && witness?.jobId === task.id && witness.desiredName?.endsWith(` · ${task.id}`) ? witness.desiredName : undefined;
  const staleSharedName = !task.boundRecord && witnessedCreation && creationWitness.reused === false
    && isFreshComposerUrl(task.submissionAttempt.pageUrl);
  const hints = [locator?.name, ownedWorkspace ? workspace.name : undefined, witnessedName,
    staleSharedName ? undefined : task.submissionAttempt.workspaceName, task.automation?.dedicatedSessionName].filter(Boolean);
  // An operator may narrow a recovery search to a visible conversation, but
  // its title never authorizes ownership: only the already saved UUID does.
  if (preferredName !== undefined) {
    if ((await visit(preferredName)).found) return true;
    throw new Error('JIMENG_BOUND_WORKSPACE_NOT_FOUND: 指定会话未找到原结果编号，拒绝回收其他视频');
  }
  for (const hint of hints) {
    const result = await visit(hint);
    if (result.found) return true;
    if (result.located && (hint === task.submissionAttempt.workspaceName || (ownedWorkspace && hint === workspace.name))) return false;
  }
  // Only recent conversations remain in the collapsed sidebar. A saved
  // nonce-owned title without its URL can still be in the history panel.
  // Expand that panel before declaring the original submission lost; retry
  // only the persisted hints while an unbound result has no UUID authority.
  if (!task.boundRecord
    && await recoverRenamedSubmissionWorkspace(page, task, { persist, isCurrent, verifyRecordReferences })) return true;
  if (task.boundRecord || hints.length) {
    const sidebarMore = page.locator('button[class*="show-more-"]:visible');
    const more = await sidebarMore.count() === 1 ? sidebarMore : page.getByText('更多', { exact: true }).and(page.locator(':visible'));
    if (await more.count() === 1 && await more.isVisible()) {
      if (isCurrent && !await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
      // New project-section headers can intercept Playwright's pointer hit-test
      // even while this button is visible; dispatch its DOM click directly.
      await more.evaluate(element => element.click());
      await page.waitForTimeout(400);
      const historyDeadline = Math.min(Date.now() + 8000, searchDeadline);
      do {
        for (const hint of hints) {
          const result = await visit(hint);
          if (result.found) return true;
          if (result.located && (hint === task.submissionAttempt.workspaceName || (ownedWorkspace && hint === workspace.name))) return false;
        }
        if (task.boundRecord || Date.now() >= historyDeadline) break;
        await page.waitForTimeout(250);
      } while (Date.now() < historyDeadline);
    }
  }
  // An unbound submission may only visit its persisted workspace, not discover
  // an arbitrary fresh same-prompt record elsewhere in the account.
  if (!task.boundRecord) {
    if (await recoverRenamedSubmissionWorkspace(page, task, { persist, isCurrent, verifyRecordReferences })) return true;
    throw new Error('JIMENG_WORKSPACE_NOT_FOUND: 未绑定结果且无法定位已保存的原会话，只回收原任务，不重新生成');
  }
  // Older packages have no real workspace name. Default is the observed original
  // submission conversation, not the fictional automation session title.
  const defaultResult = await visit('默认创作');
  if (defaultResult.found) return true;
  if (task.automation?.workPageFingerprint) {
    const witness = new URL(task.automation.workPageFingerprint, url);
    if (defaultResult.located && witness.origin === url.origin && witness.searchParams.get('workspace') === '0') return false;
  }
  // Selecting default can navigate and collapse the history again. Expand
  // the newly mounted sidebar before the UUID-only legacy search as well.
  const historyMore = page.locator('button[class*="show-more-"]:visible');
  if (await historyMore.count() === 1 && await historyMore.isVisible()) {
    if (isCurrent && !await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
      await historyMore.evaluate(element => element.click());
    await page.waitForTimeout(400);
  }
  for (const name of [...new Set(await names())].slice(0, 32)) {
    if (Date.now() >= searchDeadline) break;
    if (hints.includes(name) || name === '默认创作') continue;
    if ((await visit(name)).found) return true;
  }
  // A failed bounded legacy search must not strand the watcher in the oldest
  // unrelated conversation. Keep watching the default feed by original UUID.
  if (defaultResult.located) await visit('默认创作');
  return false;
}

// A platform-generated title can replace the witnessed temporary title before
// its click completes. Recover only that lost paid handoff: never use prompt
// equality alone, old conversations, another job's title or partial references.
export async function recoverRenamedSubmissionWorkspace(page, task, { persist, isCurrent, verifyRecordReferences } = {}) {
  const locator = task.automation?.conversationLocator, witness = task.automation?.conversationWitness;
  const attempt = task.submissionAttempt;
  if (task.boundRecord || !locator || locator.pageUrl || !attempt || !task.submittedAt || !persist || !isCurrent || !verifyRecordReferences
    || locator.jobId !== task.id || locator.submissionNonce !== attempt.nonce || locator.version !== 1
    || witness?.version !== 1 || witness.jobId !== task.id || witness.reused !== false
    || !witness.desiredName?.endsWith(` · ${task.id}`) || !Array.isArray(witness.beforeNames)
    || !Array.isArray(attempt.workspaceNames) || !Array.isArray(attempt.baselineRecordKeys) || attempt.baselineRecordKeys.length
    || witness.beforeNames.includes(locator.name) || attempt.workspaceNames.includes(locator.name)
    || !isFreshComposerUrl(attempt.pageUrl)
    || !Number.isFinite(Date.parse(locator.observedAt))
    || Date.parse(locator.observedAt) < Date.parse(task.submittedAt)
    || Date.parse(locator.observedAt) - Date.parse(task.submittedAt) > 120000) return false;
  const check = async () => { if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED'); };
  await check();
  const prior = new Set([...witness.beforeNames, ...attempt.workspaceNames, '默认创作']);
  const candidates = (await readSubmissionWorkspaceNames(page)).filter(name => !prior.has(name) && !/ · job_[\w-]+$/u.test(name));
  if (!candidates.length) return false;
  if (candidates.length > 4) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS: 新增未绑定会话过多，请核对原任务');
  const matches = [];
  const readMatch = async (priorKeys = new Set(), expectedKey) => {
    const records = await readTaskGenerationRecords(page, task);
    const record = selectGenerationRecord(task, expectedKey ? records.filter(value => value.recordKey === expectedKey) : records);
    if (!record || priorKeys.has(record.recordKey) || record.referenceCount !== task.referenceImages.length
      || record.referenceSources.length !== task.referenceImages.length) return null;
    const keys = await renderedGenerationKeys(page);
    if (keys.length !== 1 || keys[0] !== record.recordKey || !await verifyRecordReferences(record)) return null;
    return record;
  };
  for (const name of candidates) {
    await check();
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const row = page.locator('[class*="workspace-row-"]:visible').filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`, 'u') });
    if (await row.count() !== 1) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS');
    const priorKeys = await readSubmissionWorkspaceName(page) === name ? new Set() : new Set(await renderedGenerationKeys(page));
    await openSubmissionWorkspaceRow(page, name, isCurrent);
    const deadline = Date.now() + 8000;
    do {
      await check();
      if (await readSubmissionWorkspaceName(page) !== name) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
      const url = new URL(page.url());
      if (url.origin !== 'https://jimeng.jianying.com') throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
      const record = await readMatch(priorKeys);
      if (record && url.searchParams.get('workspace') && url.searchParams.get('workspace') !== '0') {
        matches.push({ name, url: url.href, record }); break;
      }
      const keys = await renderedGenerationKeys(page);
      if (keys.length && keys.every(key => !priorKeys.has(key))) break;
      await page.waitForTimeout(250);
    } while (Date.now() < deadline);
  }
  if (matches.length > 1) throw new Error('JIMENG_RESULT_AMBIGUOUS: 多条新增会话符合原提交，不绑定任意结果');
  if (!matches.length) return false;
  const match = matches[0];
  await check();
  if (page.url() !== match.url) {
    await page.goto(match.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  // Returning from the ambiguity scan reloads the SPA shell, not its result
  // feed. Wait for the proven UUID and all reference images; an empty/stale feed
  // is loading, not evidence that the paid task or conversation changed.
  let record;
  const finalDeadline = Date.now() + 8000;
  do {
    await check();
    if (page.url() !== match.url) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 原会话地址已改变');
    record = await readMatch(new Set(), match.record.recordKey);
    if (record) break;
    await page.waitForTimeout(250);
  } while (Date.now() < finalDeadline);
  if (!record) throw new Error('JIMENG_RESULT_NOT_READY: 已核验原视频，会话结果尚未重新挂载');
  await saveHandoff(task, { boundRecord: { recordKey: record.recordKey, handoffKey: record.handoffKey, submissionNonce: attempt.nonce },
    conversationLocator: { ...locator, pageUrl: match.url }, workPageFingerprint: match.url }, persist, isCurrent);
  return true;
}

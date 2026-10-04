// This function is serialized into the browser. Only read rendered records;
// never treat a composer, a loading animation or same-prompt history as a result.
export function readGenerationRecords({ expectedPrompt, boundRecordKey, expectedReferenceCount }) {
  const normalize = value => String(value ?? '').replace(/\s+/gu, '');
  const records = [...document.querySelectorAll('[data-generated-record-key]')];
  const candidates = [];
  for (const [recordIndex, record] of records.entries()) {
    const recordKey = record.getAttribute('data-generated-record-key') || '';
    if (!recordKey || record.querySelector('.ProseMirror')) continue;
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

// Navigating history does not submit anything. Once bound, search only for the
// same UUID in this worker's account; unrelated prompts can never authorize a take.
export async function restoreGenerationWorkspace(page, task) {
  if (!task.submissionAttempt) throw new Error('JIMENG_RESULT_IDENTITY_REQUIRED: 缺少原提交身份，拒绝猜测会话');
  const url = new URL(task.submissionAttempt.pageUrl);
  if (url.origin !== 'https://jimeng.jianying.com') throw new Error('原提交会话不属于即梦');
  await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1500);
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
  if (await readBound()) return true;
  const rows = () => page.locator('[class*="workspace-row-"]:visible');
  const names = async () => (await rows().allTextContents()).map(text => text.trim());
  const visit = async name => {
    const currentNames = await names();
    const matches = currentNames.flatMap((value, index) => value === name ? [index] : []);
    if (matches.length !== 1) return false; // Duplicate titles are not a stable locator.
    await rows().nth(matches[0]).click({ timeout: 8000, noWaitAfter: true });
    await page.waitForTimeout(600);
    if (!task.boundRecord) return true;
    if (await readBound()) return true;
    // Histories may be virtualized. Load older records without touching composer.
    if (task.boundRecord) for (let index = 0; index < 4; index++) {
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
      if (await readBound()) return true;
    }
    return false;
  };
  const hints = [task.submissionAttempt.workspaceName, task.automation?.dedicatedSessionName].filter(Boolean);
  for (const hint of hints) if (await visit(hint)) return true;
  // An unbound submission may only visit its persisted workspace, not discover
  // an arbitrary fresh same-prompt record elsewhere in the account.
  if (!task.boundRecord) throw new Error('JIMENG_WORKSPACE_NOT_FOUND: 未绑定结果且无法定位已保存的原会话，只回收原任务，不重新生成');
  const more = page.getByText('更多', { exact: true });
  if (await more.count() === 1 && await more.isVisible()) {
    await more.click({ timeout: 8000, noWaitAfter: true });
    await page.waitForTimeout(400);
  }
  for (const name of [...new Set(await names())].slice(0, 32)) {
    if (hints.includes(name)) continue;
    if (await visit(name)) return true;
  }
  return false;
}

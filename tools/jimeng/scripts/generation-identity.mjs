// Prompt equality describes content, not ownership of a paid generation.
export function selectGenerationRecord(task, records) {
  const attempt = task.submissionAttempt;
  if (!attempt || attempt.jobId !== task.id || attempt.promptSha256 !== task.promptSha256)
    throw new Error("JIMENG_RESULT_IDENTITY_REQUIRED: 缺少本任务提交身份，不能按相同提示词回收历史视频；请人工核对原任务");
  const bound = task.boundRecord;
  if (bound) assertBoundRecord(task, bound);
  const unique = new Map();
  for (const record of records) {
    if (!record.recordKey) continue;
    if (bound ? record.recordKey !== bound.recordKey
      : attempt.baselineRecordKeys.includes(record.recordKey)) continue;
    const prior = unique.get(record.recordKey);
    const score = value => (value.videos ?? []).filter(video => video.duration > 0 && video.readyState > 0
      && !/record-loading-animation|\/jimeng\/static\/media\//i.test(video.src ?? '')).length * 10
      + Number(value.referenceCount === task.referenceImages.length);
    if (!prior || score(record) > score(prior)) unique.set(record.recordKey, record);
  }
  if (unique.size > 1) throw new Error("JIMENG_RESULT_AMBIGUOUS: 本次提交出现多个新结果，禁止自动取历史片或任意一片");
  return [...unique.values()][0] ?? null;
}

export function assertSubmissionAttempt(task, attempt) {
  const fail = () => { throw new Error("JIMENG_SUBMISSION_IDENTITY_INVALID: 提交身份与当前任务不一致或已被替换"); };
  if (!attempt || attempt.version !== 1 || attempt.jobId !== task.id || !/^[a-f0-9-]{16,64}$/i.test(attempt.nonce ?? "")
    || attempt.promptSha256 !== task.promptSha256 || !Array.isArray(attempt.baselineRecordKeys)
    || attempt.baselineRecordKeys.length > 10000 || attempt.baselineRecordKeys.some(key => typeof key !== "string" || !key || key.length > 256)
    || !Array.isArray(attempt.referenceSha256s) || JSON.stringify(attempt.referenceSha256s) !== JSON.stringify(task.referenceImages.map(ref => ref.sha256))
    || attempt.referenceSha256s.some(hash => !/^[a-f0-9]{64}$/u.test(hash ?? ""))
    || !Number.isFinite(Date.parse(attempt.startedAt)) || Date.parse(attempt.startedAt) < Date.parse(task.createdAt)
    || Date.parse(attempt.startedAt) > Date.now() + 60000 || typeof attempt.pageUrl !== "string"
    || (attempt.workspaceName !== undefined && (typeof attempt.workspaceName !== 'string'
      || !attempt.workspaceName.trim() || attempt.workspaceName.length > 256))
    || (attempt.workspaceNames !== undefined && (!Array.isArray(attempt.workspaceNames) || attempt.workspaceNames.length > 10000
      || attempt.workspaceNames.some(name => typeof name !== 'string' || !name.trim() || name.length > 256)
      || new Set(attempt.workspaceNames).size !== attempt.workspaceNames.length))) fail();
  if (task.submissionAttempt && JSON.stringify(task.submissionAttempt) !== JSON.stringify(attempt)) fail();
  try { if (new URL(attempt.pageUrl).origin !== "https://jimeng.jianying.com") fail(); } catch { fail(); }
}

export async function beginGenerationSubmission({ task, baselineRecordKeys, pageUrl, workspaceName, workspaceNames, getTask, persist, click, nonce }) {
  const current = await getTask();
  if (current.submissionAttempt || current.submittedAt
    || !["awaiting_confirmation", "auto_confirming"].includes(current.state))
    throw new Error("JIMENG_ALREADY_SUBMITTED: 只允许当前未提交检查点点击一次生成");
  const attempt = { version: 1, jobId: task.id, nonce, promptSha256: task.promptSha256,
    referenceSha256s: task.referenceImages.map(ref => ref.sha256), baselineRecordKeys,
    startedAt: new Date().toISOString(), pageUrl, ...(workspaceName ? { workspaceName } : {}),
    ...(workspaceNames ? { workspaceNames } : {}) };
  assertSubmissionAttempt(task, attempt);
  const saved = await persist(attempt);
  if (saved?.submissionAttempt?.nonce !== nonce) throw new Error("提交身份未持久保存，未点击生成");
  const latest = await getTask();
  if (latest.submissionAttempt?.nonce !== nonce || latest.submittedAt
    || !["awaiting_confirmation", "auto_confirming"].includes(latest.state))
    throw new Error("提交前任务已变化，未点击生成");
  await click();
  return attempt;
}

export function assertBoundRecord(task, bound) {
  const attempt = task.submissionAttempt;
  if (!attempt || !bound || !bound.recordKey || typeof bound.recordKey !== "string" || bound.recordKey.length > 256
    || bound.submissionNonce !== attempt.nonce || attempt.baselineRecordKeys.includes(bound.recordKey)
    || (task.boundRecord && JSON.stringify(task.boundRecord) !== JSON.stringify(bound)))
    throw new Error("JIMENG_RESULT_IDENTITY_MISMATCH: 结果不属于当前提交，拒绝复用历史视频");
}

export async function openBoundResultDownload(page, record, targetVideo, click) {
  // Close any stale detail BEFORE opening the current card, even if Download is already visible.
  await page.keyboard.press("Escape");
  const cards = await page.locator(`[data-generated-record-key="${record.recordKey}"] [class*="video-card-container-"]:visible`).all();
  let card;
  for (const candidate of cards) {
    if (!await candidate.evaluate((element, src) => [...element.querySelectorAll('video')].some(video => (video.currentSrc || video.src) === src), targetVideo.src)) continue;
    card ??= candidate;
    if (await candidate.locator('video:visible').count()) { card = candidate;break; }
  }
  if (!card) throw new Error("JIMENG_RESULT_NOT_READY: 本任务原视频卡尚未挂载，等待刷新后再回收");
  const video = card.locator("video:visible").first();
  const dialog = page.locator('[role="dialog"]:visible, [class*="modal-wrapper-"]:visible').filter({ has: page.locator("video") }).last();
  const clicked = (await video.count()) ? video : card;
  // Jimeng occasionally consumes the first click as play/pause and does not
  // open the detail modal. Click again briefly if the modal did not appear;
  // never proceed unless the verified detail actually becomes visible.
  await click(clicked);
  try {
    await dialog.waitFor({ state: "visible", timeout: 5000 });
  } catch {
    await page.waitForTimeout(300);
    await click(clicked);
    await dialog.waitFor({ state: "visible", timeout: 30000 });
  }

  // Preview/detail use different transcoded objects and signed URLs on Jimeng.
  // Validate the detail's active record key, not its CDN host or URL signature.
  // Only inspect props on the video's local component chain inside this dialog;
  // the global history/store can contain every old record and is not evidence.
  let matched = false;
  const deadline = Date.now() + 10000;
  do {
    const identity = await dialog.evaluate(element => {
      const videos = [...element.querySelectorAll("video")];
      const recordKeys = new Set();
      for (const video of videos) {
        let node = video, firstFiber;
        while (node && element.contains(node)) {
          const fiberKey = Object.keys(node).find(key => key.startsWith("__reactFiber$"));
          if (fiberKey) { firstFiber = node[fiberKey]; break; }
          node = node.parentElement;
        }
        for (let fiber = firstFiber, index = 0; fiber && index < 24; fiber = fiber.return, index++) {
          if (fiber.stateNode instanceof Element && !element.contains(fiber.stateNode)) break;
          for (const key of [fiber.memoizedProps?.uniqueKey, fiber.memoizedProps?.id])
            if (typeof key === "string" && /^[a-f0-9-]{36}$/i.test(key)) recordKeys.add(key);
        }
      }
      return { recordKeys: [...recordKeys], sources: videos.map(video => video.currentSrc || video.src).filter(Boolean) };
    });
    if (identity.recordKeys.length) {
      if (identity.recordKeys.length !== 1 || identity.recordKeys[0] !== record.recordKey) break;
      matched = identity.sources.length > 0;
    } else matched = Boolean(targetVideo.src && identity.sources.includes(targetVideo.src));
    if (matched) break;
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  if (!matched) throw new Error("JIMENG_DOWNLOAD_IDENTITY_MISMATCH: 当前详情不是本任务结果，拒绝下载上一条视频");
  const download = dialog.locator("button:visible").filter({ hasText: /^下载$/ }).first();
  await download.waitFor({ state: "visible", timeout: 30000 });
  return download;
}

export async function captureBoundResultDownload(page, record, targetVideo, click, { isCurrent = async () => true, timeoutMs = 90000, attempts = 2 } = {}) {
  for (let index = 0; index < attempts; index++) {
    if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 原回收任务或租约已改变');
    const button = await openBoundResultDownload(page, record, targetVideo, click);
    if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 原回收任务或租约已改变');
    const pending = page.waitForEvent('download', { timeout: timeoutMs }).catch(() => null);
    await click(button);
    const download = await pending;
    if (download) {
      if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED: 下载完成时原任务或租约已改变');
      return download;
    }
    // A slow/failed site download may be retried only from this same UUID's
    // verified detail. Never use a generated preview or an old download file.
  }
  throw new Error('JIMENG_RESULT_DOWNLOAD_TIMEOUT: 原结果下载两次未响应，保留原付费任务继续回收');
}

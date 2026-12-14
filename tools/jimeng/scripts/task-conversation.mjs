import { clickThroughModal } from "./modal-guard.mjs";
const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rows = page => page.locator('[class*="workspace-row-"]:visible');
const exactRow = (page, name) => rows(page).filter({ hasText: new RegExp(`^\\s*${escaped(name)}\\s*$`, 'u') });

// Jimeng keeps the prior workspace mounted in a hidden route cache. Only
// rendered cards belong to the current surface; offscreen rendered history
// still counts, but display:none ancestors and visibility:hidden do not.
function currentRenderedRecordKeys(expectEmpty = false) {
  const keys = [...new Set([...document.querySelectorAll('[data-generated-record-key]')]
    .filter(record => {
      const rect = record.getBoundingClientRect(), style = getComputedStyle(record);
      return !record.querySelector('.ProseMirror') && rect.width > 0 && rect.height > 0
        && style.visibility !== 'hidden' && style.visibility !== 'collapse';
    }).map(record => record.getAttribute('data-generated-record-key')).filter(Boolean))];
  return expectEmpty ? keys.length === 0 : keys;
}

export function taskConversationTitle(task, dramaTitle = '') {
  if (!/^job_[A-Za-z0-9_-]+$/u.test(task.id ?? '')) throw new Error('Invalid original task ID');
  const suffix = ` · ${task.id}`;
  // The full task ID must survive truncation: retries and different dramas may
  // share episode/shot labels, but never share the conversation ownership label.
  const available = Math.max(0, 50 - suffix.length - 3);
  const identity = task.options?.jimengConversationIdentity;
  const label = normalize(task.conversationTitle);
  const parts = label.match(/^(.*?)\b(E\d+)\s*(SH\d+)\b/iu);
  const structured = identity?.version === 1 && /^E\d+$/iu.test(identity.episodeCode ?? '') && /^SH\d+$/iu.test(identity.shotCode ?? '');
  const codes = structured ? `${identity.episodeCode}${identity.shotCode}`.toUpperCase() : parts ? `${parts[2]}${parts[3]}`.toUpperCase() : '';
  const drama = normalize(dramaTitle || (structured ? identity.dramaTitle : parts?.[1]));
  // Only identity, never the plot caption. Keep codes and the complete job ID
  // even when the drama name needs shortening to fit the platform limit.
  const compact = codes ? `${drama.slice(0, Math.max(0, available - codes.length - 1)).trim()} ${codes}`.trim() : '视频任务';
  return `🤖 ${compact.slice(0, available)}${suffix}`;
}

export function persistedTaskConversationTitle(task, dramaTitle = '') {
  // Existing witnesses are immutable. An upgrade must not invalidate or rename
  // a paid conversation just because the new naming convention is shorter.
  const witness = task.automation?.conversationWitness;
  const saved = task.automation?.conversationWorkspace;
  for (const receipt of [saved, witness]) {
    const name = receipt === witness ? receipt?.desiredName : receipt?.name;
    if (receipt?.jobId === task.id && typeof name === 'string' && name.length <= 50 && name.endsWith(` · ${task.id}`)) return name;
  }
  return taskConversationTitle(task, dramaTitle);
}

export async function startFreshTaskConversation(page, task, { isCurrent = async () => true, freshnessTimeout = 8000 } = {}) {
  if (task.submissionAttempt || task.submittedAt || task.boundRecord) throw new Error('JIMENG_ALREADY_SUBMITTED: 已付费任务不新建或搬动对话');
  if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  const beforeNames = [...new Set((await rows(page).allInnerTexts()).map(normalize).filter(Boolean))];
  const desiredName = persistedTaskConversationTitle(task);
  const receipt = task.automation?.conversationWorkspace;
  if (receipt) {
    if (receipt.jobId !== task.id || receipt.name !== desiredName || new URL(receipt.pageUrl).origin !== 'https://jimeng.jianying.com')
      throw new Error('JIMENG_CONVERSATION_WORKSPACE_INVALID');
    await page.goto(receipt.pageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  const own = exactRow(page, desiredName);
  if (await own.count() > 1) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS');
  if (await own.count() === 1) {
    const title = own.getByText(desiredName, { exact: true });
    await (await title.count() === 1 ? title : own).click({ timeout: 8000, noWaitAfter: true });
    await own.and(page.locator('[class*="workspace-row-active-"]')).waitFor({ state: 'visible', timeout: 8000 });
    await page.locator("[contenteditable='true']:visible").last().waitFor({ state: 'visible', timeout: 20000 });
    if ((await generatedKeys(page)).length) throw new Error('JIMENG_EXISTING_RECORDS: 原命名对话已有生成记录，只能核对原提交');
    return { version: 1, jobId: task.id, beforeNames, createdAt: new Date().toISOString(), desiredName, reused: true };
  }
  if (receipt) throw new Error('JIMENG_CONVERSATION_NOT_FOUND: 已命名原对话暂不可见，只恢复原对话，不重复新建');
  // The home-page headline also contains an exact “创作” span. It is text,
  // not the navigation action; never use a global text match as a click target.
  const create = page.getByRole('button', { name: '创作', exact: true }).and(page.locator(':visible'));
  await create.first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
  const createCount = await create.count();
  if (createCount !== 1) throw new Error(`JIMENG_CREATE_ENTRY_UNCERTAIN: 创作按钮匹配 ${createCount} 个，未唯一定位截图确认的创作入口`);
  if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  const beforeCreateWorkspace = new URL(page.url()).searchParams.get('workspace') || '';
  await clickThroughModal(page, create.first(), { timeoutMs: 8000, label: "创作" });
  await page.locator("[contenteditable='true']:visible").last().waitFor({ state: 'visible', timeout: 20000 });
  // Blank creation pages may not materialize a sidebar conversation until the
  // first submission. Never rename the pinned shared default in that case.
  // The editor is reused immediately while the old conversation clears
  // asynchronously. Its visibility alone is not a completed navigation.
  await page.waitForFunction(currentRenderedRecordKeys, true, { timeout: freshnessTimeout }).catch(() => {
      throw new Error('JIMENG_CREATE_NOT_FRESH: 创作入口仍展示历史生成记录');
    });
  // 2026-12-13 事故：E46SH005 的“新对话”没有产生新工作区，提交进了 E48SH003 尚未回收的同一 workspace，覆盖了上一任务的结果记录。
  // 新建后若仍带着与进入前完全相同的工作区地址，就拒绝继续准备/提交。
  const afterCreateWorkspace = new URL(page.url()).searchParams.get('workspace') || '';
  if (beforeCreateWorkspace && afterCreateWorkspace === beforeCreateWorkspace) {
    throw new Error('JIMENG_CREATE_REUSED_WORKSPACE: 创作入口没有产生新的会话工作区，仍停留在上一任务的工作区地址，拒绝继续');
  }
  if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  return { version: 1, jobId: task.id, beforeNames, createdAt: new Date().toISOString(), desiredName, reused: false };
}

export const readCurrentGeneratedRecordKeys = page => page.evaluate(currentRenderedRecordKeys);
const generatedKeys = readCurrentGeneratedRecordKeys;

export async function verifyNamedTaskConversation(page, task, proof) {
  const name = persistedTaskConversationTitle(task);
  if (!proof || proof.jobId !== task.id || proof.name !== name || page.url() !== proof.pageUrl
    || await exactRow(page, name).count() !== 1
    || await exactRow(page, name).and(page.locator('[class*="workspace-row-active-"]')).count() !== 1)
    throw new Error('JIMENG_CONVERSATION_CHANGED: 任务专属对话已变化，禁止提交到其他分组');
  return name;
}

export async function renameFreshTaskConversation(page, task, witness, { dramaTitle = '', isCurrent = async () => true, afterSubmission = false } = {}) {
  const paid = Boolean(task.submissionAttempt || task.submittedAt || task.boundRecord);
  if (paid && !afterSubmission) throw new Error('JIMENG_ALREADY_SUBMITTED: 不改动已提交原对话');
  if (paid && (!task.boundRecord || task.boundRecord.submissionNonce !== task.submissionAttempt?.nonce))
    throw new Error('JIMENG_RESULT_IDENTITY_REQUIRED: 提交后命名必须绑定本任务原结果');
  if (witness?.jobId !== task.id || witness.version !== 1 || !Array.isArray(witness.beforeNames)) throw new Error('JIMENG_CONVERSATION_WITNESS_REQUIRED');
  if (witness.desiredName !== persistedTaskConversationTitle(task, dramaTitle)) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  const url = new URL(page.url());
  if (url.origin !== 'https://jimeng.jianying.com') throw new Error('原任务对话不属于即梦');
  if (!url.searchParams.get('workspace')) throw new Error('JIMENG_CONVERSATION_NOT_CREATED: 独立会话地址尚未形成，稍后再命名');
  const active = rows(page).and(page.locator('[class*="workspace-row-active-"]'));
  if (await active.count() !== 1) throw new Error('JIMENG_CONVERSATION_NOT_CREATED: 尚未形成独立对话，不能仅凭空编辑器认定隔离完成');
  const originalName = normalize(await active.innerText());
  if (!originalName || originalName === '默认创作' || url.searchParams.get('workspace') === '0')
    throw new Error('JIMENG_SHARED_WORKSPACE: 禁止给共享默认创作改名或冒充独立任务对话');
  const desiredName = persistedTaskConversationTitle(task, dramaTitle);
  if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  const recordKeys = await generatedKeys(page);
  if (paid ? !recordKeys.includes(task.boundRecord.recordKey) || recordKeys.some(key => key !== task.boundRecord.recordKey) : recordKeys.length > 0)
    throw new Error('JIMENG_EXISTING_RECORDS: 对话含非本任务记录，不得改名或污染历史');
  const proof = () => ({ version: 1, name: desiredName, pageUrl: url.href, jobId: task.id, verifiedAt: new Date().toISOString(),
    ...(paid ? { recordKey: task.boundRecord.recordKey, submissionNonce: task.submissionAttempt.nonce } : {}) });
  if (originalName === desiredName) return proof();
  if (witness.beforeNames.includes(originalName)) throw new Error('JIMENG_EXISTING_CONVERSATION: 不得给历史或另一线程对话改名');
  if (!await isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  const row = exactRow(page, originalName);
  if (await row.count() !== 1) throw new Error('JIMENG_CONVERSATION_AMBIGUOUS');
  await row.hover();
  const more = row.locator('button[aria-label="更多"], [class*="workspace-more-"]');
  if (await more.count() !== 1) throw new Error('JIMENG_CONVERSATION_MENU_UNCERTAIN');
  await more.click({ timeout: 8000 });
  const rename = page.getByText('重命名', { exact: true }).and(page.locator(':visible'));
  if (await rename.count() !== 1) throw new Error('JIMENG_RENAME_ENTRY_UNCERTAIN');
  await rename.click({ timeout: 8000 });
  const inputs = await page.locator('input:visible').all();
  const matches = [];
  for (const input of inputs) if (normalize(await input.inputValue()) === originalName) matches.push(input);
  if (matches.length !== 1) throw new Error('JIMENG_RENAME_INPUT_UNCERTAIN: 未唯一定位包含原标题的输入框');
  const input = matches[0];
  const maximum = Number(await input.getAttribute('maxlength'));
  if (maximum > 0 && desiredName.length > maximum) throw new Error('JIMENG_RENAME_TITLE_LIMIT: 平台标题长度不足以保留原任务唯一编号');
  const ownsEditor = async expectedValue => {
    if (!await isCurrent() || page.url() !== url.href || await active.count() !== 1
      || normalize(await input.inputValue()) !== expectedValue) return false;
    // Jimeng edits the title in place. The row's title text disappears while
    // its input is mounted, which is not a task/input change. Modal variants
    // still require the unchanged active title; foreign row inputs never pass.
    const rowOwnership = await input.evaluate(element => {
      const row = element.closest('[class*="workspace-row-"]');
      return row ? String(row.className).includes('workspace-row-active-') : null;
    });
    return rowOwnership === true || (rowOwnership === null && normalize(await active.innerText()) === originalName);
  };
  if (!await ownsEditor(originalName)) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
  await input.fill(desiredName);
  if (!await ownsEditor(desiredName)) { await input.press('Escape'); throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED'); }
  await input.press('Enter');
  await exactRow(page, desiredName).and(page.locator('[class*="workspace-row-active-"]')).waitFor({ state: 'visible', timeout: 8000 });
  if (await exactRow(page, desiredName).count() !== 1 || page.url() !== url.href) throw new Error('JIMENG_RENAME_NOT_VERIFIED');
  return proof();
}

// Naming improves the visible list but never owns a paid result. Selectors and
// title limits may change independently of the durable locator/UUID receipts.
export async function nameTaskConversationIfAvailable(page, task, witness, options = {}) {
  try {
    return { named: true, workspace: await renameFreshTaskConversation(page, task, witness, options) };
  } catch (error) {
    if (options.isCurrent && !await options.isCurrent()) throw new Error('JIMENG_CONVERSATION_INPUT_CHANGED');
    const reason = String(error);
    if (/JIMENG_CONVERSATION_INPUT_CHANGED/u.test(reason)) throw error;
    const optionalUiFailure = /JIMENG_(?:CONVERSATION_NOT_CREATED|SHARED_WORKSPACE|CONVERSATION_MENU_UNCERTAIN|RENAME_(?:ENTRY_UNCERTAIN|INPUT_UNCERTAIN|TITLE_LIMIT|NOT_VERIFIED))|TimeoutError/u.test(reason);
    if (!options.afterSubmission && !optionalUiFailure) throw error;
    await page.keyboard.press('Escape').catch(() => {});
    return { named: false, reason };
  }
}
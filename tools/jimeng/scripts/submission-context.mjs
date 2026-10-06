// A prepared checkpoint belongs to a composer, not whatever a long-lived tab
// later displays. Reading it must precede any settings change or paid click.
export async function assertPreparedSubmissionContext(page, task, { isCurrent = async () => true } = {}) {
  if (task.submissionAttempt || task.submittedAt || task.boundRecord
    || ['submitted', 'conversation_renamed', 'result_watch_installed', 'result_detected', 'result_collected'].includes(task.automation?.checkpoint))
    throw new Error('JIMENG_ALREADY_SUBMITTED: 只允许回收原提交，不恢复提交编辑器');
  if (!['awaiting_confirmation', 'auto_confirming'].includes(task.state) || task.confirmationDecision === 'manual_required'
    || !await isCurrent()) throw new Error('JIMENG_SUBMIT_INPUT_CHANGED: 原任务或执行权已变化');
  const context = await page.evaluate(() => {
    const visible = e => { const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.visibility!=='collapse'; };
    const rendered = selector => [...document.querySelectorAll(selector)].filter(visible);
    const modes = rendered('[role="combobox"]').map(e=>e.textContent?.trim()||'').filter(t=>/Agent 模式|视频生成|图片生成/.test(t));
    return {url:location.href,detail:rendered('[data-detail-surface-appearance]').length,
      composers:rendered('[data-content-generator-references="true"]').length,modes,
      settings:rendered('button').filter(e=>/^\d+:\d+.*(?:480P|720P|1080P)/.test(e.textContent?.trim()||'')).length,
      submit:rendered('button.submit-button-hEPL4O, button.submit-button-mPqQot').length};
  });
  if (!await isCurrent()) throw new Error('JIMENG_SUBMIT_INPUT_CHANGED: 核对期间原任务或执行权已变化');
  if (new URL(context.url).origin !== 'https://jimeng.jianying.com')
    throw new Error('JIMENG_SUBMIT_CONTEXT_LOST: 当前页面已离开原即梦编辑器，尚未付费');
  if (context.detail || context.composers!==1 || context.modes.length!==1 || context.modes[0]!=='视频生成'
    || context.settings!==1 || context.submit!==1
    || task.automation?.conversationWorkspace && context.url!==task.automation.conversationWorkspace.pageUrl)
    throw new Error(`JIMENG_SUBMIT_CONTEXT_LOST: 提示词准备后页面已切换或编辑器未就绪（结果详情 ${context.detail}、参考编辑器 ${context.composers}、模式 ${context.modes.join('/')}、参数入口 ${context.settings}、提交入口 ${context.submit}）；从原任务重新准备并核验，不点击历史视频或支付`);
  return context;
}

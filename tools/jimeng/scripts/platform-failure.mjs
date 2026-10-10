import { assertBoundRecord } from './generation-identity.mjs';

// Serialized into the page: only the visible, bound result can end collection.
export function readBoundResultRefusal({ recordKey, handoffKey }) {
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const copies = [...document.querySelectorAll('[data-generated-record-key]')].filter(element =>
    element.getAttribute('data-generated-record-key') === recordKey && visible(element)
    && !element.closest('.ProseMirror') && !element.querySelector('.ProseMirror'));
  if (!recordKey || !copies.length) return null;
  let failure;
  for (const copy of copies) {
    if (handoffKey && ![copy, ...copy.querySelectorAll('[data-generated-record-handoff-key]')]
      .some(element => element.getAttribute('data-generated-record-handoff-key') === handoffKey)) return null;
    const statuses = [...copy.querySelectorAll('[data-ccfmp-feed-data-status]')].filter(visible);
    if (statuses.some(element => element.getAttribute('data-ccfmp-feed-data-status') !== 'error')) return null;
    const pending = '[class*="record-loading-animation"], [class*="generating"], [class*="progress"]';
    if (copy.matches(pending) || [...copy.querySelectorAll(pending)].some(visible)) return null;
    if ([...copy.querySelectorAll('video')].some(element => visible(element) && (element.currentSrc || element.getAttribute('src')))) return null;
    const texts = [...copy.querySelectorAll('[class*="error-tips-text-"], [data-ccfmp-feed-data-status="error"]')]
      .filter(element => visible(element) && !element.closest('.ProseMirror, [class*="prompt-viz"], [class*="prompt-value-container-"]'))
      .map(element => (element.textContent ?? '').replace(/\s+/gu, '').trim());
    const reference = texts.some(value => /^你上传的图片不符合平台规则[，,]请修改后重试[。.!！]?$/u.test(value));
    const copyright = texts.some(value => /^生成的视频里包含受版权保护元素(?:[，,。]请修改后重试)?[。.!！]?$/u.test(value));
    const content = texts.some(value => /^内容不符合平台规则[，,]请修改后重试[。.!！]?$/u.test(value));
    if (Number(reference) + Number(copyright) + Number(content) !== 1) return null;
    const current = reference ? 'JIMENG_REFERENCE_POLICY_REJECTED' : copyright ? 'JIMENG_VIDEO_COPYRIGHT_REJECTED' : 'JIMENG_CONTENT_POLICY_REJECTED';
    if (failure && failure !== current) return null;
    failure = current;
  }
  return { code: failure, retryable: false, message: failure === 'JIMENG_REFERENCE_POLICY_REJECTED'
    ? '即梦明确拒绝此镜：你上传的图片不符合平台规则，请修改后重试。原记录没有可下载视频，已结束回收等待，保留原提交与参考图记录。必须先按平台规则修正合规输入，再决定新的生成；不重复提交原任务。'
    : failure === 'JIMENG_VIDEO_COPYRIGHT_REJECTED'
      ? '即梦明确拒绝此镜：生成的视频里包含受版权保护元素。请检查本镜提示词与参考图的版权风险，修改输入并人工确认后再决定是否重新提交；系统不会重复生成。'
      : '即梦明确拒绝此镜：内容不符合平台规则，请修改后重试。原记录没有可下载视频，已结束回收等待，保留原提交、提示词及参考图。平台未说明具体哪项输入触发，需人工核对合规输入后再决定新的生成；不会自动重投原任务。' };
}

export function jimengPlatformFailure(task) {
  if (task?.state !== 'failed' || !task.submittedAt || !task.boundRecord || !task.submissionAttempt
    || task.submissionAttempt.jobId !== task.id || task.submissionAttempt.promptSha256 !== task.promptSha256) return undefined;
  try { assertBoundRecord(task, task.boundRecord); } catch { return undefined; }
  const code = task.error?.startsWith('即梦明确拒绝此镜：你上传的图片不符合平台规则，请修改后重试。')
    ? 'JIMENG_REFERENCE_POLICY_REJECTED'
    : task.error?.startsWith('即梦明确拒绝此镜：生成的视频里包含受版权保护元素。') ? 'JIMENG_VIDEO_COPYRIGHT_REJECTED'
      : task.error?.startsWith('即梦明确拒绝此镜：内容不符合平台规则，请修改后重试。') ? 'JIMENG_CONTENT_POLICY_REJECTED' : undefined;
  return code ? { code, message: task.error, retryable: false } : undefined;
}

/** Presentation and explicit recovery only. Never authorizes a new paid attempt. */
export function canResumeJimengPreparation(task: {
  state: string; error?: string; submittedAt?: string; submissionAttempt?: unknown; boundRecord?: unknown;
  confirmationDecision?: string; automation?: { checkpoint?: string };
}): boolean {
  const error = task.error ?? '';
  const recognized = /^提交前准备失败：(?:Error: )?JIMENG_(?:CREATE_(?:ENTRY_UNCERTAIN|NOT_FRESH)|SUBMIT_CONTEXT_LOST):/u.test(error);
  // A browser click timeout is resumable only when its call log identifies
  // this composer's reference-panel/upload controls. Never infer it from a
  // generic timeout or from a generation/payment button.
  const referenceControlTimeout = /^提交前准备失败：(?:TimeoutError: )?locator\.click: Timeout \d+ms exceeded\./u.test(error)
    && error.includes('[data-content-generator-references="true"]')
    && /(?:expand-entry-|reference-upload-|reference-group-hover-trigger-)/u.test(error);
  return task.state === 'awaiting_manual' && !task.submissionAttempt && !task.submittedAt && !task.boundRecord
    && task.confirmationDecision !== 'manual_required'
    && ['task_created','page_opened','model_selected','references_uploaded','prompt_filled'].includes(task.automation?.checkpoint ?? '')
    && (recognized || referenceControlTimeout);
}

export const JIMENG_UPLOAD_REPAIR_VERSION = 'serial-owned-chooser-v1';
/** One corrective preparation pass after installing a genuinely different
 * upload path. It retains the exhausted technical counter and never renews
 * payment, quality or user-approved budgets. */
export function canRepairJimengUploadPreparation(task: {
  state: string; error?: string; submittedAt?: string; submissionAttempt?: unknown; boundRecord?: unknown;
  confirmationDecision?: string; confirmationPolicy?: { mode: string };
  automation?: { checkpoint?: string; uploadRepair?: { version: string } };
}): boolean {
  return task.state === 'awaiting_manual' && !task.submissionAttempt && !task.submittedAt && !task.boundRecord
    && task.confirmationPolicy?.mode === 'auto-below-limit' && task.confirmationDecision !== 'manual_required'
    && ['task_created','page_opened','model_selected','references_uploaded','prompt_filled'].includes(task.automation?.checkpoint ?? '')
    && /^提交前准备失败：(?:Error: )?JIMENG_UPLOAD_INPUT_UNAVAILABLE:/u.test(task.error ?? '')
    && task.automation?.uploadRepair?.version !== JIMENG_UPLOAD_REPAIR_VERSION;
}

/** Waiting for a human is not remote execution and must not acquire an account
 * seat on every worker tick. Explicit completion/resume makes it pollable again. */
export function isJimengPollingDormant(task: { state: string; confirmationDecision?: string }): boolean {
  return ['paused','cancelled','awaiting_manual'].includes(task.state)
    || (['awaiting_confirmation','auto_confirming'].includes(task.state) && task.confirmationDecision === 'manual_required');
}

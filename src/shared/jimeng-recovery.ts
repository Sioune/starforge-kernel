/** Presentation and explicit recovery only. Never authorizes a new paid attempt. */
export function canResumeJimengPreparation(task: {
  state: string; error?: string; submittedAt?: string; submissionAttempt?: unknown; boundRecord?: unknown;
  automation?: { checkpoint?: string };
}): boolean {
  return task.state === 'awaiting_manual' && !task.submissionAttempt && !task.submittedAt && !task.boundRecord
    && ['task_created','page_opened','model_selected','references_uploaded','prompt_filled'].includes(task.automation?.checkpoint ?? '')
    && /^提交前准备失败：(?:Error: )?JIMENG_CREATE_(?:ENTRY_UNCERTAIN|NOT_FRESH):/u.test(task.error ?? '');
}

/** Presentation and explicit recovery only. Never authorizes a new paid attempt. */
import { REFERENCE_LAYOUT_VERSION } from '../../tools/jimeng/scripts/reference-upload.mjs';
import { SUBMISSION_CONTEXT_VERSION } from '../../tools/jimeng/scripts/submission-context.mjs';
export function canResumeJimengPreparation(task: {
  state: string; error?: string; submittedAt?: string; submissionAttempt?: unknown; boundRecord?: unknown;
  confirmationDecision?: string; automation?: { checkpoint?: string };
}): boolean {
  const error = task.error ?? '';
  const recognized = /^提交前准备失败：(?:Error: )?JIMENG_(?:CREATE_(?:ENTRY_UNCERTAIN|NOT_FRESH)|SUBMIT_CONTEXT_LOST|REFERENCE_UPLOAD_TIMEOUT|REFERENCE_LAYOUT_UNSUPPORTED|UPLOAD_INPUT_UNAVAILABLE|UPLOAD_CONTROL_UNCERTAIN|UPLOAD_DIALOG_UNCERTAIN|LIBRARY_(?:MATCH_UNCERTAIN|SELECTION_UNCERTAIN|MATCHER_REQUIRED)):/u.test(error);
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

export const JIMENG_UPLOAD_REPAIR_VERSION = REFERENCE_LAYOUT_VERSION;
export const JIMENG_SUBMISSION_REPAIR_VERSION = SUBMISSION_CONTEXT_VERSION;
/** Only the exact pre-payment missing-button evidence from the old selector
 * gets one pass. A real detail view, other mode, ambiguous editor or changed
 * task must keep its ordinary recovery or human decision. */
export function canRepairJimengSubmissionPreparation(task: {
  state:string; error?:string; submittedAt?:string; submissionAttempt?:unknown; boundRecord?:unknown;
  confirmationDecision?:string; confirmationPolicy?:{mode:string};
  automation?:{checkpoint?:string; submissionContextVersion?:string; submissionRepair?:{version:string}};
}): boolean {
  return task.state === 'awaiting_manual' && !task.submittedAt && !task.submissionAttempt && !task.boundRecord
    && task.confirmationPolicy?.mode === 'auto-below-limit' && task.confirmationDecision !== 'manual_required'
    && task.automation?.checkpoint === 'prompt_filled'
    && /^提交前准备失败：(?:Error: )?JIMENG_SUBMIT_CONTEXT_LOST: /u.test(task.error ?? '')
    && (task.error ?? '').includes('结果详情 0、参考编辑器 1、模式 视频生成、参数入口 1、提交入口 0')
    && task.automation.submissionContextVersion !== JIMENG_SUBMISSION_REPAIR_VERSION
    && task.automation.submissionRepair?.version !== JIMENG_SUBMISSION_REPAIR_VERSION;
}
/** One corrective preparation pass after installing a genuinely different
 * upload path. It retains the exhausted technical counter and never renews
 * payment, quality or user-approved budgets. */
export function canRepairJimengUploadPreparation(task: {
  state: string; error?: string; submittedAt?: string; submissionAttempt?: unknown; boundRecord?: unknown;
  remoteUrl?: string; remoteMediaUrl?: string; resultPath?: string; archivedPath?: string; resultSource?: unknown;
  resultDetectedAt?: string; resultCollectionStartedAt?: string; manualResolution?: unknown;
  confirmationDecision?: string; confirmationPolicy?: { mode: string };
  uploadAudit?: { receivedCount?: number };
  automation?: { checkpoint?: string; referenceLayoutVersion?: string; uploadedReferenceCount?: number; uploadRepair?: { version: string } };
}): boolean {
  // v5 only changes matching of an existing uploaded library set. Do not give
  // unrelated v4 upload/selection failures a second compatibility attempt.
  const triedV4 = task.automation?.referenceLayoutVersion === 'owned-reference-card-layout-v4'
    || task.automation?.uploadRepair?.version === 'owned-reference-card-layout-v4';
  const cropRepair = /^提交前准备失败：(?:Error: )?JIMENG_LIBRARY_MATCH_UNCERTAIN:/u.test(task.error ?? '');
  const countRepair = /^提交前准备失败：(?:Error: )?JIMENG_LIBRARY_SELECTION_UNCERTAIN: 素材库选中数量不可确认/u.test(task.error ?? '');
  const triedV5 = task.automation?.referenceLayoutVersion === 'owned-reference-card-layout-v5'
    || task.automation?.uploadRepair?.version === 'owned-reference-card-layout-v5';
  if (triedV4 && !cropRepair && !countRepair) return false;
  if (triedV5 && !countRepair) return false;
  const triedV6 = task.automation?.referenceLayoutVersion === 'owned-reference-card-layout-v6'
    || task.automation?.uploadRepair?.version === 'owned-reference-card-layout-v6';
  const staleSelectionRepair = /^提交前准备失败：(?:Error: )?JIMENG_LIBRARY_SELECTION_UNCERTAIN: 选中数量变化/u.test(task.error ?? '');
  if (triedV6 && !staleSelectionRepair) return false;
  return task.state === 'awaiting_manual' && !task.submissionAttempt && !task.submittedAt && !task.boundRecord
    && !task.remoteUrl && !task.remoteMediaUrl && !task.resultPath && !task.archivedPath && !task.resultSource
    && !task.resultDetectedAt && !task.resultCollectionStartedAt && !task.manualResolution
    && task.confirmationPolicy?.mode === 'auto-below-limit' && task.confirmationDecision !== 'manual_required'
    && ['task_created','page_opened','model_selected','references_uploaded','prompt_filled'].includes(task.automation?.checkpoint ?? '')
    && (/^提交前准备失败：(?:Error: )?JIMENG_UPLOAD_INPUT_UNAVAILABLE:/u.test(task.error ?? '')
      || /^提交前准备失败：(?:Error: )?JIMENG_REFERENCE_UPLOAD_TIMEOUT: (?:batch|serial) 上传超时，0\/\d+/u.test(task.error ?? '')
        && task.uploadAudit?.receivedCount === 0 && task.automation?.uploadedReferenceCount === 0
      // 资产库引用改版（逐张按文件名/稳定素材ID选择、平台复用回执、单批确认）；
      // 旧版本在这类错误上只会停等人工，升级后由既有 repair 通道自动续跑一次。
      || /^提交前准备失败：(?:Error: )?JIMENG_LIBRARY_(?:MATCH_UNCERTAIN|SELECTION_UNCERTAIN|MATCHER_REQUIRED|DIALOG_UNCERTAIN):/u.test(task.error ?? ''))
    && task.automation?.referenceLayoutVersion !== JIMENG_UPLOAD_REPAIR_VERSION
    && task.automation?.uploadRepair?.version !== JIMENG_UPLOAD_REPAIR_VERSION;
}

/** Waiting for a human is not remote execution and must not acquire an account
 * seat on every worker tick. Explicit completion/resume makes it pollable again. */
export function isJimengPollingDormant(task: { state: string; confirmationDecision?: string }): boolean {
  return ['paused','cancelled','awaiting_manual'].includes(task.state)
    || (['awaiting_confirmation','auto_confirming'].includes(task.state) && task.confirmationDecision === 'manual_required');
}

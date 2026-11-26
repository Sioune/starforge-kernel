import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canRepairJimengUploadPreparation,
  canResumeJimengPreparation,
  JIMENG_UPLOAD_REPAIR_VERSION,
} from './jimeng-recovery.ts';

const base = {
  state: 'awaiting_manual',
  error: '提交前准备失败：JIMENG_LIBRARY_MATCH_UNCERTAIN: 无法唯一匹配本次上传的每张素材。素材库结果待核对；停止自动补传，保留原任务和素材。',
  confirmationPolicy: { mode: 'auto-below-limit' },
  uploadAudit: { receivedCount: 0 },
  automation: { checkpoint: 'model_selected', referenceLayoutVersion: 'owned-reference-card-layout-v2', uploadedReferenceCount: 0 },
};

test('新版资产库失败在旧版本上获得一次自动续跑（无需人工）', () => {
  assert.equal(canRepairJimengUploadPreparation(base), true);
  assert.equal(canRepairJimengUploadPreparation({ ...base, error: '提交前准备失败：JIMENG_LIBRARY_SELECTION_UNCERTAIN: 素材库选中数量不可确认' }), true);
});

test('已用当前修复版本准备过仍失败时不再自动重试（有界）', () => {
  const current = { ...base, automation: { ...base.automation, referenceLayoutVersion: JIMENG_UPLOAD_REPAIR_VERSION } };
  assert.equal(canRepairJimengUploadPreparation(current), false);
  const repaired = { ...base, automation: { ...base.automation, uploadRepair: { version: JIMENG_UPLOAD_REPAIR_VERSION } } };
  assert.equal(canRepairJimengUploadPreparation(repaired), false);
});

test('已提交/人工决定/非自动确认的任务永不自动续跑', () => {
  assert.equal(canRepairJimengUploadPreparation({ ...base, submittedAt: '2026-11-26T00:00:00Z' }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, submissionAttempt: { nonce: 'x' } }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, confirmationDecision: 'manual_required' }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, confirmationPolicy: { mode: 'manual' } }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, state: 'filling' }), false);
});

test('其它失败类型不借用资产库修复通道', () => {
  assert.equal(canRepairJimengUploadPreparation({ ...base, error: '提交前准备失败：JIMENG_INPUT_CHANGED: 优选关键帧已变化' }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, error: '平台明确拒绝此镜' }), false);
});

test('人工显式续跑路径仍然识别资产库失败', () => {
  assert.equal(canResumeJimengPreparation(base), true);
});

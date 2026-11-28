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

test('v4 升级只接回素材匹配失败，不重试无关准备故障', () => {
  const v4 = {...base,automation:{...base.automation,referenceLayoutVersion:'owned-reference-card-layout-v4'}};
  assert.equal(canRepairJimengUploadPreparation(v4),true);
  for(const error of ['提交前准备失败：JIMENG_LIBRARY_SELECTION_UNCERTAIN: 选择不明',
    '提交前准备失败：JIMENG_UPLOAD_INPUT_UNAVAILABLE: 缺少入口']) {
    assert.equal(canRepairJimengUploadPreparation({...v4,error}),false);
    assert.equal(canRepairJimengUploadPreparation({...base,error,automation:{...base.automation,uploadRepair:{version:'owned-reference-card-layout-v4'}}}),false);
  }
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
  assert.equal(canRepairJimengUploadPreparation({ ...base, remoteUrl: 'https://example.invalid/receipt' }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, resultPath: 'original-result.mp4' }), false);
  assert.equal(canRepairJimengUploadPreparation({ ...base, resultSource: { recordKey: 'original' } }), false);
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


test('v5 新版数量提示失配只接回原任务，其他错误与已有回执仍不放行', () => {
  const v5 = {...base, error:'提交前准备失败：JIMENG_LIBRARY_SELECTION_UNCERTAIN: 素材库选中数量不可确认',automation:{...base.automation,referenceLayoutVersion:'owned-reference-card-layout-v5'}};
  assert.equal(canRepairJimengUploadPreparation(v5),true);
  assert.equal(canRepairJimengUploadPreparation({...v5,error:'提交前准备失败：JIMENG_LIBRARY_SELECTION_UNCERTAIN: 其他错误'}),false);
  assert.equal(canRepairJimengUploadPreparation({...v5,submissionAttempt:{}}),false);
  assert.equal(canRepairJimengUploadPreparation({...v5,submittedAt:'2026-01-01'}),false);
});


test('v6 残留勾选导致数量变化可接回未提交原任务，不放行其他错误或付费回执', () => {
  const v6 = {...base, error:'提交前准备失败：JIMENG_LIBRARY_SELECTION_UNCERTAIN: 选中数量变化',automation:{...base.automation,referenceLayoutVersion:'owned-reference-card-layout-v6'}};
  assert.equal(canRepairJimengUploadPreparation(v6),true);
  assert.equal(canRepairJimengUploadPreparation({...v6,error:'提交前准备失败：JIMENG_LIBRARY_SELECTION_UNCERTAIN: 其他问题'}),false);
  assert.equal(canRepairJimengUploadPreparation({...v6,submissionAttempt:{}}),false);
  assert.equal(canRepairJimengUploadPreparation({...v6,boundRecord:{}}),false);
});

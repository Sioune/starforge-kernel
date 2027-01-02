import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateBindings, disabledEnvironment, parkedOwner, dormantVideo, assertTwoIdle, recoveryAction, verifySnapshot,
  expiredUnownedText, taskPackageActive, releaseHelperNames, assertHelperHashes, digest, disableEnvironmentFiles, restoreEnvironmentFiles, withFinalStopFence, provenSupervisorStop, confirmIdleExecution, dormantShotPipeline, leaseOwnerAlive, environmentChangePending, readIdleState, assertBackgroundAcceptance, captureFencedBaseline, verifyFencedBaseline, snapshot } from './performance-release-guard.mjs';
const revision = 'a'.repeat(40), baseRevision = 'b'.repeat(40);
const plan = () => ({ schema: 1, revision, baseRevision, candidate: 'C:/Starforge/releases/performance-recovery-candidate', previous: 'C:/Starforge/releases/old-release',
  current: 'C:/Starforge/current', backup: `C:/Starforge/shared/backups/performance-recovery-${revision}`, rollback: `C:/Starforge/current-before-performance-recovery-${revision}`,
  env: 'C:/Starforge/shared/production.env', config: 'C:/Starforge/shared/service-supervisor.json', configSha256: 'c'.repeat(64),
  database: 'C:/Starforge/shared/data/kernel.sqlite', tasks: 'C:/Starforge/shared/data/assets/jimeng-browser/tasks', node: 'C:/Program Files/nodejs/node.exe',
  origin: 'http://127.0.0.1:8788', taskName: 'StarforgeKernelProduction', helperHashes: Object.fromEntries(releaseHelperNames.map(name => [name, 'e'.repeat(64)])), sourceFingerprint: { algorithm: 'sha256', revision, digest: 'd'.repeat(64), files: 500 } });
test('release bindings reject another checkout, current path, shared data, backup reuse identity or commit', () => {
  validateBindings(plan());
  for (const patch of [{ candidate: 'C:/Starforge/shared/data' }, { current: 'C:/Starforge/current/../shared' },
    { backup: 'C:/Starforge/shared/backups/old' }, { rollback: 'C:/Starforge/releases/old-release' }, { revision: 'a'.repeat(7) },
    { candidate: 'C:/Starforge/releases/old-release' }, { config: 'C:/Users/user/config.json' }, { origin: 'https://external.invalid' }]) assert.throws(() => validateBindings({ ...plan(), ...patch }));
});
test('the fifth background gate binds only ten strict candidate rounds, original rows and packages, zero outside operations and an exited private process', () => {
  const binding = plan(), report = () => ({ mode: 'candidate-preservation', source: binding.candidate, candidateSource: binding.candidate,
    sourceFingerprint: binding.sourceFingerprint, passed: true, productionTouched: false, candidateSourceUnchanged: true, sourceReadOnly: true,
    externalCallsDisabled: true, resourcesRedirected: true, allBusinessRowsUnchanged: true, taskPackagesUnchanged: true,
    measurements: [{ label: 'candidate', root: binding.candidate, passed: true, privateProcessExited: true, privateExitCode: 0, afterImportProof: { allBusinessRowsUnchanged: true },
      afterImportTaskPackagesUnchanged: true, allBusinessRowsUnchanged: true, taskPackagesUnchanged: true, rounds: 10, times: Array(10).fill(1),
      guards: { outsideWrites: 0, outsideDatabases: 0, network: 0, subprocesses: 0, workers: 0, destructiveSignals: 0 } }] });
  assertBackgroundAcceptance(report(), binding);
  for (const patch of [{ mode: 'baseline-candidate-comparison' }, { productionTouched: true }, { source: 'C:/fixture/other' },
    { candidateSource: 'C:/fixture/other' }, { candidateSourceUnchanged: false }, { sourceReadOnly: false }, { externalCallsDisabled: false },
    { resourcesRedirected: false }, { allBusinessRowsUnchanged: false }, { taskPackagesUnchanged: false }, { measurements: [] },
    { sourceFingerprint: { ...binding.sourceFingerprint, digest: 'f'.repeat(64) } }, { baselineSource: 'C:/fixture/old' }]) assert.throws(() => assertBackgroundAcceptance({ ...report(), ...patch }, binding));
  for (const patch of [{ label: 'baseline' }, { root: 'C:/fixture/other' }, { passed: false }, { privateProcessExited: false },
    { afterImportProof: { allBusinessRowsUnchanged: false } }, { afterImportTaskPackagesUnchanged: false }, { allBusinessRowsUnchanged: false },
    { taskPackagesUnchanged: false }, { privateExitCode: null }, { privateExitCode: 1 }, { privateExitCode: undefined }, { rounds: 9 }, { times: Array(9).fill(1) }, { times: [...Array(9).fill(1), NaN] }]) {
    const value = report(); value.measurements[0] = { ...value.measurements[0], ...patch }; assert.throws(() => assertBackgroundAcceptance(value, binding));
  }
  for (const key of Object.keys(report().measurements[0].guards)) {
    const value = report(); value.measurements[0].guards[key] = 1; assert.throws(() => assertBackgroundAcceptance(value, binding));
    const missing = report(); delete missing.measurements[0].guards[key]; assert.throws(() => assertBackgroundAcceptance(missing, binding));
  }
  const duplicated = report(); duplicated.measurements.push(duplicated.measurements[0]); assert.throws(() => assertBackgroundAcceptance(duplicated, binding));
});
test('maintenance changes exactly three flags and preserves UTF-8 secret bytes, BOM and line endings', () => {
  for (const newline of ['\n', '\r\n']) {
    const text = '\uFEFFKERNEL_BACKGROUND_AUTOMATION_ENABLED=1' + newline + 'SECRET=\"秘密 $literal `literal\"' + newline
      + 'KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0' + newline + 'KERNEL_JIMENG_AUTO_TAKEOVER=1' + newline;
    const original = Buffer.from(text), result = disabledEnvironment(original);
    assert(result.bytes.equals(Buffer.from(text.replace('BACKGROUND_AUTOMATION_ENABLED=1', 'BACKGROUND_AUTOMATION_ENABLED=0').replace('JIMENG_AUTO_TAKEOVER=1', 'JIMENG_AUTO_TAKEOVER=0'))));
    assert.equal(result.originalFlags.KERNEL_BACKGROUND_AUTOMATION_ENABLED, true); assert.equal(result.originalFlags.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED, false);
    assert(Buffer.from(text).equals(original), 'Original bytes remain a restore source');
  }
  assert.throws(() => disabledEnvironment(Buffer.from('KERNEL_BACKGROUND_AUTOMATION_ENABLED=1\n')));
  assert.throws(() => disabledEnvironment(Buffer.from([0xff, 0xfe])));
});
const owner = { pipelineId: 'pipe_original', runId: 'run_original', shotNodeId: 'shot_original' };
const parent = { id: owner.pipelineId, run_id: owner.runId, status: 'attention', active_job_id: null };
const child = { id: owner.shotNodeId, parent_pipeline_id: owner.pipelineId, run_id: owner.runId, scope_shot_id: 'shot_target', status: 'attention', active_job_id: null };
const job = { id: 'job_original', status: 'running', capability: 'video', target_type: 'shot', target_id: 'shot_target', remote_task_id: 'job_original', cost_micros: 0, output_json: null };
const task = { id: job.id, jobId: job.id, state: 'awaiting_browser', automation: { checkpoint: 'prompt_filled' } };
test('a never paid dormant browser request needs exact parked parent, run and shot ownership', () => {
  assert(dormantVideo(job, task, { adapter: 'jimeng-browser' }, owner, parent, child));
  for (const patch of [{ submissionAttempt: {} }, { submittedAt: '2026-01-01' }, { boundRecord: {} }, { resultPath: 'paid.mp4' },
    { automation: { lease: { expiresAt: '9999-01-01' } } }, { automation: { lease: { expiresAt: 'invalid' } } },
    ...['submitted', 'conversation_renamed', 'result_watch_installed', 'result_detected', 'result_collected'].map(checkpoint => ({ automation: { checkpoint } })), { state: 'filling' }]) {
    assert.equal(dormantVideo(job, { ...task, ...patch }, { adapter: 'jimeng-browser' }, owner, parent, child), false);
  }
  assert.equal(dormantVideo({ ...job, cost_micros: 1 }, task, { adapter: 'jimeng-browser' }, owner, parent, child), false);
  assert.equal(parkedOwner(job, owner, { ...parent, status: 'running' }, child), false);
  assert.equal(parkedOwner(job, owner, parent, { ...child, active_job_id: job.id }), false);
  assert.equal(parkedOwner(job, owner, { ...parent, run_id: 'new-run' }, child), false);
  assert.equal(parkedOwner(job, owner, parent, { ...child, scope_shot_id: 'other' }), false);
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'starforge-release-guard-'));
  return { directory, cleanup: () => { const local = relative(resolve(tmpdir()), resolve(directory)); assert.match(local, /^starforge-release-guard-[^/\\]+$/u); rmSync(directory, { recursive: true, force: true }); } };
}
test('all standalone non-terminal, unknown and mislinked task packages block maintenance', () => {
  assert.equal(taskPackageActive(task, null, false), true);
  assert.equal(taskPackageActive(task, job, true), false);
  assert.equal(taskPackageActive({ ...task, jobId: 'other' }, { ...job, id: 'other' }, true), true);
  assert.equal(taskPackageActive({ ...task, automation: { checkpoint: 'submitted' } }, job, true), true);
  assert.equal(taskPackageActive({ ...task, state: 'completed', automation: { lease: {} } }, job, false), true);
});
const historicalChild = () => ({ id: 'child_old', parent_pipeline_id: 'parent_old', episode_id: 'episode_old', run_id: 'run_old',
  scope_shot_id: 'shot_old', status: 'running', stage: 'generate-videos', active_job_id: null, updated_at: '2026-10-01T02:00:00Z' });
const historicalParent = () => ({ id: 'parent_old', episode_id: 'episode_old', run_id: 'run_old', status: 'completed', stage: 'completed', active_job_id: null,
  started_at: '2026-10-01T00:00:00Z', finished_at: '2026-10-01T03:00:00Z', updated_at: '2026-10-01T03:00:00Z' });
const noShotExecution = () => ({ jobs: [], leases: [], browserOwners: [], taskPackages: [] });
test('historical child metadata needs exact parent and episode identity plus nonexecuting completed, cancelled, paused or upload-wait proof', () => {
  const c = historicalChild(), p = historicalParent(), e = noShotExecution();
  assert.equal(dormantShotPipeline(c, p, undefined, e), 'parent_completed_same_run_no_execution');
  for (const patch of [{ status: 'cancelled', stage: 'director-review' }, { status: 'paused', stage: 'generate-videos', finished_at: null },
    { status: 'waiting-upload', stage: 'await-upscale', finished_at: null }]) assert(dormantShotPipeline(c, { ...p, ...patch }, undefined, e));
  const later = { ...p, run_id: 'new_run', started_at: '2026-10-02T00:00:00Z', finished_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-03T00:00:00Z' };
  assert.equal(dormantShotPipeline(c, later, undefined, e), 'superseded_run_before_terminal_parent_no_execution');
  for (const patch of [{ status: 'running' }, { status: 'attention' }, { id: 'other' }, { episode_id: 'other' }, { active_job_id: 'active' },
    { status: 'waiting-upload', stage: 'unknown' }, { status: 'completed', stage: 'generate-videos' }, { finished_at: null }]) assert.equal(dormantShotPipeline(c, { ...p, ...patch }, undefined, e), false);
  assert.equal(dormantShotPipeline(c, null, undefined, e), false);
  assert.equal(dormantShotPipeline({ ...c, updated_at: 'invalid' }, p, undefined, e), false);
  assert.equal(dormantShotPipeline({ ...c, run_id: 'unknown_newer', updated_at: '2026-10-02T12:00:00Z' }, later, undefined, e), false);
});
test('active job references require a terminal exactly owned job; unknown, running and paid in-flight evidence never becomes dormant', () => {
  const c = { ...historicalChild(), status: 'cancelled', active_job_id: 'job_old' }, p = historicalParent(), e = noShotExecution();
  const j = { id: 'job_old', status: 'succeeded', target_type: 'shot', target_id: c.scope_shot_id, input_json: '{}' };
  assert(dormantShotPipeline(c, p, j, e));
  assert.equal(dormantShotPipeline(c, p, undefined, e), false);
  for (const patch of [{ id: 'other' }, { status: 'running' }, { status: 'queued' }, { status: 'unknown' }, { target_id: 'other' },
    { input_json: JSON.stringify({ options: { pipelineOwner: { pipelineId: p.id, runId: 'other', shotNodeId: c.id } } }) }]) assert.equal(dormantShotPipeline(c, p, { ...j, ...patch }, e), false);
  for (const category of Object.keys(e)) assert.equal(dormantShotPipeline(historicalChild(), p, undefined, { ...e, [category]: [{ id: 'real-in-flight' }] }), false);
  assert.equal(dormantShotPipeline(historicalChild(), p, undefined, {}), false);
});
const attentionCheckpoint = () => {
  const p = { ...historicalParent(), status: 'attention', stage: 'prepare-assets', finished_at: null, shot_scheduler_version: 1,
    execution_mode: 'keyframe-gated', run_scope: 'production' };
  const j = { id: 'job_stopped', capability: 'text', status: 'cancelled', target_type: 'shot', target_id: 'shot_old', cost_micros: 0,
    remote_task_id: null, created_at: '2026-10-01T00:30:00Z', finished_at: '2026-10-01T01:00:00Z', output_json: 'null', error_json: 'null',
    input_json: JSON.stringify({ options: { pipelineOwner: { pipelineId: p.id, runId: p.run_id, shotNodeId: 'child_old' } } }) };
  const c = { ...historicalChild(), status: 'attention', stage: 'prepare-assets', created_at: '2026-10-01T00:10:00Z', active_job_id: j.id,
    error_code: 'ASSET_DISCOVERY_FAILED', active_action: 'asset-discovery', discovery_purpose: 'inventory',
    discovery_proposal_type: null, appearance_type: null, appearance_plan_type: null, appearance_proposal_job_id: null, mounted_audit_job_id: null,
    blocked_input_signature: 'a'.repeat(64), blocked_job_id: j.id, automatic_recovery_pending: 0, unresolved_issue_count: 1, sealed_decision_count: 1,
    blocked_receipt_signature: digest(JSON.stringify([j.status, j.finished_at, null, null])) };
  return { c, p, j, e: { ...noShotExecution(), attentionReceipts: [], qualification: {
    id: c.id, shotId: c.scope_shot_id, episodeId: c.episode_id, selectedVideo: false, signature: c.blocked_input_signature } } };
};
test('attention qualifies only the sealed original asset inventory decision with an unchanged terminal text receipt', () => {
  const { c, p, j, e } = attentionCheckpoint();
  assert.equal(dormantShotPipeline(c, p, j, e), 'parent_attention_same_run_no_execution');
  const success = { ...j, status: 'succeeded', output_json: JSON.stringify({ kind: 'text', text: 'fixture original story refusal' }) };
  const conflict = { ...c, discovery_proposal_type: 'object', error_code: 'ASSET_DISCOVERY_STORY_CONFLICT', blocked_receipt_signature: digest(JSON.stringify([success.status, success.finished_at, JSON.parse(success.output_json), null])) };
  assert.equal(dormantShotPipeline(conflict, p, success, e), 'parent_attention_same_run_no_execution');
  for (const checkpoint of [c, conflict]) {
    const receipt = checkpoint === c ? j : success;
    assert.equal(dormantShotPipeline(checkpoint, p, receipt, { ...e, qualification: undefined }), false);
    assert.equal(dormantShotPipeline(checkpoint, p, receipt, { ...e, qualification: { ...e.qualification, signature: 'e'.repeat(64) } }), false,
      'a changed actual shot input cannot bypass qualification through the older sealed branch');
  }
  for (const patch of [{ status: 'running' }, { stage: 'generate-keyframes' }, { error_code: 'ASSET_DISCOVERY_INVALID' },
    { error_code: 'ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED' }, { error_code: 'unknown' }, { active_action: null }, { discovery_purpose: 'mounted' },
    { blocked_input_signature: null }, { blocked_input_signature: 'deleted' }, { blocked_job_id: 'other' }, { blocked_receipt_signature: 'b'.repeat(64) },
    { automatic_recovery_pending: 1 }, { unresolved_issue_count: 0 }, { unresolved_issue_count: 2 }, { sealed_decision_count: 0 },
    { created_at: '2026-10-01T00:45:00Z' }, { run_id: 'superseded' }]) assert.equal(dormantShotPipeline({ ...c, ...patch }, p, j, e), false);
  for (const patch of [{ status: 'running' }, { shot_scheduler_version: 0 }, { stage: 'generate-videos' }, { active_job_id: 'active' },
    { started_at: '2026-10-01T01:00:00Z' }, { run_id: 'new-run' }]) assert.equal(dormantShotPipeline(c, { ...p, ...patch }, j, e), false);
  for (const patch of [{ status: 'queued' }, { status: 'running' }, { status: 'failed' }, { capability: 'video' }, { cost_micros: 1 },
    { remote_task_id: 'paid-task' }, { target_id: 'other' }, { input_json: '{}' },
    { input_json: JSON.stringify({ options: { pipelineOwner: { pipelineId: p.id, runId: p.run_id, shotNodeId: 'other' } } }) },
    { finished_at: '2026-10-01T02:30:00Z' }, { output_json: JSON.stringify({ kind: 'text', text: 'new receipt' }) }]) assert.equal(dormantShotPipeline(c, p, { ...j, ...patch }, e), false);
  for (const category of ['jobs', 'leases', 'browserOwners', 'taskPackages', 'attentionReceipts']) assert.equal(dormantShotPipeline(c, p, j, { ...e, [category]: [{ id: 'live-or-uncollected' }] }), false);
});
test('retained appearance plans and mounted audits need exactly owned settled ancestor receipts rather than object-presence assumptions', () => {
  const { c, p, j, e } = attentionCheckpoint(), prior = { ...j, id: 'proposal', status: 'succeeded', created_at: '2026-10-01T00:12:00Z',
    finished_at: '2026-10-01T00:20:00Z', output_json: JSON.stringify({ kind: 'text', text: 'fixture original audit' }) };
  const appearance = { ...c, appearance_type: 'object', appearance_plan_type: 'object', appearance_proposal_job_id: prior.id };
  const mounted = { ...c, discovery_proposal_type: 'object', mounted_audit_job_id: prior.id };
  for (const checkpoint of [appearance, mounted]) {
    const proof = { ...e, attentionReceipts: [prior] };
    assert.equal(dormantShotPipeline(checkpoint, p, j, proof), 'parent_attention_same_run_no_execution');
    assert.equal(dormantShotPipeline(checkpoint, p, j, e), false);
    assert.equal(dormantShotPipeline(checkpoint, p, j, { ...proof, attentionReceipts: [prior, prior] }), false);
    for (const patch of [{ id: 'unknown' }, { status: 'running' }, { status: 'cancelled' }, { cost_micros: 1 }, { remote_task_id: 'submitted' },
      { capability: 'video' }, { input_json: '{}' }, { target_id: 'other' }, { created_at: '2026-10-01T00:05:00Z' },
      { finished_at: '2026-10-01T00:35:00Z' }, { output_json: '{"kind":"image"}' }]) {
      assert.equal(dormantShotPipeline(checkpoint, p, j, { ...proof, attentionReceipts: [{ ...prior, ...patch }] }), false);
    }
  }
  assert.equal(dormantShotPipeline({ ...appearance, appearance_plan_type: null }, p, j, { ...e, attentionReceipts: [prior] }), false);
  assert.equal(dormantShotPipeline({ ...c, appearance_type: 'array' }, p, j, e), false);
});
function currentCheckpoint(kind = 'discovery') {
  const { c, p, j, e } = attentionCheckpoint();
  Object.assign(p, { execution_mode: 'keyframe-gated', run_scope: 'production' });
  Object.assign(j, { status: 'succeeded', output_json: JSON.stringify({ kind: 'text', text: 'fixture settled response' }) });
  c.error_code = kind === 'discovery' ? 'ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED' : 'ASSET_BRIEF_REVIEW_FAILED';
  c.stage = p.stage = kind === 'discovery' ? 'generate-keyframes' : 'prepare-assets';
  const issueKey = `${c.stage}:${c.scope_shot_id}:blocked`;
  const state = { activeAction: kind === 'discovery' ? 'asset-discovery' : 'asset-brief', activeTargetId: kind === 'discovery' ? c.scope_shot_id : 'item_fixture',
    blockedInputSignature: c.blocked_input_signature,
    blockedJobReceipt: { jobId: j.id, signature: digest(JSON.stringify([j.status, j.finished_at, JSON.parse(j.output_json), null])) },
    recoveryIssues: { [issueKey]: { key: issueKey, runId: c.run_id, code: c.error_code, status: 'needs_decision', inputVersion: c.blocked_input_signature, updatedAt: '2026-10-01T01:30:00Z' } } };
  if (kind === 'discovery') {
    state.assetDiscovery = { input: { shotId: c.scope_shot_id, purpose: 'inventory', inputSignature: 'b'.repeat(64) },
      outputRepair: { attempt: 3, sourceJobId: j.id, inputSignature: 'b'.repeat(64) } };
    const oldKey = `${c.stage}:asset-discovery:${c.scope_shot_id}`;
    state.recoveryIssues[oldKey] = { key: oldKey, runId: c.run_id, code: 'ASSET_DISCOVERY_INVALID', status: 'waiting_provider',
      inputVersion: 'b'.repeat(64), updatedAt: '2026-10-01T01:00:00Z', nextCheckAt: '2026-10-01T01:10:00Z' };
  } else {
    Object.assign(j, { target_type: 'asset-item', target_id: state.activeTargetId });
    state.assetPreparationFailures = { old_image: { failedAt: '2026-10-01T00:20:00Z', recoveredAt: '2026-10-01T00:25:00Z', result: 'approved-asset-present' },
      [state.activeTargetId]: { code: c.error_code, action: 'asset-brief', jobId: j.id, inputVersion: 'c'.repeat(64), failedAt: '2026-10-01T01:00:00Z' } };
    state.retryAttempts = { [`prepare-assets:asset-brief:${state.activeTargetId}`]: { attempts: 3, code: c.error_code, targetId: state.activeTargetId } };
  }
  c.qualification_state_json = JSON.stringify(state);
  e.qualification = { id: c.id, shotId: c.scope_shot_id, episodeId: c.episode_id, signature: c.blocked_input_signature, selectedVideo: false, ord: 2 };
  return { c, p, j, e, state, issueKey };
}
const changeState = (value, edit) => { const next = structuredClone(value); edit(next.state, next); next.c.qualification_state_json = JSON.stringify(next.state); return next; };
const qualifies = ({ c, p, j, e }) => dormantShotPipeline(c, p, j, e);
test('exhausted inventory repair and brief review require fresh signatures, exact sealed receipts and finite exhausted retries', () => {
  for (const kind of ['discovery', 'brief']) {
    const f = currentCheckpoint(kind);
    assert.equal(qualifies(f), 'parent_attention_same_run_no_execution');
    for (const edit of [v => v.e.qualification.signature = 'f'.repeat(64), v => delete v.e.qualification,
      v => v.e.qualification.selectedVideo = true, v => v.e.qualification.episodeId = 'foreign', v => v.c.run_id = 'foreign',
      v => v.p.execution_mode = 'end-to-end', v => v.p.run_scope = 'preview', v => v.p.stage = 'director-review',
      v => v.j.status = 'running', v => v.j.status = 'cancelled', v => v.j.cost_micros = 1, v => v.j.remote_task_id = 'paid',
      v => v.j.input_json = '{}', v => v.j.output_json = '{"kind":"text","text":"new receipt"}',
      v => v.j.finished_at = '2026-10-01T02:30:00Z']) {
      const next = structuredClone(f); edit(next); assert.equal(qualifies(next), false, String(edit));
    }
    for (const edit of [s => s.activeRecoveryKey = 'old', s => s.assetRepair = {}, s => s.videoPromptTransportRetry = {},
      s => s.recoveryIssues.pending = { status: 'waiting_provider' }, s => s.recoveryIssues.pending = null,
      (s, v) => s.recoveryIssues[v.issueKey].nextCheckAt = '2099-01-01',
      (s, v) => s.recoveryIssues[v.issueKey].inputVersion = 'e'.repeat(64),
      s => s.blockedJobReceipt.signature = 'd'.repeat(64)]) assert.equal(qualifies(changeState(f, edit)), false, String(edit));
    for (const category of ['jobs', 'leases', 'browserOwners', 'taskPackages']) {
      const next = structuredClone(f); next.e[category] = [{ id: 'live-or-uncollected' }]; assert.equal(qualifies(next), false);
    }
  }
  const discovery = currentCheckpoint();
  for (const edit of [s => s.assetDiscovery.outputRepair.attempt = 2, s => s.assetDiscovery.outputRepair.sourceJobId = 'foreign',
    s => s.assetDiscovery.outputRepair.inputSignature = 'd'.repeat(64), s => s.assetDiscovery.input.shotId = 'foreign',
    s => s.assetDiscovery.proposal = {}, s => s.assetDiscovery.appearance = {}, s => s.assetDiscovery.reconciliation = {},
    s => Object.values(s.recoveryIssues).find(v => v.status === 'waiting_provider').inputVersion = 'e'.repeat(64),
    s => Object.values(s.recoveryIssues).find(v => v.status === 'waiting_provider').nextCheckAt = '2099-01-01']) {
    assert.equal(qualifies(changeState(discovery, edit)), false, String(edit));
  }
  const brief = currentCheckpoint('brief');
  for (const edit of [s => Object.values(s.retryAttempts)[0].attempts = 2, s => Object.values(s.retryAttempts)[0].targetId = 'foreign',
    s => delete s.assetPreparationFailures.old_image.recoveredAt, s => s.assetPreparationFailures.old_image.result = 'retry_pending',
    s => s.assetPreparationFailures.item_fixture.jobId = 'foreign', s => s.assetPreparationFailures.item_fixture.inputVersion = 'unknown',
    s => s.assetPreparationFailures.item_fixture.code = 'ASSET_IMAGE_REVIEW_DECISION']) assert.equal(qualifies(changeState(brief, edit)), false, String(edit));
});
function dependencyCheckpoint() {
  const { c, p, e } = currentCheckpoint('brief');
  c.active_job_id = null; c.error_code = null; c.status = 'running'; c.stage = 'generate-keyframes';
  c.id = 'child_waiter'; c.scope_shot_id = 'shot_waiter';
  const state = { recoveryIssues: { old: { status: 'resolved' } }, assetPreparationFailures: {
    old: { failedAt: '2026-10-01T00:20:00Z', recoveredAt: '2026-10-01T00:25:00Z', result: 'approved-asset-present' } } };
  c.qualification_state_json = JSON.stringify(state);
  e.qualification = { id: c.id, shotId: c.scope_shot_id, episodeId: c.episode_id, signature: 'd'.repeat(64), selectedVideo: false,
    frontier: 'generate-keyframes', ord: 3, relation: { mode: 'continuous', ready: false, previousShotId: 'shot_leaf', previousAssetId: 'old-unapproved-image' } };
  const leaf = { ...c, id: 'child_leaf', scope_shot_id: 'shot_leaf', status: 'attention', error_code: 'KEYFRAME_IMAGE_ROUND_EXHAUSTED' };
  const key = `${leaf.stage}:${leaf.scope_shot_id}:blocked`, leafState = { blockedInputSignature: 'a'.repeat(64), recoveryIssues: {
    [key]: { key, runId: leaf.run_id, code: leaf.error_code, status: 'needs_decision', inputVersion: 'a'.repeat(64), updatedAt: '2026-10-01T01:30:00Z' } } };
  leaf.qualification_state_json = JSON.stringify(leafState);
  const proof = { ...noShotExecution(), qualification: { id: leaf.id, shotId: leaf.scope_shot_id, episodeId: leaf.episode_id,
    signature: 'a'.repeat(64), selectedVideo: false, savedImageLimit: 2, liveImageLimit: 2, ord: 2 } };
  e.dependencyNodes = [{ child: leaf, parent: p, evidence: proof }];
  return { c, p, e, state, leaf, proof };
}
test('a running keyframe child requires a fresh closed dependency in its exact original parent, episode and run', () => {
  const f = dependencyCheckpoint();
  assert.equal(qualifies(f), 'parent_attention_same_run_no_execution', 'actual relation can qualify when no old wait field was persisted');
  assert(qualifies(changeState(f, s => s.dependencyWait = { shotId: 'shot_leaf' })));
  for (const edit of [v => v.e.qualification.relation.ready = true, v => v.e.qualification.relation.mode = 'independent',
    v => v.e.qualification.relation.previousShotId = 'missing', v => delete v.e.qualification.relation, v => v.e.qualification.selectedVideo = true,
    v => v.e.qualification.frontier = 'keyframe-review', v => v.e.qualification.frontier = 'write-video-prompts',
    v => v.e.qualification.frontier = 'generate-videos', v => delete v.e.qualification.frontier,
    v => v.e.dependencyNodes = [], v => v.e.dependencyNodes.push(structuredClone(v.e.dependencyNodes[0])),
    v => v.leaf.parent_pipeline_id = 'foreign', v => v.leaf.run_id = 'foreign', v => v.leaf.episode_id = 'foreign',
    v => v.leaf.active_job_id = 'real-work', v => v.leaf.status = 'running', v => v.proof.qualification.ord = 3,
    v => v.proof.qualification.signature = 'f'.repeat(64), v => v.proof.qualification.liveImageLimit = 3,
    v => v.proof.jobs.push({ id: 'new-work' }), v => v.proof.taskPackages.push({ id: 'paid-uncollected' }),
    v => v.proof.qualification.selectedVideo = true]) {
    const next = structuredClone(f); edit(next); assert.equal(qualifies(next), false, String(edit));
  }
  for (const edit of [s => s.activeRecoveryKey = 'pending', s => s.assetDiscoveryScopeRepair = {}, s => s.activeAction = 'asset-image',
    s => s.dependencyWait = { shotId: 'foreign' }, s => s.recoveryIssues.old.status = 'waiting_provider',
    s => delete s.assetPreparationFailures.old.recoveredAt]) assert.equal(qualifies(changeState(f, edit)), false, String(edit));
});
test('dependency chains preserve scope and cannot qualify a cycle or a predecessor with an automatic retry', () => {
  const f = dependencyCheckpoint(), middle = structuredClone(f.c), middleEvidence = structuredClone(f.e);
  middle.id = 'child_middle'; middle.scope_shot_id = 'shot_middle';
  middleEvidence.qualification = { ...middleEvidence.qualification, id: middle.id, shotId: middle.scope_shot_id, ord: 2.5 };
  const node = { child: middle, parent: f.p, evidence: middleEvidence };
  f.e.dependencyNodes.push(node); middleEvidence.dependencyNodes = f.e.dependencyNodes;
  f.e.qualification.relation.previousShotId = 'shot_middle';
  assert(qualifies(f));
  middleEvidence.qualification.relation.previousShotId = f.c.scope_shot_id;
  f.e.dependencyNodes.push({ child: f.c, parent: f.p, evidence: f.e });
  assert.equal(qualifies(f), false, 'cycle never becomes a dormant proof');
});
test('isolated database attention classification retains global QC, media, execution and paid package blockers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'starforge-attention-idle-fixture-')), tasks = join(directory, 'tasks'), database = join(directory, 'kernel.sqlite');
  mkdirSync(tasks); const fixture = new DatabaseSync(database);
  const { c, p, j } = attentionCheckpoint();
  try {
    fixture.exec(`PRAGMA journal_mode=WAL; CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,capability TEXT,target_type TEXT,target_id TEXT,input_json TEXT,cost_micros INTEGER,
      output_json TEXT,error_json TEXT,remote_task_id TEXT,created_at TEXT,finished_at TEXT,attempt INTEGER DEFAULT 1);
      CREATE TABLE episode_pipelines(id TEXT PRIMARY KEY,episode_id TEXT,run_id TEXT,status TEXT,stage TEXT,active_job_id TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT,state_json TEXT,config_json TEXT);
      CREATE TABLE episode_shot_pipelines(id TEXT PRIMARY KEY,parent_pipeline_id TEXT,episode_id TEXT,run_id TEXT,scope_shot_id TEXT,status TEXT,stage TEXT,active_job_id TEXT,created_at TEXT,updated_at TEXT,state_json TEXT,error_json TEXT);
      CREATE TABLE durable_text_invocations(id TEXT,status TEXT,attempt INTEGER,owner_id TEXT,process_id INTEGER,process_token TEXT,lease_id TEXT,started_at INTEGER,heartbeat_at INTEGER,execution_deadline_at INTEGER,adapter_settled_at INTEGER,queue_deadline_at INTEGER,deadline_at INTEGER);
      CREATE TABLE provider_account_leases(id TEXT,task_id TEXT,process_id INTEGER); CREATE TABLE jimeng_takeover_attempts(task_id TEXT,slot INTEGER,status TEXT);
      CREATE TABLE keyframe_image_qc(asset_id TEXT,status TEXT); CREATE TABLE media_work_runs(id TEXT,status TEXT);
      CREATE TABLE scheduling_input_revision(id INTEGER,version INTEGER); INSERT INTO scheduling_input_revision VALUES(1,0);
      CREATE TABLE recovery_input_revision(id INTEGER,version INTEGER); INSERT INTO recovery_input_revision VALUES(1,0);
      CREATE TABLE unrelated_observation(value INTEGER); INSERT INTO unrelated_observation VALUES(0);`);
    fixture.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)').run(j.id,j.status,j.capability,j.target_type,j.target_id,j.input_json,j.cost_micros,j.output_json,j.error_json,j.remote_task_id,j.created_at,j.finished_at);
    fixture.prepare('INSERT INTO episode_pipelines VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(p.id,p.episode_id,p.run_id,p.status,p.stage,p.active_job_id,p.started_at,p.finished_at,p.updated_at,JSON.stringify({ shotSchedulerVersion: 1 }),JSON.stringify({ executionMode: p.execution_mode, runScope: p.run_scope }));
    const state = { activeAction: c.active_action, assetDiscovery: { input: { purpose: c.discovery_purpose } }, blockedInputSignature: c.blocked_input_signature,
      blockedJobReceipt: { jobId: c.blocked_job_id, signature: c.blocked_receipt_signature },
      recoveryIssues: { original: { status: 'needs_decision', code: c.error_code, runId: c.run_id, inputVersion: c.blocked_input_signature } } };
    fixture.prepare('INSERT INTO episode_shot_pipelines VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(c.id,c.parent_pipeline_id,c.episode_id,c.run_id,c.scope_shot_id,c.status,c.stage,c.active_job_id,c.created_at,c.updated_at,JSON.stringify(state),JSON.stringify({ code: c.error_code }));
    const plan = { database, tasks, baseRevision, previous: 'fixture-only' };
    let probeRevision = '[0,0]', onProbe, probeFiles = [];
    const readIdle = () => readIdleState(plan, { readCheckpoints: () => { onProbe?.(); return { rows: [attentionCheckpoint().e.qualification], revision: probeRevision, files: probeFiles }; } });
    const parked = readIdle(); assert.equal(parked.idle, true); assert.equal(parked.dormantShotPipelines.length, 1);
    probeRevision = '[0,1]'; assert.equal(readIdle().idle, false, 'probe and main reader must share the same scheduling/recovery revision'); probeRevision = '[0,0]';
    onProbe = () => fixture.exec('UPDATE unrelated_observation SET value=value+1');
    const raced = readIdle(); assert.equal(raced.idle, false); assert.equal(raced.blocks.checkpointFactsChanged[0].reason, 'database_snapshot_changed'); onProbe = undefined;
    const activeFeed = await confirmIdleExecution(parked, async () => ({ ok: true, json: async () => ({ ok: true, lanes: [{ active: 1 }] }) })); assert.equal(activeFeed.idle, false);
    const emptyFeed = await confirmIdleExecution(parked, async () => ({ ok: true, json: async () => ({ ok: true, lanes: [{ active: 0 }] }) })); assert.equal(emptyFeed.idle, true);
    fixture.prepare("INSERT INTO keyframe_image_qc VALUES('qc','queued')").run(); assert.equal(readIdle().idle, false); fixture.exec('DELETE FROM keyframe_image_qc');
    fixture.prepare("INSERT INTO media_work_runs VALUES('media','running')").run(); assert.equal(readIdle().idle, false); fixture.exec('DELETE FROM media_work_runs');
    fixture.prepare("INSERT INTO provider_account_leases VALUES('lease',?,?)").run(j.id,process.pid); assert.equal(readIdle().idle, false); fixture.exec('DELETE FROM provider_account_leases');
    fixture.exec("INSERT INTO jimeng_takeover_attempts VALUES('unknown-task',1,'reserved')"); assert.equal(readIdle().idle, false); fixture.exec('DELETE FROM jimeng_takeover_attempts');
    fixture.prepare('UPDATE episode_shot_pipelines SET state_json=?').run(JSON.stringify({ ...state, recoveryIssues: { original: { ...state.recoveryIssues.original, nextCheckAt: '2099-01-01T00:00:00Z' } } })); assert.equal(readIdle().idle, false);
    fixture.prepare('UPDATE episode_shot_pipelines SET state_json=?').run(JSON.stringify({ ...state, videoPromptTransportRetry: { attempts: 1 } })); assert.equal(readIdle().idle, false);
    fixture.prepare('UPDATE episode_shot_pipelines SET state_json=?').run(JSON.stringify(state));
    fixture.prepare("INSERT INTO jobs VALUES('paid','failed','video','shot',?, '{}',100,'null','null','paid-task',?, ?,1)").run(c.scope_shot_id,j.created_at,j.finished_at);
    writeFileSync(join(tasks, 'paid.json'), JSON.stringify({ id: 'paid', jobId: 'paid', state: 'cancelled', submissionAttempt: { fixture: true } }));
    const paid = readIdle(); assert.equal(paid.idle, false); assert.equal(paid.blocks.shotPipelines.length, 1); assert.equal(paid.dormantShotPipelines.length, 0);
    fixture.exec("DELETE FROM jobs WHERE id='paid'"); rmSync(join(tasks, 'paid.json'));
    plan.backup = directory;
    for (const missing of [false, true]) {
      const asset = join(directory, `checkpoint-input-${missing}.txt`);
      if (!missing) writeFileSync(asset, 'original-input');
      const stat = missing ? null : statSync(asset);
      probeFiles = [missing ? { path: asset, missing: true } : { path: asset, real: realpathSync(asset), size: stat.size, mtime: stat.mtimeMs,
        ctime: stat.ctimeMs, ino: stat.ino, dev: stat.dev, mode: stat.mode, link: lstatSync(asset).isSymbolicLink(), sha256: digest(readFileSync(asset)) }];
      const preflight = join(directory, `preflight-${missing}.json`); writeFileSync(preflight, JSON.stringify(snapshot(plan)));
      let frozen, stopped = 0, resumed = 0;
      await assert.rejects(withFinalStopFence(database, {
        prepare: writer => { frozen = captureFencedBaseline(plan, preflight, writer, { readIdle });
          writeFileSync(asset, missing ? 'newly-available-input' : 'modified-input'); },
        check: writer => verifyFencedBaseline(plan, frozen, writer), stop: () => stopped++, exited: () => false, resume: () => resumed++,
      }), /Checkpoint input files changed after qualification/);
      assert.equal(stopped, 0); assert.equal(resumed, 1, 'a file-only input change must resume the original host');
    }
  } finally {
    fixture.close(); assert.match(relative(resolve(tmpdir()), resolve(directory)), /^starforge-attention-idle-fixture-[^/\\]+$/u); rmSync(directory, { recursive: true, force: true });
  }
});
test('historical metadata cannot clear actual global work and only a zero execution feed confirms its dormant qualification', async () => {
  const reason = dormantShotPipeline(historicalChild(), historicalParent(), undefined, noShotExecution()); assert(reason);
  const state = { idle: true, blocks: { jobs: [], leases: [], taskPackages: [], browserOwners: [], pipelines: [], shotPipelines: [] },
    dormantShotPipelines: [{ id: 'child_old', reason, executionFeedConfirmed: false }] };
  const busy = { ...state, idle: false, blocks: { ...state.blocks, jobs: Array.from({ length: 5 }, (_, id) => ({ id })), leases: [{ id: 'one' }, { id: 'two' }], pipelines: [{ id: 'current' }] } };
  const blocked = await confirmIdleExecution(busy, () => { throw new Error('Already busy must not request feed'); });
  assert.equal(blocked.idle, false); assert.equal(blocked.blocks.jobs.length, 5); assert.equal(blocked.blocks.leases.length, 2); assert.equal(blocked.blocks.pipelines.length, 1);
  assert.equal(blocked.dormantShotPipelines[0].executionFeedConfirmed, false);
  const active = await confirmIdleExecution(state, async () => ({ ok: true, json: async () => ({ ok: true, lanes: [{ id: 'video', active: 1 }] }) }));
  assert.equal(active.idle, false); assert.equal(active.dormantShotPipelines[0].executionFeedConfirmed, false);
  const confirmed = await confirmIdleExecution(state, async () => ({ ok: true, json: async () => ({ ok: true, lanes: [{ id: 'video', active: 0 }] }) }));
  assert.equal(confirmed.idle, true); assert.equal(confirmed.dormantShotPipelines[0].executionFeedConfirmed, true);
  assert.equal(state.dormantShotPipelines[0].executionFeedConfirmed, false);
});
test('only expired original queued text with zero execution attempts and every null execution field is dormant', () => {
  const now = Date.now(), row = { status: 'queued', attempt: 0, queue_deadline_at: now - 20000, deadline_at: now - 10000,
    owner_id: null, process_id: null, process_token: null, lease_id: null, started_at: null, heartbeat_at: null, execution_deadline_at: null, adapter_settled_at: null };
  assert(expiredUnownedText(row, now));
  for (const patch of [{ attempt: 1 }, { status: 'running' }, { deadline_at: now + 10000 }, { queue_deadline_at: NaN }, { owner_id: '' },
    { process_id: 0 }, { process_token: '' }, { lease_id: 'live' }, { started_at: now - 10 }, { heartbeat_at: now }, { execution_deadline_at: now - 10 }, { adapter_settled_at: now }]) assert.equal(expiredUnownedText({ ...row, ...patch }, now), false);
  const missing = { ...row }; delete missing.heartbeat_at; assert.equal(expiredUnownedText(missing, now), false);
});
test('unknown, negative, zero or missing lease process identity blocks idle and cannot authorize lease removal', () => {
  const absent = () => { const error = new Error('isolated absent PID'); error.code = 'ESRCH'; throw error; };
  for (const pid of [-1, 0, null, undefined, '42', NaN, 1.5]) {
    assert.equal(leaseOwnerAlive(pid, () => { throw new Error('Invalid PID must not reach OS probe'); }), true);
    const before = { fingerprints: {}, tasks: {}, leases: { original: { pid, hash: 'lease' } }, integrity: 'ok' };
    assert.throws(() => verifySnapshot(before, { ...before, leases: {} }), /valid original positive lease PID/);
  }
  assert.equal(leaseOwnerAlive(42, absent), false); assert.equal(leaseOwnerAlive(42, () => {}), true);
  assert.equal(leaseOwnerAlive(42, () => { const error = new Error('isolated denied proof'); error.code = 'EPERM'; throw error; }), true);
});
test('copied helpers are byte-identical to the candidate and replacement is rejected', () => {
  const f = fixture(); try {
    for (const name of releaseHelperNames) writeFileSync(join(f.directory, name), name);
    const bound = { helperHashes: Object.fromEntries(releaseHelperNames.map(name => [name, digest(Buffer.from(name))])) };
    assertHelperHashes(bound, f.directory); writeFileSync(join(f.directory, 'final-api-stop.ps1'), 'replaced');
    assert.throws(() => assertHelperHashes(bound, f.directory), /helper changed/);
  } finally { f.cleanup(); }
});
test('a partial environment write and an exception before returning still restore original bytes', () => {
  const f = fixture(); try {
    const env = join(f.directory, 'live.env'), backups = join(f.directory, 'backup'); mkdirSync(backups);
    const original = Buffer.from('\uFEFFKERNEL_BACKGROUND_AUTOMATION_ENABLED=1\r\nKERNEL_DISTRIBUTION_AUTOMATION_ENABLED=1\r\nKERNEL_JIMENG_AUTO_TAKEOVER=1\r\nSECRET=保留原字节\r\n');
    writeFileSync(env, original);
    assert.throws(() => disableEnvironmentFiles(env, backups, (path, bytes, options) => {
      if (path === env) { writeFileSync(path, bytes.subarray(0, 13)); throw new Error('simulated interrupted final write'); }
      writeFileSync(path, bytes, options);
    }), /interrupted/);
    assert(!readFileSync(env).equals(original)); restoreEnvironmentFiles(env, backups); assert(readFileSync(env).equals(original));
    writeFileSync(join(backups, 'production.env'), 'corrupted'); assert.throws(() => restoreEnvironmentFiles(env, backups), /backup changed/);
  } finally { f.cleanup(); }
});
test('a restored first attempt cannot overwrite external environment changes after a second prewrite rejection', () => {
  const f = fixture(); try {
    const env = join(f.directory, 'live.env'), backups = join(f.directory, 'backup'); mkdirSync(backups);
    const original = Buffer.from('KERNEL_BACKGROUND_AUTOMATION_ENABLED=1\r\nKERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0\r\nKERNEL_JIMENG_AUTO_TAKEOVER=0\r\nUSER_SETTING=original\r\n');
    writeFileSync(env, original); disableEnvironmentFiles(env, backups); assert(environmentChangePending(backups));
    restoreEnvironmentFiles(env, backups); assert(!environmentChangePending(backups)); assert(readFileSync(env).equals(original));
    const external = Buffer.from(original.toString('utf8').replace('USER_SETTING=original', 'USER_SETTING=new-user-value'));
    writeFileSync(env, external);
    assert.throws(() => disableEnvironmentFiles(env, backups), /Original environment changed/);
    assert(!environmentChangePending(backups)); assert(readFileSync(env).equals(external));
    assert.equal(restoreEnvironmentFiles(env, backups).reason, 'no_pending_change'); assert(readFileSync(env).equals(external));
  } finally { f.cleanup(); }
});
test('an active intent also refuses unknown external bytes while an interrupted owned restore can recover its known prefix', () => {
  const f = fixture(); try {
    const env = join(f.directory, 'live.env'), backups = join(f.directory, 'backup'); mkdirSync(backups);
    const original = Buffer.from('KERNEL_BACKGROUND_AUTOMATION_ENABLED=1\nKERNEL_DISTRIBUTION_AUTOMATION_ENABLED=1\nKERNEL_JIMENG_AUTO_TAKEOVER=1\nUSER_SETTING=original\n');
    writeFileSync(env, original); disableEnvironmentFiles(env, backups);
    const external = Buffer.from('external-unknown-configuration'); writeFileSync(env, external);
    assert.throws(() => restoreEnvironmentFiles(env, backups), /preserving external bytes/); assert(readFileSync(env).equals(external));
    const intentFile = join(backups, 'environment-change-intent.json'), intent = JSON.parse(readFileSync(intentFile, 'utf8'));
    writeFileSync(intentFile, JSON.stringify({ ...intent, status: 'restoring' })); writeFileSync(env, original.subarray(0, 70));
    restoreEnvironmentFiles(env, backups); assert(readFileSync(env).equals(original)); assert(!environmentChangePending(backups));
  } finally { f.cleanup(); }
});
test('final fence refuses work admitted before locking; after locking new job, lease and submission claims cannot commit', async () => {
  const f = fixture(), file = join(f.directory, 'kernel.sqlite'), owner = new DatabaseSync(file), competing = new DatabaseSync(file);
  owner.exec('PRAGMA journal_mode=WAL;CREATE TABLE work(id TEXT PRIMARY KEY,kind TEXT);'); competing.exec('PRAGMA busy_timeout=1');
  let stopped = 0, resumed = 0;
  try {
    competing.prepare('INSERT INTO work VALUES(?,?)').run('before', 'job');
    await assert.rejects(withFinalStopFence(file, { check: () => assert.equal(owner.prepare('SELECT COUNT(*) n FROM work').get().n, 0), stop: () => stopped++, exited: () => true, resume: () => resumed++ }));
    assert.equal(stopped, 0); assert.equal(resumed, 1); owner.exec("DELETE FROM work WHERE id='before'");
    await withFinalStopFence(file, { check: () => { for (const kind of ['job', 'lease', 'submission']) assert.throws(() => competing.prepare('INSERT INTO work VALUES(?,?)').run(kind, kind), /locked/); }, stop: () => stopped++, exited: () => true });
    assert.equal(stopped, 1); competing.prepare('INSERT INTO work VALUES(?,?)').run('after', 'job');
    assert.equal(owner.prepare('SELECT COUNT(*) n FROM work').get().n, 1);
  } finally { owner.close(); competing.close(); f.cleanup(); }
});
test('file-only claim race or exit timeout restores the API before releasing the final database fence', async () => {
  const f = fixture(), file = join(f.directory, 'kernel.sqlite'), connection = new DatabaseSync(file); connection.exec('CREATE TABLE claims(id TEXT)');
  const competing = new DatabaseSync(file); competing.exec('PRAGMA busy_timeout=1'); let killed = 0, resumed = false;
  try {
    const packageFile = join(f.directory, 'task.json'); writeFileSync(packageFile, 'original');
    await assert.rejects(withFinalStopFence(file, { prepare: () => writeFileSync(packageFile, 'new file-only lease'),
      check: () => assert.equal(readFileSync(packageFile, 'utf8'), 'original'), stop: () => killed++, exited: () => true,
      resume: () => { assert.throws(() => competing.exec('INSERT INTO claims VALUES(1)'), /locked/); resumed = true; } }));
    assert.equal(killed, 0); assert(resumed); competing.exec('INSERT INTO claims VALUES(2)');
    await assert.rejects(withFinalStopFence(file, { check: () => {}, stop: () => {}, exited: () => false, timeoutMs: 10,
      resume: () => { assert.throws(() => competing.exec('INSERT INTO claims VALUES(3)'), /locked/); } }), /exit/);
    competing.exec('INSERT INTO claims VALUES(4)');
  } finally { connection.close(); competing.close(); f.cleanup(); }
});
function frozenDatabaseFixture() {
  const f = fixture(), database = join(f.directory, 'kernel.sqlite'), tasks = join(f.directory, 'tasks'); mkdirSync(tasks);
  const connection = new DatabaseSync(database);
  connection.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,capability TEXT,target_type TEXT,target_id TEXT,input_json TEXT,cost_micros INTEGER,
    output_json TEXT,error_json TEXT,remote_task_id TEXT,created_at TEXT,finished_at TEXT,attempt INTEGER DEFAULT 1);
    CREATE TABLE episode_pipelines(id TEXT PRIMARY KEY,episode_id TEXT,run_id TEXT,status TEXT,stage TEXT,active_job_id TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT,state_json TEXT);
    CREATE TABLE episode_shot_pipelines(id TEXT PRIMARY KEY,parent_pipeline_id TEXT,episode_id TEXT,run_id TEXT,scope_shot_id TEXT,status TEXT,stage TEXT,active_job_id TEXT,created_at TEXT,updated_at TEXT,state_json TEXT,error_json TEXT);
    CREATE TABLE durable_text_invocations(id TEXT,status TEXT,attempt INTEGER,owner_id TEXT,process_id INTEGER,process_token TEXT,lease_id TEXT,started_at INTEGER,heartbeat_at INTEGER,execution_deadline_at INTEGER,adapter_settled_at INTEGER,queue_deadline_at INTEGER,deadline_at INTEGER);
    CREATE TABLE provider_account_leases(id TEXT,task_id TEXT,process_id INTEGER); CREATE TABLE jimeng_takeover_attempts(task_id TEXT,slot INTEGER,status TEXT);
    CREATE TABLE keyframe_image_qc(asset_id TEXT,status TEXT); CREATE TABLE media_work_runs(id TEXT,status TEXT);
    CREATE TABLE manual_choices(id TEXT,selected TEXT); INSERT INTO manual_choices VALUES('original','first');
    CREATE TABLE automation_runtime_events(id TEXT,observation INTEGER); INSERT INTO automation_runtime_events VALUES('observe',1);`);
  const plan = { database, tasks, backup: f.directory, baseRevision, previous: 'fixture-only' }, preflight = join(f.directory, 'preflight.json');
  writeFileSync(preflight, JSON.stringify(snapshot(plan)), { flag: 'wx' });
  return { ...f, connection, plan, preflight, cleanup: () => { connection.close(); f.cleanup(); } };
}
test('the actual final prepare branch allows fifteen seconds only inside its continuous original-data writer fence', async t => {
  const source = readFileSync(join(import.meta.dirname, 'performance-release-guard.mjs'), 'utf8');
  const match = source.match(/prepare: (writer => \{\s*assert\(Date\.now\(\) - Date\.parse\(idle\.at\)[\s\S]*?return handle\.freeze\(\);\s*\})/u);
  assert(match, 'Exercise the actual production prepare branch rather than a copied timeout predicate');
  for (const [name, captureMs, idleAgeMs, accepted] of [
    ['snapshot exceeds the former five-second limit while SQL claims stay fenced', 6000, 0, true],
    ['exact fifteen-second locked snapshot boundary is accepted', 15000, 0, true],
    ['locked snapshot older than fifteen seconds resumes without freezing', 15001, 0, false],
    ['the preceding natural idle proof still expires after five seconds', 0, 5001, false],
  ]) await t.test(name, async () => {
    const f = frozenDatabaseFixture(), competing = new DatabaseSync(f.plan.database);
    competing.exec('PRAGMA busy_timeout=1');
    let clock = Date.now(), dbIdleAt, capturedWriter, frozen = 0, stopped = 0, resumed = 0, captures = 0;
    const locked = () => assert.throws(() => competing.exec("UPDATE manual_choices SET selected='new claim'"), /locked/);
    const capture = (plan, file, writer) => {
      capturedWriter = writer; dbIdleAt = clock; captures++; locked();
      return captureFencedBaseline(plan, file, writer, { takeSnapshot: plan => {
        const value = snapshot(plan); clock += captureMs; locked(); return value;
      } });
    };
    // Only elapsed time is simulated. The actual capture, kernel writer fence,
    // task hashes and final verification use real private SQLite/files below.
    const branch = new Function('assert', 'Date', 'captureFencedBaseline', 'assertFinalWriter', 'handle', 'plan', 'file', 'idle',
      `let frozenBaseline; return { prepare: ${match[1]}, baseline: () => frozenBaseline };`)(
      assert, { now: () => clock, parse: Date.parse }, capture,
      (plan, writer) => { assert.equal(plan, f.plan); assert.equal(writer, capturedWriter); assert(writer.isTransaction); locked(); return { dbIdleAt }; },
      { freeze: () => { locked(); frozen++; } }, f.plan, f.preflight, { at: new Date(clock - idleAgeMs).toISOString() });
    try {
      const operation = withFinalStopFence(f.plan.database, {
        prepare: branch.prepare,
        check: writer => { locked(); verifyFencedBaseline(f.plan, branch.baseline(), writer); },
        stop: () => { locked(); stopped++; }, exited: () => stopped > 0,
        resume: () => { locked(); resumed++; },
      });
      if (accepted) await operation;
      else await assert.rejects(operation, idleAgeMs ? /Natural idle evidence expired before final writer fence/ : /Locked idle evidence expired/);
      assert.equal(frozen, accepted ? 1 : 0); assert.equal(stopped, accepted ? 1 : 0);
      assert.equal(resumed, accepted ? 0 : 1); assert.equal(captures, idleAgeMs ? 0 : 1);
      assert.equal(f.connection.prepare('SELECT selected FROM manual_choices').get().selected, 'first');
      competing.exec("UPDATE manual_choices SET selected='after fence released'");
    } finally { competing.close(); f.cleanup(); }
  });
});

test('the frozen complete baseline preserves latest finished human choices and observations without overwriting the earlier evidence', async () => {
  const f = frozenDatabaseFixture(); let frozen, stopped = false;
  try {
    const original = readFileSync(f.preflight), old = JSON.parse(original);
    f.connection.exec("UPDATE manual_choices SET selected='latest-human-choice'; UPDATE automation_runtime_events SET observation=2");
    assert.throws(() => captureFencedBaseline(f.plan, f.preflight, f.connection), /active final BEGIN IMMEDIATE/);
    f.connection.exec('BEGIN IMMEDIATE'); assert.throws(() => captureFencedBaseline(f.plan, f.preflight, f.connection), /active final BEGIN IMMEDIATE/); f.connection.exec('ROLLBACK');
    let fullScans = 0, classifications = 0;
    await withFinalStopFence(f.plan.database, { prepare: writer => {
      frozen = captureFencedBaseline(f.plan, f.preflight, writer, { readIdle: plan => { classifications++; return readIdleState(plan); }, takeSnapshot: plan => { fullScans++; return snapshot(plan); } });
      assert.throws(() => captureFencedBaseline(f.plan, f.preflight, writer), /Never replay/);
    }, check: writer => verifyFencedBaseline(f.plan, frozen, writer), stop: () => { stopped = true; }, exited: () => stopped });
    assert.equal(fullScans, 1); assert.equal(classifications, 1);
    assert(stopped); assert(readFileSync(f.preflight).equals(original)); assert.equal(frozen.file, f.preflight + '.fenced-snapshot.json');
    assert.equal(digest(readFileSync(frozen.file)), frozen.sha256); assert.notDeepEqual(frozen.value.fingerprints.manual_choices, old.fingerprints.manual_choices);
    assert.notDeepEqual(frozen.value.fingerprints.automation_runtime_events, old.fingerprints.automation_runtime_events); verifySnapshot(frozen.value, snapshot(f.plan));
    f.connection.exec("UPDATE manual_choices SET selected='changed-after-frozen-proof'"); assert.throws(() => verifySnapshot(frozen.value, snapshot(f.plan)), /Business data changed: manual_choices/);
  } finally { f.cleanup(); }
});
test('new real jobs or payment collection before the final frozen capture resume instead of rebasing busy work', async () => {
  const f = frozenDatabaseFixture(); let stopped = 0, resumed = 0;
  const rejected = () => withFinalStopFence(f.plan.database, { check: writer => captureFencedBaseline(f.plan, f.preflight, writer), stop: () => stopped++, exited: () => true, resume: () => resumed++ });
  try {
    f.connection.exec("INSERT INTO jobs(id,status,capability,target_type,target_id,input_json,cost_micros) VALUES('job_live','queued','text','shot','shot','{}',0)");
    await assert.rejects(rejected(), /New work before fenced baseline/); assert.equal(f.connection.prepare('SELECT COUNT(*) n FROM jobs').get().n, 1);
    f.connection.exec('DELETE FROM jobs');
    writeFileSync(join(f.plan.tasks, 'paid.json'), JSON.stringify({ id: 'paid', jobId: 'paid', state: 'awaiting_collection', submissionAttempt: { fixture: true } }));
    await assert.rejects(rejected(), /New work before fenced baseline/); assert.equal(stopped, 0); assert.equal(resumed, 2);
    assert.throws(() => readFileSync(f.preflight + '.fenced-snapshot.json'), /ENOENT/);
  } finally { f.cleanup(); }
});
test('original task bytes changing after the frozen capture invalidate the complete baseline and resume', async () => {
  const f = frozenDatabaseFixture(), task = join(f.plan.tasks, 'original.json'); let captures = 0, stopped = 0, resumed = false;
  writeFileSync(task, JSON.stringify({ id: 'original', state: 'cancelled', originalSelection: 'preserved' }));
  try {
    await assert.rejects(withFinalStopFence(f.plan.database, {
      check: writer => captureFencedBaseline(f.plan, f.preflight, writer, { takeSnapshot: plan => {
        const value = snapshot(plan); if (++captures === 1) writeFileSync(task, JSON.stringify({ id: 'original', state: 'cancelled', originalSelection: 'changed-after-freeze' })); return value;
      } }), stop: () => stopped++, exited: () => true, resume: () => { resumed = true; },
    }), /Original browser task bytes changed/);
    assert.equal(stopped, 0); assert(resumed); assert.throws(() => readFileSync(f.preflight + '.fenced-snapshot.json'), /ENOENT/);
  } finally { f.cleanup(); }
});
test('two distinct recent natural idle checks are required and last-minute activity vetoes maintenance', () => {
  const now = Date.now(), first = { idle: true, at: new Date(now - 3500).toISOString(), baseRevision, previous: plan().previous }, second = { ...first, at: new Date(now).toISOString() };
  assertTwoIdle(first, second, now);
  assert.throws(() => assertTwoIdle(first, first, now)); assert.throws(() => assertTwoIdle(first, { ...second, idle: false }, now));
  assert.throws(() => assertTwoIdle(first, second, now + 6000)); assert.throws(() => assertTwoIdle(first, { ...second, baseRevision: revision }, now));
});
const idleState = () => ({ idle: true, at: new Date().toISOString(), blocks: { jobs: [], taskPackages: [], leases: [], browserOwners: [], pipelines: [], shotPipelines: [] } });
const feedResponse = lanes => ({ ok: true, json: async () => ({ ok: true, lanes }) });
test('confirmed durable work skips the execution feed and remains busy without changing source evidence', async () => {
  for (const category of Object.keys(idleState().blocks)) {
    const state = idleState(); state.idle = false; state.blocks[category] = [{ id: 'active' }]; const before = structuredClone(state);
    const result = await confirmIdleExecution(state, () => { throw new Error('Feed must not be requested'); });
    assert.equal(result.idle, false); assert.equal(result.laneEvidence.reason, 'durable_work_active'); assert.deepEqual(state, before);
    state.idle = true; assert.equal((await confirmIdleExecution(state, () => { throw new Error('Inconsistent state must not fetch'); })).idle, false);
  }
});
test('execution-feed timeout and transport or JSON failures are unconfirmed busy outcomes that keep waiting', async () => {
  for (const read of [async () => { throw new DOMException('isolated timeout', 'TimeoutError'); }, async () => { throw new Error('private failure text'); },
    async () => ({ ok: true, json: async () => { throw new SyntaxError('isolated malformed JSON'); } })]) {
    const result = await confirmIdleExecution(idleState(), read);
    assert.equal(result.idle, false); assert.equal(result.laneEvidence.confirmed, false); assert.equal(result.laneEvidence.reason, 'feed_read_failed');
    assert.equal(result.blocks.unconfirmedExecution.length, 1); assert(!JSON.stringify(result).includes('private failure text'));
  }
});
test('HTTP failures, unsuccessful payloads and missing or empty lane evidence cannot prove natural idle', async () => {
  for (const read of [async () => ({ ok: false }), async () => null,
    ...[null, {}, { ok: false, lanes: [{ id: 'lane', active: 0 }] }, { ok: true }, { ok: true, lanes: [] }].map(body => async () => ({ ok: true, json: async () => body }))]) {
    const result = await confirmIdleExecution(idleState(), read); assert.equal(result.idle, false); assert.equal(result.laneEvidence.confirmed, false);
    assert.equal(result.blocks.unconfirmedExecution.length, 1);
  }
});
test('negative, missing and nonnumeric execution active counts refuse idle even when other lanes are zero', async () => {
  for (const active of [-1, -0.1, NaN, Infinity, -Infinity, null, undefined, '0', false]) {
    const result = await confirmIdleExecution(idleState(), async () => feedResponse([{ id: 'text', active: 0 }, { id: 'video', active }]));
    assert.equal(result.idle, false); assert.equal(result.laneEvidence.reason, 'feed_active_count_invalid');
  }
  assert.equal((await confirmIdleExecution(idleState(), async () => feedResponse([null]))).idle, false);
});
test('only finite nonnegative zero execution counts confirm idle; positive counts remain confirmed busy', async () => {
  const clear = await confirmIdleExecution(idleState(), async () => feedResponse([{ id: 'text', active: 0 }, { id: 'video', active: 0 }]));
  assert.equal(clear.idle, true); assert.equal(clear.laneEvidence.confirmed, true); assert.deepEqual(clear.blocks.executingLanes, []);
  for (const active of [1, 0.5, 100]) {
    const busy = await confirmIdleExecution(idleState(), async () => feedResponse([{ id: 'text', active: 0 }, { id: 'video', active }]));
    assert.equal(busy.idle, false); assert.equal(busy.laneEvidence.confirmed, true); assert.deepEqual(busy.blocks.executingLanes, [{ id: 'video', active }]);
  }
});
test('failure recovery never stops a newly busy host before maintenance, and rolls the pointer back only after switching', () => {
  assert.deepEqual(recoveryAction({ environmentChanged: true, maintenanceStarted: false, switched: false }), { restoreEnvironment: true, stopVerifiedHost: false, restorePreviousPointer: false, startPreviousHost: false });
  assert.deepEqual(recoveryAction({ environmentChanged: true, maintenanceStarted: true, switched: true }), { restoreEnvironment: true, stopVerifiedHost: true, restorePreviousPointer: true, startPreviousHost: true });
});
test('an absent API never proves stopped unless a prior native exit matches the unchanged stopped supervisor revision and release', () => {
  const desired = { mode: 'stopped', revision: 3 }, receipt = { stopped: true, revision, desiredRevision: 3, observedRelease: plan().previous.toLowerCase().replaceAll('/', '\\') };
  const original = structuredClone(desired);
  assert(provenSupervisorStop(desired, [receipt], revision, plan().previous));
  for (const changed of [{ mode: 'running', revision: 3 }, { mode: 'stopped', revision: 4 }, { mode: 'stopped', revision: null }]) assert.equal(provenSupervisorStop(changed, [receipt], revision, plan().previous), false);
  for (const changed of [{ ...receipt, stopped: false }, { ...receipt, desiredRevision: 2 }, { ...receipt, revision: baseRevision }, { ...receipt, observedRelease: plan().candidate }, null]) assert.equal(provenSupervisorStop(desired, [changed], revision, plan().previous), false);
  assert.equal(provenSupervisorStop(desired, [], revision, plan().previous), false); assert.deepEqual(desired, original);
});
test('production verification preserves every original job, run, selection and package byte', () => {
  const before = { fingerprints: { jobs: { count: 2, hash: 'job/payment/paused/queued-original' }, assets: { count: 1, hash: 'selected' }, episode_pipelines: { count: 1, hash: 'original-run' } }, tasks: { 'job_original.json': 'original bytes' }, leases: {}, integrity: 'ok' };
  assert(verifySnapshot(before, structuredClone(before)));
  for (const table of ['jobs', 'assets', 'episode_pipelines']) { const after = structuredClone(before); after.fingerprints[table].hash = 'changed'; assert.throws(() => verifySnapshot(before, after)); }
  const changed = structuredClone(before); changed.tasks['job_original.json'] = 'changed'; assert.throws(() => verifySnapshot(before, changed));
});
test('production snapshot permits and records only a newly created empty manual-reference exclusion table', () => {
  const name = 'shot_asset_ref_exclusions', empty = { count: 0, hash: digest('') }, populated = { count: 1, hash: digest('original exclusion row') };
  const before = { fingerprints: { jobs: { count: 1, hash: digest('original job/payment') } }, tasks: { 'job_original.json': 'original bytes' }, leases: {}, integrity: 'ok' };
  const after = { ...before, fingerprints: { ...before.fingerprints, [name]: empty } }, allowances = [];
  assert.equal(verifySnapshot(before, after, { allowances }), true);
  assert.deepEqual(allowances, [{ table: name, rows: 0, reason: 'known-empty-schema-migration' }]);
  for (const [original, current, changed] of [
    [before, { ...after, fingerprints: { ...before.fingerprints, [name]: populated } }, name],
    [{ ...before, fingerprints: { ...before.fingerprints, [name]: populated } }, after, name],
    [after, before, name],
    [before, { ...before, fingerprints: { ...before.fingerprints, unknown_new_business: empty } }, 'unknown_new_business'],
    [before, { ...after, fingerprints: { [name]: empty } }, 'jobs'],
    [before, { ...after, fingerprints: { ...before.fingerprints, [name]: { count: 0, hash: digest('not empty') } } }, name],
  ]) assert.throws(() => verifySnapshot(original, current), new RegExp(`Business data changed: ${changed}`));
  const existing = { ...before, fingerprints: { ...before.fingerprints, [name]: populated } }, noMigration = [];
  assert.equal(verifySnapshot(existing, structuredClone(existing), { allowances: noMigration }), true);
  assert.deepEqual(noMigration, []);
});
test('production snapshot permits only newly created empty director-previs tables and rejects populated or existing tables', () => {
  const names = ['blind_audience_reviews', 'drama_director_modes', 'episode_causality_plans',
    'episode_previs_manuals', 'episode_series_briefs'];
  const empty = { count: 0, hash: digest('') }, populated = { count: 1, hash: digest('director-previs row') };
  for (const name of names) {
    const before = { fingerprints: { jobs: { count: 1, hash: digest('original job/payment') } },
      tasks: { 'job_original.json': 'original bytes' }, leases: {}, integrity: 'ok' };
    const after = { ...before, fingerprints: { ...before.fingerprints, [name]: empty } }, allowances = [];
    assert.equal(verifySnapshot(before, after, { allowances }), true);
    assert.deepEqual(allowances, [{ table: name, rows: 0, reason: 'known-empty-schema-migration' }]);
    assert.throws(() => verifySnapshot(before, { ...after, fingerprints: { ...before.fingerprints, [name]: populated } }),
      new RegExp(`Business data changed: ${name}`));
    assert.throws(() => verifySnapshot({ ...before, fingerprints: { ...before.fingerprints, [name]: populated } }, after),
      new RegExp(`Business data changed: ${name}`));
    assert.throws(() => verifySnapshot({ ...before, fingerprints: { ...before.fingerprints, [name]: empty } }, before),
      new RegExp(`Business data changed: ${name}`));
  }
});

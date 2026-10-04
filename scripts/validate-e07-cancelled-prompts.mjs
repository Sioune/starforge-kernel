// Production is opened read-only; every imported Kernel module uses the separate snapshot.
import assert from 'node:assert/strict';
import { backup, DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.argv[2];
if (!source) throw new Error('Pass the production SQLite path explicitly');
const dir = mkdtempSync(join(tmpdir(), 'starforge-e07-prompt-resume-'));
const production = new DatabaseSync(source, { readOnly: true });
production.exec('PRAGMA query_only=ON');
await backup(production, join(dir, 'kernel.sqlite'));
production.close();
process.env.KERNEL_DATA_DIR = dir;
process.env.KERNEL_MEDIA_RESOURCE_DB = join(dir, 'isolated-media.sqlite');
process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED = '0';
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = '0';
globalThis.fetch = async () => { throw new Error('No provider or production HTTP calls allowed'); };
const { db, all, get } = await import('../src/db.ts');
const { api } = await import('../src/api.ts');
const { resumeEpisodeShotPipeline } = await import('../src/pipeline/episode-pipeline.ts');
const episodeId = 'eps_KQENXeuc';
const parent = get('SELECT * FROM episode_pipelines WHERE episode_id=?', episodeId);
assert.equal(parent.run_id, 'prun_BziV55JS');
assert.ok(['attention', 'running'].includes(parent.status));
const targets = ['spipe_PiCzIPDn', 'spipe_W7fD3DBC'];
const originalJobs = all('SELECT * FROM jobs ORDER BY id');
const assets = all('SELECT * FROM assets ORDER BY id');
const shots = all('SELECT * FROM shots ORDER BY id');
const items = all('SELECT * FROM asset_items ORDER BY id');
const otherNodes = all('SELECT * FROM episode_shot_pipelines ORDER BY id').filter(r => !targets.includes(r.id));
const otherParents = all('SELECT * FROM episode_pipelines ORDER BY id').filter(r => r.id !== parent.id);
const results = [];
for (const nodeId of targets) {
  const before = get('SELECT * FROM episode_shot_pipelines WHERE id=?', nodeId);
  assert.equal(before.status, 'attention'); assert.equal(before.stage, 'write-keyframe-prompts');
  const oldJob = get('SELECT * FROM jobs WHERE id=?', before.active_job_id);
  assert.equal(oldJob.status, 'cancelled'); assert.equal(oldJob.attempt, 0);
  resumeEpisodeShotPipeline(episodeId, before.scope_shot_id, {
    runId: parent.run_id, checkpointId: before.id, checkpointUpdatedAt: before.updated_at,
  });
  const after = get('SELECT * FROM episode_shot_pipelines WHERE id=?', nodeId);
  const state = JSON.parse(after.state_json), original = JSON.parse(before.state_json);
  assert.equal(after.status, 'running'); assert.equal(after.active_job_id, null);
  assert.equal(state.cancelledPromptResumes[before.scope_shot_id].jobId, oldJob.id);
  assert.deepEqual(state.retryAttempts, original.retryAttempts);
  assert.deepEqual(state.keyframeRemediationAttempts, original.keyframeRemediationAttempts);
  const request = {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-kernel-pipeline-id': parent.id,
      'x-kernel-pipeline-run': parent.run_id, 'x-kernel-shot-node-id': nodeId },
    body: JSON.stringify({ target: 'keyframe', profileId: JSON.parse(after.config_json).textProfileId,
      promptResumeId: `${parent.run_id}:${nodeId}:${oldJob.id}` }),
  };
  const path = `/shots/${before.scope_shot_id}/write-prompt/codex`;
  const response = await api.request(path, request), result = await response.json();
  assert.equal(response.status, 202, JSON.stringify(result));
  const again = await (await api.request(path, request)).json();
  assert.equal(again.job.id, result.job.id);
  assert.equal(result.job.capability, 'text'); assert.equal(result.job.status, 'queued');
  for (const method of ['GET', 'POST']) {
    const old = await (await api.request(`${path}/${oldJob.id}`, { method })).json();
    assert.equal(old.status, 'cancelled');
  }
  results.push({ checkpointId: nodeId, shotId: before.scope_shot_id, originalJobId: oldJob.id,
    originalStatus: oldJob.status, isolatedWriterId: result.job.id, isolatedWriterStatus: result.job.status });
}
assert.deepEqual(all('SELECT * FROM jobs ORDER BY id').filter(r => originalJobs.some(j => j.id === r.id)), originalJobs);
assert.deepEqual(all('SELECT * FROM assets ORDER BY id'), assets);
assert.deepEqual(all('SELECT * FROM shots ORDER BY id'), shots);
assert.deepEqual(all('SELECT * FROM asset_items ORDER BY id'), items);
assert.deepEqual(all('SELECT * FROM episode_shot_pipelines ORDER BY id').filter(r => !targets.includes(r.id)), otherNodes);
assert.deepEqual(all('SELECT * FROM episode_pipelines ORDER BY id').filter(r => r.id !== parent.id), otherParents);
assert.equal(all('SELECT id FROM jobs').length, originalJobs.length + 2);
const evidence = { at: new Date().toISOString(), sourceReadOnly: true, isolatedDirectory: dir, episodeId,
  runId: parent.run_id, results, originalJobsUnchanged: true, assetsAndShotsUnchanged: true,
  otherCheckpointsUnchanged: true, providerCalls: 0, productionWrites: 0,
  limitation: 'Isolated checkpoint and queue validation only; no actual model output or production continuation.' };
writeFileSync(join(dir, 'evidence.json'), JSON.stringify(evidence, null, 2));
db.close();
console.log(JSON.stringify(evidence, null, 2));

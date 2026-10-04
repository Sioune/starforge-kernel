// A consistent read-only production snapshot; all writes occur in the temporary copy.
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const directory = mkdtempSync(join(tmpdir(), 'starforge-episode-restart-'));
const source = new DatabaseSync('C:/Starforge/shared/data/kernel.sqlite', { readOnly: true });
await backup(source, join(directory, 'kernel.sqlite')); source.close();
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED = '0';
process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED = '0';
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = '0';
globalThis.fetch = async () => { throw Error('No provider calls in checkpoint acceptance'); };
const { db } = await import('../src/db.ts');
const { resumeEpisodePipeline } = await import('../src/pipeline/episode-pipeline.ts');
const episode = 'eps_ibFK6x3U';
const fingerprint = () => JSON.stringify(['jobs', 'assets', 'jimeng_takeover_attempts'].map(t => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const before = fingerprint();
const foreign = JSON.stringify(db.prepare('SELECT * FROM episode_pipelines WHERE episode_id<>?').all(episode));
const result = resumeEpisodePipeline(episode, { executionMode: 'end-to-end' });
console.log(JSON.stringify({ directory, status: result.status, stage: result.stage, message: result.message,
  children: db.prepare('SELECT s.code,p.status,p.stage,p.active_job_id FROM episode_shot_pipelines p JOIN shots s ON s.id=p.scope_shot_id WHERE p.episode_id=? ORDER BY s.ord').all(episode),
  jobsAssetsAndPlatformReceiptsUnchanged: before === fingerprint(),
  otherEpisodesUnchanged: foreign === JSON.stringify(db.prepare('SELECT * FROM episode_pipelines WHERE episode_id<>?').all(episode)) }, null, 2));
db.close();

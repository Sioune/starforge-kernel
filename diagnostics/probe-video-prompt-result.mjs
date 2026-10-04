import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const writer = 'job_eLMgPKx9', child = 'job_YyO4Ru30', shot = 'sht_Wx3Z8bBi';
const [action, directory] = process.argv.slice(2);
if (action === 'snapshot') {
  const isolated = mkdtempSync(join(tmpdir(), 'starforge-prompt-result-'));
  const source = new DatabaseSync('C:/Starforge/shared/data/kernel.sqlite', { readOnly: true });
  await backup(source, join(isolated, 'kernel.sqlite'));
  source.close();
  console.log(JSON.stringify({ directory: isolated }));
} else {
  const root = resolve(directory ?? '');
  if (!root.startsWith(resolve(tmpdir()) + '\\starforge-prompt-result-')) throw Error('Only the isolated fixture may be modified');
  const db = new DatabaseSync(join(root, 'kernel.sqlite'));
  if (action === 'hold') {
    const row = db.prepare('SELECT output_json FROM jobs WHERE id=?').get(writer);
    const output = JSON.parse(row.output_json);
    delete output.meta.videoPromptAudit.review;
    db.prepare('UPDATE jobs SET output_json=? WHERE id=?').run(JSON.stringify(output), writer);
    db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(child);
    db.prepare('DELETE FROM job_result_receipts WHERE job_id IN (?,?)').run(writer, child);
  } else if (action === 'finish') {
    db.prepare("UPDATE jobs SET status='succeeded' WHERE id=?").run(child);
  } else if (action !== 'stats') throw Error('Unknown probe action');
  console.log(JSON.stringify({ jobs: db.prepare('SELECT COUNT(*) n FROM jobs WHERE target_id=?').get(shot).n,
    mediaJobs: db.prepare("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability IN ('image','video')").get(shot).n,
    savedPromptLength: db.prepare('SELECT length(video_prompt) n FROM shots WHERE id=?').get(shot).n,
    auditStatus: db.prepare('SELECT status FROM jobs WHERE id=?').get(child).status }));
  db.close();
}

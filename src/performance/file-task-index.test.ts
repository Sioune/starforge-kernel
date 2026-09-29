import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

test("删除被索引目录后关闭原生监听，不空转；重建后仍可读取新任务并自然退出", async () => {
  const root = mkdtempSync(join(tmpdir(), "starforge-index-lifecycle-"));
  const code = `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    import { FileTaskIndex } from ${JSON.stringify(new URL("./file-task-index.ts", import.meta.url).href)};
    const dir = join(${JSON.stringify(root)}, 'tasks');
    mkdirSync(dir);
    const write = id => writeFileSync(join(dir, id + '.json'), JSON.stringify({id,createdAt:'2026-01-01'}));
    const index = new FileTaskIndex(dir, id => JSON.parse(readFileSync(join(dir, id + '.json'), 'utf8')));
    write('job_before'); assert.equal(index.list()[0].id, 'job_before');
    rmSync(dir, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.deepEqual(index.list(), []);
    mkdirSync(dir); write('job_after');
    assert.equal(index.list(true)[0].id, 'job_after');
    rmSync(dir, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 75));
    // No explicit close/process.exit: directory removal must release native watcher.
  `;
  try {
    const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], { timeout: 8_000, windowsHide: true });
    assert.equal(result.stdout, "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

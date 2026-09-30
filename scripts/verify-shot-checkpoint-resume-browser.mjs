import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
assert(process.env.STARFORGE_TEST_PLAYWRIGHT, 'Provide the installed Playwright index.mjs path.');
const { chromium } = await import(pathToFileURL(resolve(process.env.STARFORGE_TEST_PLAYWRIGHT)).href);
const origin = 'http://127.0.0.1:8896';
const state = async () => (await fetch(origin + '/fixture/state')).json();
const initial = await state(), output = join(initial.directory, 'browser-acceptance'); mkdirSync(output, { recursive: true });
const control = outcome => fetch(origin + '/fixture/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome }) });
const browser = await chromium.launch({ headless: true,
  ...(process.env.STARFORGE_TEST_CHROMIUM ? { executablePath: process.env.STARFORGE_TEST_CHROMIUM } : {}) });
const errors = [], unexpected = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.route('**/*', route => {
    const request = route.request();
    if (new URL(request.url()).origin !== origin) { unexpected.push(request.url()); return route.abort(); }
    return route.continue();
  });
  const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + '/#/episode/' + initial.episodeId);
  await page.getByRole('heading', { name: 'E01 原检查点不牵连其他镜头', exact: true }).waitFor();
  await page.getByText('逐镜推进 · 8 镜（无依赖镜头独立继续）', { exact: true }).click();
  const target = page.locator('.pipeline-lane-card').filter({ has: page.getByRole('link', { name: 'SH003', exact: true }) });
  const button = target.getByRole('button', { name: '仅继续此镜', exact: true });
  await button.waitFor(); assert.equal(await page.getByRole('button', { name: '仅继续此镜', exact: true }).count(), 3);
  assert.equal((await state()).writes.length, 0, 'Opening the page must not resume');
  const path = `/api/episodes/${initial.episodeId}/pipeline/shots/${initial.shotId}/resume`;
  await control('stale'); let reply = page.waitForResponse(r => new URL(r.url()).pathname === path);
  await button.click(); assert.equal((await reply).status(), 409);
  await page.getByText('本镜检查点已更新，请重新加载后再确认继续', { exact: false }).waitFor();
  assert.equal((await state()).parent.status, 'attention');
  await page.waitForResponse(r => r.url().includes('/pipeline?view=summary'));
  await control('failure'); reply = page.waitForResponse(r => new URL(r.url()).pathname === path);
  await button.click(); assert.equal((await reply).status(), 500);
  await page.getByText('单镜续跑测试失败，请重试', { exact: false }).waitFor();
  assert.equal((await state()).parent.status, 'attention'); await button.waitFor({ state: 'visible' });
  await control('success'); reply = page.waitForResponse(r => new URL(r.url()).pathname === path);
  await button.click(); assert.equal((await reply).status(), 202);
  await target.getByText('仅继续本镜原检查点：保留原任务、内容次数及成果，仍须通过原质量和剧情检查', { exact: true }).waitFor();
  await page.screenshot({ path: join(output, '01-single-shot-resumed.png'), fullPage: true });
  const final = await state(), targetRow = final.children.find(c => c.scope_shot_id === initial.shotId);
  assert.equal(final.parent.status, 'running'); assert.equal(targetRow.status, 'running'); assert.equal(final.jobs, 0);
  assert.deepEqual(final.children.filter(c => c.scope_shot_id !== initial.shotId), initial.children.filter(c => c.scope_shot_id !== initial.shotId));
  assert.equal(final.writes.length, 3); assert(final.writes.every(w => w.path === path));
  assert(final.writes.every(w => Object.keys(w.body).sort().join(',') === 'checkpointId,checkpointUpdatedAt,runId' && w.body.runId === initial.runId));
  await control('pause'); await page.reload();
  await page.getByText('逐镜推进 · 8 镜（无依赖镜头独立继续）', { exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '仅继续此镜', exact: true }).count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  const proof = { passed: true, checkedAt: new Date().toISOString(), directory: initial.directory, openReadOnly: true,
    staleRequestRejected: true, failureRetryPassed: true, singleTargetResumed: true, otherCheckpointsUnchanged: 7,
    originalRunPreserved: true, manualPauseProtected: true, modelJobs: final.jobs, productionWrites: 0, errors };
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2)); console.log(JSON.stringify(proof, null, 2));
} finally { await browser.close(); }

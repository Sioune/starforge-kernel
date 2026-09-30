import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT;
assert(runtime, 'Provide the installed Playwright index.mjs path.');
const { chromium } = await import(pathToFileURL(resolve(runtime)).href);
const origin = 'http://127.0.0.1:8897';
const state = async () => (await fetch(origin + '/fixture/state')).json();
const initial = await state();
const output = join(initial.directory, 'browser-acceptance'); mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const pageErrors = [], samples = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  const project = page.locator('.workspace-project-switcher select');
  const mode = page.locator('.workspace-mode-switcher select');
  const navigate = async (hash, text) => {
    const start = Date.now(); await page.goto(origin + '/#/' + hash);
    await page.getByRole('heading', { name: text, exact: true }).waitFor();
    await page.waitForLoadState('networkidle'); samples.push({ route: hash, loadedMs: Date.now() - start });
  };
  await navigate('episode/' + initial.episodeId, 'E01 只读配置验收');
  await navigate('shot/' + initial.shotId, 'SH001 静止空景');
  await navigate('asset/' + initial.itemId, '只读灯盏');
  await navigate('assets', '资产库');
  await navigate('drama/' + initial.c, '缺省配置 C');
  await project.selectOption(initial.b); await page.getByRole('heading', { name: '配置隔离 B', exact: true }).waitFor();
  await project.selectOption(initial.a); await page.getByRole('heading', { name: '配置隔离 A', exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  assert.deepEqual((await state()).writes, [], 'Open/reload/switch/legacy conflict must not PATCH preferences.');
  assert.deepEqual((await state()).dramas, initial.dramas, 'Read-time fallback must not overwrite stored custom choices.');
  await page.screenshot({ path: join(output, '01-read-only.png'), fullPage: true });

  const control = outcome => fetch(origin + '/fixture/control', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dramaId: initial.a, outcome }) });
  const release = () => fetch(origin + '/fixture/release', { method: 'POST' });
  await control('success');
  const lateSuccess = page.waitForResponse(response => response.url().endsWith('/' + initial.a + '/automation-mode'));
  await mode.selectOption('deepseek');
  await page.getByText('保存中…', { exact: true }).waitFor();
  await project.selectOption(initial.b); await page.getByRole('heading', { name: '配置隔离 B', exact: true }).waitFor();
  assert.equal(await mode.inputValue(), 'codex');
  await release(); assert.equal((await lateSuccess).status(), 200);
  await page.waitForLoadState('networkidle');
  assert.equal(await mode.inputValue(), 'codex', 'Late A success must not show A mode in B.');
  assert.equal(await page.getByText('已保存', { exact: true }).count(), 0);

  await project.selectOption(initial.a); await page.getByRole('heading', { name: '配置隔离 A', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.workspace-mode-switcher select')?.value === 'deepseek');
  await control('failure');
  const lateFailure = page.waitForResponse(response => response.url().endsWith('/' + initial.a + '/automation-mode'));
  await mode.selectOption('codex'); await page.getByText('保存中…', { exact: true }).waitFor();
  await project.selectOption(initial.b); await page.getByRole('heading', { name: '配置隔离 B', exact: true }).waitFor();
  await project.selectOption(initial.a); await page.getByRole('heading', { name: '配置隔离 A', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.workspace-mode-switcher select')?.value === 'deepseek');
  await release(); assert.equal((await lateFailure).status(), 500);
  await page.waitForLoadState('networkidle');
  assert.equal(await mode.inputValue(), 'deepseek', 'Late failure across A→B→A must not rollback a new view.');
  assert.equal(await page.getByText('保存失败，请重试', { exact: true }).count(), 0);

  await control('failure');
  const currentFailure = page.waitForResponse(response => response.url().endsWith('/' + initial.a + '/automation-mode'));
  await mode.selectOption('codex'); await page.getByText('保存中…', { exact: true }).waitFor();
  await release(); assert.equal((await currentFailure).status(), 500);
  await page.getByText('保存失败，请重试', { exact: true }).waitFor();
  assert.equal(await mode.inputValue(), 'deepseek');
  assert.equal(await mode.isEnabled(), true);
  const successfulRetry = page.waitForResponse(response => response.url().endsWith('/' + initial.a + '/automation-mode'));
  await mode.selectOption('codex'); assert.equal((await successfulRetry).status(), 200);
  await page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(await mode.inputValue(), 'codex');
  await page.screenshot({ path: join(output, '02-retry-success.png'), fullPage: true });

  await navigate('episode/' + initial.episodeId, 'E01 只读配置验收');
  const field = page.locator('label').filter({ has: page.getByText('即梦模型', { exact: true }) }).locator('select');
  const patchResponse = page.waitForResponse(response => response.url().endsWith('/' + initial.a + '/engine-preferences'));
  await field.selectOption('Seedance 2.5 (样片模式)'); assert.equal((await patchResponse).status(), 200);
  await page.getByText('已保存', { exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  const final = await state();
  assert.equal(final.writes.length, 5, 'Exactly four deliberate mode attempts and one preference change.');
  assert(final.writes.every(write => write.path.includes('/' + initial.a + '/')));
  assert.equal(final.jobs, 0); assert.deepEqual(pageErrors, []);
  assert.equal(final.dramas.find(row => row.id === initial.b).engine_preferences_json,
    initial.dramas.find(row => row.id === initial.b).engine_preferences_json);
  const result = { passed: true, checkedAt: new Date().toISOString(), directory: initial.directory,
    readOnlyOpenAndSwitch: true, lateSuccessIsolated: true, lateFailureIsolated: true,
    failedSaveRetryPassed: true, explicitPreferenceSavedOnce: true, pageErrors, samples,
    assetItemsInFixture: 2001, writes: final.writes, modelJobs: final.jobs, productionWrites: 0 };
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} finally { await browser.close(); }

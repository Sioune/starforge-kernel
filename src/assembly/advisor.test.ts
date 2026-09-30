import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-director-advice-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, run, get } = await import("../db.ts");
const { askAssemblyAdvisor, directorReorderTargetIndex, runSafeAssemblyDirector } = await import("./advisor.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssemblyFromEpisode, saveAssemblySnapshot, getAssembly } = await import("./assembly.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("导演重排目标采用最终位置，beforeClipId 不因删除原片段而错位", () => {
  const ids = ["A", "B", "C"];
  assert.equal(directorReorderTargetIndex(ids, 0, { beforeClipId: "C" }), 1);
  assert.equal(directorReorderTargetIndex(ids, 2, { beforeClipId: "A" }), 0);
  assert.equal(directorReorderTargetIndex(ids, 0, { targetIndex: 1 }), 1);
  assert.equal(directorReorderTargetIndex(ids, 0, { beforeClipId: "missing" }), -1);
  assert.equal(directorReorderTargetIndex(ids, 0, {}), -1);
});

test("DeepSeek 全局优先级更高时，漏传/误传组合的 Codex 导演仍只调用项目 Codex 通道", async () => {
  upsertProfile({ id: "text-codex-local", label: "Codex 默认", capability: "text", adapter: "codex-agent", priority: 100, config: { maxTokens: 32768 } });
  upsertProfile({ id: "text-codex-director-test", label: "项目专用导演", capability: "text", adapter: "codex-agent", priority: 500, config: { maxTokens: 65536 } });
  upsertProfile({ id: "text-deepseek-test", label: "全局优先 DeepSeek", capability: "text", adapter: "deepseek-chat", priority: 0,
    secretRef: "DIRECTOR_TEST_SECRET", config: { model: "deepseek-flash", maxTokens: 32768 } });
  process.env.DIRECTOR_TEST_SECRET = "test-only";
  const drama = createDrama({ title: "Codex 路由回归", enginePreferences: {
    automationMode: "codex", "kernel.engine.assembly-director.text": "text-codex-director-test",
  } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "导演测试" });
  const created = await createAssemblyFromEpisode(episode.id);
  assert.ok(created.ok);
  const codex = getAdapter("codex-agent")!;
  const deepseek = getAdapter("deepseek-chat")!;
  const originalCodex = codex.run;
  const originalDeepseek = deepseek.run;
  const calls: Array<{ id: string; maxTokens: unknown }> = [];
  let externalCalls = 0;
  codex.run = async (ctx) => {
    calls.push({ id: ctx.profile.id, maxTokens: ctx.profile.config.maxTokens });
    return { ok: true, output: { kind: "text", text: JSON.stringify({ reply: "检查完成", severity: "info", suggestions: [] }) } };
  };
  deepseek.run = async () => { externalCalls++; throw new Error("Codex 模式不得调用 DeepSeek"); };
  try {
    const missing = await askAssemblyAdvisor(created.assembly.id, "检查全片");
    assert.ok(missing.ok);
    assert.equal(missing.profileLabel, "项目专用导演");
    assert.deepEqual(calls[0], { id: "text-codex-director-test", maxTokens: 65536 });
    const wrong = await askAssemblyAdvisor(created.assembly.id, "再次检查", { profileId: "text-deepseek-test" });
    assert.ok(wrong.ok);
    assert.equal(calls[1]?.id, "text-codex-director-test");
    assert.equal(calls[1]?.maxTokens, 65536);
    assert.equal(externalCalls, 0);

    upsertProfile({ id: "text-codex-local", label: "Codex 默认", capability: "text", adapter: "codex-agent", enabled: false });
    upsertProfile({ id: "text-codex-director-test", label: "项目专用导演", capability: "text", adapter: "codex-agent", enabled: false });
    const unavailable = await askAssemblyAdvisor(created.assembly.id, "缺少 Codex 时应报错");
    assert.equal(unavailable.ok, false);
    assert.equal(externalCalls, 0);
    assert.equal(calls.length, 2);
  } finally {
    codex.run = originalCodex;
    deepseek.run = originalDeepseek;
    delete process.env.DIRECTOR_TEST_SECRET;
  }
});

test("DeepSeek 导演遵循项目组合的 32768 预算，不被固定 8192 覆盖", async () => {
  const drama = createDrama({ title: "DeepSeek 预算回归", enginePreferences: {
    automationMode: "deepseek", "kernel.engine.assembly-director.text": "text-deepseek-test",
  } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "预算测试" });
  const created = await createAssemblyFromEpisode(episode.id);
  assert.ok(created.ok);
  process.env.DIRECTOR_TEST_SECRET = "test-only";
  const adapter = getAdapter("deepseek-chat")!;
  const original = adapter.run;
  adapter.run = async (ctx) => {
    assert.equal(ctx.profile.id, "text-deepseek-test");
    assert.equal(ctx.profile.config.maxTokens, 32768);
    return { ok: true, output: { kind: "text", text: JSON.stringify({ reply: "完成", severity: "info", suggestions: [] }) } };
  };
  try { assert.equal((await askAssemblyAdvisor(created.assembly.id, "检查节奏")).ok, true); }
  finally { adapter.run = original; delete process.env.DIRECTOR_TEST_SECRET; }
});

test("导演调用保留供应商错误码和显式重试性，不把错误文案作为恢复判断", async () => {
  upsertProfile({ id: "text-codex-local", label: "Codex", capability: "text", adapter: "codex-agent", enabled: true });
  const drama = createDrama({ title: "导演技术错误", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "错误传播" });
  const assembly = await createAssemblyFromEpisode(episode.id);
  assert.ok(assembly.ok);
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  try {
    for (const retryable of [true, false]) {
      adapter.run = async () => ({ ok: false, error: { code: "PROVIDER_CUSTOM_FAILURE", message: "同样文案", retryable } });
      const result = await askAssemblyAdvisor(assembly.assembly.id, `检查 ${retryable}`);
      assert.equal(result.ok, false);
      if (!result.ok) assert.deepEqual({ code: result.code, retryable: result.retryable }, { code: "PROVIDER_CUSTOM_FAILURE", retryable });
    }
  } finally { adapter.run = original; }
});

async function splitFixture(title: string) {
  const path = join(testDataDir, `${title}.mp4`);
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=120x160:r=12:d=15.1", "-c:v", "libx264", path], { timeoutMs: 30_000 });
  upsertProfile({ id: "text-codex-local", label: "Codex", capability: "text", adapter: "codex-agent", enabled: true });
  const drama = createDrama({ title, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E03", title });
  const shot = createShot({ episodeId: episode.id, code: "SH006", title, durationMs: 15072,
    specJson: JSON.stringify({ dialogue: [{ line: "沉渊，你可听见了？", speaker: "萧景衡", startSec: 0, endSec: 3 }] }) });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path,
    bytes: statSync(path).size, sha256: "fixture", width: 120, height: 160, durationMs: 15072 });
  assert.ok(selectAsset(shot.id, asset.id));
  const created = await createAssemblyFromEpisode(episode.id); assert.ok(created.ok);
  const first = { ...created.assembly.clips[0]!, id: "acl_i1k-kg2L", sourceInMs: 0, sourceOutMs: 400 };
  const second = { ...first, id: "acl_E2J7FYiM", sourceInMs: 1166, sourceOutMs: 15072 };
  assert.ok(saveAssemblySnapshot(created.assembly.id, { clips: [first, second] }).ok);
  return { assemblyId: created.assembly.id, shot, first, second };
}
const review = (suggestions: unknown[]) => ({ reply: "原导演剪辑建议回放", severity: "warning", suggestions,
  reviewCoverage: { continuity: { checked: true, checkedClipCount: 2, checkedBoundaryCount: 1 },
    paceAndRepetition: { checked: true, checkedClipCount: 2 } } });

test("自动导演实际EDL落档：同镜后段补回误删区间，保留前段、警告、撤销与幂等", async () => {
  const fixture = await splitFixture("split-source-restore");
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: JSON.stringify(review([
    { clipId: fixture.second.id, shotId: fixture.shot.id, shotCode: "SH006", action: "trim", instruction: "后段从1166前移至400", parameters: { sourceInMs: 400, sourceOutMs: 15072, confidence: 0.99 } },
  ])) } }; };
  try {
    const result = await runSafeAssemblyDirector(fixture.assemblyId, "original-split-restore", { allowRisky: true });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.assembly.clips.map(c => [c.id, c.sourceInMs, c.sourceOutMs]), [[fixture.first.id, 0, 400], [fixture.second.id, 400, 15072]]);
    assert.equal(result.summary.applied.length, 1); assert.equal(result.summary.skipped.length, 0);
    assert.match(result.summary.reviewWarnings![0]!.reason, /恢复原片 766ms/);
    const beforeHistory = get<{ n: number }>("SELECT COUNT(*) n FROM assembly_edl_history WHERE assembly_id=?", fixture.assemblyId)!.n;
    assert.ok((await runSafeAssemblyDirector(fixture.assemblyId, "original-split-restore", { allowRisky: true })).ok);
    assert.equal(calls, 1);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_edl_history WHERE assembly_id=?", fixture.assemblyId)!.n, beforeHistory);
  } finally { adapter.run = original; }
});

test("无效导演区间保留原EDL，原runKey重审携带具体错误，不误转付费重生；期间人工改稿仍受保护", async () => {
  const fixture = await splitFixture("invalid-repair");
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  const initial = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", fixture.assemblyId)!.edl_json;
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls > 1) assert.match(request.prompt, /上轮结构参数未能执行/);
    return { ok: true, output: { kind: "text", text: JSON.stringify(review([
      { clipId: fixture.second.id, shotId: fixture.shot.id, shotCode: "SH006", action: "trim", instruction: "后段修剪",
        parameters: { sourceInMs: calls === 1 ? 15000 : 400, sourceOutMs: calls === 1 ? 14000 : 15072, confidence: 0.99 } },
    ])) } };
  };
  try {
    const failed = await runSafeAssemblyDirector(fixture.assemblyId, "original-invalid-repair", { allowRisky: true });
    assert.equal(failed.ok, false);
    if (!failed.ok) { assert.equal(failed.code, "DIRECTOR_ADVICE_INVALID"); assert.equal(failed.retryable, true); }
    assert.equal(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", fixture.assemblyId)!.edl_json, initial);
    const fixed = await runSafeAssemblyDirector(fixture.assemblyId, "original-invalid-repair", { allowRisky: true });
    assert.ok(fixed.ok, JSON.stringify(fixed));
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_automation_runs WHERE assembly_id=?", fixture.assemblyId)!.n, 1);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=?", fixture.shot.id)!.n, 0);
    const current = getAssembly(fixture.assemblyId)!;
    adapter.run = async () => {
      saveAssemblySnapshot(fixture.assemblyId, { clips: current.clips.map(c => ({ ...c, speed: 1.3 })) });
      return { ok: true, output: { kind: "text", text: JSON.stringify(review([])) } };
    };
    const changed = await runSafeAssemblyDirector(fixture.assemblyId, "concurrent-manual-edit", { allowRisky: true });
    assert.equal(changed.ok, false);
    if (!changed.ok) assert.match(changed.error, /ASSEMBLY_INPUT_CHANGED/);
    assert.ok(getAssembly(fixture.assemblyId)!.clips.every(c => c.speed === 1.3));
  } finally { adapter.run = original; }
});

test("导演成功记录仅复用本轮落档结果：人工改剪、剧情或原媒体变化必须重新审片", async () => {
  const f = await splitFixture("director-version-bound");
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: JSON.stringify(review(calls === 1 ? [
    { clipId: f.second.id, shotId: f.shot.id, shotCode: "SH006", action: "trim", instruction: "恢复后段",
      parameters: { sourceInMs: 400, sourceOutMs: 15072, confidence: 0.99 } },
  ] : [])) } }; };
  try {
    assert.ok((await runSafeAssemblyDirector(f.assemblyId, "version-bound", { allowRisky: true })).ok);
    assert.ok((await runSafeAssemblyDirector(f.assemblyId, "version-bound", { allowRisky: true })).ok);
    assert.equal(calls, 1, "own applied EDL must not cause repeated review");
    const current = getAssembly(f.assemblyId)!;
    saveAssemblySnapshot(f.assemblyId, { clips: current.clips.map(c => ({ ...c, speed: 1.1 })) });
    const edited = await runSafeAssemblyDirector(f.assemblyId, "version-bound", { allowRisky: true });
    assert.ok(edited.ok); assert.equal(calls, 2); assert.equal(edited.summary.applied.length, 0);
    run("UPDATE shots SET spec_json=? WHERE id=?", JSON.stringify({ firstFrame: "新的确认剧情起幅" }), f.shot.id);
    assert.ok((await runSafeAssemblyDirector(f.assemblyId, "version-bound", { allowRisky: true })).ok);
    assert.equal(calls, 3, "unchanged EDL is not unchanged story evidence");
    const assetId = getAssembly(f.assemblyId)!.clips[0]!.assetId;
    run("UPDATE assets SET sha256='new-original-content' WHERE id=?", assetId);
    assert.ok((await runSafeAssemblyDirector(f.assemblyId, "version-bound", { allowRisky: true })).ok);
    assert.equal(calls, 4, "same asset ID cannot reuse changed source evidence");
  } finally { adapter.run = original; }
});

test("无版本旧导演成功记录只作历史，不冒充当前审片；分析期间剧情改变不落档旧建议", async () => {
  const f = await splitFixture("director-legacy-and-story-fence");
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  const stamp = new Date().toISOString();
  run(`INSERT INTO assembly_automation_runs(run_key,assembly_id,kind,status,result_json,created_at,updated_at)
    VALUES('legacy-success',?,'safe-director-v2','succeeded',?,?,?)`, f.assemblyId,
    JSON.stringify({ runKey: "legacy-success", reply: "旧剪辑已经通过", severity: "info", applied: [], skipped: [] }), stamp, stamp);
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: JSON.stringify(review([])) } }; };
  try {
    assert.ok((await runSafeAssemblyDirector(f.assemblyId, "legacy-success")).ok);
    assert.equal(calls, 1);
    const initial = get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assemblyId).edl_json;
    adapter.run = async () => {
      run("UPDATE shots SET spec_json=? WHERE id=?", JSON.stringify({ lastFrame: "人工刚修改的落幅" }), f.shot.id);
      return { ok: true, output: { kind: "text", text: JSON.stringify(review([])) } };
    };
    const stale = await runSafeAssemblyDirector(f.assemblyId, "in-flight-story-change");
    assert.equal(stale.ok, false);
    if (!stale.ok) { assert.equal(stale.code, "ASSEMBLY_INPUT_CHANGED"); assert.equal(stale.retryable, true); }
    assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assemblyId).edl_json, initial);
  } finally { adapter.run = original; }
});

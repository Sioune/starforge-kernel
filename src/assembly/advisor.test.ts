import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-director-advice-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db } = await import("../db.ts");
const { askAssemblyAdvisor, directorReorderTargetIndex } = await import("./advisor.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { createAssemblyFromEpisode } = await import("./assembly.ts");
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

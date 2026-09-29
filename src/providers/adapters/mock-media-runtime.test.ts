import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterContext } from "../types.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-mock-media-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_MEDIA_RESOURCE_UNITS = "2";
const { db } = await import("../../db.ts");
const { mockImageAdapter, mockVideoAdapter } = await import("./mock.ts");
const { upsertProfile, getProfile } = await import("../registry.ts");
const { listMediaWork } = await import("../../runtime/media-work.ts");
const { acquireMediaResources, mediaResourceSnapshot } = await import("../../runtime/media-resource-budget.ts");
const { captureObservedProcess } = await import("../../runtime/process-watchdog.ts");
const { FFMPEG_EXECUTABLE } = await import("../../system-tools.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

async function until(condition: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), "expected resource wait");
}
for (const adapter of [mockImageAdapter, mockVideoAdapter]) {
  upsertProfile({ id: adapter.id, label: adapter.id, adapter: adapter.id, capability: adapter.capability, config: {} });
  function context(controller = new AbortController()): AdapterContext {
    const jobId = `mock_${randomUUID()}`;
    return { profile: getProfile(adapter.id)!, dataDir: join(directory, jobId), jobId,
      signal: controller.signal, log: () => {}, fetch: async () => { throw new Error("local placeholder must never use network"); } };
  }
  const request = { prompt: "隔离占位测试", options: { width: 96, aspectRatio: "3:4", fps: 12, durationSeconds: 1 } };
  test(`${adapter.id} 真实产物可解码、并发不覆盖、事件循环不被阻塞`, async () => {
    const a = context(), b = context();
    let pulses = 0;
    const timer = setInterval(() => pulses++, 5);
    try {
      const results = await Promise.all([adapter.run!(a, request), adapter.run!(b, request)]);
      assert.ok(pulses > 1);
      const paths: string[] = [];
      for (const result of results) {
        assert.ok(result.ok, JSON.stringify(result));
        assert.equal(result.output.kind, "file");
        assert.ok(result.output.path); paths.push(result.output.path);
        assert.equal(result.output.bytes, statSync(result.output.path).size);
        assert.ok(result.output.bytes! > 0);
        await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-i", result.output.path, "-f", "null", "-"], { timeoutMs: 20_000 });
      }
      assert.notEqual(paths[0], paths[1]);
      for (const ctx of [a, b]) assert.equal(listMediaWork().find(row => row.targetId === ctx.jobId)?.status, "succeeded");
    } finally { clearInterval(timer); }
  });
  test(`${adapter.id} 等待算力时取消不启动 FFmpeg，也不把取消包装成生成失败`, async () => {
    const release = await acquireMediaResources(2), controller = new AbortController(), ctx = context(controller);
    const pending = adapter.run!(ctx, request);
    try {
      await until(() => mediaResourceSnapshot().waiting === 1);
      assert.equal(listMediaWork().find(row => row.targetId === ctx.jobId)?.phase, "waiting_resource");
      controller.abort();
      const result = await pending;
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.error.code, /CANCELLED/u);
      assert.equal(mediaResourceSnapshot().waiting, 0);
      assert.equal(listMediaWork().find(row => row.targetId === ctx.jobId)?.status, "cancelled");
      assert.equal(readdirSync(ctx.dataDir, { recursive: true }).filter(path => /\.(png|mp4)$/u.test(String(path))).length, 0);
    } finally { release(); await pending; }
  });
  test(`${adapter.id} FFmpeg 参数失败保留失败结果，不能落为成功媒体回执`, async () => {
    const ctx = context();
    const result = await adapter.run!(ctx, { ...request, options: { ...request.options, width: -2 } });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "FFMPEG_FAILED");
    assert.equal(listMediaWork().find(row => row.targetId === ctx.jobId)?.status, "failed");
  });
}

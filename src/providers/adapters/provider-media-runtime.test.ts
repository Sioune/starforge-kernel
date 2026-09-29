import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterContext } from "../types.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-provider-media-runtime-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../../db.ts");
const { upsertProfile, getProfile } = await import("../registry.ts");
const { FFMPEG_EXECUTABLE } = await import("../../system-tools.ts");
const { captureObservedProcess } = await import("../../runtime/process-watchdog.ts");
const { listMediaWork } = await import("../../runtime/media-work.ts");
const { prepareReferenceImage, publishReferenceImage } = await import("../../reference-host.ts");
const { viduVideoAdapter } = await import("./vidu-video.ts");
const { volcengineArkVideoAdapter } = await import("./volcengine-ark-video.ts");
const movie = join(directory, "fixture.mp4");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=25", "-t", "0.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", movie], { timeoutMs: 30_000 });
const movieBytes = new Uint8Array(await readFile(movie));
const source = join(directory, "reference.png");
copyFileSync(new URL("../../../web/public/starforge-hero.png", import.meta.url), source);
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("上传副本异步单飞：并发请求不重复转码，原图不改写", async () => {
  const original = await readFile(source);
  let pulses = 0;
  const timer = setInterval(() => pulses++, 5);
  try {
    const [a, b] = await Promise.all([prepareReferenceImage(source), prepareReferenceImage(source)]);
    assert.ok(a.ok); assert.ok(b.ok);
    assert.deepEqual(a.bytes, b.bytes);
    assert.deepEqual(await readFile(source), original);
    assert.ok(pulses > 1, "Python 转码不能阻塞事件循环");
    assert.equal(listMediaWork().filter((work) => work.kind === "reference-upload-copy").length, 1);
    assert.equal(readdirSync(join(directory, "reference-upload-cache")).filter((name) => name.endsWith(".jpg")).length, 1);
  } finally { clearInterval(timer); }
});

test("已取消的参考准备保留取消分类，不继续公网发布", async () => {
  const signal = AbortSignal.abort();
  const prepared = await prepareReferenceImage(source, () => {}, signal);
  assert.equal(prepared.ok, false);
  if (!prepared.ok) assert.equal(prepared.error.code, "PROCESS_CANCELLED");
  const published = await publishReferenceImage(source, () => {}, signal);
  assert.equal(published.ok, false);
  if (!published.ok) assert.equal(published.error.code, "REFERENCE_CANCELLED");
});

for (const adapter of [viduVideoAdapter, volcengineArkVideoAdapter]) {
  upsertProfile({ id: adapter.id, label: adapter.id, adapter: adapter.id, capability: "video", config: {} });
  function context(bytes: Uint8Array, controller = new AbortController(), cancelOnDownload = false) {
    let requests = 0;
    const ctx: AdapterContext = { profile: getProfile(adapter.id)!, jobId: `job-${adapter.id}-${Date.now()}`,
      dataDir: join(directory, "new-directories"), signal: controller.signal, secret: "test-only", log: () => {},
      fetch: async (input) => {
        requests++;
        if (String(input) === "https://fixture.invalid/video.mp4") {
          if (cancelOnDownload) controller.abort();
          return new Response(new Uint8Array(bytes), { headers: { "content-type": "video/mp4" } });
        }
        return Response.json(adapter.id === "vidu-video"
          ? { state: "success", creations: [{ url: "https://fixture.invalid/video.mp4" }] }
          : { status: "succeeded", content: { video_url: "https://fixture.invalid/video.mp4" } });
      },
    };
    return { ctx, requests: () => requests };
  }

  test(`${adapter.id} 只读回收已有远端任务并异步读取真实媒体尺寸`, async () => {
    const f = context(movieBytes); let pulses = 0;
    const timer = setInterval(() => pulses++, 5);
    try {
      const result = await adapter.poll!(f.ctx, "existing-remote-task");
      assert.ok(result.ok);
      assert.equal(result.output.done, true);
      const output = result.output.output!;
      assert.equal(output.kind, "file");
      if (output.kind === "file") {
        assert.equal(output.width, 320); assert.equal(output.height, 240);
        assert.ok((output.durationMs ?? 0) >= 590); assert.ok(output.path); assert.ok(existsSync(output.path));
      }
      assert.equal(f.requests(), 2, "只查询和下载原任务，不允许调用提交接口");
      assert.ok(pulses > 0, "ffprobe 期间应能响应其他任务");
    } finally { clearInterval(timer); }
  });

  test(`${adapter.id} 坏文件不伪造成成功，不生成新的远端提交`, async () => {
    const f = context(new TextEncoder().encode("this is not a video"));
    const result = await adapter.poll!(f.ctx, "existing-remote-task");
    assert.equal(result.ok, false);
    if (!result.ok) { assert.equal(result.error.code, "VIDEO_METADATA_FAILED"); assert.equal(result.error.retryable, true); }
    assert.ok(listMediaWork().some((work) => work.targetId === f.ctx.jobId && work.status === "failed"));
    assert.equal(f.requests(), 2);
  });

  test(`${adapter.id} 下载后取消不落入成功成果`, async () => {
    const f = context(movieBytes, new AbortController(), true);
    const result = await adapter.poll!(f.ctx, "existing-remote-task");
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.code, /CANCELLED/u);
    assert.equal(f.requests(), 2);
  });
}

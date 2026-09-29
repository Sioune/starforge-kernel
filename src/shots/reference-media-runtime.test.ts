import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Codex } from "@openai/codex-sdk";

const directory = mkdtempSync(join(tmpdir(), "starforge-reference-media-runtime-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../db.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { listMediaWork } = await import("../runtime/media-work.ts");
const { getProfile, upsertProfile } = await import("../providers/registry.ts");
const { packReferenceBundle, validateReferencePackingPlan } = await import("./reference-packer.ts");
const { codexImageAgentAdapter } = await import("../providers/adapters/codex-image-agent.ts");
const source = join(directory, "source.png");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120", "-frames:v", "1", source], { timeoutMs: 30_000 });
upsertProfile({ id: "image-pack-test", label: "机械拼版测试", capability: "image", adapter: "codex-image-agent", config: { maxReferences: 2 } });
const profile = getProfile("image-pack-test")!;
const request = { prompt: "道具完整单体", referenceImages: Array.from({ length: 6 }, (_, index) => ({
  role: "prop", title: `道具${index + 1}`, path: source, logicalId: `prop-${index + 1}`, itemType: "prop-master" })) };
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("参考规划纯同步无媒体工作，实际拼版异步且同输入单飞", async () => {
  const plan = validateReferencePackingPlan(request, profile); assert.ok(plan.ok);
  assert.equal(listMediaWork().length, 0);
  let pulses = 0;
  const timer = setInterval(() => pulses++, 5);
  try {
    const [first, second] = await Promise.all([packReferenceBundle(request, profile, directory), packReferenceBundle(request, profile, directory)]);
    assert.ok(first.ok); assert.ok(second.ok);
    assert.equal(first.request.referenceImages?.length, 1);
    assert.equal(first.request.referenceImages?.[0]?.path, second.request.referenceImages?.[0]?.path);
    assert.ok(statSync(first.request.referenceImages![0].path!).size > 100);
    assert.ok(pulses > 2, "Python 拼版期间主线程应能响应");
    assert.equal(listMediaWork().filter((item) => item.kind === "reference-board").length, 1);
    assert.equal(readdirSync(join(directory, "reference-packs")).filter((name) => name.endsWith(".jpg")).length, 1);
  } finally { clearInterval(timer); }
});

test("Codex 参考转码/拼板异步完成再进入模型，原子缓存不留下部分图片", async () => {
  const original = Codex.prototype.startThread;
  let submitted = 0, pulses = 0;
  Codex.prototype.startThread = function () {
    submitted++;
    return { runStreamed: async () => { throw new Error("TEST_NO_REMOTE_GENERATION"); } } as unknown as ReturnType<typeof original>;
  };
  const timer = setInterval(() => pulses++, 5);
  try {
    const result = await codexImageAgentAdapter.run!({ profile, dataDir: directory, signal: new AbortController().signal,
      fetch: async () => { throw new Error("test must not use network"); }, log: () => {} }, request);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.message, /TEST_NO_REMOTE_GENERATION/u);
    assert.equal(submitted, 1);
    assert.ok(pulses > 2);
    const files = readdirSync(join(directory, "codex-reference-cache"));
    assert.equal(files.filter((name) => name.startsWith("v2-")).length, 1);
    assert.equal(files.filter((name) => name.startsWith("board-v2-")).length, 1);
    assert.ok(files.every((name) => /^[\w-]+\.jpg$/u.test(name)), "缓存中不能留下半成品 UUID 图片");
  } finally { clearInterval(timer); Codex.prototype.startThread = original; }
});

test("转换取消不会继续进入付费生图", async () => {
  const controller = new AbortController(); controller.abort();
  const result = await codexImageAgentAdapter.run!({ profile, dataDir: join(directory, "cancelled"), signal: controller.signal,
    fetch: async () => { throw new Error("test must not use network"); }, log: () => {} }, request);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /取消/u);
});

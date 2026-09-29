import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-jimeng-media-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "1";
const { db, ASSET_DIR } = await import("../../db.ts");
const { FFMPEG_EXECUTABLE } = await import("../../system-tools.ts");
const { captureObservedProcess } = await import("../../runtime/process-watchdog.ts");
const { listMediaWork } = await import("../../runtime/media-work.ts");
const { claimJimengBrowserTask, getJimengBrowserTask, jimengBrowserAdapter, prepareJimengBrowserTaskReferences,
  updateJimengBrowserTask, collectJimengBrowserResultFile, validateJimengVideoFile } = await import("./jimeng-browser.ts");
const image = join(directory, "reference.png"), video = join(directory, "source.mp4");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=480x640:r=10:d=1", "-c:v", "libx264", video], { timeoutMs: 30_000 });
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-i", video, "-frames:v", "1", image], { timeoutMs: 30_000 });
let serial = 0;
async function fixture(references = false) {
  const id = `job_jimeng_media_${++serial}`;
  const result = await jimengBrowserAdapter.submit!({ jobId: id, dataDir: ASSET_DIR,
    profile: { id: "video-jimeng-browser", label: "即梦测试", capability: "video", adapter: "jimeng-browser", enabled: true,
      priority: 1, config: {}, transfer: { dataClasses: ["prompt"], payloadShape: "multipart" }, features: {} },
    fetch: async () => { throw new Error("must not access network"); }, signal: new AbortController().signal, log: () => {},
  }, { prompt: "只制作本地任务包", referenceImages: references ? [{ role: "prop", path: image, title: "实物参考" }] : [],
    options: { browserModel: "Seedance 2.5 (样片模式)", aspectRatio: "3:4", durationSeconds: 1 } });
  assert.equal(result.ok, true);
  return getJimengBrowserTask(id)!;
}
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("新任务参考异步准备；历史任务 GET 无转码副作用，由持有效租约的 claim 显式准备", async () => {
  const fresh = await fixture(true);
  assert.ok(existsSync(fresh.referenceImages[0].uploadPath!));
  updateJimengBrowserTask(fresh.id, { state: "cancelled" });
  const task = await fixture();
  const path = join(ASSET_DIR, "jimeng-browser", "tasks", `${task.id}.json`);
  const stored = { ...task, referenceImages: [{ index: 1, role: "prop", path: image, title: "历史参考" }] };
  writeFileSync(path, JSON.stringify(stored));
  const before = readFileSync(path, "utf8"), workCount = listMediaWork().length;
  assert.equal(getJimengBrowserTask(task.id)!.referenceImages[0].uploadPath, undefined);
  assert.equal(readFileSync(path, "utf8"), before); assert.equal(listMediaWork().length, workCount);
  assert.equal(existsSync(join(ASSET_DIR, "jimeng-browser", "tasks", `${task.id}-upload`)), true); // empty initial task folder
  const claimed = claimJimengBrowserTask(task.id, "test-worker"); assert.ok(claimed.ok);
  let ticks = 0; const pulse = setInterval(() => ticks++, 5);
  try {
    const prepared = await prepareJimengBrowserTaskReferences(task.id, claimed.leaseToken);
    assert.ok(existsSync(prepared.referenceImages[0].uploadPath!)); assert.ok(ticks > 1);
  } finally { clearInterval(pulse); }
  updateJimengBrowserTask(task.id, { state: "cancelled" });
});

test("即梦原文件回收异步并合并重复请求，校验完成才置 completed", async () => {
  const task = await fixture();
  updateJimengBrowserTask(task.id, { state: "submitted", submittedAt: new Date().toISOString() });
  let ticks = 0; const pulse = setInterval(() => ticks++, 5);
  try {
    const [first, second] = await Promise.all([collectJimengBrowserResultFile(task.id, video), collectJimengBrowserResultFile(task.id, video)]);
    assert.equal(first.state, "completed"); assert.equal(first.resultPath, second.resultPath);
    assert.equal(existsSync(video), true); assert.ok(ticks > 1);
    assert.equal(readdirSync(join(ASSET_DIR, "jimeng-browser", "results", task.id)).filter((file) => file.endsWith(".mp4")).length, 1);
  } finally { clearInterval(pulse); }
  const invalid = await validateJimengVideoFile(image, { resolution: "720P", durationSeconds: 1 });
  assert.equal(invalid.ok, false);
});

test("回收等待期间取消任务，旧校验完成/错误不能重新激活任务", async () => {
  const task = await fixture();
  updateJimengBrowserTask(task.id, { state: "submitted", submittedAt: new Date().toISOString() });
  const pending = collectJimengBrowserResultFile(task.id, video);
  await new Promise<void>((resolve) => setImmediate(resolve));
  updateJimengBrowserTask(task.id, { state: "cancelled" });
  await assert.rejects(pending, /JIMENG_RESULT_SUPERSEDED/u);
  assert.equal(getJimengBrowserTask(task.id)!.state, "cancelled");
  assert.equal(existsSync(video), true);
});

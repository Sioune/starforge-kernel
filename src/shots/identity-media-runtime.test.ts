import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-identity-media-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, updateShot } = await import("../domain.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { listMediaWork } = await import("../runtime/media-work.ts");
const { existingLastPanelReference, lastPanelReference } = await import("./scene-continuity.ts");
const { runVideoIdentityQc } = await import("./video-identity-qc.ts");
const source = join(directory, "source.mp4"), picture = join(directory, "source.png");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=96x128:r=12:d=2", "-c:v", "libx264", source], { timeoutMs: 30_000 });
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-i", source, "-frames:v", "1", picture], { timeoutMs: 30_000 });
const drama = createDrama({ title: "无人物测试" }), episode = createEpisode({ dramaId: drama.id, title: "测试" });
function fixture(path = source) {
  const shot = createShot({ episodeId: episode.id, title: "空景", specJson: "{}" });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path,
    bytes: 1000, durationMs: 2000, width: 96, height: 128, sha256: shot.id });
  return { shot, asset };
}
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("上一镜裁图仅读缓存不生媒体，显式准备非阻塞且单飞", async () => {
  const f = fixture(picture);
  assert.equal(existingLastPanelReference(f.asset), undefined);
  let ticks = 0; const pulse = setInterval(() => ticks++, 5);
  try {
    const [a, b] = await Promise.all([lastPanelReference(f.asset), lastPanelReference(f.asset)]);
    assert.equal(a, b); assert.equal(existsSync(a), true); assert.equal(existingLastPanelReference(f.asset), a);
    assert.ok(ticks > 1);
    assert.equal(listMediaWork().filter((work) => work.kind === "scene-handoff" && work.targetId === f.asset.id).length, 1);
  } finally { clearInterval(pulse); }
});

test("人物 QC 抽帧与拼图非阻塞，同视频重复请求合并，不调用外部模型空景路径", async () => {
  const f = fixture(); let ticks = 0; const pulse = setInterval(() => ticks++, 5);
  try {
    const first = runVideoIdentityQc(f.shot.id, f.asset.id), second = runVideoIdentityQc(f.shot.id, f.asset.id, { force: true });
    assert.equal(first, second);
    assert.equal((await first).status, "passed");
    assert.ok(ticks > 5);
    assert.ok(listMediaWork().some((item) => item.targetId === f.asset.id && item.kind === "video-identity-evidence" && item.status === "succeeded"));
  } finally { clearInterval(pulse); }
});

test("人物 QC 媒体失败为 error，抽帧期间人工改稿旧证据不能通过", async () => {
  const bad = join(directory, "invalid.mp4"); writeFileSync(bad, "not video");
  const invalid = fixture(bad), failed = await runVideoIdentityQc(invalid.shot.id, invalid.asset.id);
  assert.equal(failed.status, "error"); assert.equal(failed.error?.code, "IDENTITY_EVIDENCE_FAILED");
  const f = fixture(), pending = runVideoIdentityQc(f.shot.id, f.asset.id);
  updateShot(f.shot.id, { specJson: JSON.stringify({ firstFrame: "人工改稿后的空景" }) });
  const stale = await pending;
  assert.equal(stale.status, "error"); assert.equal(stale.error?.code, "IDENTITY_INPUT_CHANGED");
});

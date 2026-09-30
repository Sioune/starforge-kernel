import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-identity-media-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, updateShot } = await import("../domain.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { listMediaWork } = await import("../runtime/media-work.ts");
const { existingLastPanelReference, lastPanelReference } = await import("./scene-continuity.ts");
const { runVideoIdentityQc } = await import("./video-identity-qc.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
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

test("视频身份要求证据复核时重读原视频和原参考，保留待核事项，不生成媒体", async () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "EVIDENCE-TEST", entityName: "沈雾白",
    itemType: "identity-face", title: "沈雾白面部", prompt: "固定身份" });
  assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id, role: "character" }).ok);
  upsertProfile({ id: "text-codex-local", label: "隔离复核", capability: "text", adapter: "codex-agent", enabled: true, config: {} });
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    const failed = ++calls === 1;
    if (!failed) assert.match(request.prompt, /核对 S3 的侧脸与正式身份锚点/);
    return { ok: true, output: { kind: "text", text: JSON.stringify({ overall: failed ? "fail" : "pass", summary: "核对原视频",
      characters: [{ name: "沈雾白", status: failed ? "fail" : "pass", visibleSamples: ["S3"], genderConsistent: true,
        identityConsistent: !failed, duplicateFree: true, evidence: "S3 可见侧脸", issues: failed ? ["侧脸需复核"] : [],
        findings: failed ? [{ ruleId: "IDENTITY", applicability: "applicable", condition: "固定身份", severity: "error", message: "侧脸需复核",
          evidence: [{ sourceId: "image:1", location: "S3 面部", observation: "侧脸轮廓" }], expected: "固定身份",
          repair: { action: "review-evidence", instruction: "核对 S3 的侧脸与正式身份锚点" } }] : [] }] }) } };
  };
  try {
    const first = await runVideoIdentityQc(f.shot.id, f.asset.id);
    assert.equal(first.status, "error"); assert.equal(first.error?.code, "REVIEW_EVIDENCE_REQUIRED");
    assert.equal(first.error?.findings?.[0].ruleId, "IDENTITY");
    const child = spawn(process.execPath, [fileURLToPath(new URL("../workflow/fixtures/review-context-crash.mjs", import.meta.url)),
      JSON.stringify({ mode: "video-identity", shotId: f.shot.id, assetId: f.asset.id, expectedInstruction: "核对 S3 的侧脸与正式身份锚点" })],
      { env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 15_000);
    const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }).finally(() => clearTimeout(timer));
    assert.equal(exit, 77, output); assert.match(output, /review-followup-restored/);
    const second = await runVideoIdentityQc(f.shot.id, f.asset.id);
    assert.equal(second.status, "passed"); assert.equal(calls, 2);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 0);
  } finally { adapter.run = original; }
});

test("真实视频抽帧后的矛盾审核只重审原视频，不优选、不新建生成；有效报告带规则证据", async () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "IDENTITY-TEST", entityName: "苏昭宁",
    itemType: "identity-face", title: "苏昭宁面部", prompt: "成年女性，固定面部身份" });
  assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id, role: "character" }).ok);
  upsertProfile({ id: "text-codex-local", label: "隔离身份审核", capability: "text", adapter: "codex-agent", enabled: true, config: {} });
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async (_context, request) => {
    calls++;
    assert.equal(request.options?.reviewContractVersion, "production-review-v1");
    assert.ok(request.referenceImages?.length);
    assert.deepEqual((request.options!.codexOutputSchema as any).properties.characters.items.properties.findings.items.properties.ruleId.enum,
      ["IDENTITY"]);
    assert.doesNotMatch(request.prompt, /\[STORY_STATE\]|\[ASSET_FORM\]|\[PRESENTATION\]/);
    if (calls === 2) assert.match(request.prompt, /上轮原产物审核有输出格式/);
    return { ok: true, output: { kind: "text", text: JSON.stringify({ overall: calls === 1 ? "fail" : "pass", summary: "核验抽帧身份",
      characters: [{ name: "苏昭宁", status: "pass", visibleSamples: ["S3"], genderConsistent: true, identityConsistent: true,
        duplicateFree: true, evidence: "S3 身份一致且没有分身", issues: [], findings: [] }] }) } };
  };
  try {
    const first = await runVideoIdentityQc(f.shot.id, f.asset.id);
    assert.equal(first.status, "error"); assert.equal(first.error?.code, "IDENTITY_QC_INVALID");
    assert.equal(first.error?.retryable, true);
    const second = await runVideoIdentityQc(f.shot.id, f.asset.id);
    assert.equal(second.status, "passed"); assert.equal(second.report?.reviewContractVersion, "production-review-v1");
    assert.deepEqual(second.report?.findings, []); assert.equal(calls, 2);
    await runVideoIdentityQc(f.shot.id, f.asset.id); assert.equal(calls, 2, "completed report is cached");
    assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", f.asset.id)?.selected, 0);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability IN ('image','video')")?.n, 0);
  } finally { adapter.run = original; }
});

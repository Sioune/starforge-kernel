import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, beforeEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-blind-isolation-"));
const fixtureDirectory = join(directory, "fixtures");
mkdirSync(fixtureDirectory, { recursive: true });
process.env.KERNEL_DATA_DIR = directory;
if (!process.env.KERNEL_MEDIA_RESOURCE_DB) {
  process.env.KERNEL_MEDIA_RESOURCE_DB = join(directory, "media-resources.sqlite");
}
process.env.NODE_ENV = "test";
process.env.KERNEL_FFMPEG_PATH = "ffmpeg";
process.env.KERNEL_FFPROBE_PATH = "ffprobe";

const { db, ASSET_DIR, all, get, run, toJson } = await import("../db.ts");
const {
  createDrama, createEpisode, createShot, createShotAsset, selectAsset, updateShot, updateEpisode, getShot,
} = await import("../domain.ts");
const { upsertProfile, setProfileSecret } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");
const blind = await import("./blind-audience.ts");

const visionProfile = upsertProfile({
  id: "blind-vision-isolated", label: "隔离直连视觉测试", capability: "text", adapter: "deepseek-chat",
  config: { baseUrl: "http://127.0.0.1/never", model: "deepseek-chat", maxTokens: 1024, timeoutMs: 5000 },
  secretRef: "BLIND_TEST_KEY",
});
setProfileSecret(visionProfile.id, "test-only-secret");
const codexProfile = upsertProfile({
  id: "blind-codex-local", label: "本机智能体测试", capability: "text", adapter: "codex-agent",
  config: { timeoutMs: 5000 },
});
const antigravityProfile = upsertProfile({
  id: "blind-antigravity-local", label: "Antigravity 测试", capability: "text", adapter: "antigravity-agent",
  config: { timeoutMs: 5000 },
});

const deepseekAdapter = getAdapter("deepseek-chat")!;
const codexAdapter = getAdapter("codex-agent")!;
const antigravityAdapter = getAdapter("antigravity-agent")!;
const originalDeepseekRun = deepseekAdapter.run;
const originalCodexRun = codexAdapter.run;
const originalAntigravityRun = antigravityAdapter.run;
const originalSpawn = childProcess.spawn;

let serial = 0;
let deepseekResponse = JSON.stringify({ sequenceSummary: "默认复述", motives: [], confusions: [] });
let deepseekRequests: Array<Record<string, unknown>> = [];
let spawnCalls: Array<{ executable: string; args: string[] }> = [];
let ffmpegFailLabels = new Set<string>();
let probeStreams: Array<{ codec_type: string }> = [{ codec_type: "video" }];

function originals() {
  return {
    spawn: originalSpawn,
    deepseekRun: originalDeepseekRun,
    codexRun: originalCodexRun,
    antigravityRun: originalAntigravityRun,
  };
}
const savedOriginals = originals();

function fakeChild(executable: string, args: readonly string[]) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough; stderr: PassThrough; pid?: number; kill: () => void;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = undefined;
  child.kill = () => {};
  spawnCalls.push({ executable: String(executable), args: [...args] });
  setImmediate(() => {
    try {
      if (basename(String(executable).toLowerCase()).includes("ffprobe")) {
        child.stdout.write(JSON.stringify({ streams: probeStreams }));
        child.stdout.end();
        setImmediate(() => child.emit("close", 0));
        return;
      }
      const output = args[args.length - 1] ?? "";
      const label = basename(output).replace(/\.[^.]+$/u, "");
      if (ffmpegFailLabels.has(label)) {
        child.stderr.write("mock ffmpeg failure");
        child.stderr.end();
        setImmediate(() => child.emit("close", 1));
        return;
      }
      writeFileSync(output, Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02, 0x03]));
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", 0));
    } catch (error) {
      child.stderr.write(String(error));
      child.stderr.end();
      setImmediate(() => child.emit("close", 1));
    }
  });
  return child as unknown as ReturnType<typeof childProcess.spawn>;
}

beforeEach(() => {
  deepseekResponse = JSON.stringify({ sequenceSummary: "默认复述", motives: [], confusions: [] });
  deepseekRequests = [];
  spawnCalls = [];
  ffmpegFailLabels = new Set();
  probeStreams = [{ codec_type: "video" }];
  childProcess.spawn = ((executable: string, args: readonly string[] = [], _options?: SpawnOptions) =>
    fakeChild(executable, args)) as unknown as typeof childProcess.spawn;
  syncBuiltinESMExports();
  deepseekAdapter.run = async (_ctx, request) => {
    deepseekRequests.push(request as unknown as Record<string, unknown>);
    return { ok: true, output: { kind: "text", text: deepseekResponse } };
  };
  codexAdapter.run = async () => { throw new Error("隔离测试禁止调用 codex-agent"); };
  antigravityAdapter.run = async () => { throw new Error("隔离测试禁止调用 antigravity-agent"); };
});

afterEach(async () => {
  childProcess.spawn = savedOriginals.spawn;
  syncBuiltinESMExports();
  deepseekAdapter.run = savedOriginals.deepseekRun;
  codexAdapter.run = savedOriginals.codexRun;
  antigravityAdapter.run = savedOriginals.antigravityRun;
  await new Promise((resolve) => setTimeout(resolve, 20));
});

after(() => {
  db.close();
});

// 机器资源 SQLite 在进程 exit 监听器里才关闭；等它的监听器先执行后再清理本测试临时目录。
process.once("exit", () => {
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch { /* Windows 上若 ledger 仍短暂占用，只保留系统临时目录，不让测试进程失败 */ }
});

function freshEpisode(options: { sourceScript?: string; synopsis?: string } = {}) {
  const suffix = ++serial;
  const drama = createDrama({
    title: `禁止泄露项目标题TOKEN ${suffix}`, description: "项目描述",
    aspectRatio: "3:4", enginePreferences: { automationMode: "deepseek" },
  });
  const episode = createEpisode({
    dramaId: drama.id, code: `E${String(suffix).padStart(2, "0")}`,
    title: `禁止泄露剧集标题TOKEN ${suffix}`,
    synopsis: options.synopsis ?? "禁止泄露梗概TOKEN",
    sourceScript: options.sourceScript ?? "",
  });
  return { drama, episode };
}

function addImageAsset(dramaId: string, shotId: string, nameSeed: string, width = 800, height = 1000) {
  const path = join(fixtureDirectory, `${nameSeed}-${++serial}.png`);
  writeFileSync(path, Buffer.from(`mock-image-${serial}`));
  const asset = createShotAsset({
    dramaId, shotId, kind: "image", mime: "image/png", path, bytes: statSync(path).size,
    width, height, sha256: createHash("sha256").update(path).digest("hex"),
  });
  selectAsset(shotId, asset.id);
  return asset;
}

function addVideoAsset(dramaId: string, shotId: string, nameSeed: string, durationMs = 4000) {
  const path = join(fixtureDirectory, `${nameSeed}-${++serial}.mp4`);
  writeFileSync(path, Buffer.from(`mock-video-${serial}`));
  const asset = createShotAsset({
    dramaId, shotId, kind: "video", mime: "video/mp4", path, bytes: statSync(path).size,
    width: 800, height: 1000, durationMs, sha256: createHash("sha256").update(path).digest("hex"),
  });
  selectAsset(shotId, asset.id);
  return asset;
}

const STANDARD_PANELS = [
  { position: "左上", role: "First", description: "四格描述TOKEN 首帧" },
  { position: "右上", role: "过渡1", description: "四格描述TOKEN 过渡1" },
  { position: "左下", role: "过渡2", description: "四格描述TOKEN 过渡2" },
  { position: "右下", role: "Last", description: "四格描述TOKEN 尾帧" },
];

const SHUFFLED_PANELS = [STANDARD_PANELS[3]!, STANDARD_PANELS[0]!, STANDARD_PANELS[1]!, STANDARD_PANELS[2]!];

function addPrevisShot(input: {
  episodeId: string; dramaId: string; code: string; ord?: number; durationMs?: number;
  panels?: Array<{ position: string; role: string; description: string }>;
  spec?: Record<string, unknown>; withImage?: boolean; fileNameSeed?: string;
}) {
  const shot = createShot({
    episodeId: input.episodeId, code: input.code,
    title: `禁止泄露标题TOKEN ${input.code}`,
    ord: input.ord, durationMs: input.durationMs ?? 8000,
    prompt: `禁止泄露提示词TOKEN ${input.code}`,
    keyframePrompt: `禁止泄露关键帧提示词TOKEN ${input.code}`,
    keyframePanels: input.panels ?? STANDARD_PANELS,
    specJson: toJson(input.spec ?? {}),
  });
  const asset = input.withImage === false ? null : addImageAsset(
    input.dramaId, shot.id, input.fileNameSeed ?? `禁止泄露原图文件名TOKEN-${input.code}`,
  );
  return { shot, asset };
}

function audioStreamArgs(): Array<{ executable: string; args: string[] }> {
  return spawnCalls.filter((call) => basename(call.executable.toLowerCase()).includes("ffmpeg"));
}

function outputLabel(call: { args: string[] }): string {
  return basename(call.args[call.args.length - 1] ?? "").replace(/\.[^.]+$/u, "");
}

test("预演盲审按实际四格布局裁格重编码，单幅图整幅一次，字幕只取预演屏幕内容且不含剧本/sfx/说话人/四格描述", async () => {
  const { drama, episode } = freshEpisode({
    sourceScript: "原剧本正文TOKEN 不得出现在盲审材料",
    synopsis: "禁止泄露梗概TOKEN",
  });
  const shot1 = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH001", ord: 1, durationMs: 8000,
    panels: SHUFFLED_PANELS,
    fileNameSeed: "禁止泄露原图文件名TOKEN-four",
    spec: {
      firstFrame: "策划标注TOKEN 首帧", lastFrame: "策划标注TOKEN 尾帧",
      beats: [{ action: "动作秘密TOKEN" }], performance: "表演秘密TOKEN",
      dialogue: [{ speaker: "苏昭宁SPOILER", line: "屏幕字幕：你终于来了", startSec: 1, endSec: 2.5 }],
      narration: [{ line: "屏幕旁白：那一夜", startSec: 3, endSec: 4 }],
      sfx: [{ label: "音效脚本TOKEN", startSec: 0.5, endSec: 1.5 }],
    },
  });
  const shot2 = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH002", ord: 2, durationMs: 4000,
    panels: [{ position: "左上", role: "First", description: "单幅描述TOKEN" }],
    fileNameSeed: "禁止泄露原图文件名TOKEN-single",
    spec: {
      dialogue: [{ speaker: "旁白SPOILER", line: "单幅屏幕字幕", startSec: 0.5, endSec: 1.5 }],
      sfx: [{ label: "单幅音效脚本TOKEN", startSec: 0, endSec: 0.5 }],
    },
  });
  deepseekResponse = JSON.stringify({
    sequenceSummary: "我按顺序看到了匿名画面和屏幕字幕。", motives: [], confusions: [],
  });

  const review = await blind.createBlindAudienceReview(episode.id, {
    mode: "previs", runStep1: true, profileId: visionProfile.id,
  });

  assert.equal(review.mode, "previs");
  assert.equal(review.status, "retelling");
  assert.equal(review.reviewedVisual, true);
  assert.equal(review.stale, false);
  assert.equal(review.packet.visible.length, 5, "四格 4 段 + 单幅图 1 段，整图不重复四次");
  assert.deepEqual(review.packet.visible.map((item) => item.frameLabel), ["F01", "F02", "F03", "F04", "F05"]);
  assert.deepEqual(review.packet.visible.map((item) => [item.startMs, item.endMs]), [
    [0, 2000], [2000, 4000], [4000, 6000], [6000, 8000], [8000, 12000],
  ]);
  assert.ok(review.packet.visible.every((item) => item.hasFrame));
  assert.equal(review.packet.audible.length, 3, "只保留预演屏幕实际字幕，不含音效脚本");
  assert.ok(review.packet.audible.every((cue) => cue.kind === "subtitle" && cue.speaker === undefined));
  assert.deepEqual(review.packet.audible.map((cue) => [cue.text, cue.startMs, cue.endMs]), [
    ["屏幕字幕：你终于来了", 1000, 2500],
    ["屏幕旁白：那一夜", 3000, 4000],
    ["单幅屏幕字幕", 8500, 9500],
  ]);
  const packetAndCaveat = JSON.stringify(review.packet);
  for (const forbidden of [
    "禁止泄露标题TOKEN", "禁止泄露提示词TOKEN", "禁止泄露项目标题TOKEN", "禁止泄露剧集标题TOKEN",
    "原剧本正文TOKEN", "禁止泄露梗概TOKEN", "音效脚本TOKEN", "单幅音效脚本TOKEN", "苏昭宁SPOILER",
    "旁白SPOILER", "四格描述TOKEN", "单幅描述TOKEN", "策划标注TOKEN", "动作秘密TOKEN", "表演秘密TOKEN",
  ]) {
    assert.equal(packetAndCaveat.includes(forbidden), false, `packet/caveat 不得泄露 ${forbidden}`);
  }
  assert.equal(packetAndCaveat.includes(shot1.asset!.path), false);
  assert.equal(packetAndCaveat.includes(shot2.asset!.path), false);

  assert.equal(deepseekRequests.length, 1);
  const request = deepseekRequests[0]!;
  const images = request.referenceImages as Array<{ path?: string }>;
  assert.equal(images.length, 5);
  const sourcePaths = new Set([shot1.asset!.path, shot2.asset!.path]);
  for (const image of images) {
    assert.ok(image.path && !sourcePaths.has(image.path), "发送给模型的必须是匿名临时帧，不是原图路径");
    assert.match(basename(image.path!), /^F0[1-5]\.jpg$/u);
    assert.ok(existsSync(image.path!));
  }
  const prompt = String(request.prompt ?? "");
  for (const forbidden of [
    "禁止泄露标题TOKEN", "禁止泄露提示词TOKEN", "原剧本正文TOKEN", "音效脚本TOKEN", "苏昭宁SPOILER",
    "旁白SPOILER", "四格描述TOKEN", "策划标注TOKEN", shot1.asset!.path, shot2.asset!.path,
  ]) {
    assert.equal(prompt.includes(forbidden), false, `模型提示词不得泄露 ${forbidden}`);
  }
  const promptJson = JSON.parse(prompt) as {
    framesInOrder: Array<{ frame: string }>; missingFrames: string[]; audibleContent: Array<{ speaker?: string }>;
  };
  assert.deepEqual(promptJson.framesInOrder.map((item) => item.frame), ["F01", "F02", "F03", "F04", "F05"]);
  assert.deepEqual(promptJson.missingFrames, []);
  assert.equal(promptJson.audibleContent.length, 3);
  assert.ok(promptJson.audibleContent.every((cue) => cue.speaker === undefined));
  const options = request.options as Record<string, unknown>;
  assert.match(String(options.codexSystemPrompt ?? ""), /第一次观看/u);
  assert.ok(options.codexOutputSchema);
  assert.equal("messages" in request, false, "不得携带历史/项目上下文消息");
  assert.equal("history" in request, false);

  const scopeRow = get<{ scope_json: string }>(
    "SELECT scope_json FROM durable_text_invocations ORDER BY created_at DESC, rowid DESC LIMIT 1",
  )!;
  const scope = JSON.parse(scopeRow.scope_json) as Record<string, unknown>;
  assert.deepEqual(Object.keys(scope), ["taskRole"], "scope 不得自动绑定剧集/分镜目标造成流水线污染");

  const ffmpegCalls = audioStreamArgs();
  assert.equal(ffmpegCalls.length, 5);
  const expectedCrop: Record<string, string | null> = {
    F01: "crop=iw/2:ih/2:0:0",
    F02: "crop=iw/2:ih/2:iw/2:0",
    F03: "crop=iw/2:ih/2:0:ih/2",
    F04: "crop=iw/2:ih/2:iw/2:ih/2",
    F05: null,
  };
  for (const call of ffmpegCalls) {
    const label = outputLabel(call);
    assert.match(label, /^F0[1-5]$/u);
    assert.ok(call.args.includes("-map_metadata") && call.args.includes("-1"), "必须剥离元数据");
    assert.ok(call.args.includes("-map_chapters"));
    const target = call.args[call.args.length - 1]!;
    assert.equal(target.startsWith(join(ASSET_DIR, "blind-review", review.id)), true);
    const vfIndex = call.args.indexOf("-vf");
    const vf = vfIndex >= 0 ? call.args[vfIndex + 1] : null;
    assert.equal(vf, expectedCrop[label], `${label} 必须按实际四格布局/单幅图处理`);
  }

  const exported = blind.exportBlindAudiencePacket(review.id)!;
  assert.equal(exported.frames.length, 5);
  assert.deepEqual(exported.frames.map((frame) => frame.label), ["F01", "F02", "F03", "F04", "F05"]);
  assert.ok(exported.frames.every((frame) => frame.mime === "image/jpeg" && frame.dataUrl.startsWith("data:image/jpeg;base64,")));
  assert.deepEqual(exported.missingFrames, []);
  const exportedJson = JSON.stringify(exported);
  for (const forbidden of [
    "禁止泄露标题TOKEN", "禁止泄露提示词TOKEN", "原剧本正文TOKEN", "禁止泄露梗概TOKEN", "音效脚本TOKEN",
    "苏昭宁SPOILER", "四格描述TOKEN", "策划标注TOKEN", "禁止泄露原图文件名TOKEN", fixtureDirectory, ASSET_DIR,
  ]) {
    assert.equal(exportedJson.includes(forbidden), false, `导出材料不得泄露 ${forbidden}`);
  }
  assert.equal(exported.packet.audible.some((cue) => "speaker" in cue), false);
  const embedded = await blind.exportBlindAudiencePacketWithFrames(review.id);
  assert.equal(embedded?.frames.length, 5);
});

test("裁格/抽帧失败时不回退原图、不调用模型并明确提示", async () => {
  const { drama, episode } = freshEpisode();
  const { asset } = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH001", spec: {
      dialogue: [{ speaker: "禁止泄露说话人TOKEN", line: "屏幕字幕", startSec: 0, endSec: 1 }],
    },
    fileNameSeed: "禁止泄露失败原图TOKEN",
  });
  assert.ok(asset, "应创建失败场景的测试图片");
  ffmpegFailLabels = new Set(["F01", "F02", "F03", "F04"]);
  deepseekResponse = JSON.stringify({ sequenceSummary: "不应被调用", motives: [], confusions: [] });

  const review = await blind.createBlindAudienceReview(episode.id, {
    mode: "previs", runStep1: true, profileId: visionProfile.id,
  });

  assert.equal(deepseekRequests.length, 0, "无可用匿名帧时不得调用模型");
  assert.equal(review.status, "awaiting-retelling");
  assert.equal(review.reviewedVisual, false);
  assert.equal(review.retelling, null);
  assert.ok(review.degradedReason?.includes("缺少可用的匿名画面帧"));
  assert.ok(review.degradedReason?.includes("未回退使用原图"));
  assert.equal(review.degradedReason?.includes(asset.path), false);
  assert.equal(review.degradedReason?.includes("禁止泄露失败原图TOKEN"), false);
  assert.ok(review.packet.visible.every((item) => item.hasFrame === false));
  const exported = blind.exportBlindAudiencePacket(review.id)!;
  assert.deepEqual(exported.frames, []);
  assert.deepEqual(exported.missingFrames, ["F01", "F02", "F03", "F04"]);
  assert.equal(JSON.stringify(exported).includes(asset.path), false);
  for (const call of audioStreamArgs()) {
    const target = call.args[call.args.length - 1]!;
    assert.equal(target.startsWith(join(ASSET_DIR, "blind-review", review.id)), true);
    assert.notEqual(target, asset.path);
  }

  // 部分失败：只发送成功生成的匿名帧，缺失帧明确列出，仍不带原图。
  const partial = freshEpisode();
  const partialShot = addPrevisShot({
    episodeId: partial.episode.id, dramaId: partial.drama.id, code: "SH001",
    fileNameSeed: "禁止泄露部分失败原图TOKEN",
  });
  ffmpegFailLabels = new Set(["F02"]);
  deepseekRequests = [];
  deepseekResponse = JSON.stringify({ sequenceSummary: "只看到三帧", motives: [], confusions: [] });
  const partialReview = await blind.createBlindAudienceReview(partial.episode.id, {
    mode: "previs", runStep1: true, profileId: visionProfile.id,
  });
  assert.equal(deepseekRequests.length, 1);
  const partialRequest = deepseekRequests[0]!;
  const partialImages = partialRequest.referenceImages as Array<{ path?: string }>;
  assert.equal(partialImages.length, 3);
  assert.ok(partialImages.every((image) => image.path && image.path !== partialShot.asset!.path));
  const partialPrompt = JSON.parse(String(partialRequest.prompt)) as { framesInOrder: Array<{ frame: string }>; missingFrames: string[] };
  assert.deepEqual(partialPrompt.framesInOrder.map((item) => item.frame), ["F01", "F03", "F04"]);
  assert.deepEqual(partialPrompt.missingFrames, ["F02"]);
  assert.ok(partialReview.degradedReason?.includes("F02"));
  assert.equal(partialReview.degradedReason?.includes(partialShot.asset!.path), false);
  assert.equal(partialReview.reviewedVisual, true);
});

test("仅显式指定隔离通道并启动时调用；本机智能体通道拒绝；非结构化/无图不假装已审", async () => {
  const { drama, episode } = freshEpisode();
  addPrevisShot({ episodeId: episode.id, dramaId: drama.id, code: "SH001" });

  for (const profile of [codexProfile, antigravityProfile]) {
    deepseekRequests = [];
    const review = await blind.createBlindAudienceReview(episode.id, {
      mode: "previs", runStep1: true, profileId: profile.id,
    });
    assert.equal(deepseekRequests.length, 0);
    assert.equal(review.status, "awaiting-retelling");
    assert.equal(review.reviewedVisual, false);
    assert.equal(review.profileLabel, null);
    assert.ok(review.degradedReason?.includes("不是可证实隔离"));
    assert.ok(review.degradedReason?.includes("未调用模型"));
  }

  // 未显式启动：即使给了隔离通道也不调用模型。
  deepseekRequests = [];
  const passive = await blind.createBlindAudienceReview(episode.id, {
    mode: "previs", runStep1: false, profileId: visionProfile.id,
  });
  assert.equal(deepseekRequests.length, 0);
  assert.equal(passive.status, "awaiting-retelling");
  assert.equal(passive.reviewedVisual, false);
  assert.equal(passive.packet.visible.length, 4);

  // 返回非结构化文本：不能当作已完成盲审。
  deepseekResponse = "第一步：我看完了，画面里好像有人。";
  const unstructured = await blind.createBlindAudienceReview(episode.id, {
    mode: "previs", runStep1: true, profileId: visionProfile.id,
  });
  assert.equal(deepseekRequests.length, 1);
  assert.equal(unstructured.status, "awaiting-retelling");
  assert.equal(unstructured.reviewedVisual, false);
  assert.equal(unstructured.retelling, null);
  assert.ok(unstructured.degradedReason?.includes("非结构化"));

  // 无图：不调用模型，不假装已审。
  const noImage = freshEpisode();
  addPrevisShot({ episodeId: noImage.episode.id, dramaId: noImage.drama.id, code: "SH001", withImage: false });
  deepseekRequests = [];
  const noImageReview = await blind.createBlindAudienceReview(noImage.episode.id, {
    mode: "previs", runStep1: true, profileId: visionProfile.id,
  });
  assert.equal(deepseekRequests.length, 0);
  assert.equal(noImageReview.status, "awaiting-retelling");
  assert.equal(noImageReview.reviewedVisual, false);
  assert.ok(noImageReview.degradedReason?.includes("没有任何可用的匿名画面帧"));
  assert.ok(noImageReview.degradedReason?.includes("无图不会假装已审"));
});

test("正式模式优先使用当前可用最终成片并按真实总装时间线取样，禁用剧本/spec 文本并说明音频", async () => {
  const { drama, episode } = freshEpisode({ sourceScript: "原剧本TOKEN 禁止外泄" });
  const shot1 = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH001", ord: 1, durationMs: 10000, withImage: false,
    spec: {
      dialogue: [{ speaker: "禁止泄露人物TOKEN", line: "禁止泄露台词TOKEN", startSec: 0, endSec: 2 }],
      narration: [{ line: "禁止泄露旁白TOKEN", startSec: 2, endSec: 4 }],
      sfx: [{ label: "禁止泄露音效TOKEN", startSec: 0, endSec: 1 }],
      beats: [{ action: "禁止泄露动作说明TOKEN" }],
    },
  });
  const shot2 = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH002", ord: 2, durationMs: 10000, withImage: false,
    spec: { performance: "禁止泄露表演说明TOKEN" },
  });
  const edlJson = toJson({
    version: 1,
    clips: [
      { id: "acl_1", shotId: shot1.shot.id, assetId: "ast_mock_1", sourceInMs: 1000, sourceOutMs: 5000,
        transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 2 },
      { id: "acl_2", shotId: shot2.shot.id, assetId: "ast_mock_2", sourceInMs: 0, sourceOutMs: 5000,
        transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1 },
    ],
  });
  const assemblyId = `asm_final_${++serial}`;
  const finalPath = join(fixtureDirectory, `禁止泄露成片文件名TOKEN-${serial}.mp4`);
  writeFileSync(finalPath, "mock-final-video");
  const now = new Date().toISOString();
  run(
    `INSERT INTO assemblies (id, episode_id, title, status, canvas_width, canvas_height, fps, edl_json, qc_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    assemblyId, episode.id, "最终成片总装", "rendered", 800, 1000, 24, edlJson, "{}", now, now,
  );
  run(
    `INSERT INTO assembly_renders (id, assembly_id, status, output_path, width, height, duration_ms, source_edl_hash, source_input_version, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    `rend_${serial}`, assemblyId, "succeeded", finalPath, 800, 1000, 7000,
    createHash("sha256").update(edlJson).digest("hex"), "", now,
  );
  probeStreams = [{ codec_type: "video" }];
  deepseekResponse = JSON.stringify({ sequenceSummary: "我看到了两段匿名画面。", motives: [], confusions: [] });

  const review = await blind.createBlindAudienceReview(episode.id, {
    mode: "final", runStep1: true, profileId: visionProfile.id,
  });

  assert.equal(review.mode, "final");
  assert.equal(review.status, "retelling");
  assert.equal(review.reviewedVisual, true);
  assert.equal(review.packet.totalDurationMs, 7000);
  assert.deepEqual(review.packet.visible.map((item) => [item.frameLabel, item.startMs, item.endMs]), [
    ["C01", 0, 2000], ["C02", 2000, 7000],
  ]);
  assert.equal(review.packet.audible.length, 0, "正式模式禁用 spec 台词/旁白/音效");
  assert.ok(review.packet.caveat.includes("最终已渲染成片"));
  assert.ok(review.packet.caveat.includes("真实总装时间线"));
  assert.ok(review.packet.caveat.includes("没有真实音频"), "无音轨时明确没有真实音频");
  const packetText = JSON.stringify(review.packet);
  for (const forbidden of [
    "禁止泄露人物TOKEN", "禁止泄露台词TOKEN", "禁止泄露旁白TOKEN", "禁止泄露音效TOKEN",
    "禁止泄露动作说明TOKEN", "禁止泄露表演说明TOKEN", "原剧本TOKEN", "禁止泄露标题TOKEN",
    "禁止泄露提示词TOKEN", "禁止泄露成片文件名TOKEN",
  ]) {
    assert.equal(packetText.includes(forbidden), false, `正式盲审材料不得泄露 ${forbidden}`);
  }

  assert.equal(deepseekRequests.length, 1);
  const request = deepseekRequests[0]!;
  const prompt = String(request.prompt ?? "");
  for (const forbidden of [
    "禁止泄露人物TOKEN", "禁止泄露台词TOKEN", "禁止泄露旁白TOKEN", "禁止泄露音效TOKEN",
    "原剧本TOKEN", "禁止泄露标题TOKEN", "禁止泄露提示词TOKEN", finalPath, "禁止泄露成片文件名TOKEN",
  ]) {
    assert.equal(prompt.includes(forbidden), false, `正式模式提示词不得泄露 ${forbidden}`);
  }
  const promptJson = JSON.parse(prompt) as { framesInOrder: Array<{ frame: string }>; audibleContent: unknown[] };
  assert.deepEqual(promptJson.framesInOrder.map((item) => item.frame), ["C01", "C02"]);
  assert.equal(promptJson.audibleContent.length, 0);
  const images = request.referenceImages as Array<{ path?: string }>;
  assert.equal(images.length, 2);
  assert.ok(images.every((image) => image.path && image.path !== finalPath && /C0[12]\.jpg$/u.test(image.path)));

  for (const call of audioStreamArgs()) {
    const label = outputLabel(call);
    const ss = call.args[call.args.indexOf("-ss") + 1];
    assert.equal(ss, label === "C01" ? "1.000" : "4.500", "按真实总装时间线全局时间取样");
    assert.ok(call.args.includes("-map_metadata") && call.args.includes("-1"));
  }
  const exported = blind.exportBlindAudiencePacket(review.id)!;
  assert.equal(exported.frames.length, 2);
  const exportedJson = JSON.stringify(exported);
  for (const forbidden of [
    "禁止泄露人物TOKEN", "禁止泄露台词TOKEN", "原剧本TOKEN", "禁止泄露成片文件名TOKEN",
    finalPath, fixtureDirectory, ASSET_DIR,
  ]) {
    assert.equal(exportedJson.includes(forbidden), false, `导出不得泄露 ${forbidden}`);
  }
});

test("最终成片不可用时如实降级为逐镜选片相对时间抽帧，并说明不等于总装成片/无真实音频", async () => {
  const { drama, episode } = freshEpisode({ sourceScript: "原剧本TOKEN 正式降级" });
  const shot1 = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH001", ord: 1, durationMs: 4000, withImage: false,
    spec: { dialogue: [{ speaker: "禁止泄露人物TOKEN", line: "禁止泄露台词TOKEN", startSec: 0, endSec: 1 }] },
  });
  const shot2 = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH002", ord: 2, durationMs: 4000, withImage: false,
    spec: { sfx: [{ label: "禁止泄露音效TOKEN", startSec: 0, endSec: 1 }] },
  });
  const video1 = addVideoAsset(drama.id, shot1.shot.id, "禁止泄露视频原文件名TOKEN-1", 4000);
  const video2 = addVideoAsset(drama.id, shot2.shot.id, "禁止泄露视频原文件名TOKEN-2", 4000);
  deepseekResponse = JSON.stringify({ sequenceSummary: "只看到两段逐镜抽帧。", motives: [], confusions: [] });

  const review = await blind.createBlindAudienceReview(episode.id, {
    mode: "final", runStep1: true, profileId: visionProfile.id,
  });

  assert.equal(review.mode, "final");
  assert.equal(review.status, "retelling");
  assert.equal(review.packet.audible.length, 0);
  assert.deepEqual(review.packet.visible.map((item) => [item.frameLabel, item.startMs, item.endMs]), [
    ["C01", 0, 4000], ["C02", 4000, 8000],
  ]);
  assert.ok(review.packet.caveat.includes("逐镜选中视频抽帧"));
  assert.ok(review.packet.caveat.includes("不等同于总装成片"));
  assert.ok(review.packet.caveat.includes("按本段素材相对时间"));
  assert.ok(review.packet.caveat.includes("没有真实音频"));
  assert.ok(review.degradedReason?.includes("仅为逐镜选中视频抽帧"));
  assert.ok(review.degradedReason?.includes("不等同于总装成片"));
  assert.ok(review.degradedReason?.includes("没有真实音频"));
  const packetText = JSON.stringify(review.packet);
  for (const forbidden of [
    "禁止泄露人物TOKEN", "禁止泄露台词TOKEN", "禁止泄露音效TOKEN", "原剧本TOKEN",
    "禁止泄露标题TOKEN", "禁止泄露提示词TOKEN", video1.path, video2.path, "禁止泄露视频原文件名TOKEN",
  ]) {
    assert.equal(packetText.includes(forbidden), false);
  }
  assert.equal(deepseekRequests.length, 1);
  const request = deepseekRequests[0]!;
  const prompt = String(request.prompt ?? "");
  assert.equal(prompt.includes("禁止泄露台词TOKEN"), false);
  assert.equal(prompt.includes("禁止泄露音效TOKEN"), false);
  assert.equal(prompt.includes("禁止泄露人物TOKEN"), false);
  assert.equal(prompt.includes(video1.path), false);
  const images = request.referenceImages as Array<{ path?: string }>;
  assert.equal(images.length, 2);
  assert.ok(images.every((image) => image.path !== video1.path && image.path !== video2.path));
  for (const call of audioStreamArgs()) {
    const label = outputLabel(call);
    const ss = call.args[call.args.indexOf("-ss") + 1];
    assert.equal(ss, "2.000", `${label} 必须使用本段素材相对时间而非整集时间`);
    assert.ok(call.args.includes("-map_metadata") && call.args.includes("-1"));
  }

  // 旧成片与当前 EDL 不一致：同样拒绝使用旧成片，具体说明原因并降级。
  const staleEpisode = freshEpisode();
  const staleShot = addPrevisShot({
    episodeId: staleEpisode.episode.id, dramaId: staleEpisode.drama.id, code: "SH001", durationMs: 4000, withImage: false,
  });
  addVideoAsset(staleEpisode.drama.id, staleShot.shot.id, "禁止泄露旧成片素材TOKEN", 4000);
  const edlJson = toJson({
    version: 1,
    clips: [{ id: "acl_stale", shotId: staleShot.shot.id, assetId: "ast_mock", sourceInMs: 0, sourceOutMs: 4000,
      transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1 }],
  });
  const stalePath = join(fixtureDirectory, `禁止泄露旧成片TOKEN-${++serial}.mp4`);
  writeFileSync(stalePath, "mock-old-final");
  const now = new Date().toISOString();
  run(
    `INSERT INTO assemblies (id, episode_id, title, status, canvas_width, canvas_height, fps, edl_json, qc_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    `asm_stale_${serial}`, staleEpisode.episode.id, "旧成片总装", "rendered", 800, 1000, 24, edlJson, "{}", now, now,
  );
  run(
    `INSERT INTO assembly_renders (id, assembly_id, status, output_path, width, height, duration_ms, source_edl_hash, source_input_version, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    `rend_stale_${serial}`, `asm_stale_${serial}`, "succeeded", stalePath, 800, 1000, 4000,
    "different-edl-hash", "", now,
  );
  deepseekRequests = [];
  const staleReview = await blind.createBlindAudienceReview(staleEpisode.episode.id, {
    mode: "final", runStep1: false,
  });
  assert.ok(staleReview.packet.caveat.includes("最终成片与当前总装 EDL 不一致"));
  assert.ok(staleReview.degradedReason?.includes("最终成片与当前总装 EDL 不一致"));
  assert.ok(staleReview.degradedReason?.includes("仅为逐镜选中视频抽帧"));
  assert.equal(JSON.stringify(staleReview.packet).includes(stalePath), false);
});

test("失效审查覆盖资产替换、手改镜、重排、原剧本/因果更新与无法读取的帧", async () => {
  async function freshReview(options: { sourceScript?: string } = {}) {
    const { drama, episode } = freshEpisode({ sourceScript: options.sourceScript ?? "" });
    const shot = addPrevisShot({
      episodeId: episode.id, dramaId: drama.id, code: "SH001",
      spec: { dialogue: [{ line: "测试字幕", startSec: 0, endSec: 1 }] },
    });
    const review = await blind.createBlindAudienceReview(episode.id, { mode: "previs", runStep1: false });
    assert.equal(review.stale, false);
    return { drama, episode, shot, review };
  }

  // 资产替换：新优选关键帧替换旧资产。
  {
    const f = await freshReview();
    addImageAsset(f.drama.id, f.shot.shot.id, "禁止泄露替换图TOKEN");
    const changed = blind.getBlindAudienceReview(f.review.id)!;
    assert.equal(changed.stale, true);
    assert.ok(changed.staleReasons.some((reason) => reason.includes("可见画面或可听内容已变化")));
  }

  // 手改镜（标题/提示词/分镜内容）。
  {
    const f = await freshReview();
    const old = getShot(f.shot.shot.id)!;
    updateShot(f.shot.shot.id, { title: "手改标题TOKEN", prompt: "手改提示词TOKEN", specJson: toJson({ firstFrame: "手改首帧TOKEN" }) });
    assert.notEqual(getShot(f.shot.shot.id)!.title, old.title);
    const changed = blind.getBlindAudienceReview(f.review.id)!;
    assert.equal(changed.stale, true);
    assert.ok(changed.staleReasons.some((reason) => reason.includes("分镜内容或剧情因果事实") || reason.includes("可见画面或可听内容已变化")));
  }

  // 重排镜头顺序。
  {
    const { drama, episode } = freshEpisode();
    const first = addPrevisShot({ episodeId: episode.id, dramaId: drama.id, code: "SH001", ord: 1, durationMs: 4000 });
    const second = addPrevisShot({ episodeId: episode.id, dramaId: drama.id, code: "SH002", ord: 2, durationMs: 6000 });
    const review = await blind.createBlindAudienceReview(episode.id, { mode: "previs", runStep1: false });
    assert.equal(review.stale, false);
    run("UPDATE shots SET ord=2 WHERE id=?", first.shot.id);
    run("UPDATE shots SET ord=1 WHERE id=?", second.shot.id);
    const changed = blind.getBlindAudienceReview(review.id)!;
    assert.equal(changed.stale, true);
    assert.ok(changed.staleReasons.some((reason) => reason.includes("可见画面或可听内容已变化") || reason.includes("分镜内容或剧情因果事实已变化")));
  }

  // 原剧本更新。
  {
    const f = await freshReview({ sourceScript: "原剧本第一版TOKEN" });
    updateEpisode(f.episode.id, { sourceScript: "原剧本第二版TOKEN" });
    const changed = blind.getBlindAudienceReview(f.review.id)!;
    assert.equal(changed.stale, true);
    assert.ok(changed.staleReasons.some((reason) => reason.includes("原剧本、分镜内容或剧情因果事实已变化")));
  }

  // 因果计划更新。
  {
    const f = await freshReview();
    const now = new Date().toISOString();
    run(
      `INSERT INTO episode_causality_plans (id, episode_id, drama_id, plan_json, source_hash, shots_hash, status, derived, revision, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      `ecp_${++serial}`, f.episode.id, f.episode.dramaId,
      toJson({ version: 1, scenes: [], nodes: [], derived: false, needsReview: false, warnings: [] }),
      "", "", "confirmed", 0, 1, now, now,
    );
    const changed = blind.getBlindAudienceReview(f.review.id)!;
    assert.equal(changed.stale, true);
    assert.ok(changed.staleReasons.some((reason) => reason.includes("原剧本、分镜内容或剧情因果事实已变化")));
  }

  // 盲审匿名帧被删除/无法读取。
  {
    const f = await freshReview();
    const row = get<{ mapping_json: string }>("SELECT mapping_json FROM blind_audience_reviews WHERE id=?", f.review.id)!;
    const mapping = JSON.parse(row.mapping_json) as { framePaths: Array<{ path: string }> };
    assert.ok(mapping.framePaths.length > 0);
    const framePath = mapping.framePaths[0]!.path;
    assert.ok(existsSync(framePath));
    rmSync(framePath, { force: true });
    const changed = blind.getBlindAudienceReview(f.review.id)!;
    assert.equal(changed.stale, true);
    assert.ok(changed.staleReasons.some((reason) => reason.includes("无法读取或已丢失")));
    assert.throws(
      () => blind.submitBlindRetelling(f.review.id, { sequenceSummary: "失效后不能继续" }),
      (error: unknown) => (error as { code?: string }).code === "BLIND_REVIEW_STALE",
    );
  }
});

test("第二步明确仅为字词初筛、缺资料谨慎，有意悬念不标漏戏且不自动生成因果计划", async () => {
  const { drama, episode } = freshEpisode({
    sourceScript: "她想要找回玉佩。\n她最终发现玉佩在盒子里。",
    synopsis: "寻找玉佩",
  });
  const { shot } = addPrevisShot({
    episodeId: episode.id, dramaId: drama.id, code: "SH001", durationMs: 8000,
    spec: {},
  });
  const savedPlan = saveEpisodeCausalityPlan(episode.id, {
    version: 1,
    scenes: [{ id: "scene-1", order: 1, title: "房间", summary: "寻找玉佩", shotCodes: ["SH001"] }],
    nodes: [
      {
        id: "node-fact", kind: "fact", character: "她", summary: "她想要找回玉佩",
        sourceQuote: "她想要找回玉佩",
        cues: [{ shotCode: "SH001", startSec: 0, endSec: 3, evidence: "她在房间里翻找玉佩" }],
        prerequisites: [],
      },
      {
        id: "node-suspense", kind: "suspense", summary: "玉佩下落暂不揭晓",
        cues: [{ shotCode: "SH001", startSec: 4, endSec: 6, evidence: "画面停在关闭的盒子" }],
        prerequisites: [], intentionalSuspense: true, suspenseReason: "故意留到下一集揭示",
      },
    ],
    derived: false, needsReview: false, warnings: [],
  }, { confirm: true });
  assert.equal(savedPlan.status, "confirmed");
  assert.equal(shot.code, "SH001");

  const review = await blind.createBlindAudienceReview(episode.id, { mode: "previs", runStep1: false });
  const withRetelling = blind.submitBlindRetelling(review.id, {
    sequenceSummary: "画面里有人走过，然后停下来，看不出别的事情。",
    motives: [],
    confusions: [{ description: "不知道玉佩在哪里", timeMs: 5000 }],
  });
  const compared = blind.compareBlindAudienceReview(withRetelling.id);
  const comparison = compared.comparison!;
  assert.equal(comparison.screeningOnly, true);
  assert.ok(comparison.caveat.includes("初筛"));
  assert.ok(comparison.caveat.includes("不构成语义理解证明"));
  assert.ok(comparison.caveat.includes("字词未命中不能单独证明漏戏"));
  assert.ok(comparison.caveat.includes("原剧本与已确认因果计划可用"));
  assert.equal(comparison.intentionalAmbiguities.length, 1);
  assert.equal(comparison.intentionalAmbiguities[0]!.nodeId, "node-suspense");
  assert.equal(comparison.intentionalAmbiguities[0]!.kind, "intentional-ambiguity");
  assert.equal(comparison.missedFacts.some((fact) => fact.nodeId === "node-suspense"), false, "有意悬念不能计入遗漏");
  assert.equal(
    comparison.issues.some((issue) => issue.nodeId === "node-suspense" && issue.kind === "missing-beat"),
    false,
    "有意悬念不能标漏戏",
  );
  const factIssue = comparison.issues.find((issue) => issue.nodeId === "node-fact" && issue.kind === "missing-beat");
  assert.ok(factIssue, "低字词重合只应产生待人工复核的初筛问题");
  assert.ok(factIssue!.description.includes("初筛"));
  assert.ok(factIssue!.description.includes("不是语义理解证明"));
  assert.ok(comparison.limitations?.some((item) => item.includes("正式片") || item.includes("第一步")));

  // 缺资料：无原剧本、无已确认因果计划时谨慎处理，不自动派生污染，不硬判漏戏。
  const missing = freshEpisode();
  addPrevisShot({ episodeId: missing.episode.id, dramaId: missing.drama.id, code: "SH001", spec: {} });
  const missingReview = await blind.createBlindAudienceReview(missing.episode.id, { mode: "previs", runStep1: false });
  assert.equal(get("SELECT id FROM episode_causality_plans WHERE episode_id=?", missing.episode.id), undefined);
  const missingWithRetelling = blind.submitBlindRetelling(missingReview.id, {
    sequenceSummary: "有人走过。", motives: [], confusions: [{ description: "不知道发生了什么", timeMs: 1000 }],
  });
  const missingCompared = blind.compareBlindAudienceReview(missingWithRetelling.id);
  const missingComparison = missingCompared.comparison!;
  assert.equal(missingComparison.screeningOnly, true);
  assert.equal(missingComparison.understandingScore, 0);
  assert.equal(missingComparison.missedFacts.length, 0, "缺资料时不硬判遗漏");
  assert.equal(missingComparison.issues.some((issue) => issue.kind === "missing-beat"), false);
  assert.ok(missingComparison.caveat.includes("资料不完整"));
  assert.ok(missingComparison.limitations?.some((item) => item.includes("缺少原剧本")));
  assert.ok(missingComparison.limitations?.some((item) => item.includes("因果计划未确认")));
  const missingConfusion = missingComparison.issues.find((issue) => issue.kind === "unintentional-ambiguity");
  assert.ok(missingConfusion);
  assert.ok(missingConfusion!.description.includes("资料不完整"));
  assert.equal(get("SELECT id FROM episode_causality_plans WHERE episode_id=?", missing.episode.id), undefined, "第二步不得自动派生/写入因果计划");

  // 仅按字词初筛事实时也不会把现有公开字段改坏。
  assert.equal(all("SELECT id FROM blind_audience_reviews WHERE episode_id=?", episode.id).length, 1);
});

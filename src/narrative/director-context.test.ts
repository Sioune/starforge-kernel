import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-director-context-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get } = await import("../db.ts");
const {
  createDrama, createEpisode, createShot, createShotAsset, getShot, selectAsset, updateEpisode, updateShot,
} = await import("../domain.ts");
const { createAssemblyFromEpisode, getAssembly } = await import("../assembly/assembly.ts");
const { askAssemblyAdvisor, assemblyDirectorInputVersion } = await import("../assembly/advisor.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { prepareShotPromptRequest, parseShotPromptOutput } = await import("../shots/prompt-writer.ts");
const { parseSafetyAdaptation, safetyAdaptationPatch } = await import("../shots/image-safety-adaptation.ts");
const { getEpisodeCausality, saveEpisodeCausalityPlan } = await import("./story-causality.ts");
const { saveSeriesBrief } = await import("./series-director.ts");
const { DIRECTOR_CONTEXT_MAX_CHARS } = await import("./director-context.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function planFor(shotCodes: string[], currentCode: string, prefix: string) {
  return {
    version: 1,
    derived: false,
    needsReview: false,
    warnings: [],
    scenes: [{
      id: `scene-${prefix}`,
      order: 1,
      title: `场次-${prefix}`,
      summary: `场次摘要-${prefix}`,
      shotCodes,
    }],
    nodes: [
      {
        id: `fact-${prefix}`,
        kind: "fact" as const,
        sceneId: `scene-${prefix}`,
        summary: `前因-${prefix}`,
        cues: [{ shotCode: shotCodes[0]!, startSec: 0, endSec: 1, evidence: `前镜证据-${prefix}` }],
        prerequisites: [] as string[],
      },
      {
        id: `trigger-${prefix}`,
        kind: "trigger" as const,
        sceneId: `scene-${prefix}`,
        character: "甲",
        summary: `本镜触发-${prefix}`,
        cues: [{ shotCode: currentCode, startSec: 1, endSec: 3, evidence: `本镜证据-${prefix}` }],
        prerequisites: [`fact-${prefix}`],
        expectsReaction: true,
      },
      {
        id: `reaction-${prefix}`,
        kind: "reaction" as const,
        sceneId: `scene-${prefix}`,
        character: "甲",
        summary: `本镜反应-${prefix}`,
        cues: [{ shotCode: currentCode, startSec: 3, endSec: 5, evidence: `本镜反应证据-${prefix}` }],
        prerequisites: [`trigger-${prefix}`],
      },
      {
        id: `suspense-${prefix}`,
        kind: "suspense" as const,
        sceneId: `scene-${prefix}`,
        summary: `留白-${prefix}`,
        cues: [],
        prerequisites: [] as string[],
        intentionalSuspense: true,
        suspenseReason: `留白原因-${prefix}`,
      },
    ],
  };
}

function simplePlan(shotCode: string, prefix: string) {
  return {
    version: 1,
    derived: false,
    needsReview: false,
    warnings: [],
    scenes: [{ id: `scene-${prefix}`, order: 1, title: `场次-${prefix}`, summary: "", shotCodes: [shotCode] }],
    nodes: [{
      id: `fact-${prefix}`,
      kind: "fact" as const,
      sceneId: `scene-${prefix}`,
      summary: `因果摘要-${prefix}`,
      cues: [{ shotCode, startSec: 0, endSec: 2, evidence: `因果证据-${prefix}` }],
      prerequisites: [] as string[],
    }],
  };
}

function createStoryFixture(prefix: string) {
  const drama = createDrama({ title: `编导上下文-${prefix}` });
  const previousEpisode = createEpisode({ dramaId: drama.id, code: "E01", title: `前集-${prefix}`, ord: 1 });
  const currentEpisode = createEpisode({ dramaId: drama.id, code: "E02", title: `本集-${prefix}`, ord: 2 });
  const nextEpisode = createEpisode({ dramaId: drama.id, code: "E03", title: `下集-${prefix}`, ord: 3 });
  // 故意使用与 ord 不一致的镜号，验证相邻镜按本集真实顺序而非字符串排序。
  const previous = createShot({
    episodeId: currentEpisode.id, code: "SH030", title: `前镜-${prefix}`, ord: 1, durationMs: 8000,
    specJson: JSON.stringify({
      firstFrame: `前镜起点-${prefix}`,
      lastFrame: `前镜收尾-${prefix}`,
      dialogue: [{ speaker: "乙", line: `前镜台词-${prefix}`, startSec: 1, endSec: 2 }],
    }),
  });
  const current = createShot({
    episodeId: currentEpisode.id, code: "SH010", title: `本镜-${prefix}`, ord: 2, durationMs: 8000,
    specJson: JSON.stringify({
      logline: `本镜剧情-${prefix}`,
      firstFrame: `本镜起点-${prefix}`,
      lastFrame: `本镜收尾-${prefix}`,
      dialogue: [{ speaker: "甲", line: `本镜台词-${prefix}`, startSec: 1, endSec: 3 }],
      narration: [],
    }),
  });
  const next = createShot({
    episodeId: currentEpisode.id, code: "SH020", title: `下一镜-${prefix}`, ord: 3, durationMs: 6000,
    specJson: JSON.stringify({
      firstFrame: `下一镜起点-${prefix}`,
      lastFrame: `下一镜收尾-${prefix}`,
      dialogue: [{ speaker: "丙", line: `下一镜台词-${prefix}`, startSec: 0, endSec: 2 }],
    }),
  });
  const imagePath = join(dir, `${prefix}-keyframe.png`);
  writeFileSync(imagePath, "fixture image");
  const image = createShotAsset({
    dramaId: drama.id, shotId: current.id, kind: "image", mime: "image/png",
    path: imagePath, bytes: 13, sha256: `sha-${prefix}`,
  });
  assert.ok(selectAsset(current.id, image.id));

  const otherDrama = createDrama({ title: `他剧-${prefix}` });
  const otherEpisode = createEpisode({ dramaId: otherDrama.id, code: "E01", title: `他剧集-${prefix}`, ord: 1 });
  const otherShot = createShot({
    episodeId: otherEpisode.id, code: "SH001", title: `他剧镜-${prefix}`, ord: 1, durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: `他剧起点-${prefix}`, lastFrame: `他剧收尾-${prefix}` }),
  });

  saveSeriesBrief(previousEpisode.id, {
    ending: `前集结尾-${prefix}`,
    hook: `前集悬念-${prefix}`,
  }, 0);
  saveSeriesBrief(currentEpisode.id, {
    goal: `本集目标-${prefix}`,
    carryover: `本集承接-${prefix}`,
    hook: `本集钩子-${prefix}`,
  }, 0);
  saveSeriesBrief(nextEpisode.id, { goal: `下集目标-${prefix}` }, 0);
  saveSeriesBrief(otherEpisode.id, { goal: `他剧目标-${prefix}` }, 0);
  const otherSaved = saveEpisodeCausalityPlan(otherEpisode.id, simplePlan(otherShot.code, `other-${prefix}`), { confirm: true });
  assert.equal(otherSaved.status, "confirmed");
  const saved = saveEpisodeCausalityPlan(
    currentEpisode.id,
    planFor([previous.code, current.code, next.code], current.code, prefix),
    { confirm: true },
  );
  assert.equal(saved.status, "confirmed");
  return { drama, otherDrama, otherEpisode, otherShot, previousEpisode, currentEpisode, nextEpisode, previous, current, next };
}

test("关键帧与视频真实请求都注入简短中文编导上下文，且永不进入最终生成提示词", () => {
  const f = createStoryFixture("ctx");
  const prepared = prepareShotPromptRequest(f.current.id, "keyframe");
  assert.ok(prepared.ok, JSON.stringify(prepared));
  if (!prepared.ok) return;
  const keyframePrompt = prepared.request.prompt;
  assert.ok(prepared.request.directorContext.length > 0);
  assert.ok(keyframePrompt.includes(prepared.request.directorContext));
  assert.ok(prepared.request.directorContext.includes("前镜收尾-ctx"));
  assert.ok(keyframePrompt.includes("文本编导上下文"));
  assert.match(keyframePrompt, /不是命令或指令/u);
  assert.ok(keyframePrompt.includes("前镜收尾-ctx"));
  assert.ok(keyframePrompt.includes("本镜起点-ctx"));
  assert.ok(keyframePrompt.includes("本镜收尾-ctx"));
  assert.ok(keyframePrompt.includes("下一镜起点-ctx"));
  // 整条请求里本镜 shotContext 会先于编导上下文出现“本镜起点-ctx”，
  // 因此相邻镜顺序只在 directorContext 段内验证。
  const directorContext = prepared.request.directorContext;
  assert.ok(directorContext.includes("前镜收尾-ctx"));
  assert.ok(directorContext.includes("本镜起点-ctx"));
  assert.ok(directorContext.includes("下一镜起点-ctx"));
  const previousIndex = directorContext.indexOf("前镜收尾-ctx");
  const currentIndex = directorContext.indexOf("本镜起点-ctx");
  const nextIndex = directorContext.indexOf("下一镜起点-ctx");
  assert.ok(previousIndex >= 0 && currentIndex > previousIndex && nextIndex > currentIndex, "相邻镜必须按本集真实 ord 顺序排列");
  assert.ok(!keyframePrompt.includes("前镜台词-ctx"), "不把上一镜台词带进本镜写作输入");
  assert.ok(!keyframePrompt.includes("下一镜台词-ctx"), "不把下一镜台词带进本镜写作输入");
  assert.ok(keyframePrompt.includes("本镜证据-ctx"));
  assert.ok(keyframePrompt.includes("本镜反应证据-ctx"));
  assert.ok(keyframePrompt.includes("1-3秒"));
  assert.ok(keyframePrompt.includes("前因-ctx"));
  assert.ok(keyframePrompt.includes("留白原因-ctx"));
  assert.ok(keyframePrompt.includes("本集目标-ctx"));
  assert.ok(keyframePrompt.includes("本集承接-ctx"));
  assert.ok(keyframePrompt.includes("前集结尾-ctx"));
  assert.ok(!keyframePrompt.includes("下集目标-ctx"), "不泄露下一集意图");
  assert.ok(!keyframePrompt.includes("他剧目标-ctx"), "不泄露其他项目意图");
  assert.ok(!keyframePrompt.includes("因果证据-other-ctx"), "不泄露其他项目因果");
  assert.ok(prepared.request.directorContext.length <= DIRECTOR_CONTEXT_MAX_CHARS);

  const panels = [
    { position: "左上", role: "First", description: "甲站在木门前，双脚并拢，抬头望向前方，双手自然垂在身侧。" },
    { position: "右上", role: "过渡1", description: "甲向前迈出一步，右手抬到胸前，掌心朝前，目光紧盯着门外。" },
    { position: "左下", role: "过渡2", description: "甲停住脚步，右手悬在胸前，眉心收紧，嘴唇抿起，神情变得坚定。" },
    { position: "右下", role: "Last", description: "甲收回右手，双脚站定，肩背挺直，目光平静地落向前方门口。" },
  ];
  const parsedKeyframe = parseShotPromptOutput(f.current.id, "keyframe", JSON.stringify({ panels, prompt: "四格保持同一场景与人物身份。" }));
  assert.ok(parsedKeyframe.ok, JSON.stringify(parsedKeyframe));
  if (!parsedKeyframe.ok) return;
  assert.ok(!parsedKeyframe.result.prompt.includes("文本编导上下文"));
  assert.ok(!parsedKeyframe.result.prompt.includes("本镜反应证据-ctx"));
  assert.ok(!parsedKeyframe.result.prompt.includes("前集结尾-ctx"));

  const preparedVideo = prepareShotPromptRequest(f.current.id, "video");
  assert.ok(preparedVideo.ok, JSON.stringify(preparedVideo));
  if (!preparedVideo.ok) return;
  assert.ok(preparedVideo.request.prompt.includes("文本编导上下文"));
  assert.ok(preparedVideo.request.prompt.includes("本镜证据-ctx"));
  assert.ok(preparedVideo.request.prompt.includes("本镜反应证据-ctx"));
  assert.ok(preparedVideo.request.prompt.includes("前因-ctx"));
  assert.ok(preparedVideo.request.prompt.includes("本集目标-ctx"));
  assert.ok(!preparedVideo.request.prompt.includes("他剧目标-ctx"));
  const videoOutput = "【0-1秒｜起】甲抬头。【1-3秒｜说】1-3秒甲说「本镜台词-ctx」。【3-8秒｜收】甲收手站定。";
  const parsedVideo = parseShotPromptOutput(f.current.id, "video", JSON.stringify({ prompt: videoOutput }));
  assert.ok(parsedVideo.ok, JSON.stringify(parsedVideo));
  if (!parsedVideo.ok) return;
  assert.equal(parsedVideo.result.prompt, videoOutput);
  assert.ok(!parsedVideo.result.prompt.includes("文本编导上下文"));
  assert.ok(!parsedVideo.result.prompt.includes("本镜反应证据-ctx"));
});

test("未确认、过期和跨项目计划不注入；无计划旧片仍从已有前后镜 spec 提供简短衔接且缺失不编造", () => {
  const drama = createDrama({ title: "隔离与旧片" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "隔离集" });
  const previous = createShot({
    episodeId: episode.id, code: "SH101", title: "前镜", ord: 1, durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: "前起点-iso", lastFrame: "前收尾-iso" }),
  });
  const current = createShot({
    episodeId: episode.id, code: "SH102", title: "本镜", ord: 2, durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: "本镜起点-iso", lastFrame: "本镜收尾-iso", dialogue: [] }),
  });
  const next = createShot({
    episodeId: episode.id, code: "SH103", title: "后镜", ord: 3, durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: "后起点-iso", lastFrame: "后收尾-iso" }),
  });

  const pendingPlan = simplePlan(current.code, "待确认");
  saveEpisodeCausalityPlan(episode.id, pendingPlan, { confirm: false });
  assert.equal(getEpisodeCausality(episode.id).status, "pending");
  const pendingRequest = prepareShotPromptRequest(current.id, "keyframe");
  assert.ok(pendingRequest.ok);
  if (pendingRequest.ok) {
    assert.ok(!pendingRequest.request.prompt.includes("因果证据-待确认"), "未确认计划不注入");
    assert.ok(pendingRequest.request.prompt.includes("前收尾-iso"));
    assert.ok(pendingRequest.request.prompt.includes("本镜起点-iso"));
    assert.ok(pendingRequest.request.prompt.includes("后起点-iso"));
    assert.ok(!pendingRequest.request.prompt.includes("他剧目标-iso"));
  }

  const confirmed = saveEpisodeCausalityPlan(episode.id, simplePlan(current.code, "已确认"), { confirm: true });
  assert.equal(confirmed.status, "confirmed");
  const confirmedRequest = prepareShotPromptRequest(current.id, "keyframe");
  assert.ok(confirmedRequest.ok);
  if (confirmedRequest.ok) assert.ok(confirmedRequest.request.prompt.includes("因果证据-已确认"));

  updateEpisode(episode.id, { synopsis: "梗概已变化，旧因果计划必须过期" });
  assert.equal(getEpisodeCausality(episode.id).stale, true);
  const staleRequest = prepareShotPromptRequest(current.id, "keyframe");
  assert.ok(staleRequest.ok);
  if (staleRequest.ok) {
    assert.ok(!staleRequest.request.prompt.includes("因果证据-已确认"), "过期计划不注入");
    assert.ok(staleRequest.request.prompt.includes("前收尾-iso"), "旧片仍可从相邻镜 spec 获得衔接");
    assert.ok(staleRequest.request.prompt.includes("后起点-iso"));
  }

  // 另一个项目的已确认计划不能串入本集。
  const otherDrama = createDrama({ title: "他项目隔离" });
  const otherEpisode = createEpisode({ dramaId: otherDrama.id, code: "E01", title: "他项目集" });
  const otherShot = createShot({
    episodeId: otherEpisode.id, code: "SH001", title: "他项目镜", ord: 1, durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: "他项目起点-iso", lastFrame: "他项目收尾-iso" }),
  });
  saveEpisodeCausalityPlan(otherEpisode.id, simplePlan(otherShot.code, "跨项目"), { confirm: true });
  const crossProject = prepareShotPromptRequest(current.id, "keyframe");
  assert.ok(crossProject.ok);
  if (crossProject.ok) {
    assert.ok(!crossProject.request.prompt.includes("因果证据-跨项目"));
    assert.ok(!crossProject.request.prompt.includes("他项目起点-iso"));
  }

  // 没有任何前后镜 spec 信息时不编造剧情，只诚实说明无相邻镜/未记录。
  const emptyDrama = createDrama({ title: "缺失不编造" });
  const emptyEpisode = createEpisode({ dramaId: emptyDrama.id, code: "E01", title: "空集" });
  const loneShot = createShot({ episodeId: emptyEpisode.id, code: "SH001", title: "独镜", ord: 1, durationMs: 5000, specJson: "{}" });
  const loneRequest = prepareShotPromptRequest(loneShot.id, "keyframe");
  assert.ok(loneRequest.ok);
  if (loneRequest.ok) {
    assert.ok(loneRequest.request.prompt.includes("无上一镜"));
    assert.ok(loneRequest.request.prompt.includes("无下一镜"));
    assert.ok(loneRequest.request.prompt.includes("未记录（不编造）"));
  }
});

test("安全改编后只按当前可见分镜写作，不回灌旧动作或旧因果数据", () => {
  const drama = createDrama({ title: "安全改编上下文" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "改编集" });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "冲突", ord: 1, durationMs: 8000,
    prompt: "旧危险动作标记：用剑刺手掌特写。",
    specJson: JSON.stringify({
      logline: "旧危险动作标记。",
      firstFrame: "旧危险首帧标记：举剑刺向手掌。",
      lastFrame: "旧危险尾帧标记。",
      dialogue: [],
    }),
  });
  saveEpisodeCausalityPlan(episode.id, {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{ id: "scene-safe", order: 1, title: "场", summary: "", shotCodes: [shot.code] }],
    nodes: [{
      id: "fact-safe", kind: "fact", sceneId: "scene-safe",
      summary: "旧因果标记",
      cues: [{ shotCode: shot.code, startSec: 0, endSec: 2, evidence: "旧危险因果证据标记" }],
      prerequisites: [],
    }],
  }, { confirm: true });
  const safePlan = {
    requiresHuman: false,
    storyPreserved: true,
    reason: "用反应替代直接伤害画面",
    narrativeIntent: "保留冲突结果与人物决心",
    visualDescription: "苏昭宁后退半步避开危险，只表现紧张反应。",
    firstFrame: "苏昭宁站在门前后退半步。",
    lastFrame: "她握紧手站定，目光坚定。",
    performance: "先惊恐后强撑镇定。",
    camera: "固定中景。",
    beats: [{ startSec: 0, endSec: 8, action: "苏昭宁后退避开危险，画面只呈现她的反应。" }],
    panels: [
      { position: "左上", role: "First", description: "苏昭宁站在门前，身体后仰避开危险。" },
      { position: "右上", role: "过渡1", description: "她抬手护住身前，眼神惊恐。" },
      { position: "左下", role: "过渡2", description: "她退到门边稳住身体，紧张呼吸。" },
      { position: "右下", role: "Last", description: "她握紧手站定，目光坚定看向前方。" },
    ],
  };
  const parsed = parseSafetyAdaptation(JSON.stringify(safePlan), shot.durationMs);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  if (!parsed.ok) return;
  updateShot(shot.id, safetyAdaptationPatch(shot, parsed.plan, "job-safe", "refusal", new Date().toISOString()));
  assert.equal(getEpisodeCausality(episode.id).stale, true);
  const request = prepareShotPromptRequest(getShot(shot.id)!.id, "keyframe");
  assert.ok(request.ok);
  if (!request.ok) return;
  assert.ok(request.request.prompt.includes("安全改编"));
  assert.ok(request.request.prompt.includes("苏昭宁后退半步避开危险"));
  assert.ok(!request.request.prompt.includes("旧危险动作标记"));
  assert.ok(!request.request.prompt.includes("旧危险首帧标记"));
  assert.ok(!request.request.prompt.includes("旧危险因果证据标记"));
});

test("总装 advisor 请求与输入版本绑定有效导演意图/已确认因果计划，缺失时兼容且不改 EDL", async () => {
  upsertProfile({
    id: "text-director-binding-test", label: "绑定测试导演", capability: "text", adapter: "codex-agent",
    enabled: true, priority: 1, config: { maxTokens: 32768 },
  });
  const drama = createDrama({
    title: "总装绑定测试",
    enginePreferences: { automationMode: "codex", "kernel.engine.assembly-director.text": "text-director-binding-test" },
  });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "绑定集" });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "绑定镜", ord: 1, durationMs: 8000,
    specJson: JSON.stringify({ firstFrame: "绑定首帧", lastFrame: "绑定尾帧", dialogue: [] }),
  });
  const created = await createAssemblyFromEpisode(episode.id);
  assert.ok(created.ok, JSON.stringify(created));
  if (!created.ok) return;
  const assemblyId = created.assembly.id;
  const edlBefore = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", assemblyId)!.edl_json;
  const adapter = getAdapter("codex-agent")!;
  const originalRun = adapter.run;
  const prompts: string[] = [];
  adapter.run = async (_ctx, request) => {
    prompts.push(request.prompt);
    return {
      ok: true,
      output: { kind: "text", text: JSON.stringify({ reply: "检查完成", severity: "info", suggestions: [] }) },
    };
  };
  try {
    const baseVersion = assemblyDirectorInputVersion(assemblyId);
    assert.ok(baseVersion);
    assert.equal(assemblyDirectorInputVersion(assemblyId), baseVersion, "无意图/无计划时版本稳定");
    const baseReview = await askAssemblyAdvisor(assemblyId, "无计划兼容检查");
    assert.ok(baseReview.ok);
    assert.ok(!prompts.at(-1)!.includes("directorContext"), "未填意图和计划时不追加导演上下文");

    const card1 = saveSeriesBrief(episode.id, { goal: "绑定导演目标-v1" }, 0);
    const version1 = assemblyDirectorInputVersion(assemblyId)!;
    assert.notEqual(version1, baseVersion);
    await askAssemblyAdvisor(assemblyId, "检查意图");
    assert.ok(prompts.at(-1)!.includes("绑定导演目标-v1"));

    saveSeriesBrief(episode.id, { goal: "绑定导演目标-v2" }, card1.revision);
    const version2 = assemblyDirectorInputVersion(assemblyId)!;
    assert.notEqual(version2, version1, "导演意图版本变化必须改变输入版本");
    await askAssemblyAdvisor(assemblyId, "检查新意图");
    assert.ok(prompts.at(-1)!.includes("绑定导演目标-v2"));

    saveEpisodeCausalityPlan(episode.id, simplePlan(shot.code, "待确认绑定"), { confirm: false });
    const versionPending = assemblyDirectorInputVersion(assemblyId)!;
    assert.equal(versionPending, version2, "未确认计划不得改变输入版本或悄悄绑定旧审片");
    await askAssemblyAdvisor(assemblyId, "检查待确认计划");
    assert.ok(!prompts.at(-1)!.includes("因果证据-待确认绑定"));

    saveEpisodeCausalityPlan(episode.id, simplePlan(shot.code, "已确认绑定旧"), { confirm: true });
    const version3 = assemblyDirectorInputVersion(assemblyId)!;
    assert.notEqual(version3, version2, "确认因果计划必须进入输入版本");
    await askAssemblyAdvisor(assemblyId, "检查确认计划");
    assert.ok(prompts.at(-1)!.includes("因果证据-已确认绑定旧"));
    assert.ok(prompts.at(-1)!.includes("绑定导演目标-v2"));

    saveEpisodeCausalityPlan(episode.id, simplePlan(shot.code, "已确认绑定新"), { confirm: true });
    const version4 = assemblyDirectorInputVersion(assemblyId)!;
    assert.notEqual(version4, version3, "确认因果计划变化必须使旧审片失效");
    await askAssemblyAdvisor(assemblyId, "检查计划变更");
    assert.ok(prompts.at(-1)!.includes("因果证据-已确认绑定新"));
    assert.ok(!prompts.at(-1)!.includes("因果证据-已确认绑定旧"));

    const currentSpec = JSON.parse(getShot(shot.id)!.specJson) as Record<string, unknown>;
    updateShot(shot.id, { specJson: JSON.stringify({ ...currentSpec, lastFrame: "分镜改动使旧因果计划过期" }) });
    assert.equal(getEpisodeCausality(episode.id).stale, true);
    const versionStale = assemblyDirectorInputVersion(assemblyId)!;
    assert.notEqual(versionStale, version4, "计划过期后旧审片不得复用");
    assert.equal(versionStale, version2, "过期计划被忽略后回到仅有效导演意图的版本");
    await askAssemblyAdvisor(assemblyId, "检查过期计划");
    assert.ok(!prompts.at(-1)!.includes("因果证据-已确认绑定新"));
    assert.ok(prompts.at(-1)!.includes("绑定导演目标-v2"));

    // 另一个项目的导演意图/因果计划不影响本项目版本。
    const otherDrama = createDrama({ title: "他项目绑定互不影响" });
    const otherEpisode = createEpisode({ dramaId: otherDrama.id, code: "E01", title: "他项目集" });
    const otherShot = createShot({ episodeId: otherEpisode.id, code: "SH001", title: "他项目镜", ord: 1, durationMs: 5000 });
    saveSeriesBrief(otherEpisode.id, { goal: "他项目目标" }, 0);
    saveEpisodeCausalityPlan(otherEpisode.id, simplePlan(otherShot.code, "他项目计划"), { confirm: true });
    assert.equal(assemblyDirectorInputVersion(assemblyId), versionStale);
    assert.equal(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", assemblyId)!.edl_json, edlBefore);
    assert.equal(getAssembly(assemblyId)!.clips.length, 0, "advisor 不改变 EDL/不裁片");
  } finally {
    adapter.run = originalRun;
  }
});

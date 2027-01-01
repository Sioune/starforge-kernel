import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-story-causality-"));
process.env.KERNEL_DATA_DIR = dir;
const { db } = await import("../db.ts");
const { createDrama, createEpisode, createShot, listShots, updateEpisode, updateShot } = await import("../domain.ts");
const {
  causalityShotsHash, deriveCausalityPlanFromShots, deriveEpisodeCausalityPlan, getEpisodeCausality, reviseCausalitySegment,
  saveEpisodeCausalityPlan, validateCausalityPlan, extractSourceDialogueLines,
} = await import("./story-causality.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const script = [
  "【场次一 · 金殿】",
  "功臣之女：我父亲救过陛下的命，求陛下开恩。",
  "太子：所以，更不能留他。",
  "她放弃申辩，握紧玉佩，转身退下。",
  "【场次二 · 东宫】",
  "旁白：这一次，东宫的毒酒已经备好。",
].join("\n");

function fixture() {
  const drama = createDrama({ title: "因果测试" });
  const episode = createEpisode({
    dramaId: drama.id, title: "功臣之女", synopsis: "功臣之女拿父亲救主之功辩白，太子拒绝，她放弃申辩。",
    sourceScript: script,
  });
  const s1 = createShot({
    episodeId: episode.id, code: "SH001", title: "殿前辩白", durationMs: 8000,
    specJson: JSON.stringify({
      logline: "功臣之女拿父亲救主之功向太子辩白。",
      firstFrame: "功臣之女跪在金殿中央，抬头看向太子。",
      beats: [{ startSec: 0, endSec: 5, action: "功臣之女抬手指向殿外，声音发颤地陈述父亲救主之功。" }],
      performance: "她强压恐惧，试图用父亲的功劳换一条生路。",
      lastFrame: "太子在御阶上冷冷俯视她。",
      dialogue: [{ speaker: "功臣之女", line: "我父亲救过陛下的命，求陛下开恩。", startSec: 1, endSec: 5 }],
      narration: [],
    }),
  });
  const s2 = createShot({
    episodeId: episode.id, code: "SH002", title: "拒绝与反应", durationMs: 10000,
    specJson: JSON.stringify({
      logline: "太子拒绝，她放弃申辩并握紧玉佩。",
      firstFrame: "太子在御阶上俯视功臣之女。",
      beats: [{ startSec: 0, endSec: 10, action: "太子说出更不能留他的决定，她松开辩解的手握紧玉佩。" }],
      performance: "她眼里的希望熄灭，垂眼握紧玉佩。",
      lastFrame: "她握紧玉佩退下。",
      dialogue: [{ speaker: "太子", line: "所以，更不能留他。", startSec: 1, endSec: 4 }],
      narration: [],
    }),
  });
  const s3 = createShot({
    episodeId: episode.id, code: "SH003", title: "东宫毒酒", durationMs: 6000,
    specJson: JSON.stringify({
      logline: "东宫毒酒已经备好，留下悬念。",
      firstFrame: "东宫案几上一壶酒泛着冷光。",
      beats: [{ startSec: 0, endSec: 6, action: "镜头推近装着毒酒的酒杯，不解释给谁喝。" }],
      performance: "无人出镜。",
      lastFrame: "毒酒杯停在画面中央。",
      dialogue: [],
      narration: [{ line: "这一次，东宫的毒酒已经备好。", startSec: 1, endSec: 5, purpose: "hook" }],
    }),
  });
  return { drama, episode, shots: [s1, s2, s3] };
}

function planFor(f: ReturnType<typeof fixture>) {
  return {
    version: 1,
    derived: false,
    needsReview: false,
    warnings: [],
    scenes: [
      { id: "scene-1", order: 1, title: "金殿辩白", summary: "她以父功辩白，太子拒绝，她放弃申辩。", sourceQuote: "功臣之女：我父亲救过陛下的命，求陛下开恩。", shotCodes: ["SH001", "SH002"] },
      { id: "scene-2", order: 2, title: "东宫毒酒", summary: "毒酒已备好，留下悬念。", sourceQuote: "旁白：这一次，东宫的毒酒已经备好。", shotCodes: ["SH003"] },
    ],
    nodes: [
      {
        id: "goal-1", kind: "goal", sceneId: "scene-1", character: "功臣之女",
        summary: "她拿父亲救主之功为父亲求情", sourceQuote: "我父亲救过陛下的命，求陛下开恩。",
        cues: [{ shotCode: "SH001", startSec: 1, endSec: 5, evidence: "她跪在殿中陈述父亲救主之功，台词「我父亲救过陛下的命，求陛下开恩。」" }],
        prerequisites: [] as string[], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
      },
      {
        id: "trigger-1", kind: "trigger", sceneId: "scene-1", character: "太子",
        summary: "太子回应所以她父亲更不能留", sourceQuote: "太子：所以，更不能留他。",
        cues: [{ shotCode: "SH002", startSec: 1, endSec: 4, evidence: "太子冷声说「所以，更不能留他。」" }],
        prerequisites: ["goal-1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: true,
      },
      {
        id: "reaction-1", kind: "reaction", sceneId: "scene-1", character: "功臣之女",
        summary: "她放弃申辩并握紧玉佩", sourceQuote: "她放弃申辩，握紧玉佩，转身退下。",
        cues: [
          { shotCode: "SH002", startSec: 4, endSec: 9, evidence: "她眼里的希望熄灭，垂眼握紧玉佩退下。" },
        ],
        prerequisites: ["trigger-1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
      },
      {
        id: "outcome-1", kind: "outcome", sceneId: "scene-1", character: "功臣之女",
        summary: "求情失败，她放弃申辩退下", sourceQuote: "她放弃申辩，握紧玉佩，转身退下。",
        cues: [
          { shotCode: "SH002", startSec: 4, endSec: 9, evidence: "她握紧玉佩退下。" },
          { shotCode: "SH003", startSec: 0, endSec: 3, evidence: "切到东宫毒酒，暗示处置已定。" },
        ],
        prerequisites: ["reaction-1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
      },
      {
        id: "suspense-1", kind: "suspense", sceneId: "scene-2",
        summary: "「这一次」是故意不解释的悬念", sourceQuote: "这一次，东宫的毒酒已经备好。",
        cues: [],
        prerequisites: [] as string[], intentionalSuspense: true, suspenseReason: "刻意留白，不说明这一次指哪一次，不能当遗漏。", expectsReaction: false,
      },
    ],
  };
}

test("valid plan passes, intentional suspense is not reported as missing", () => {
  const f = fixture();
  const result = validateCausalityPlan(planFor(f) as never, { shots: f.shots, sourceScript: script });
  assert.deepEqual(result.issues.filter((issue) => issue.severity === "error"), []);
  assert.ok(!result.issues.some((issue) => issue.nodeId === "suspense-1"));
  assert.ok(!result.issues.some((issue) => issue.code === "MISSING_REACTION"));
});

test("deleting her reaction reports MISSING_REACTION located on the decision shot/time", () => {
  const f = fixture();
  const plan = planFor(f);
  plan.nodes = plan.nodes.filter((node) => node.id !== "reaction-1");
  const result = validateCausalityPlan(plan as never, { shots: f.shots, sourceScript: script });
  const issue = result.issues.find((item) => item.code === "MISSING_REACTION");
  assert.ok(issue, "must detect missing visible reaction");
  assert.equal(issue!.nodeId, "trigger-1");
  assert.equal(issue!.shotCode, "SH002");
  assert.equal(issue!.timeSec, 1);
  assert.match(issue!.suggestion ?? "", /反应/);
});

test("effect-before-cause and missing coverage are located per node", () => {
  const f = fixture();
  const plan = planFor(f);
  // Move reaction into SH001 (before decision in SH002) and keep prerequisite.
  const reaction = plan.nodes.find((node) => node.id === "reaction-1")!;
  reaction.cues = [{ shotCode: "SH001", startSec: 0, endSec: 1, evidence: "她提前放弃申辩。" }];
  const reversed = validateCausalityPlan(plan as never, { shots: f.shots, sourceScript: script });
  const early = reversed.issues.find((item) => item.code === "EFFECT_BEFORE_CAUSE");
  assert.ok(early);
  assert.equal(early!.nodeId, "reaction-1");
  assert.equal(early!.shotCode, "SH001");

  const missing = planFor(f);
  missing.nodes.find((node) => node.id === "goal-1")!.cues = [];
  const missingResult = validateCausalityPlan(missing as never, { shots: f.shots, sourceScript: script });
  const absent = missingResult.issues.find((item) => item.code === "MISSING_NODE" && item.nodeId === "goal-1");
  assert.ok(absent);
  assert.equal(absent!.severity, "error");
});

test("review compares original script and original dialogue, not just generated shots", () => {
  const f = fixture();
  // Drop the original line from shot dialogue.
  updateShot(f.shots[0]!.id, { specJson: JSON.stringify({ ...JSON.parse(f.shots[0]!.specJson), dialogue: [] }) });
  const shots = listShots(f.episode.id);
  const plan = planFor(f);
  plan.nodes.find((node) => node.id === "goal-1")!.sourceQuote = "她自己编造的一句原剧本没有的话";
  const result = validateCausalityPlan(plan as never, { shots, sourceScript: script });
  assert.ok(result.issues.some((issue) => issue.code === "ORIGINAL_DIALOGUE_MISSING" && issue.message.includes("我父亲救过陛下的命")));
  assert.ok(result.issues.some((issue) => issue.code === "SOURCE_EVIDENCE_MISMATCH" && issue.nodeId === "goal-1"));
  assert.deepEqual(extractSourceDialogueLines(script), ["我父亲救过陛下的命，求陛下开恩。", "所以，更不能留他。"]);
});

test("legacy episode derives honestly from existing shots as pending review, without fabricating plot", () => {
  const drama = createDrama({ title: "旧片派生" });
  const episode = createEpisode({ dramaId: drama.id, title: "旧集", sourceScript: "对白：甲：旧台词。" });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "旧镜", durationMs: 7000,
    specJson: JSON.stringify({
      logline: "甲在旧镜中说出旧台词。",
      dialogue: [{ speaker: "甲", line: "旧台词。", startSec: 1, endSec: 3 }],
      firstFrame: "甲站在门口。", beats: [{ startSec: 0, endSec: 7, action: "甲开口说出旧台词。" }], lastFrame: "甲转身。",
    }),
  });
  const derived = deriveCausalityPlanFromShots(episode, [shot]);
  assert.equal(derived.derived, true);
  assert.equal(derived.needsReview, true);
  assert.ok(derived.warnings.some((warning) => warning.includes("待核对") || warning.includes("核对")));
  assert.ok(derived.nodes.every((node) => node.derived && node.verification === "pending"));
  assert.ok(derived.nodes.some((node) => node.summary.includes("旧台词。")));
  assert.ok(derived.nodes.every((node) => !node.summary.includes("毒酒") && !node.summary.includes("父亲")));

  const state = deriveEpisodeCausalityPlan(episode.id, { force: true });
  assert.equal(state.derived, true);
  assert.equal(state.status, "pending");
  assert.ok(state.issues.some((issue) => issue.code === "PENDING_REVIEW"));
});

test("persistence, revision invalidation, project isolation and segment-only edits", () => {
  const f = fixture();
  const saved = saveEpisodeCausalityPlan(f.episode.id, planFor(f), { confirm: true });
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.stale, false);
  assert.equal(saved.revision, 1);

  // Another project cannot see or modify this plan by episode isolation.
  const drama2 = createDrama({ title: "隔离项目" });
  const episode2 = createEpisode({ dramaId: drama2.id, title: "隔离集", sourceScript: "无对白。" });
  createShot({ episodeId: episode2.id, code: "SH001", title: "隔离镜", durationMs: 5000, specJson: "{}" });
  const isolated = getEpisodeCausality(episode2.id, { deriveIfMissing: false });
  assert.equal(isolated.status, "missing");
  assert.equal(isolated.derived, false);
  assert.equal(isolated.plan.nodes.length, 0);

  // Editing one segment increments revision but preserves untouched nodes.
  const revised = reviseCausalitySegment(f.episode.id, {
    nodes: [{ id: "reaction-1", summary: "她放弃申辩、握紧玉佩，退后一步。" }],
    confirm: true,
  });
  assert.equal(revised.revision, 2);
  assert.equal(revised.plan.nodes.find((node) => node.id === "reaction-1")!.summary, "她放弃申辩、握紧玉佩，退后一步。");
  assert.equal(revised.plan.nodes.find((node) => node.id === "goal-1")!.summary, "她拿父亲救主之功为父亲求情");
  assert.equal(revised.stale, false);

  // Editing the original script invalidates the confirmed version.
  updateEpisode(f.episode.id, { sourceScript: `${script}\n新增一句。` });
  const stale = getEpisodeCausality(f.episode.id);
  assert.equal(stale.stale, true);
  assert.equal(stale.status, "stale");
  assert.ok(stale.issues.some((issue) => issue.code === "PLAN_STALE"));
});

test("resplit prompt and schema require explicit storyPlan and map model shot indexes", async () => {
  const { buildSystemPrompt, buildUserPrompt, validateResplitPlan } = await import("../import/shot-resplit.ts");
  const source = {
    code: "E01", title: "因果拆镜", synopsis: "她跪在殿中求情，太子拒绝。",
    sourceScript: "【场次一】她跪在殿中向太子求情。太子拒绝后，她不再开口。", durationSec: 10,
  };
  const options = { minSeconds: 10, maxSeconds: 15, targetSeconds: 90, narrativeEnhancement: false };
  for (const prompt of [buildSystemPrompt(options), buildUserPrompt(source, options)]) {
    assert.match(prompt, /storyPlan/);
    assert.match(prompt, /有意留白|故意保留的悬念/);
    assert.match(prompt, /可见反应/);
    assert.match(prompt, /原剧本/);
  }
  const plan = {
    shots: [{
      title: "殿中求情", durationSec: 10, logline: "她在殿中向太子求情。",
      firstFrame: "她跪在金殿中央，抬头看向太子。",
      beats: [{ startSec: 0, endSec: 10, action: "她跪在殿中缓缓开口，向太子陈述父亲救主之功。" }],
      performance: "她强压恐惧，手指慢慢收紧。", camera: "中景固定机位，画面保持殿内轴线。",
      dialogue: [], narration: [], lastFrame: "她低头停在原地，等待太子回应。",
      focusCharacters: [], cognitionTasks: [],
    }],
    storyPlan: {
      version: 1, derived: false, needsReview: false, warnings: [],
      scenes: [{ id: "s1", order: 1, title: "金殿", summary: "她在殿中求情。", sourceQuote: "她跪在殿中向太子求情。", shotCodes: ["1"] }],
      nodes: [
        {
          id: "n1", kind: "fact", sceneId: "s1", character: "她",
          summary: "她跪在殿中向太子求情", sourceQuote: "她跪在殿中向太子求情。",
          cues: [{ shotCode: "1", startSec: 0, endSec: 5, evidence: "她跪地陈述" }],
          prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
        },
        {
          id: "sp1", kind: "suspense", sceneId: "s1",
          summary: "她不再开口是故意留白", sourceQuote: "她不再开口。",
          cues: [], prerequisites: [], intentionalSuspense: true, suspenseReason: "刻意悬念", expectsReaction: false,
        },
      ],
    },
  };
  const validation = validateResplitPlan(plan, options, source);
  assert.deepEqual(validation.problems, []);
  assert.ok(validation.storyPlan);
  assert.equal(validation.storyPlan!.nodes[0]!.cues[0]!.shotCode, "SH001");
  assert.ok(!validation.advisories.some((issue) => issue.includes("故意留白") || issue.includes("sp1")));
});

test("manual shot changes and re-split invalidate stored causality plan", () => {
  const f = fixture();
  saveEpisodeCausalityPlan(f.episode.id, planFor(f), { confirm: true });
  assert.equal(getEpisodeCausality(f.episode.id).stale, false);
  updateShot(f.shots[1]!.id, { title: "被手工改写的镜" });
  const stale = getEpisodeCausality(f.episode.id);
  assert.equal(stale.stale, true);
  assert.ok(stale.staleReasons.some((reason) => reason.includes("分镜")));
  // Explicit save re-binds current shots hash.
  const rebound = saveEpisodeCausalityPlan(f.episode.id, planFor(f), { confirm: true });
  assert.equal(rebound.stale, false);
});

function clonePlan<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("deleting the jade-grip cue or using blank/invalid reaction evidence reports MISSING_REACTION", () => {
  const f = fixture();
  // 1) 真实反例：删掉唯一承载“握紧玉佩”的反应 cue。
  const removedCue = planFor(f);
  const reaction = removedCue.nodes.find((node) => node.id === "reaction-1")!;
  assert.ok(reaction.cues.some((cue) => cue.evidence.includes("握紧玉佩")));
  reaction.cues = reaction.cues.filter((cue) => !cue.evidence.includes("握紧玉佩"));
  const removedResult = validateCausalityPlan(removedCue as never, { shots: f.shots, sourceScript: script });
  assert.ok(removedResult.issues.some((issue) =>
    issue.code === "MISSING_REACTION" && issue.severity === "error" && issue.nodeId === "trigger-1"));

  // 2) 空白、缺镜、超时、倒序、零长都不能充当有效反应依据。
  const badCues: Array<{ label: string; cue: { shotCode: string; startSec: number; endSec: number; evidence: string } }> = [
    { label: "空白证据", cue: { shotCode: "SH002", startSec: 4, endSec: 9, evidence: "   " } },
    { label: "缺镜", cue: { shotCode: "SH999", startSec: 4, endSec: 9, evidence: "她握紧玉佩。", } },
    { label: "超时", cue: { shotCode: "SH002", startSec: 4, endSec: 99, evidence: "她握紧玉佩。" } },
    { label: "倒序", cue: { shotCode: "SH002", startSec: 9, endSec: 4, evidence: "她握紧玉佩。" } },
    { label: "零长", cue: { shotCode: "SH002", startSec: 4, endSec: 4, evidence: "她握紧玉佩。" } },
  ];
  for (const item of badCues) {
    const plan = planFor(f);
    plan.nodes.find((node) => node.id === "reaction-1")!.cues = [item.cue];
    const result = validateCausalityPlan(plan as never, { shots: f.shots, sourceScript: script });
    assert.ok(
      result.issues.some((issue) => issue.code === "MISSING_REACTION" && issue.severity === "error"),
      `reaction cue with ${item.label} must not satisfy trigger`,
    );
  }

  // 3) 触发/决定自身缺少合规声画依据时也不能蒙混通过。
  const badTrigger = planFor(f);
  badTrigger.nodes.find((node) => node.id === "trigger-1")!.cues[0]!.evidence = "";
  const badTriggerResult = validateCausalityPlan(badTrigger as never, { shots: f.shots, sourceScript: script });
  assert.ok(badTriggerResult.issues.some((issue) =>
    issue.code === "MISSING_REACTION" && issue.nodeId === "trigger-1" && issue.severity === "error"));
});

test("other-character reaction needs explicit dependency/time; unrelated role and next-scene fallback do not count", () => {
  const f = fixture();
  // 不同角色只要有明确依赖、同场且时间正确即可成立。
  const otherCharacter = planFor(f);
  const otherReaction = otherCharacter.nodes.find((node) => node.id === "reaction-1")!;
  assert.notEqual(otherReaction.character, otherCharacter.nodes.find((node) => node.id === "trigger-1")!.character);
  assert.deepEqual(otherReaction.prerequisites, ["trigger-1"]);
  const otherResult = validateCausalityPlan(otherCharacter as never, { shots: f.shots, sourceScript: script });
  assert.ok(!otherResult.issues.some((issue) => issue.code === "MISSING_REACTION"));

  // 无关角色且无依赖：不能兜底。
  const unrelated = planFor(f);
  const unrelatedReaction = unrelated.nodes.find((node) => node.id === "reaction-1")!;
  unrelatedReaction.character = "无关路人";
  unrelatedReaction.prerequisites = [];
  const unrelatedResult = validateCausalityPlan(unrelated as never, { shots: f.shots, sourceScript: script });
  assert.ok(unrelatedResult.issues.some((issue) =>
    issue.code === "MISSING_REACTION" && issue.nodeId === "trigger-1"));

  // 同角色在下一场出现，即使时间靠后也不能自动当上一场决定的反应。
  const nextScene = planFor(f);
  const nextTrigger = nextScene.nodes.find((node) => node.id === "trigger-1")!;
  const nextReaction = nextScene.nodes.find((node) => node.id === "reaction-1")!;
  nextTrigger.character = "功臣之女";
  nextReaction.character = "功臣之女";
  nextReaction.prerequisites = [];
  nextReaction.sceneId = "scene-2";
  nextReaction.cues = [{ shotCode: "SH003", startSec: 1, endSec: 4, evidence: "她在下一场才落泪。" }];
  const nextSceneResult = validateCausalityPlan(nextScene as never, { shots: f.shots, sourceScript: script });
  assert.ok(nextSceneResult.issues.some((issue) =>
    issue.code === "MISSING_REACTION" && issue.nodeId === "trigger-1"));

  // 错场：即使保留真实依赖，反应被放到下一场也不满足本场触发。
  const wrongScene = planFor(f);
  const wrongSceneReaction = wrongScene.nodes.find((node) => node.id === "reaction-1")!;
  wrongSceneReaction.sceneId = "scene-2";
  wrongSceneReaction.cues = [{ shotCode: "SH003", startSec: 1, endSec: 4, evidence: "她在下一场才握紧玉佩。" }];
  const wrongSceneResult = validateCausalityPlan(wrongScene as never, { shots: f.shots, sourceScript: script });
  assert.ok(wrongSceneResult.issues.some((issue) =>
    issue.code === "MISSING_REACTION" && issue.nodeId === "trigger-1"));

  // 错时：动作时间早于触发结束。
  const wrongTime = planFor(f);
  wrongTime.nodes.find((node) => node.id === "reaction-1")!.cues = [
    { shotCode: "SH002", startSec: 0, endSec: 1, evidence: "她在太子开口前就握紧玉佩。" },
  ];
  const wrongTimeResult = validateCausalityPlan(wrongTime as never, { shots: f.shots, sourceScript: script });
  assert.ok(wrongTimeResult.issues.some((issue) =>
    issue.code === "MISSING_REACTION" && issue.nodeId === "trigger-1"));
});

test("effect-before-cause is still detected when the effect repeats later, and shot order changes the version hash", () => {
  const f = fixture();
  const plan = planFor(f);
  const reaction = plan.nodes.find((node) => node.id === "reaction-1")!;
  // 先在 SH001 提前发生，后面 SH002 再重复一次合法反应也不能掩盖先果后因。
  reaction.cues = [
    { shotCode: "SH001", startSec: 0, endSec: 1, evidence: "她提前放弃申辩。" },
    { shotCode: "SH002", startSec: 4, endSec: 9, evidence: "她再次握紧玉佩。" },
  ];
  const result = validateCausalityPlan(plan as never, { shots: f.shots, sourceScript: script });
  const early = result.issues.find((issue) =>
    issue.code === "EFFECT_BEFORE_CAUSE" && issue.nodeId === "reaction-1");
  assert.ok(early);
  assert.equal(early!.shotCode, "SH001");

  assert.notEqual(
    causalityShotsHash(f.shots),
    causalityShotsHash([...f.shots].reverse()),
    "shot ordering must be part of the version fingerprint",
  );

  const saved = saveEpisodeCausalityPlan(f.episode.id, planFor(f), { confirm: true });
  assert.equal(saved.stale, false);
  // 交换 ord 调序，不改变镜头内容也必须让旧计划失效。
  updateShot(f.shots[0]!.id, { ord: 2 });
  updateShot(f.shots[1]!.id, { ord: 1 });
  const reordered = getEpisodeCausality(f.episode.id);
  assert.equal(reordered.stale, true);
  assert.equal(reordered.status, "stale");
  assert.ok(reordered.staleReasons.some((reason) => reason.includes("分镜")));
});

test("self-dependency, cycles, duplicate IDs and empty formal plans cannot be confirmed", () => {
  const f = fixture();
  const self = planFor(f);
  self.nodes.find((node) => node.id === "trigger-1")!.prerequisites.push("trigger-1");
  const selfResult = validateCausalityPlan(self as never, { shots: f.shots, sourceScript: script });
  assert.ok(selfResult.issues.some((issue) => issue.code === "SELF_DEPENDENCY" && issue.severity === "error"));

  const cycle = planFor(f);
  cycle.nodes.find((node) => node.id === "goal-1")!.prerequisites = ["outcome-1"];
  const cycleResult = validateCausalityPlan(cycle as never, { shots: f.shots, sourceScript: script });
  assert.ok(cycleResult.issues.some((issue) => issue.code === "DEPENDENCY_CYCLE" && issue.severity === "error"));

  const duplicate = planFor(f);
  duplicate.nodes.push({ ...clonePlan(duplicate.nodes[0]!), summary: "重复 ID 的另一个节点" });
  const duplicateResult = validateCausalityPlan(duplicate as never, { shots: f.shots, sourceScript: script });
  assert.ok(duplicateResult.issues.some((issue) =>
    issue.code === "DUPLICATE_NODE_ID" && issue.severity === "error" && issue.nodeId === "goal-1"));

  assert.throws(
    () => saveEpisodeCausalityPlan(f.episode.id, {
      version: 1, derived: false, needsReview: false, warnings: [], scenes: [], nodes: [],
    }, { confirm: true }),
    (error: unknown) => (error as { code?: string }).code === "CAUSALITY_PLAN_INVALID",
  );
  // 含硬性 error 的计划禁止确认。
  const broken = planFor(f);
  broken.nodes = broken.nodes.filter((node) => node.id !== "reaction-1");
  assert.throws(
    () => saveEpisodeCausalityPlan(f.episode.id, broken, { confirm: true }),
    (error: unknown) => (error as { code?: string }).code === "CAUSALITY_PLAN_INVALID",
  );
});

test("old derived plan can be manually corrected and confirmed; self-reported confirmed is not trusted", () => {
  const drama = createDrama({ title: "旧派生确认" });
  const episode = createEpisode({
    dramaId: drama.id, title: "旧集", sourceScript: "对白：甲：旧台词。",
  });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "旧镜", durationMs: 7000,
    specJson: JSON.stringify({
      logline: "甲在旧镜中说出旧台词。",
      dialogue: [{ speaker: "甲", line: "旧台词。", startSec: 1, endSec: 3 }],
      firstFrame: "甲站在门口。", beats: [{ startSec: 0, endSec: 7, action: "甲开口说出旧台词。" }], lastFrame: "甲转身。",
    }),
  });
  assert.ok(shot);
  const derived = deriveEpisodeCausalityPlan(episode.id);
  assert.equal(derived.status, "pending");
  assert.equal(derived.derived, true);

  const corrected = reviseCausalitySegment(episode.id, {
    nodes: [{ id: "derived-SH001-main", summary: "人工核对：甲在门口说出旧台词后转身。" }],
    confirm: true,
  });
  assert.equal(corrected.status, "confirmed");
  assert.equal(corrected.derived, false);
  assert.equal(corrected.stale, false);

  // 模型自报 confirmed / needsReview:false，但保存时没有显式确认：仍是待审。
  const forgedDrama = createDrama({ title: "自报确认" });
  const forgedEpisode = createEpisode({ dramaId: forgedDrama.id, title: "自报集", sourceScript: script });
  createShot({
    episodeId: forgedEpisode.id, code: "SH001", title: "镜一", durationMs: 8000,
    specJson: JSON.stringify({
      logline: "她辩白。", dialogue: [{ speaker: "功臣之女", line: "我父亲救过陛下的命，求陛下开恩。", startSec: 1, endSec: 5 }],
    }),
  });
  createShot({
    episodeId: forgedEpisode.id, code: "SH002", title: "镜二", durationMs: 10000,
    specJson: JSON.stringify({
      logline: "太子拒绝。", dialogue: [{ speaker: "太子", line: "所以，更不能留他。", startSec: 1, endSec: 4 }],
    }),
  });
  createShot({ episodeId: forgedEpisode.id, code: "SH003", title: "镜三", durationMs: 6000, specJson: "{}" });
  const f = fixture();
  const forged = planFor(f);
  for (const node of forged.nodes) Object.assign(node, { verification: "confirmed" });
  const pending = saveEpisodeCausalityPlan(forgedEpisode.id, forged, { confirm: false });
  assert.equal(pending.status, "pending");
  assert.equal(pending.derived, false);
  assert.ok(pending.plan.nodes.every((node) => node.verification === "pending"));
  assert.ok(pending.issues.some((issue) => issue.code === "PENDING_REVIEW"));

  // 原剧本引证缺失也必须标明不能自动判定通过。
  const missingQuote = planFor(f);
  (missingQuote.nodes.find((node) => node.id === "goal-1") as unknown as Record<string, unknown>).sourceQuote = undefined;
  const quoteResult = validateCausalityPlan(missingQuote as never, { shots: f.shots, sourceScript: script });
  const quoteIssue = quoteResult.issues.find((issue) =>
    issue.code === "SOURCE_EVIDENCE_MISMATCH" && issue.nodeId === "goal-1");
  assert.ok(quoteIssue);
  assert.match(quoteIssue!.message, /不能自动判定通过/);
});

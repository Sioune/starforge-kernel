import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-blind-review-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, updateEpisode } = await import("../domain.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");
const {
  compareBlindAudienceReview, createBlindAudienceReview, exportBlindAudiencePacket,
  getBlindAudienceReview, listEpisodeBlindReviews, submitBlindRetelling,
} = await import("./blind-audience.ts");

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

const panels = ["First", "过渡1", "过渡2", "Last"].map((role, index) => ({
  role, position: ["左上", "右上", "左下", "右下"][index]!, description: `画面格${index + 1}`,
}));

function makePlan(withReaction: boolean) {
  const nodes: Array<Record<string, unknown>> = [
    {
      id: "goal1", kind: "goal", sceneId: "scene1", character: "功臣之女",
      summary: "功臣之女拿父亲救主之功向太子求情", sourceQuote: "我父亲救过陛下的命，求陛下开恩。",
      cues: [{ shotCode: "SH001", startSec: 1, endSec: 5, evidence: "她跪在殿中陈述父亲救主之功" }],
      prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
    },
    {
      id: "trigger1", kind: "decision", sceneId: "scene1", character: "太子",
      summary: "太子回应所以更不能留他", sourceQuote: "太子：所以，更不能留他。",
      cues: [{ shotCode: "SH002", startSec: 1, endSec: 4, evidence: "太子冷声说所以更不能留他" }],
      prerequisites: ["goal1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: true,
    },
    {
      id: "outcome1", kind: "outcome", sceneId: "scene1", character: "功臣之女",
      summary: "求情失败后切到东宫毒酒", sourceQuote: "旁白：这一次，东宫的毒酒已经备好。",
      cues: [{ shotCode: "SH003", startSec: 0, endSec: 3, evidence: "切到东宫案几上的毒酒" }],
      prerequisites: withReaction ? ["reaction1"] : ["trigger1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
    },
    {
      id: "suspense1", kind: "suspense", sceneId: "scene2",
      summary: "「这一次」是故意不解释的悬念", sourceQuote: "这一次，东宫的毒酒已经备好。",
      cues: [{ shotCode: "SH003", startSec: 1, endSec: 5, evidence: "旁白说这一次东宫的毒酒已经备好，不解释指哪一次" }],
      prerequisites: [], intentionalSuspense: true, suspenseReason: "刻意留白，不说明指哪一次，不能当遗漏。", expectsReaction: false,
    },
  ];
  if (withReaction) {
    nodes.splice(2, 0, {
      id: "reaction1", kind: "reaction", sceneId: "scene1", character: "功臣之女",
      summary: "她放弃申辩并握紧玉佩退下", sourceQuote: "她放弃申辩，握紧玉佩，转身退下。",
      cues: [{ shotCode: "SH002", startSec: 4, endSec: 9, evidence: "她垂眼握紧玉佩退下" }],
      prerequisites: ["trigger1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
    });
  }
  return {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [
      { id: "scene1", order: 1, title: "金殿请求被拒", summary: "她拿父功求情被太子拒绝。", sourceQuote: "太子：所以，更不能留他。", shotCodes: ["SH001", "SH002"] },
      { id: "scene2", order: 2, title: "东宫毒酒", summary: "切到东宫毒酒，留下这一次的悬念。", sourceQuote: "旁白：这一次，东宫的毒酒已经备好。", shotCodes: ["SH003"] },
    ],
    nodes,
  };
}

function fixture(dramaId?: string, withReaction = true) {
  const drama = dramaId ? { id: dramaId } : createDrama({ title: "盲审项目" });
  const episode = createEpisode({
    dramaId: drama.id, title: "功臣之女盲审秘密标题", synopsis: "她用父功辩白，太子拒绝，她放弃申辩。",
    sourceScript: script,
  });
  const s1 = createShot({
    episodeId: episode.id, code: "SH001", title: "殿前辩白标题秘密", durationMs: 8000,
    keyframePrompt: "关键帧提示词秘密不能出现在盲审材料里", videoPrompt: "视频提示词秘密", keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "隐藏剧情预期：她拿父功求情",
      firstFrame: "功臣之女跪在金殿中央。", beats: [{ startSec: 0, endSec: 8, action: "功臣之女说出求情台词。" }],
      performance: "她强压恐惧。", camera: "中景固定。", lastFrame: "太子俯视她。",
      dialogue: [{ speaker: "功臣之女", line: "我父亲救过陛下的命，求陛下开恩。", startSec: 1, endSec: 5 }],
      narration: [],
    }),
  });
  const s2 = createShot({
    episodeId: episode.id, code: "SH002", title: "拒绝反应标题秘密", durationMs: 10000,
    keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "隐藏剧情预期：她放弃申辩握紧玉佩",
      firstFrame: "太子站在御阶上。", beats: [{ startSec: 0, endSec: 10, action: "太子拒绝后她垂眼握紧玉佩。" }],
      performance: "她眼里的希望熄灭。", camera: "近景。", lastFrame: "她握紧玉佩退下。",
      dialogue: [{ speaker: "太子", line: "所以，更不能留他。", startSec: 1, endSec: 4 }],
      narration: [],
    }),
  });
  const s3 = createShot({
    episodeId: episode.id, code: "SH003", title: "东宫毒酒标题秘密", durationMs: 6000,
    keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "隐藏剧情预期：毒酒已经备好",
      firstFrame: "东宫案几上的酒壶。", beats: [{ startSec: 0, endSec: 6, action: "镜头推近毒酒杯。" }],
      performance: "无人出镜。", camera: "特写。", lastFrame: "毒酒杯停在画面中央。",
      dialogue: [], narration: [{ line: "这一次，东宫的毒酒已经备好。", startSec: 1, endSec: 5, purpose: "hook" }],
    }),
  });
  const asset = createShotAsset({
    dramaId: drama.id, shotId: s1.id, kind: "image", mime: "image/png",
    path: join(dir, "SH001.png"), bytes: 10, sha256: "blind-img-1",
  });
  selectAsset(s1.id, asset.id);
  saveEpisodeCausalityPlan(episode.id, makePlan(withReaction), { confirm: withReaction });
  return { drama, episode, shots: [s1, s2, s3], asset };
}

function retellingCoveringAll(plan: ReturnType<typeof makePlan>) {
  const text = (plan.nodes as Array<Record<string, unknown>>).filter((node) => node.kind !== "suspense")
    .map((node) => {
      const cues = Array.isArray(node.cues) ? node.cues as Array<Record<string, unknown>> : [];
      return `${node.summary} ${node.sourceQuote ?? ""} ${cues.map((cue) => cue.evidence ?? "").join(" ")}`;
    }).join("；");
  return {
    sequenceSummary: text,
    motives: [{ character: "功臣之女", motive: "拿父亲救主之功为父亲求情", timeMs: 2000 }],
    confusions: [{ timeMs: 20000, description: "不知道这一次指哪一次" }],
  };
}

test("step 1 packet has only ordered visible/audible content and leaks no script/title/prompt/expected facts", async () => {
  const f = fixture();
  const review = await createBlindAudienceReview(f.episode.id, { mode: "previs", runStep1: false });
  const packetText = JSON.stringify(review.packet);
  for (const forbidden of [
    "功臣之女盲审秘密标题", "殿前辩白标题秘密", "拒绝反应标题秘密", "东宫毒酒标题秘密",
    "关键帧提示词秘密", "视频提示词秘密", "隐藏剧情预期", "【场次二 · 东宫】",
    "她放弃申辩，握紧玉佩，转身退下。",
  ]) {
    assert.ok(!packetText.includes(forbidden), `blind packet leaked forbidden content: ${forbidden}`);
  }
  for (const key of ["shotCode", "title", "prompt", "logline", "sourceQuote", "sourceScript", "script", "causality", "expected"]) {
    assert.ok(!packetText.includes(`"${key}"`), `packet JSON must not expose field ${key}`);
  }
  assert.equal(review.packet.mode, "previs");
  assert.equal(review.packet.totalDurationMs, 24000);
  assert.equal(review.packet.visible.length, 12);
  // Fake/unreadable image files must be marked missing, never claimed as seen frames.
  assert.equal(review.packet.visible.every((item) => item.hasFrame === false), true);
  assert.ok(review.packet.audible.some((cue) => cue.kind === "subtitle" && cue.text === "我父亲救过陛下的命，求陛下开恩。"));
  assert.ok(review.packet.audible.some((cue) => cue.kind === "subtitle" && cue.text.includes("这一次")));
  assert.ok(!JSON.stringify(review.packet.audible).includes("speaker"));
  assert.equal(review.reviewedVisual, false);
  const exported = exportBlindAudiencePacket(review.id)!;
  assert.ok(!JSON.stringify(exported).includes("隐藏剧情预期"));
  assert.equal(listEpisodeBlindReviews(f.episode.id).length, 1);
  const otherDrama = createDrama({ title: "盲审隔离项目" });
  const other = createEpisode({ dramaId: otherDrama.id, title: "另一集", sourceScript: "" });
  assert.equal(listEpisodeBlindReviews(other.id).length, 0);
});

test("no vision capability degrades honestly to export/manual retelling without claiming full watch", async () => {
  const f = fixture();
  const before = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
  const review = await createBlindAudienceReview(f.episode.id, { mode: "previs", runStep1: true });
  assert.equal(review.status, "awaiting-retelling");
  assert.equal(review.reviewedVisual, false);
  assert.match(review.degradedReason ?? "", /未明确指定盲审视觉通道|不声称已看全片|人工填写复述/);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, before);
  // Missing unreadable frames in packet are visible as missing, never faked.
  assert.ok(review.packet.visible.some((item) => !item.hasFrame));
});

test("step 2 distinguishes intentional suspense from missing beats and missing reactions with time/shot/fix", async () => {
  const f = fixture();
  const review = await createBlindAudienceReview(f.episode.id, { mode: "previs", runStep1: false });
  submitBlindRetelling(review.id, retellingCoveringAll(makePlan(true)));
  const compared = compareBlindAudienceReview(review.id);
  const comparison = compared.comparison!;
  assert.equal(compared.status, "compared");
  assert.ok(comparison.intentionalAmbiguities.length >= 1, "这一次 must be classified as intentional suspense");
  const intentional = comparison.intentionalAmbiguities[0]!;
  assert.equal(intentional.kind, "intentional-ambiguity");
  assert.equal(intentional.shotCode, "SH003");
  assert.equal(intentional.timeMs, 20000);
  assert.match(intentional.fix, /刻意留白|刻意保留|不要补戏|不能当遗漏/);
  assert.ok(!comparison.issues.some((issue) => issue.kind === "missing-beat" && issue.description.includes("这一次")));
  assert.equal(comparison.understoodFacts.length, 4);
  assert.equal(comparison.missedFacts.length, 0);

  // Now an authoritative plan has a reaction node, but the viewer retelling omits it:
  // the missing reaction must be reported with time, shot and a concrete fix.
  const f2 = fixture();
  const review2 = await createBlindAudienceReview(f2.episode.id, { mode: "previs", runStep1: false });
  const fullPlan = makePlan(true);
  const withoutReactionText = (fullPlan.nodes as Array<Record<string, unknown>>)
    .filter((node) => node.kind !== "suspense" && node.id !== "reaction1")
    .map((node) => {
      const cues = Array.isArray(node.cues) ? node.cues as Array<Record<string, unknown>> : [];
      return `${node.summary} ${node.sourceQuote ?? ""} ${cues.map((cue) => cue.evidence ?? "").join(" ")}`;
    }).join("；");
  const retelling = {
    sequenceSummary: withoutReactionText,
    motives: [{ character: "功臣之女", motive: "拿父亲救主之功为父亲求情", timeMs: 2000 }],
    confusions: [{ timeMs: 9000, description: "她为什么突然不再争辩，我看不懂她怎么想" }],
  };
  submitBlindRetelling(review2.id, retelling);
  const compared2 = compareBlindAudienceReview(review2.id);
  const issues = compared2.comparison!.issues;
  const missingReaction = issues.find((issue) => issue.kind === "missing-beat" && issue.nodeId === "reaction1");
  assert.ok(missingReaction, "omitted reaction must be reported as a missing beat");
  assert.equal(missingReaction!.shotCode, "SH002");
  assert.equal(missingReaction!.timeMs, 12000);
  assert.match(missingReaction!.description, /人物反应|可见反应/);
  assert.ok(missingReaction!.fix.includes("可见反应"));
  assert.ok(compared2.comparison!.missedFacts.some((fact) => fact.nodeId === "reaction1"));
  const ambiguity = issues.find((issue) => issue.kind === "unintentional-ambiguity" && issue.timeMs === 9000);
  assert.ok(ambiguity, "confusion at decision time must be non-intentional ambiguity");
  assert.equal(ambiguity!.shotCode, "SH002");
  assert.ok(ambiguity!.fix.length > 0);
  assert.ok(!compared2.comparison!.intentionalAmbiguities.some((item) => item.timeMs === 9000));
});

test("changing original script or visible content invalidates old review and requires re-review", async () => {
  const f = fixture();
  const review = await createBlindAudienceReview(f.episode.id, { mode: "previs", runStep1: false });
  submitBlindRetelling(review.id, retellingCoveringAll(makePlan(true)));
  compareBlindAudienceReview(review.id);
  assert.equal(getBlindAudienceReview(review.id)?.stale, false);

  updateEpisode(f.episode.id, { sourceScript: `${script}\n补写一句。` });
  const stale = getBlindAudienceReview(review.id)!;
  assert.equal(stale.status, "stale");
  assert.equal(stale.stale, true);
  assert.ok(stale.staleReasons.some((reason) => reason.includes("原剧本") || reason.includes("剧情因果")));
  assert.throws(() => submitBlindRetelling(review.id, { sequenceSummary: "新复述", motives: [], confusions: [] }), /盲审已失效/);
  assert.throws(() => compareBlindAudienceReview(review.id), /盲审已失效/);

  const fresh = await createBlindAudienceReview(f.episode.id, { mode: "previs", runStep1: false });
  assert.equal(fresh.stale, false);
  assert.notEqual(fresh.id, review.id);
  assert.equal(getBlindAudienceReview(review.id)?.stale, true);
});

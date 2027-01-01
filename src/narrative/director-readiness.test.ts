import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-director-readiness-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, run } = await import("../db.ts");
const {
  createDrama, createEpisode, createShot, createShotAsset, selectAsset, updateEpisode,
} = await import("../domain.ts");
const { saveEpisodeCausalityPlan } = await import("./story-causality.ts");
const {
  getDirectorMode, setDirectorMode, getSeriesCard, listSeriesCards, saveSeriesBrief,
} = await import("./series-director.ts");
const {
  getDirectorReadiness, getSeriesReadiness, directorGate,
} = await import("./director-readiness.ts");
const { createBlindAudienceReview } = await import("../review/blind-audience.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const pngMime = "image/png";
const mp4Mime = "video/mp4";

type BriefPatch = Partial<{
  goal: string; opening: string; turningPoint: string; ending: string;
  hook: string; carryover: string; intentionalBreak: string;
}>;

function saveBrief(episodeId: string, patch: BriefPatch = {}) {
  const current = getSeriesCard(episodeId);
  return saveSeriesBrief(episodeId, { ...current.brief, ...patch }, current.revision);
}

function addMedia(dramaId: string, shot: ReturnType<typeof createShot>, kinds: Array<"image" | "video">) {
  const out: Record<string, ReturnType<typeof createShotAsset>> = {};
  for (const [index, kind] of kinds.entries()) {
    const asset = createShotAsset({
      dramaId, shotId: shot.id, kind,
      mime: kind === "image" ? pngMime : mp4Mime,
      path: join(dir, `${shot.code}-${kind}-${index}.bin`),
      bytes: 16, durationMs: shot.durationMs, sha256: `${shot.id}-${kind}-${index}`,
    });
    selectAsset(shot.id, asset.id);
    out[kind] = asset;
  }
  return out;
}

const script = ["她推门进来。", "她：我回来了。", "他：你终于回来了。", "她关上门。"].join("\n");

function twoShotFixture(dramaId: string, code: string) {
  const episode = createEpisode({
    dramaId, code, title: `导演检查-${code}`, sourceScript: script, durationMs: 60_000,
  });
  const first = createShot({
    episodeId: episode.id, code: "SH001", title: "进门", ord: 1, durationMs: 10_000,
    specJson: JSON.stringify({
      logline: "她推门进来说我回来了。",
      dialogue: [{ speaker: "她", line: "我回来了。", startSec: 1, endSec: 3 }],
      beats: [{ startSec: 0, endSec: 3, action: "她推门进来说我回来了。" }],
    }),
  });
  const second = createShot({
    episodeId: episode.id, code: "SH002", title: "回应", ord: 2, durationMs: 10_000,
    specJson: JSON.stringify({
      logline: "他回应，她关门。",
      dialogue: [{ speaker: "他", line: "你终于回来了。", startSec: 1, endSec: 3 }],
      beats: [{ startSec: 0, endSec: 8, action: "他回应后她关上门。" }],
    }),
  });
  return { episode, shots: [first, second] as const };
}

function confirmedPlan() {
  return {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{
      id: "scene-1", order: 1, title: "进门与回应", summary: "她回家，他回应，她关门。",
      sourceQuote: "她：我回来了。", shotCodes: ["SH001", "SH002"],
    }],
    nodes: [
      {
        id: "goal-1", kind: "goal", sceneId: "scene-1", character: "她",
        summary: "她回到家", sourceQuote: "她：我回来了。",
        cues: [{ shotCode: "SH001", startSec: 0, endSec: 3, evidence: "她说「我回来了。」" }],
        prerequisites: [] as string[], expectsReaction: false,
      },
      {
        id: "outcome-1", kind: "outcome", sceneId: "scene-1", character: "她",
        summary: "他回应后她关门", sourceQuote: "她关上门。",
        cues: [{ shotCode: "SH002", startSec: 0, endSec: 8, evidence: "他回应后她关上门。" }],
        prerequisites: ["goal-1"], expectsReaction: false,
      },
    ],
  };
}

function insertAssembly(
  episode: ReturnType<typeof createEpisode>,
  clips: Array<{
    shot: ReturnType<typeof createShot>; assetId: string; sourceOutMs?: number;
  }>,
  excludedShotIds: string[] = [],
) {
  const id = `asm_${episode.id}`;
  const now = new Date().toISOString();
  const edl = {
    version: 1,
    excludedShotIds,
    clips: clips.map((item, index) => ({
      id: `clip-${index + 1}`,
      shotId: item.shot.id,
      assetId: item.assetId,
      sourceInMs: 0,
      sourceOutMs: item.sourceOutMs ?? item.shot.durationMs,
      transitionIn: { type: "hard-cut", durationMs: 0 },
      audioEnabled: true,
      speed: 1,
    })),
  };
  run(
    `INSERT INTO assemblies
      (id, episode_id, title, status, canvas_width, canvas_height, fps, edl_json, qc_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, episode.id, episode.title, "ready", 834, 1112, 24,
    JSON.stringify(edl), "{}", now, now,
  );
  return id;
}

test("empty project, missing entities and unplanned episode stay advisory-only", () => {
  const emptyDrama = createDrama({
    title: "空剧", productionContract: {
      pacing: { minShotSeconds: 5, maxShotSeconds: 10, targetEpisodeSeconds: 45, defaultAssemblySpeed: 1.2 },
    },
  });
  assert.equal(getDirectorMode(emptyDrama.id), "advisory");
  const series = getSeriesReadiness(emptyDrama.id);
  assert.equal(series.mode, "advisory");
  assert.deepEqual(series.episodes, []);
  assert.throws(
    () => getDirectorReadiness("eps_missing"),
    (error: unknown) => (error as { code?: string }).code === "EPISODE_NOT_FOUND",
  );
  assert.throws(
    () => getSeriesReadiness("dra_missing"),
    (error: unknown) => (error as { code?: string }).code === "DRAMA_NOT_FOUND",
  );

  const episode = createEpisode({ dramaId: emptyDrama.id, code: "E01", title: "未规划集" });
  const readiness = getDirectorReadiness(episode.id, "story");
  assert.equal(readiness.mode, "advisory");
  assert.equal(readiness.planStatus, "missing");
  assert.equal(readiness.shotCount, 0);
  assert.equal(readiness.keyframeCount, 0);
  assert.equal(readiness.targetMs, 45_000);
  assert.equal(readiness.blocked, false);
  assert.ok(readiness.issues.some((item) => item.code === "SCRIPT_MISSING" && item.severity === "warning"));
  assert.ok(readiness.issues.some((item) => item.code === "DIRECTOR_BRIEF_EMPTY" && item.severity === "warning"));
  assert.ok(readiness.issues.some((item) => item.code === "NO_SHOTS" && item.severity === "error"));
  assert.ok(readiness.issues.some((item) => item.code === "CAUSALITY_MISSING" && item.severity === "error"));
  assert.ok(readiness.issues.every((item) => item.stage === "story"));

  const full = getDirectorReadiness(episode.id);
  assert.ok(full.issues.some((item) => item.stage === "video" && item.code === "BLIND_REVIEW_NOT_RUN"));
  assert.equal(full.blindStatus, "none");
  assert.ok(full.issues.some((item) => item.stage === "assembly" && item.code === "ASSEMBLY_NOT_STARTED"));
  assert.equal(full.assemblyId, null);
  const gate = directorGate(episode.id, "story");
  assert.equal(gate.blocked, false);
  assert.match(gate.message, /不阻断|提示/);
  assert.doesNotMatch(gate.message, /strict|advisory|video|assembly|story/i);
  assert.ok(gate.issues.length > 0);
});

test("cross-episode handoff breakpoint blocks strict, linked or intentional standalone passes", () => {
  const drama = createDrama({ title: "系列承接" });
  const first = createEpisode({ dramaId: drama.id, code: "E01", title: "前集" });
  const second = createEpisode({ dramaId: drama.id, code: "E02", title: "后集" });
  const firstCard = saveBrief(first.id, {
    goal: "她回家", opening: "推门而入", turningPoint: "他回应", ending: "她推门离开。",
    hook: "门外传来敲门声。", carryover: "", intentionalBreak: "",
  });
  assert.equal(firstCard.handoff, "first");
  const secondCard = saveBrief(second.id, {
    goal: "她面对门外来客", opening: "敲门声延续", turningPoint: "来客开口", ending: "门打开。",
    hook: "来客是谁待揭晓。", carryover: "", intentionalBreak: "",
  });
  assert.equal(secondCard.handoff, "missing");
  setDirectorMode(drama.id, "strict");
  const missingReadiness = getDirectorReadiness(second.id, "story");
  assert.ok(missingReadiness.issues.some((item) =>
    item.code === "SERIES_HANDOFF_MISSING" && item.severity === "error"
    && item.action.includes("承接") && item.message.includes("承接")));
  assert.equal(missingReadiness.blocked, true);
  const missingGate = directorGate(second.id, "story");
  assert.equal(missingGate.blocked, true);
  assert.doesNotMatch(missingGate.message, /strict|advisory|video|assembly|story/i);
  assert.equal(getSeriesReadiness(drama.id).episodes.length, 2);

  const linked = saveBrief(second.id, {
    carryover: "承接前集：她推门离开；钩子：门外传来敲门声。", intentionalBreak: "",
  });
  assert.equal(linked.handoff, "linked");
  assert.ok(!getDirectorReadiness(second.id, "story").issues.some((item) => item.code.startsWith("SERIES_HANDOFF")));

  const intentional = saveBrief(second.id, {
    carryover: "", intentionalBreak: "独立单元，不承接前集。",
  });
  assert.equal(intentional.handoff, "intentional");
  assert.ok(!getDirectorReadiness(second.id, "story").issues.some((item) => item.code.startsWith("SERIES_HANDOFF")));

  // 主动断开的独立篇仅在本集自身剧本/梗概变化后过期；上一集结尾变化不应使其过期。
  saveBrief(first.id, { ending: "她回头看了一眼。" });
  const standaloneAfterPreviousChanged = getSeriesCard(second.id);
  assert.equal(standaloneAfterPreviousChanged.handoff, "intentional");
  assert.equal(standaloneAfterPreviousChanged.stale, false);

  // 导演意图与手工承接都没写，但上一集有明确结尾/悬念：仍要报缺承接并在严格模式阻断。
  const cleared = saveBrief(second.id, {
    goal: "", opening: "", turningPoint: "", ending: "", hook: "", carryover: "", intentionalBreak: "",
  });
  assert.equal(cleared.handoff, "missing");
  const clearedReadiness = getDirectorReadiness(second.id, "story");
  assert.ok(clearedReadiness.issues.some((item) =>
    item.code === "SERIES_HANDOFF_MISSING" && item.severity === "error" && item.message.includes("承接")));
  assert.equal(clearedReadiness.blocked, true);

  // 已写独立篇理由，但本集剧本变化导致导演意图过期：card.stale 优先，不能被独立篇掩盖。
  const intentionalBeforeStale = saveBrief(second.id, {
    intentionalBreak: "独立单元，不承接前集。",
  });
  assert.equal(intentionalBeforeStale.handoff, "intentional");
  updateEpisode(second.id, { sourceScript: "第二集剧本已修改。" });
  assert.equal(getSeriesCard(second.id).stale, true);
  const staleReadiness = getDirectorReadiness(second.id, "story");
  assert.ok(staleReadiness.issues.some((item) =>
    item.code === "SERIES_HANDOFF_STALE" && item.severity === "error" && item.message.includes("过期")));
  assert.ok(!staleReadiness.issues.some((item) => item.code === "SERIES_HANDOFF_MISSING"));
  assert.equal(staleReadiness.blocked, true);

  // 完全没规划的老剧、上一集无任何上集信息且未约定承接：仅提示，不强制补全空白项。
  const legacy = createDrama({ title: "未规划老剧" });
  createEpisode({ dramaId: legacy.id, code: "E01", title: "老一" });
  const legacySecond = createEpisode({ dramaId: legacy.id, code: "E02", title: "老二" });
  setDirectorMode(legacy.id, "strict");
  const legacyReadiness = getDirectorReadiness(legacySecond.id, "story");
  const legacyWarning = legacyReadiness.issues.find((item) =>
    item.code === "SERIES_HANDOFF_UNPLANNED" && item.severity === "warning");
  assert.ok(legacyWarning);
  assert.doesNotMatch(legacyWarning.message, /carryover|intentionalBreak|strict|advisory/i);
  assert.ok(!legacyReadiness.issues.some((item) =>
    item.code.startsWith("SERIES_HANDOFF") && item.severity === "error"));
  saveBrief(legacySecond.id, { goal: "继续讲故事", opening: "新的一天", carryover: "", intentionalBreak: "" });
  const previousEmptyReadiness = getDirectorReadiness(legacySecond.id, "story");
  assert.ok(previousEmptyReadiness.issues.some((item) =>
    item.code === "SERIES_HANDOFF_UNPLANNED" && item.severity === "warning"));
  assert.ok(!previousEmptyReadiness.issues.some((item) =>
    item.code.startsWith("SERIES_HANDOFF") && item.severity === "error"));
  assert.equal(getSeriesReadiness(legacy.id).episodes.length, 2);
});

test("series overview follows actual card list ord and id order", () => {
  const drama = createDrama({ title: "总览集序" });
  const first = createEpisode({ dramaId: drama.id, code: "E01", title: "一", ord: 1 });
  const third = createEpisode({ dramaId: drama.id, code: "E03", title: "三", ord: 2 });
  const second = createEpisode({ dramaId: drama.id, code: "E02", title: "二", ord: 2 });
  const cards = listSeriesCards(drama.id);
  assert.deepEqual(cards.map((card) => card.episodeId), [first.id, ...[third.id, second.id].sort()]);
  assert.deepEqual(
    getSeriesReadiness(drama.id).episodes.map((episode) => episode.episodeId),
    cards.map((card) => card.episodeId),
  );
});

test("strict mode blocks pending/missing plan until confirmed, video keyframes and blind status", async () => {
  const drama = createDrama({
    title: "确认集", productionContract: {
      pacing: { minShotSeconds: 5, maxShotSeconds: 10, targetEpisodeSeconds: 60, defaultAssemblySpeed: 1.2 },
    },
  });
  const { episode, shots } = twoShotFixture(drama.id, "E01");
  saveBrief(episode.id, {
    goal: "她回家", opening: "推门", turningPoint: "他回应", ending: "她关门。", hook: "",
  });
  const pendingPlan = saveEpisodeCausalityPlan(episode.id, confirmedPlan(), { confirm: false });
  assert.equal(pendingPlan.status, "pending");

  const director = createDrama({ title: "提示模式" });
  const advisoryEpisode = createEpisode({ dramaId: director.id, title: "仅提示集" });
  assert.equal(getDirectorReadiness(advisoryEpisode.id, "story").blocked, false);

  // 默认 advisory：即使有硬性问题也只提示。
  setDirectorMode(drama.id, "advisory");
  const advisory = getDirectorReadiness(episode.id, "story");
  assert.equal(advisory.blocked, false);
  assert.equal(directorGate(episode.id, "story").blocked, false);
  assert.ok(advisory.issues.some((item) => item.code === "CAUSALITY_PENDING" && item.severity === "error"));

  setDirectorMode(drama.id, "strict");
  assert.equal(getDirectorReadiness(episode.id, "story").blocked, true);
  assert.equal(directorGate(episode.id, "story").blocked, true);

  const confirmed = saveEpisodeCausalityPlan(episode.id, confirmedPlan(), { confirm: true });
  assert.equal(confirmed.status, "confirmed");
  const story = getDirectorReadiness(episode.id, "story");
  assert.equal(story.planStatus, "confirmed");
  assert.equal(story.blocked, false);
  assert.ok(!story.issues.some((item) => item.severity === "error"));
  assert.ok(story.issues.some((item) => item.code === "DURATION_BELOW_TARGET" && item.severity === "warning"));

  const videoBefore = getDirectorReadiness(episode.id, "video");
  assert.equal(videoBefore.keyframeCount, 0);
  assert.equal(videoBefore.blocked, true);
  assert.ok(videoBefore.issues.some((item) =>
    item.code === "KEYFRAME_MISSING" && item.severity === "error" && item.shotCode === "SH001"));
  assert.ok(videoBefore.issues.some((item) => item.code === "BLIND_REVIEW_NOT_RUN" && item.severity === "warning"));

  addMedia(drama.id, shots[0], ["image"]);
  addMedia(drama.id, shots[1], ["image"]);
  const videoAfter = getDirectorReadiness(episode.id, "video");
  assert.equal(videoAfter.keyframeCount, 2);
  assert.equal(videoAfter.blocked, false);
  assert.ok(!videoAfter.issues.some((item) => item.severity === "error"));
  assert.ok(videoAfter.issues.some((item) => item.code === "PREVIS_REVIEW_ADVICE" && item.severity === "warning"));

  const review = await createBlindAudienceReview(episode.id, { mode: "previs", runStep1: false });
  run("UPDATE blind_audience_reviews SET status='compared' WHERE id=?", review.id);
  const reviewed = getDirectorReadiness(episode.id, "video");
  assert.equal(reviewed.blindStatus, "compared");
  assert.ok(!reviewed.issues.some((item) => item.code.startsWith("BLIND_REVIEW")));
  assert.equal(getSeriesReadiness(drama.id).mode, "strict");
  assert.equal(getSeriesReadiness(drama.id).episodes.length, 1);
});

test("series overview recomputes latest blind review status and marks it stale after script change", async () => {
  const drama = createDrama({ title: "主持盲审失效回归" });
  const { episode, shots } = twoShotFixture(drama.id, "E01");
  saveBrief(episode.id, { goal: "她回家", opening: "推门", ending: "她关门。", hook: "" });
  saveEpisodeCausalityPlan(episode.id, confirmedPlan(), { confirm: true });
  addMedia(drama.id, shots[0], ["image"]);
  addMedia(drama.id, shots[1], ["image"]);

  const review = await createBlindAudienceReview(episode.id, { mode: "previs", runStep1: false });
  run("UPDATE blind_audience_reviews SET status='compared' WHERE id=?", review.id);

  const before = getSeriesReadiness(drama.id).episodes.find((item) => item.episodeId === episode.id)!;
  assert.equal(before.blindStatus, "compared");
  assert.ok(!before.issues.some((item) => item.code === "BLIND_REVIEW_STALE"));
  assert.equal(getDirectorReadiness(episode.id, "story").blindStatus, "none");

  updateEpisode(episode.id, { sourceScript: `${script}\n补写一句。` });
  const after = getSeriesReadiness(drama.id).episodes.find((item) => item.episodeId === episode.id)!;
  assert.equal(after.blindStatus, "stale");
  assert.ok(after.issues.some((item) => item.code === "BLIND_REVIEW_STALE" && item.severity === "warning"));
  assert.equal(getDirectorReadiness(episode.id, "video").blindStatus, "stale");

  // 最新记录异常也不让整个项目总览崩溃，而是把该集盲审读成过期。
  run("UPDATE blind_audience_reviews SET mapping_json=? WHERE id=?", JSON.stringify({ framePaths: {} }), review.id);
  const corrupted = getSeriesReadiness(drama.id);
  const corruptedEpisode = corrupted.episodes.find((item) => item.episodeId === episode.id)!;
  assert.equal(corruptedEpisode.blindStatus, "stale");
  assert.equal(corrupted.episodes.length, 1);
});

test("actual assembly reuses previs review for real causality/protection errors and legacy videos", () => {
  const drama = createDrama({ title: "实际总装" });
  const { episode, shots } = twoShotFixture(drama.id, "E01");
  saveBrief(episode.id, { goal: "她回家", opening: "推门", ending: "她关门。", hook: "" });
  saveEpisodeCausalityPlan(episode.id, confirmedPlan(), { confirm: true });
  const mediaFirst = addMedia(drama.id, shots[0], ["image", "video"]);
  const mediaSecond = addMedia(drama.id, shots[1], ["image", "video"]);
  const assemblyId = insertAssembly(episode, [
    { shot: shots[0], assetId: mediaFirst.video!.id },
    { shot: shots[1], assetId: mediaSecond.video!.id },
  ]);
  setDirectorMode(drama.id, "strict");

  const healthy = getDirectorReadiness(episode.id);
  assert.equal(healthy.assemblyId, assemblyId);
  assert.equal(healthy.blocked, false);
  assert.ok(!healthy.issues.some((item) => item.stage === "assembly" && item.severity === "error"));
  assert.equal(directorGate(episode.id, "assembly").blocked, false);
  assert.doesNotMatch(directorGate(episode.id, "assembly").message, /strict|advisory|video|assembly|story/i);

  // 实际 EDL 只保留结果镜并裁短：应报出缺失前置因果与关键保护区被裁。
  const now = new Date().toISOString();
  run("UPDATE assemblies SET edl_json=?, updated_at=? WHERE id=?", JSON.stringify({
    version: 1,
    excludedShotIds: [shots[0].id],
    clips: [{
      id: "clip-2", shotId: shots[1].id, assetId: mediaSecond.video!.id,
      sourceInMs: 0, sourceOutMs: 3000,
      transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1,
    }],
  }), now, assemblyId);

  const broken = getDirectorReadiness(episode.id);
  assert.equal(broken.blocked, true);
  const assemblyErrors = broken.issues.filter((item) => item.stage === "assembly" && item.severity === "error");
  assert.ok(assemblyErrors.some((item) =>
    item.code.includes("CAUSALITY") && item.shotCode === "SH002"
    && typeof item.timeMs === "number" && item.action.length > 0));
  assert.ok(assemblyErrors.some((item) =>
    item.code === "ASSEMBLY_PROTECTION_LOSS" && item.shotCode === "SH002"
    && typeof item.timeMs === "number" && item.action.length > 0));
  assert.equal(directorGate(episode.id, "assembly").blocked, true);

  setDirectorMode(drama.id, "advisory");
  const advisory = getDirectorReadiness(episode.id);
  assert.equal(advisory.blocked, false);
  const advisoryGate = directorGate(episode.id, "assembly");
  assert.equal(advisoryGate.blocked, false);
  assert.match(advisoryGate.message, /不阻断/);
  assert.doesNotMatch(advisoryGate.message, /strict|advisory|video|assembly|story/i);
  assert.deepEqual(advisoryGate.issues, advisory.issues);

  // 旧片已有优选视频但没有关键帧：严格模式不因缺旧关键帧误封总装。
  const legacyDrama = createDrama({ title: "旧片视频" });
  const legacy = twoShotFixture(legacyDrama.id, "E01");
  saveBrief(legacy.episode.id, { goal: "她回家", opening: "推门", ending: "她关门。", hook: "" });
  saveEpisodeCausalityPlan(legacy.episode.id, confirmedPlan(), { confirm: true });
  const legacyFirstVideo = addMedia(legacyDrama.id, legacy.shots[0], ["video"]);
  const legacySecondVideo = addMedia(legacyDrama.id, legacy.shots[1], ["video"]);
  insertAssembly(legacy.episode, [
    { shot: legacy.shots[0], assetId: legacyFirstVideo.video!.id },
    { shot: legacy.shots[1], assetId: legacySecondVideo.video!.id },
  ]);
  setDirectorMode(legacyDrama.id, "strict");
  const legacyReadiness = getDirectorReadiness(legacy.episode.id);
  assert.equal(legacyReadiness.keyframeCount, 0);
  assert.equal(legacyReadiness.blocked, false);
  assert.ok(!legacyReadiness.issues.some((item) => item.severity === "error" && item.code.includes("KEYFRAME")));
  assert.ok(legacyReadiness.issues.some((item) =>
    item.code === "KEYFRAME_MISSING_LEGACY" && item.severity === "warning" && item.stage === "video"));
});

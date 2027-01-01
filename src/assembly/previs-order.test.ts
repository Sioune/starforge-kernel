import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-previs-order-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, newId, nowIso, run, toJson } = await import("../db.ts");
const {
  createDrama, createEpisode, createShot, createShotAsset, selectAsset, updateEpisode,
} = await import("../domain.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");
const { buildAssemblyPrevisReview } = await import("./previs-rework.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

type PlanMode = "confirmed" | "derived" | "none";

function fixture(options: {
  planMode?: PlanMode;
  suspense?: boolean;
  multiGoalEvidence?: boolean;
} = {}) {
  const planMode = options.planMode ?? "confirmed";
  const drama = createDrama({ title: `预演顺序-${newId("d")}` });
  const episode = createEpisode({ dramaId: drama.id, title: "预演顺序集", sourceScript: "" });
  const s1 = createShot({
    episodeId: episode.id, code: "SH001", title: "女主申辩", durationMs: 8000,
    specJson: JSON.stringify({ logline: "女主殿前申辩。", beats: [{ startSec: 0, endSec: 8, action: "女主跪地申辩。" }] }),
  });
  const s2 = createShot({
    episodeId: episode.id, code: "SH002", title: "太子回应与握紧玉佩", durationMs: 10000,
    specJson: JSON.stringify({
      logline: "太子回应，她握紧玉佩。",
      beats: [{ startSec: 0, endSec: 10, action: "太子回应，她握紧玉佩。" }],
    }),
  });
  const s3 = createShot({
    episodeId: episode.id, code: "SH003", title: "东宫推毒酒", durationMs: 6000,
    specJson: JSON.stringify({ logline: "东宫推上毒酒。", beats: [{ startSec: 0, endSec: 6, action: "东宫端出毒酒。" }] }),
  });
  const assets = new Map<string, string>();
  for (const shot of [s1, s2, s3]) {
    const asset = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
      path: join(dir, `${shot.code}-${shot.id}.mp4`), bytes: 10, durationMs: shot.durationMs,
      sha256: `${shot.id}-vid`,
    });
    selectAsset(shot.id, asset.id);
    assets.set(shot.id, asset.id);
  }

  const goalCues = [{ shotCode: "SH001", startSec: 1, endSec: 5, evidence: "女主跪在殿中申辩" }];
  if (options.multiGoalEvidence) {
    goalCues.push({ shotCode: "SH002", startSec: 0, endSec: 1, evidence: "申辩余音延续到 SH002 开头" });
  }
  const nodes: Array<Record<string, unknown>> = [
    {
      id: "goal", kind: "goal", sceneId: "scene-1", character: "女主",
      summary: "女主殿前申辩", cues: goalCues, prerequisites: [],
    },
    {
      id: "trigger", kind: "trigger", sceneId: "scene-1", character: "太子",
      summary: "太子回应拒不留情",
      cues: [{ shotCode: "SH002", startSec: 1, endSec: 4, evidence: "太子冷声回应" }],
      prerequisites: ["goal"], expectsReaction: true,
    },
    {
      id: "reaction", kind: "reaction", sceneId: "scene-1", character: "女主",
      summary: "女主握紧玉佩放弃申辩",
      cues: [{ shotCode: "SH002", startSec: 4, endSec: 9, evidence: "她垂眼握紧玉佩" }],
      prerequisites: ["trigger"],
    },
    {
      id: "outcome", kind: "outcome", sceneId: "scene-1", character: "东宫",
      summary: "东宫推上毒酒",
      cues: [{ shotCode: "SH003", startSec: 0, endSec: 3, evidence: "东宫案几端出毒酒" }],
      prerequisites: ["reaction"],
    },
  ];
  if (options.suspense) {
    nodes.push({
      id: "suspense-1", kind: "suspense", sceneId: "scene-1",
      summary: "刻意不解释毒酒给谁", intentionalSuspense: true, suspenseReason: "刻意留白",
      cues: [{ shotCode: "SH003", startSec: 0, endSec: 2, evidence: "只拍毒酒不解释" }],
      prerequisites: ["goal"],
    });
  }
  const planInput = {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{
      id: "scene-1", order: 1, title: "金殿", summary: "女主申辩，太子回应，东宫推毒酒。",
      shotCodes: ["SH001", "SH002", "SH003"],
    }],
    nodes,
  };
  if (planMode === "confirmed") {
    const saved = saveEpisodeCausalityPlan(episode.id, planInput, { confirm: true });
    assert.equal(saved.status, "confirmed");
    assert.equal(saved.stale, false);
  } else if (planMode === "derived") {
    const saved = saveEpisodeCausalityPlan(
      episode.id,
      { ...planInput, derived: true, needsReview: true },
      { confirm: false },
    );
    assert.equal(saved.derived, true);
  }

  const makeClip = (shot: (typeof s1) | (typeof s2) | (typeof s3), overrides: Record<string, unknown> = {}) => ({
    id: `clip-${shot.code}`,
    shotId: shot.id,
    assetId: assets.get(shot.id),
    sourceInMs: 0,
    sourceOutMs: shot.durationMs,
    transitionIn: { type: "hard-cut", durationMs: 0 },
    audioEnabled: true,
    speed: 1,
    ...overrides,
  });
  const clips = [makeClip(s1), makeClip(s2), makeClip(s3)];
  const assemblyId = newId("asm");
  const now = nowIso();
  run(
    `INSERT INTO assemblies (id, episode_id, title, status, canvas_width, canvas_height, fps, edl_json, qc_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    assemblyId, episode.id, "预演顺序测试", "draft", 834, 1112, 24,
    toJson({ version: 1, clips, excludedShotIds: [] }), "{}", now, now,
  );
  const saveClips = (nextClips: Array<Record<string, unknown>>) => {
    run(
      "UPDATE assemblies SET edl_json=?, updated_at=? WHERE id=?",
      toJson({ version: 1, clips: nextClips, excludedShotIds: [] }), nowIso(), assemblyId,
    );
  };
  return { drama, episode, s1, s2, s3, assemblyId, makeClip, saveClips };
}

function orderErrors(review: ReturnType<typeof buildAssemblyPrevisReview>, nodeId?: string) {
  return review.risks.filter((risk) => risk.kind === "causality"
    && risk.severity === "error"
    && (risk.code === "EFFECT_BEFORE_CAUSE" || risk.code === "MISSING_PREREQUISITE")
    && (nodeId === undefined || risk.causalityNodeId === nodeId));
}

test("EDL 1,3,2 reports effect-before-cause on surviving outcome shot with mapped fields and fix", () => {
  const f = fixture();
  f.saveClips([f.makeClip(f.s1), f.makeClip(f.s3), f.makeClip(f.s2)]);
  const edlBefore = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", f.assemblyId)!.edl_json;
  const jobsBefore = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const risk = orderErrors(review, "outcome")[0];
  assert.ok(risk, "outcome before reaction must be detected in EDL order");
  assert.equal(risk!.code, "EFFECT_BEFORE_CAUSE");
  assert.equal(risk!.kind, "causality");
  assert.equal(risk!.severity, "error");
  assert.equal(risk!.shotCode, "SH003");
  assert.equal(risk!.shotId, f.s3.id);
  assert.equal(risk!.clipId, "clip-SH003");
  assert.equal(risk!.assemblyStartMs, 8000);
  assert.equal(risk!.causalityNodeId, "outcome");
  assert.match(risk!.message, /先果后因/);
  assert.match(risk!.suggestion ?? "", /后移|恢复/);
  assert.match(risk!.suggestion ?? "", /SH002/);
  const suggestion = review.suggestions.find((item) => item.kind === "causality-gap" && item.shotCode === "SH003");
  assert.ok(suggestion, "existing UI suggestion must show the causality-gap fix");
  assert.equal(suggestion!.shotCode, "SH003");
  assert.equal(suggestion!.clipId, "clip-SH003");
  assert.equal(suggestion!.assemblyStartMs, 8000);
  assert.equal(suggestion!.fix, risk!.suggestion);
  assert.equal(review.suggestions.some((item) => item.kind === "insert-shot" && item.shotCode === "SH003"), false);
  assert.equal(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", f.assemblyId)!.edl_json, edlBefore);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, jobsBefore);
});

test("EDL 2,1,3 reports trigger before goal at speed-mapped start; later reaction stays valid", () => {
  const f = fixture();
  f.saveClips([
    f.makeClip(f.s2, { speed: 2 }),
    f.makeClip(f.s1),
    f.makeClip(f.s3),
  ]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const risk = orderErrors(review, "trigger")[0];
  assert.ok(risk, "trigger before goal must be detected");
  assert.equal(risk!.code, "EFFECT_BEFORE_CAUSE");
  assert.equal(risk!.shotCode, "SH002");
  assert.equal(risk!.shotId, f.s2.id);
  assert.equal(risk!.clipId, "clip-SH002");
  // 触发证据源 1s，片段 2× 速：1000ms / 2 = 500ms。
  assert.equal(risk!.assemblyStartMs, 500);
  assert.equal(risk!.causalityNodeId, "trigger");
  assert.match(risk!.suggestion ?? "", /后移|恢复/);
  assert.match(risk!.suggestion ?? "", /SH001/);
  assert.equal(orderErrors(review, "reaction").length, 0);
  assert.equal(orderErrors(review, "outcome").length, 0);
  const suggestion = review.suggestions.find((item) => item.kind === "causality-gap" && item.shotCode === "SH002");
  assert.ok(suggestion);
  assert.equal(suggestion!.fix, risk!.suggestion);
});

test("deleting prerequisite shot reports missing prerequisite on surviving result shot", () => {
  const f = fixture();
  f.saveClips([f.makeClip(f.s2), f.makeClip(f.s3)]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const risk = orderErrors(review, "trigger")[0];
  assert.ok(risk, "deleted goal must be reported on trigger");
  assert.equal(risk!.code, "MISSING_PREREQUISITE");
  assert.equal(risk!.severity, "error");
  assert.equal(risk!.shotCode, "SH002");
  assert.equal(risk!.shotId, f.s2.id);
  assert.equal(risk!.clipId, "clip-SH002");
  assert.equal(risk!.assemblyStartMs, 1000);
  assert.equal(risk!.causalityNodeId, "trigger");
  assert.match(risk!.message, /前因缺失/);
  assert.match(risk!.suggestion ?? "", /恢复/);
  assert.match(risk!.suggestion ?? "", /SH001/);
  assert.equal(orderErrors(review, "reaction").length, 0);
  assert.equal(orderErrors(review, "outcome").length, 0);
  const suggestion = review.suggestions.find((item) => item.kind === "causality-gap" && item.shotCode === "SH002");
  assert.ok(suggestion);
  assert.equal(suggestion!.fix, risk!.suggestion);
});

test("correct order and repeated reaction playback do not false report", () => {
  const f = fixture();
  f.saveClips([f.makeClip(f.s1), f.makeClip(f.s2), f.makeClip(f.s3)]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(f.assemblyId)).length, 0);

  // 反应镜在正确顺序后重复回放，不能误报。
  f.saveClips([
    f.makeClip(f.s1),
    f.makeClip(f.s2),
    f.makeClip(f.s2, { id: "clip-SH002-repeat", sourceInMs: 4000, sourceOutMs: 9000 }),
    f.makeClip(f.s3),
  ]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(f.assemblyId)).length, 0);

  // 整镜重复回放也不改变首次出现顺序。
  f.saveClips([
    f.makeClip(f.s1),
    f.makeClip(f.s2),
    f.makeClip(f.s2, { id: "clip-SH002-again" }),
    f.makeClip(f.s3),
  ]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(f.assemblyId)).length, 0);
});

test("multiple prerequisite cues with any valid earlier evidence do not false report", () => {
  const f = fixture({ multiGoalEvidence: true });
  // 虽然 SH001 被移到 SH002 后面，但 goal 在 SH002 开头的另一条早证据已成立。
  f.saveClips([f.makeClip(f.s2), f.makeClip(f.s1), f.makeClip(f.s3)]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  assert.equal(orderErrors(review).length, 0);
});

test("intra-shot source trim, speed and transition use retained visible evidence", () => {
  // SH002 只保留 4–9s（2× 速）：触发证据 1–4s 已被裁掉，只剩反应结果。
  const trimmed = fixture();
  trimmed.saveClips([
    trimmed.makeClip(trimmed.s1),
    trimmed.makeClip(trimmed.s2, {
      id: "clip-SH002-trim", sourceInMs: 4000, sourceOutMs: 9000, speed: 2,
    }),
    trimmed.makeClip(trimmed.s3),
  ]);
  const trimmedReview = buildAssemblyPrevisReview(trimmed.assemblyId);
  const reactionRisk = orderErrors(trimmedReview, "reaction")[0];
  assert.ok(reactionRisk, "trimmed trigger evidence must surface on surviving reaction");
  assert.equal(reactionRisk!.code, "MISSING_PREREQUISITE");
  assert.equal(reactionRisk!.shotCode, "SH002");
  assert.equal(reactionRisk!.clipId, "clip-SH002-trim");
  assert.equal(reactionRisk!.assemblyStartMs, 8000);
  assert.equal(orderErrors(trimmedReview, "trigger").length, 0);

  // 只裁掉触发前半段但仍有可见重叠时，不应误报缺失。
  const partial = fixture();
  partial.saveClips([
    partial.makeClip(partial.s1),
    partial.makeClip(partial.s2, {
      id: "clip-SH002-partial", sourceInMs: 3000, sourceOutMs: 10000, speed: 2,
    }),
    partial.makeClip(partial.s3),
  ]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(partial.assemblyId)).length, 0);

  // 结果镜有 200ms 溶解、sourceIn=1s、2× 速：映射到总装 7800ms。
  const fx = fixture();
  fx.saveClips([
    fx.makeClip(fx.s1, { id: "clip-1" }),
    fx.makeClip(fx.s3, {
      id: "clip-SH003-fx", sourceInMs: 1000, sourceOutMs: 6000, speed: 2,
      transitionIn: { type: "fade", durationMs: 200 },
    }),
    fx.makeClip(fx.s2, { id: "clip-2" }),
  ]);
  const fxRisk = orderErrors(buildAssemblyPrevisReview(fx.assemblyId), "outcome")[0];
  assert.ok(fxRisk);
  assert.equal(fxRisk!.code, "EFFECT_BEFORE_CAUSE");
  assert.equal(fxRisk!.shotCode, "SH003");
  assert.equal(fxRisk!.clipId, "clip-SH003-fx");
  assert.equal(fxRisk!.assemblyStartMs, 7800);
});

test("same shot split into multiple segments uses actual EDL order, not original shot order", () => {
  const f = fixture();
  f.saveClips([
    f.makeClip(f.s1, { id: "clip-1" }),
    // 先出现 SH002 的反应半段（源 4–9s），后出现触发半段（源 0–4s）。
    f.makeClip(f.s2, { id: "clip-SH002-reaction", sourceInMs: 4000, sourceOutMs: 9000 }),
    f.makeClip(f.s2, { id: "clip-SH002-trigger", sourceInMs: 0, sourceOutMs: 4000 }),
    f.makeClip(f.s3, { id: "clip-3" }),
  ]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const risk = orderErrors(review, "reaction")[0];
  assert.ok(risk, "reaction segment before trigger segment must be detected");
  assert.equal(risk!.code, "EFFECT_BEFORE_CAUSE");
  assert.equal(risk!.shotCode, "SH002");
  assert.equal(risk!.shotId, f.s2.id);
  assert.equal(risk!.clipId, "clip-SH002-reaction");
  assert.equal(risk!.assemblyStartMs, 8000);
  assert.equal(risk!.causalityNodeId, "reaction");
  assert.equal(orderErrors(review, "trigger").length, 0);
  assert.equal(orderErrors(review, "outcome").length, 0);
});

test("intentional suspense and stale/unplanned old footage do not false report", () => {
  const suspense = fixture({ suspense: true });
  suspense.saveClips([suspense.makeClip(suspense.s3), suspense.makeClip(suspense.s1), suspense.makeClip(suspense.s2)]);
  const suspenseReview = buildAssemblyPrevisReview(suspense.assemblyId);
  assert.equal(orderErrors(suspenseReview, "outcome").length > 0, true);
  assert.equal(orderErrors(suspenseReview, "suspense-1").length, 0);

  const none = fixture({ planMode: "none" });
  none.saveClips([none.makeClip(none.s1), none.makeClip(none.s3), none.makeClip(none.s2)]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(none.assemblyId)).length, 0);

  const derived = fixture({ planMode: "derived" });
  derived.saveClips([derived.makeClip(derived.s1), derived.makeClip(derived.s3), derived.makeClip(derived.s2)]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(derived.assemblyId)).length, 0);

  const stale = fixture();
  updateEpisode(stale.episode.id, { sourceScript: "原剧本已修改，旧因果计划已过期。" });
  stale.saveClips([stale.makeClip(stale.s1), stale.makeClip(stale.s3), stale.makeClip(stale.s2)]);
  assert.equal(orderErrors(buildAssemblyPrevisReview(stale.assemblyId)).length, 0);
});

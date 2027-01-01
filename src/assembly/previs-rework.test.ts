import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-assembly-previs-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, newId, nowIso, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");
const { saveEpisodePrevisManual } = await import("../previs/director-previs.ts");
const {
  buildAssemblyPrevisReview, compareAssemblyVersionDiff, listAssemblyVersionEntries, prepareLocalShotRepair,
} = await import("./previs-rework.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const script = "太子：所以，更不能留他。\n她放弃申辩，握紧玉佩，转身退下。";

function fixture() {
  const drama = createDrama({ title: "总装返工项目" });
  createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "C01", entityName: "苏昭宁", itemType: "identity-face", title: "苏昭宁" });
  createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "P01", entityName: "玉佩", itemType: "prop-master", title: "玉佩" });
  const episode = createEpisode({ dramaId: drama.id, title: "总装返工集", sourceScript: script });
  const s1 = createShot({
    episodeId: episode.id, code: "SH001", title: "入殿", durationMs: 8000,
    specJson: JSON.stringify({
      logline: "苏昭宁入殿陈情。",
      firstFrame: "苏昭宁走进金殿，殿外雨声不断。",
      beats: [{ startSec: 0, endSec: 5, action: "苏昭宁跪下陈述，殿外雨声不断。" }],
      performance: "她压住呼吸。", camera: "中景。",
      lastFrame: "苏昭宁跪在金殿，手中握着玉佩，雨声不断。",
      focusCharacters: ["苏昭宁"], dialogue: [], narration: [], ambientAudio: "雨声",
    }),
  });
  const s2 = createShot({
    episodeId: episode.id, code: "SH002", title: "拒绝", durationMs: 10000,
    specJson: JSON.stringify({
      logline: "太子拒绝她。",
      firstFrame: "太子站在殿上，殿外雨停。",
      beats: [{ startSec: 0, endSec: 5, action: "太子冷声拒绝她，殿外雨停。" }],
      performance: "太子神情冷淡。", camera: "近景。",
      lastFrame: "苏昭宁跪着，双手发抖。",
      focusCharacters: [],
      dialogue: [{ speaker: "太子", line: "所以，更不能留他。", startSec: 1, endSec: 3 }],
      narration: [],
    }),
  });
  const s3 = createShot({
    episodeId: episode.id, code: "SH003", title: "无声反应", durationMs: 6000,
    specJson: JSON.stringify({
      logline: "她放弃申辩。",
      firstFrame: "她站在殿角。",
      beats: [{ startSec: 0, endSec: 6, action: "她一言不发，缓缓握紧玉佩。" }],
      performance: "她沉默垂眼握紧玉佩，放弃申辩。", camera: "特写。",
      lastFrame: "她握紧玉佩退下。",
      dialogue: [], narration: [],
    }),
  });
  const s4 = createShot({
    episodeId: episode.id, code: "SH004", title: "刺剑", durationMs: 8000,
    specJson: JSON.stringify({
      logline: "侍卫刺剑。",
      firstFrame: "地上出现一道血痕，侍卫拔剑指向太子。",
      beats: [{ startSec: 0, endSec: 4, action: "侍卫一剑刺中太子，血溅当场。" }],
      performance: "侍卫咬牙。", camera: "近景。",
      lastFrame: "太子倒地。",
      dialogue: [], narration: [],
    }),
  });
  const assets = new Map<string, string>();
  for (const shot of [s1, s2, s3, s4]) {
    const asset = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
      path: join(dir, `${shot.code}.mp4`), bytes: 10, durationMs: shot.durationMs, sha256: `${shot.code}-vid`,
    });
    selectAsset(shot.id, asset.id);
    assets.set(shot.id, asset.id);
  }
  saveEpisodeCausalityPlan(episode.id, {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{ id: "scene1", order: 1, title: "金殿", summary: "太子拒绝她。", sourceQuote: "太子：所以，更不能留他。", shotCodes: ["SH001", "SH002", "SH003", "SH004"] }],
    nodes: [{
      id: "dec1", kind: "decision", sceneId: "scene1", character: "太子",
      summary: "太子决定更不能留他", sourceQuote: "太子：所以，更不能留他。",
      cues: [{ shotCode: "SH002", startSec: 1, endSec: 3, evidence: "太子说所以更不能留他" }],
      prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: true,
    }],
  }, { confirm: false });
  const clips = [s1, s2, s3, s4].map((shot) => ({
    id: newId("acl"), shotId: shot.id, assetId: assets.get(shot.id), sourceInMs: 0, sourceOutMs: shot.durationMs,
    transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1,
  }));
  const assemblyId = newId("asm");
  const now = nowIso();
  run(
    `INSERT INTO assemblies (id, episode_id, title, status, canvas_width, canvas_height, fps, edl_json, qc_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    assemblyId, episode.id, "总装返工集", "draft", 834, 1112, 24, toJson({ version: 1, clips, excludedShotIds: [] }), "{}", now, now,
  );
  // Historical EDL with clip 2 shorter and clip 4 missing.
  const oldClips = clips.slice(0, 3).map((clip, index) => index === 1 ? { ...clip, sourceOutMs: 9000 } : clip);
  run(
    `INSERT INTO assembly_edl_history (id, assembly_id, title, edl_json, status, qc_json, reason, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    newId("aed"), assemblyId, "历史剪辑", toJson({ version: 1, clips: oldClips, excludedShotIds: [] }), "draft", "{}", "局部返工前", nowIso(),
  );
  return { drama, episode, shots: [s1, s2, s3, s4], keys: assets, assemblyId };
}

test("assembly review checks adjacent cuts, protections, missing reaction and edit versions", () => {
  const f = fixture();
  saveEpisodePrevisManual(f.episode.id, { protectedShotCodes: ["SH003"] });
  const review = buildAssemblyPrevisReview(f.assemblyId);
  // Adjacent cut SH001 -> SH002 carries character/prop/action/ambient continuity risks.
  for (const kind of ["character", "prop", "action", "ambient-audio", "state-anomaly"] as const) {
    assert.ok(review.risks.some((risk) => risk.kind === kind), `expected continuity risk ${kind}`);
  }
  // Missing reaction from causality plan becomes an insert-shot suggestion without auto spend.
  const insert = review.suggestions.find((suggestion) => suggestion.kind === "insert-shot");
  assert.ok(insert);
  assert.equal(insert!.protected, true);
  assert.equal(insert!.insertAfterShotCode, "SH002");
  assert.match(insert!.fix, /反应/);
  assert.equal(insert!.regenerate?.requiresExplicitConfirmation, true);
  // Silent reaction protection zone mapped from previs timeline onto assembly timeline.
  const zone = review.protectionZones.find((item) => item.kind === "silent-reaction" && item.shotCode === "SH003");
  assert.ok(zone, "silent reaction shot must be protected");
  assert.ok(zone!.assemblyStartMs >= 18000 && zone!.assemblyEndMs <= 24000);
  // Action risk entering protected SH003 must be marked keep-protected (no delete/speed fix).
  const protectedSuggestion = review.suggestions.find((suggestion) => suggestion.shotCode === "SH003" && suggestion.protected);
  assert.ok(protectedSuggestion);
  assert.match(protectedSuggestion!.fix, /禁止用修剪|保护区/);
  assert.equal(review.safety.noAutomaticSpend, true);
  assert.equal(review.safety.noConfirmedAssetOverwrite, true);
  assert.equal(review.safety.edlNonDestructive, true);

  const versions = listAssemblyVersionEntries(f.assemblyId);
  assert.equal(versions.length, 2);
  assert.equal(versions[0]!.id, "current");
  const history = versions.find((version) => !version.isCurrent)!;
  const diff = compareAssemblyVersionDiff(versions, history.id, "current")!;
  assert.ok(diff.summary.added >= 1, "current has added clip SH004");
  assert.ok(diff.summary.changed >= 1, "clip SH002 duration changed");
  assert.ok(diff.changes.some((change) => change.kind === "changed" && change.shotCode === "SH002"));
  assert.equal(compareAssemblyVersionDiff(versions, "nope", "current"), null);
});

test("local shot repair prepares plan only: no paid job, no confirmed asset overwrite", () => {
  const f = fixture();
  const jobsBefore = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
  const plan = prepareLocalShotRepair(f.assemblyId, f.shots[2]!.id, "补足她握紧玉佩的可见反应");
  assert.equal(plan.shotCode, "SH003");
  assert.equal(plan.protected, true);
  assert.equal(plan.requiresExplicitConfirmation, true);
  assert.equal(plan.willSpend, false);
  assert.equal(plan.willOverwriteConfirmedAsset, false);
  assert.equal(plan.currentVideoAssetId, f.keys.get(f.shots[2]!.id));
  assert.equal(plan.href, `#/shot/${f.shots[2]!.id}`);
  assert.match(plan.instructions, /可见反应/);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, jobsBefore);
  // Foreign episode shot is refused (project isolation).
  const otherDrama = createDrama({ title: "其他项目" });
  const otherEpisode = createEpisode({ dramaId: otherDrama.id, title: "其他集", sourceScript: "" });
  const foreignShot = createShot({ episodeId: otherEpisode.id, title: "外部镜", durationMs: 5000 });
  assert.throws(() => prepareLocalShotRepair(f.assemblyId, foreignShot.id, "x"), /不属于当前总装/);
});

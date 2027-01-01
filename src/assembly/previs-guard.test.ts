import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-previs-guard-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, run, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssemblyFromEpisode, getAssembly, saveAssemblySnapshot } = await import("./assembly.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");
const { saveEpisodePrevisManual } = await import("../previs/director-previs.ts");
const {
  buildAssemblyPrevisReview, compareAssemblyVersionDiff, prepareLocalShotRepair,
} = await import("./previs-rework.ts");
const { runSafeAssemblyDirector } = await import("./advisor.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");

after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

function makeVersionClip(overrides: Record<string, unknown>) {
  return {
    clipId: "c", shotId: "s", shotCode: "SH001", title: "镜", sourceInMs: 0, sourceOutMs: 1000,
    speed: 1, transitionIn: { type: "hard-cut", durationMs: 0 }, assetId: "a", effectiveDurationMs: 1000,
    ...overrides,
  };
}

test("版本对比检查有效速度、顺序与素材替换", () => {
  const from = {
    id: "v1", label: "旧", isCurrent: false, reason: "", status: "draft", createdAt: "",
    clipCount: 3, totalDurationMs: 0,
    clips: [
      makeVersionClip({ clipId: "c1", shotId: "s1", shotCode: "SH001", assetId: "a1", speed: 1.2, effectiveDurationMs: 1000 / 1.2 }),
      makeVersionClip({ clipId: "c2", shotId: "s2", shotCode: "SH002", assetId: "a2", speed: 1.2, effectiveDurationMs: 1000 / 1.2 }),
      makeVersionClip({ clipId: "c3", shotId: "s3", shotCode: "SH003", assetId: "a3", speed: 1.2, effectiveDurationMs: 1000 / 1.2 }),
    ],
  };
  const to = {
    ...from, id: "v2", label: "新",
    clips: [
      makeVersionClip({ clipId: "c2", shotId: "s2", shotCode: "SH002", assetId: "a2", speed: 1.2, effectiveDurationMs: 1000 / 1.2 }),
      makeVersionClip({ clipId: "c1", shotId: "s1", shotCode: "SH001", assetId: "a1-new", speed: 1.5, sourceInMs: 100, sourceOutMs: 900, effectiveDurationMs: 800 / 1.5 }),
      makeVersionClip({ clipId: "c3", shotId: "s3", shotCode: "SH003", assetId: "a3", speed: 1.2, effectiveDurationMs: 1000 / 1.2 }),
    ],
  };
  const diff = compareAssemblyVersionDiff([from, to], "v1", "v2");
  assert.ok(diff);
  assert.equal(diff.summary.reordered, true);
  assert.equal(diff.summary.changed, 1);
  const changed = diff.changes.find((change) => change.kind === "changed");
  assert.ok(changed);
  assert.match(changed.detail, /有效速度 1\.2× → 1\.5×/);
  assert.match(changed.detail, /替换\/更换了优选视频素材/);
  assert.match(changed.detail, /源区间/);
  assert.match(changed.detail, /有效时长/);
});

type MapFixtureOptions = {
  title: string;
  shots: Array<{ code: string; durationMs: number; spec?: Record<string, unknown> }>;
};

async function mapFixture(options: MapFixtureOptions) {
  const drama = createDrama({ title: options.title, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: options.title });
  const shots = options.shots.map((spec) => createShot({
    episodeId: episode.id, code: spec.code, title: spec.code, durationMs: spec.durationMs,
    specJson: JSON.stringify(spec.spec ?? {}),
  }));
  for (const [index, shot] of shots.entries()) {
    const asset = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
      path: join(testDataDir, `${options.title}-${index}.mp4`), bytes: 10, width: 120, height: 160,
      durationMs: options.shots[index]!.durationMs, sha256: `sha-${index}`,
    });
    assert.ok(selectAsset(shot.id, asset.id));
  }
  const created = await createAssemblyFromEpisode(episode.id);
  assert.ok(created.ok);
  return { drama, episode, shots, assemblyId: created.assembly.id };
}

function saveClips(assemblyId: string, clips: Array<Record<string, unknown>>, excludedShotIds?: string[]) {
  const saved = saveAssemblySnapshot(assemblyId, {
    clips: clips as never,
    ...(excludedShotIds ? { excludedShotIds } : {}),
  });
  assert.ok(saved.ok, saved.ok ? "" : saved.error);
}

test("保护区按源时间/速度/转场映射，重复分段不按整镜比例缩放", async () => {
  const f = await mapFixture({
    title: "previs-map",
    shots: [{ code: "SH001", durationMs: 10000 }, { code: "SH002", durationMs: 6000 }],
  });
  const [shot1, shot2] = f.shots;
  saveEpisodeCausalityPlan(f.episode.id, {
    version: 1, scenes: [], derived: false, needsReview: false, warnings: [],
    nodes: [{
      id: "outcome-1", kind: "outcome", summary: "关键结果", prerequisites: [],
      cues: [{ shotCode: "SH001", startSec: 2, endSec: 5, evidence: "关键结果可见" }],
    }],
  }, { confirm: true });
  saveEpisodePrevisManual(f.episode.id, { protectedShotCodes: ["SH002"] });
  const assetByShot = new Map(f.shots.map((shot) => [shot.id, getAssembly(f.assemblyId)!.clips.find((clip) => clip.shotId === shot.id)!.assetId]));
  saveClips(f.assemblyId, [
    {
      id: "c1", shotId: shot1!.id, assetId: assetByShot.get(shot1!.id), sourceInMs: 1000, sourceOutMs: 7000,
      transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 2,
    },
    {
      id: "c2", shotId: shot2!.id, assetId: assetByShot.get(shot2!.id), sourceInMs: 0, sourceOutMs: 6000,
      transitionIn: { type: "fade", durationMs: 200 }, audioEnabled: true, speed: 1,
    },
  ]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const zone1 = review.protectionZones.find((zone) => zone.shotId === shot1!.id);
  assert.ok(zone1, "SH001 关键保护区应映射到当前片段");
  // 源 2000–5000ms，片段从源 1000ms 开始、2 倍速：总装时间 500–2000ms，而不是按整镜缩放。
  assert.equal(zone1.assemblyStartMs, 500);
  assert.equal(zone1.assemblyEndMs, 2000);
  assert.equal(zone1.status, "preserved");
  assert.equal(zone1.preserved, true);
  assert.equal(zone1.trimmed, false);
  const manualZone = review.protectionZones.find((zone) => zone.shotId === shot2!.id);
  assert.ok(manualZone, "人工保护区应映射到当前片段");
  // 前一片段有效时长 6000/2=3000ms；200ms 溶解重叠后从 2800ms 开始，持续 6000ms。
  assert.equal(manualZone.manual, true);
  assert.equal(manualZone.assemblyStartMs, 2800);
  assert.equal(manualZone.assemblyEndMs, 8800);
  assert.equal(manualZone.preserved, true);
  assert.equal(review.protectionLosses.length, 0);
});

test("同一分镜被切成多段且速度不同时，保护区按各段源区间与速度映射", async () => {
  const f = await mapFixture({ title: "previs-split", shots: [{ code: "SH001", durationMs: 10000 }] });
  const shot1 = f.shots[0]!;
  saveEpisodeCausalityPlan(f.episode.id, {
    version: 1, scenes: [], derived: false, needsReview: false, warnings: [],
    nodes: [{
      id: "outcome-1", kind: "outcome", summary: "关键结果", prerequisites: [],
      cues: [{ shotCode: "SH001", startSec: 2, endSec: 5, evidence: "关键结果可见" }],
    }],
  }, { confirm: true });
  const assetId = getAssembly(f.assemblyId)!.clips[0]!.assetId;
  saveClips(f.assemblyId, [
    {
      id: "left", shotId: shot1.id, assetId, sourceInMs: 1000, sourceOutMs: 4000,
      transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 2,
    },
    {
      id: "right", shotId: shot1.id, assetId, sourceInMs: 4000, sourceOutMs: 7000,
      transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1,
    },
  ]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const fragments = review.protectionZones.filter((zone) => zone.shotId === shot1.id);
  assert.equal(fragments.length, 2);
  const leftFragment = fragments.find((zone) => zone.clipId === "left")!;
  const rightFragment = fragments.find((zone) => zone.clipId === "right")!;
  assert.equal(leftFragment.sourceStartMs, 2000);
  assert.equal(leftFragment.sourceEndMs, 4000);
  assert.equal(leftFragment.assemblyStartMs, 500);
  assert.equal(leftFragment.assemblyEndMs, 1500);
  assert.equal(rightFragment.sourceStartMs, 4000);
  assert.equal(rightFragment.sourceEndMs, 5000);
  assert.equal(rightFragment.assemblyStartMs, 1500);
  assert.equal(rightFragment.assemblyEndMs, 2500);
  assert.equal(fragments.every((zone) => zone.preserved === true), true);
  assert.equal(review.protectionLosses.length, 0);
});

test("保护区被裁或整镜缺失/排除时明确记录损失，不伪装成已保留", async () => {
  const f = await mapFixture({ title: "previs-loss", shots: [{ code: "SH001", durationMs: 10000 }] });
  const shot1 = f.shots[0]!;
  saveEpisodeCausalityPlan(f.episode.id, {
    version: 1, scenes: [], derived: false, needsReview: false, warnings: [],
    nodes: [{
      id: "outcome-1", kind: "outcome", summary: "关键结果", prerequisites: [],
      cues: [{ shotCode: "SH001", startSec: 2, endSec: 5, evidence: "关键结果可见" }],
    }],
  }, { confirm: true });
  const assetId = getAssembly(f.assemblyId)!.clips[0]!.assetId;
  saveClips(f.assemblyId, [{
    id: "trimmed", shotId: shot1.id, assetId, sourceInMs: 4000, sourceOutMs: 7000,
    transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 2,
  }]);
  const partial = buildAssemblyPrevisReview(f.assemblyId);
  const surviving = partial.protectionZones.find((zone) => zone.shotId === shot1.id);
  assert.ok(surviving);
  assert.equal(surviving.status, "partially-trimmed");
  assert.equal(surviving.preserved, false);
  assert.equal(surviving.trimmed, true);
  assert.equal(surviving.sourceStartMs, 4000);
  assert.equal(surviving.sourceEndMs, 5000);
  assert.equal(surviving.assemblyStartMs, 0);
  assert.equal(surviving.assemblyEndMs, 500);
  assert.ok(Math.abs(surviving.coverageRatio - 1 / 3) < 0.01);
  const loss = partial.protectionLosses.find((item) => item.shotId === shot1.id);
  assert.ok(loss);
  assert.equal(loss.status, "partially-trimmed");
  assert.deepEqual(loss.missingSourceRanges, [{ startMs: 2000, endMs: 4000 }]);
  assert.ok(partial.risks.some((risk) => risk.kind === "protection" && risk.protected === true && /已被裁掉/.test(risk.message)));
  const suggestion = partial.suggestions.find((item) => item.protected && /人工复核/.test(item.fix));
  assert.ok(suggestion);
  assert.equal(prepareLocalShotRepair(f.assemblyId, shot1.id).protected, true);

  // 整段保护区都被裁掉。
  saveClips(f.assemblyId, [{
    id: "trimmed-more", shotId: shot1.id, assetId, sourceInMs: 6000, sourceOutMs: 7000,
    transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1,
  }]);
  const fullyTrimmed = buildAssemblyPrevisReview(f.assemblyId);
  assert.equal(fullyTrimmed.protectionZones.some((zone) => zone.shotId === shot1.id), false);
  assert.equal(fullyTrimmed.protectionLosses.find((item) => item.shotId === shot1.id)?.status, "trimmed");

  // 整镜缺失（未标排除）与整镜被排除。
  saveClips(f.assemblyId, [], []);
  const missing = buildAssemblyPrevisReview(f.assemblyId);
  assert.equal(missing.protectionZones.length, 0);
  assert.equal(missing.protectionLosses.find((item) => item.shotId === shot1.id)?.status, "shot-missing");
  assert.ok(missing.risks.some((risk) => risk.kind === "protection" && /整镜已从当前总装缺失/.test(risk.message)));

  saveClips(f.assemblyId, [], [shot1.id]);
  const excluded = buildAssemblyPrevisReview(f.assemblyId);
  assert.equal(excluded.protectionZones.length, 0);
  assert.equal(excluded.protectionLosses.find((item) => item.shotId === shot1.id)?.status, "shot-excluded");
  assert.ok(excluded.risks.some((risk) => risk.kind === "protection" && /已从当前总装排除/.test(risk.message)));
});

test("旧派生因果保护区不会把每个镜头永久锁死", async () => {
  const f = await mapFixture({ title: "previs-derived", shots: [{ code: "SH001", durationMs: 10000 }] });
  const shot1 = f.shots[0]!;
  saveEpisodeCausalityPlan(f.episode.id, {
    version: 1, scenes: [], derived: true, needsReview: true, warnings: [],
    nodes: [{
      id: "derived-reaction", kind: "reaction", derived: true, summary: "旧派生反应", prerequisites: [],
      cues: [{ shotCode: "SH001", startSec: 0, endSec: 4, evidence: "旧派生" }],
    }],
  });
  const review = buildAssemblyPrevisReview(f.assemblyId);
  assert.equal(review.protectionZones.length, 0);
  assert.equal(review.protectionLosses.length, 0);
  assert.equal(review.risks.some((risk) => risk.kind === "protection"), false);
  assert.equal(prepareLocalShotRepair(f.assemblyId, shot1.id).protected, false);
});

test("相邻切点按真实 EDL 顺序检查，重复镜与角色/道具承接不丢失", async () => {
  const f = await mapFixture({
    title: "previs-continuity",
    shots: [
      { code: "SH001", durationMs: 5000, spec: { firstFrame: "站在门外", lastFrame: "阿绫举起玉佩" } },
      { code: "SH002", durationMs: 5000, spec: { firstFrame: "站台远景", lastFrame: "萧景衡转身" } },
    ],
  });
  const now = new Date().toISOString();
  run("INSERT INTO asset_items(id,drama_id,kind,entity_name,item_type,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
    "item-char", f.drama.id, "character", "阿绫", "identity-face", "阿绫", now, now);
  run("INSERT INTO asset_items(id,drama_id,kind,entity_name,item_type,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
    "item-char2", f.drama.id, "character", "萧景衡", "identity-face", "萧景衡", now, now);
  run("INSERT INTO asset_items(id,drama_id,kind,entity_name,item_type,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
    "item-prop", f.drama.id, "prop", "玉佩", "prop-master", "玉佩", now, now);
  const [shot1, shot2] = f.shots;
  const current = getAssembly(f.assemblyId)!;
  const asset1 = current.clips.find((clip) => clip.shotId === shot1!.id)!.assetId;
  const asset2 = current.clips.find((clip) => clip.shotId === shot2!.id)!.assetId;
  saveClips(f.assemblyId, [
    { id: "c1", shotId: shot1!.id, assetId: asset1, sourceInMs: 0, sourceOutMs: 5000, transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1 },
    { id: "c2", shotId: shot2!.id, assetId: asset2, sourceInMs: 0, sourceOutMs: 5000, transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1 },
    { id: "c3", shotId: shot1!.id, assetId: asset1, sourceInMs: 0, sourceOutMs: 5000, transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1 },
  ]);
  const review = buildAssemblyPrevisReview(f.assemblyId);
  const propRisk = review.risks.find((risk) => risk.id === "prop:SH001:SH002:玉佩");
  assert.ok(propRisk, "SH001→SH002 的道具承接风险不能因缺少道具表而丢失");
  assert.equal(propRisk.clipId, "c2");
  const firstCharacter = review.risks.find((risk) => risk.id === "character:SH001:SH002");
  assert.ok(firstCharacter);
  assert.equal(firstCharacter.clipId, "c2");
  const repeatedCharacter = review.risks.find((risk) => risk.id === "character:SH002:SH001");
  assert.ok(repeatedCharacter, "重复出现的 SH001 仍参与相邻切点检查");
  assert.equal(repeatedCharacter.clipId, "c3");
});

test("自动导演在含高风险模式下也跳过会伤害保护区/手工保护的 EDL 操作且理由清晰", async () => {
  const videoPath = join(testDataDir, "director-protected.mp4");
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=120x160:r=12:d=5.2",
    "-c:v", "libx264", videoPath,
  ], { timeoutMs: 30_000 });
  upsertProfile({ id: "text-codex-local", label: "Codex", capability: "text", adapter: "codex-agent", enabled: true });
  const drama = createDrama({ title: "director-protected", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E09", title: "保护区自动剪辑" });
  const shotA = createShot({ episodeId: episode.id, code: "SH001", title: "受影响镜", durationMs: 5000 });
  const shotB = createShot({ episodeId: episode.id, code: "SH002", title: "相邻镜", durationMs: 3000 });
  for (const [index, shot] of [shotA, shotB].entries()) {
    const asset = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: videoPath,
      bytes: statSync(videoPath).size, sha256: `sha-protected-${index}`, width: 120, height: 160, durationMs: 5000,
    });
    assert.ok(selectAsset(shot.id, asset.id));
  }
  const created = await createAssemblyFromEpisode(episode.id);
  assert.ok(created.ok);
  const assetA = created.assembly.clips.find((clip) => clip.shotId === shotA.id)!.assetId;
  const assetB = created.assembly.clips.find((clip) => clip.shotId === shotB.id)!.assetId;
  saveClips(created.assembly.id, [
    { id: "protected-clip", shotId: shotA.id, assetId: assetA, sourceInMs: 0, sourceOutMs: 5000, transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1.25 },
    { id: "other-clip", shotId: shotB.id, assetId: assetB, sourceInMs: 0, sourceOutMs: 3000, transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1.2 },
  ]);
  saveEpisodeCausalityPlan(episode.id, {
    version: 1, scenes: [], derived: false, needsReview: false, warnings: [],
    nodes: [{
      id: "outcome-protected", kind: "outcome", summary: "关键结果", prerequisites: [],
      cues: [{ shotCode: "SH001", startSec: 1, endSec: 3, evidence: "关键结果可见" }],
    }],
  }, { confirm: true });
  const before = getAssembly(created.assembly.id)!.clips.map((clip) => ({
    id: clip.id, shotId: clip.shotId, assetId: clip.assetId, sourceInMs: clip.sourceInMs, sourceOutMs: clip.sourceOutMs,
    transitionIn: clip.transitionIn, audioEnabled: clip.audioEnabled, speed: clip.speed,
  }));
  const beforeHistory = get<{ n: number }>("SELECT COUNT(*) n FROM assembly_edl_history WHERE assembly_id=?", created.assembly.id)!.n;
  const adapter = getAdapter("codex-agent")!;
  const original = adapter.run;
  adapter.run = async () => ({
    ok: true,
    output: {
      kind: "text",
      text: JSON.stringify({
        reply: "尝试调整受保护片段",
        severity: "warning",
        suggestions: [
          { clipId: "protected-clip", shotId: shotA.id, shotCode: "SH001", action: "trim", instruction: "裁掉开头",
            reason: "拖沓", parameters: { sourceInMs: 1500, sourceOutMs: 5000, confidence: 0.99 } },
          { clipId: "protected-clip", shotId: shotA.id, shotCode: "SH001", action: "remove-range", instruction: "切除中段",
            reason: "重复", parameters: { sourceStartMs: 1500, sourceEndMs: 2500, confidence: 0.99, visualStatus: "located", speechConflicts: [] } },
          { clipId: "protected-clip", shotId: shotA.id, shotCode: "SH001", action: "speed", instruction: "提速",
            reason: "节奏", parameters: { rate: 1.5, confidence: 0.99 } },
          { clipId: "protected-clip", shotId: shotA.id, shotCode: "SH001", action: "transition", instruction: "加溶解",
            reason: "转场", parameters: { type: "fade", durationMs: 200 } },
          { clipId: "protected-clip", shotId: shotA.id, shotCode: "SH001", action: "reorder", instruction: "后移",
            reason: "重排", parameters: { targetIndex: 1, confidence: 0.99, causalityPreserved: true } },
        ],
        reviewCoverage: {
          continuity: { checked: true, status: "issues", summary: "检查完成", checkedClipCount: 2, checkedBoundaryCount: 1, affectedShotCodes: ["SH001"] },
          paceAndRepetition: { checked: true, status: "issues", summary: "检查完成", checkedClipCount: 2, checkedBoundaryCount: 1, affectedShotCodes: ["SH001"] },
        },
      }),
    },
  });
  try {
    const result = await runSafeAssemblyDirector(created.assembly.id, "protected-guard-run", { allowRisky: true });
    assert.ok(result.ok, JSON.stringify(result));
    if (result.ok) {
      assert.equal(result.summary.applied.length, 0);
      assert.equal(result.summary.skipped.length, 5);
      for (const item of result.summary.skipped) {
        assert.match(item.reason, /保护/);
        assert.match(item.reason, /人工复核/);
      }
    }
    const afterClips = getAssembly(created.assembly.id)!.clips.map((clip) => ({
      id: clip.id, shotId: clip.shotId, assetId: clip.assetId, sourceInMs: clip.sourceInMs, sourceOutMs: clip.sourceOutMs,
      transitionIn: clip.transitionIn, audioEnabled: clip.audioEnabled, speed: clip.speed,
    }));
    assert.deepEqual(afterClips, before);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_edl_history WHERE assembly_id=?", created.assembly.id)!.n, beforeHistory);
  } finally {
    adapter.run = original;
  }
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-previs-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getEpisode, selectAsset, updateShot } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { buildEpisodePrevisCanvas, inspectPrevisContinuityRisks, saveEpisodePrevisManual } = await import("./director-previs.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const script = [
  "【场次一 · 金殿】",
  "太子：所以，更不能留他。",
  "她在殿角沉默垂眼，握紧玉佩，放弃申辩。",
  "地上酒液未干，突然出现一道血痕。",
].join("\n");

const panels = ["First", "过渡1", "过渡2", "Last"].map((role, index) => ({
  role, position: ["左上", "右上", "左下", "右下"][index]!, description: `面板${index + 1}`,
}));

function fixture(dramaId?: string) {
  const drama = dramaId ? { id: dramaId } : createDrama({ title: "导演预演项目" });
  const episode = createEpisode({
    dramaId: drama.id, title: "功臣之女预演", synopsis: "她拿父亲救主之功辩白被拒，放弃申辩。",
    sourceScript: script,
  });
  const s1 = createShot({
    episodeId: episode.id, code: "SH001", title: "泼酒", durationMs: 8000,
    keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "太子将酒泼在地上。", firstFrame: "太子站在殿中举杯。",
      beats: [{ startSec: 0, endSec: 4, action: "太子举杯把酒泼在地上，酒液溅开。" }],
      performance: "太子神情冷淡。", camera: "中景固定。", lastFrame: "地上酒液反光，太子站着。",
      dialogue: [], narration: [], ambientAudio: "殿外雨声不断",
    }),
  });
  const s2 = createShot({
    episodeId: episode.id, code: "SH002", title: "血痕", durationMs: 8000,
    keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "地上突然出现血痕。", firstFrame: "地上酒液旁突然出现一道血痕。",
      beats: [{ startSec: 0, endSec: 4, action: "众人盯着血痕，还没有人拔剑。" }],
      performance: "众人惊疑。", camera: "俯拍地面。", lastFrame: "血痕留在地上。",
      dialogue: [{ speaker: "太子", line: "所以，更不能留他。", startSec: 1, endSec: 3 }],
      narration: [],
    }),
  });
  const s3 = createShot({
    episodeId: episode.id, code: "SH003", title: "刺剑", durationMs: 8000,
    keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "侍卫刺剑。", firstFrame: "侍卫拔剑。",
      beats: [{ startSec: 0, endSec: 4, action: "侍卫拔剑刺向太子，血溅当场。" }],
      performance: "侍卫咬牙。", camera: "近景。", lastFrame: "剑尖停在半空。",
      dialogue: [], narration: [],
    }),
  });
  const s4 = createShot({
    episodeId: episode.id, code: "SH004", title: "无声反应", durationMs: 6000,
    keyframePanels: panels,
    specJson: JSON.stringify({
      logline: "她放弃申辩。", firstFrame: "她站在殿角。",
      beats: [{ startSec: 0, endSec: 3, action: "她一言不发，缓缓握紧玉佩。" }],
      performance: "她沉默垂眼握紧玉佩。", camera: "特写。", lastFrame: "她握紧玉佩退下。",
      dialogue: [], narration: [],
    }),
  });
  // Keyframes for SH001, SH003, SH004 — SH002 deliberately missing to test honest warning.
  for (const shot of [s1, s3, s4]) {
    const asset = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
      path: join(dir, `${shot.code}.png`), bytes: 10, sha256: `${shot.code}-img`,
    });
    selectAsset(shot.id, asset.id);
  }
  saveEpisodeCausalityPlan(episode.id, {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{ id: "scene1", order: 1, title: "金殿", summary: "太子拒绝并出现血痕。", sourceQuote: "太子：所以，更不能留他。", shotCodes: ["SH001", "SH002", "SH003", "SH004"] }],
    nodes: [
      {
        id: "fact1", kind: "fact", sceneId: "scene1", character: "太子",
        summary: "地上酒液旁出现血痕", sourceQuote: "地上酒液未干，突然出现一道血痕。",
        cues: [{ shotCode: "SH002", startSec: 0, endSec: 2, evidence: "首帧出现血痕" }],
        prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
      },
      {
        id: "dec1", kind: "decision", sceneId: "scene1", character: "太子",
        summary: "太子决定更不能留他", sourceQuote: "太子：所以，更不能留他。",
        cues: [{ shotCode: "SH002", startSec: 1, endSec: 3, evidence: "太子说「所以，更不能留他。」" }],
        prerequisites: ["fact1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: true,
      },
    ],
  }, { confirm: false });
  return { drama, episode, shots: [s1, s2, s3, s4] };
}

test("canvas auto-links scene, shots, causality, assets and timeline, and highlights causality/state risks", () => {
  const f = fixture();
  const canvas = buildEpisodePrevisCanvas(f.episode.id);
  const types = new Set(canvas.nodes.map((node) => node.type));
  for (const type of ["scene", "shot", "causality", "asset", "timeline"]) assert.ok(types.has(type as never), `missing node type ${type}`);
  const kinds = new Set(canvas.edges.map((edge) => edge.kind));
  for (const kind of ["scene-shot", "shot-causality", "causality-dependency", "shot-asset", "timeline-shot"]) {
    assert.ok(kinds.has(kind as never), `missing edge kind ${kind}`);
  }
  // Both requirement examples are flagged at the right node/shot/time.
  const stateRisk = canvas.risks.find((risk) => risk.kind === "state-anomaly" && risk.shotCode === "SH002");
  assert.ok(stateRisk, "must flag sudden blood mark before sword cause");
  assert.equal(stateRisk!.severity, "error");
  assert.match(stateRisk!.message, /血痕/);
  const reactionRisk = canvas.risks.find((risk) => risk.kind === "causality" && risk.code === "MISSING_REACTION");
  assert.ok(reactionRisk, "must surface missing reaction from causality review");
  assert.equal(reactionRisk!.nodeId, "cz:dec1");
  assert.equal(reactionRisk!.causalityNodeId, "dec1");
  assert.equal(reactionRisk!.shotCode, "SH002");
  assert.equal(reactionRisk!.timeSec, 1);
  assert.equal(reactionRisk!.protected, true);

  // Animatic: four panels ordered, real timeline offsets, honest missing-keyframe/audio warnings.
  const animatic = canvas.animatic;
  assert.equal(animatic.durationMs, 30000);
  assert.equal(animatic.shots[0]!.panelSegments.length, 4);
  assert.deepEqual(animatic.shots[0]!.panelSegments.map((segment) => segment.crop), ["top-left", "top-right", "bottom-left", "bottom-right"]);
  assert.ok(animatic.shots[0]!.keyframeUrl?.includes("/api/assets/"));
  assert.equal(animatic.shots[1]!.hasKeyframe, false);
  assert.ok(animatic.shots[1]!.warnings.some((warning) => warning.includes("缺少优选关键帧")));
  assert.ok(animatic.warnings.some((warning) => warning.includes("未加载人工参考音轨")));
  // Decision cue SH002 1-3s => global 9000-11000ms.
  const mappedDialogue = animatic.shots[1]!.dialogue[0]!;
  assert.equal(mappedDialogue.startMs, 9000);
  assert.equal(mappedDialogue.endMs, 11000);
  // Silent reaction shot gets protection zone.
  assert.equal(animatic.shots[3]!.silentReactionProtected, true);
  assert.ok(animatic.protectionZones.some((zone) => zone.kind === "silent-reaction" && zone.shotCode === "SH004"));
  assert.ok(animatic.protectionZones.some((zone) => zone.kind === "narrative-critical"
    && zone.shotCode === "SH002" && zone.reason.includes("太子决定更不能留他")));
});

test("canvas manual relations, evidence, sfx and positions persist; invalid references are refused; edits stale on shot change", () => {
  const f = fixture();
  const canvas = buildEpisodePrevisCanvas(f.episode.id);
  const saved = saveEpisodePrevisManual(f.episode.id, {
    edges: [{
      id: "e-manual-1", from: "scene:scene1", to: "shot:SH003", label: "因果补证",
      evidence: "泼酒导致血痕，再导致刺剑", note: "人工关系", createdAt: new Date().toISOString(),
    }],
    evidence: { "cz:fact1": "人工复核：血痕应在刺剑之后出现" },
    nodeNotes: { "cz:dec1": "需要补她放弃申辩的可见反应", "shot:SH003": "复拍时保留刺剑动作" },
    positions: { "shot:SH003": { x: 480, y: 310 } },
    sfxCues: [{ id: "manual-sfx-1", label: "酒液溅开", shotCode: "SH001", startMs: 1000, endMs: 2500 }],
    protectedShotCodes: ["SH001"],
    referenceAudioLabel: "本地参考音轨.wav",
  });
  assert.equal(saved.manual.edges.length, 1);
  assert.ok(saved.edges.some((edge) => edge.manual && edge.id === "manual:e-manual-1" && edge.label === "因果补证"));
  const causalityNode = saved.nodes.find((node) => node.id === "cz:fact1")!;
  const causalityDetail = causalityNode.detail as Record<string, unknown>;
  assert.equal(causalityDetail.evidence, "人工复核：血痕应在刺剑之后出现");
  assert.equal(causalityDetail.manualEvidence, "人工复核：血痕应在刺剑之后出现");
  assert.equal(causalityDetail.evidenceSource, "manual-supplement");
  assert.match(String(causalityDetail.autoEvidence), /首帧出现血痕/);
  assert.equal(causalityDetail.sourceQuote, "地上酒液未干，突然出现一道血痕。");
  assert.equal(causalityDetail.sourceQuoteOrigin, "original-script");
  const moved = saved.nodes.find((node) => node.id === "shot:SH003")!;
  assert.equal(moved.x, 480);
  assert.equal(moved.y, 310);
  assert.equal((moved.detail as Record<string, unknown>).note, "复拍时保留刺剑动作");
  assert.ok(saved.animatic.sfxCues.some((cue) => cue.label === "酒液溅开" && cue.source === "manual"));
  assert.ok(saved.animatic.protectionZones.some((zone) => zone.shotCode === "SH001" && zone.reason.includes("人工标记")));
  assert.equal(saved.animatic.audio.referenceLabel, "本地参考音轨.wav");
  assert.equal(getEpisode(f.episode.id)?.sourceScript, script, "manual canvas evidence must not rewrite the original script");
  // 手工证据清空后回到自动证据，不能把人工备注当成原剧本事实。
  const cleared = saveEpisodePrevisManual(f.episode.id, { evidence: { "cz:fact1": "   " } });
  const clearedNode = cleared.nodes.find((node) => node.id === "cz:fact1")!;
  assert.equal((clearedNode.detail as Record<string, unknown>).evidenceSource, "auto-plan");
  assert.match(String((clearedNode.detail as Record<string, unknown>).evidence), /首帧出现血痕/);

  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    edges: [{ id: "bad", from: "scene:nope", to: "shot:SH001", label: "x", evidence: "", note: "", createdAt: new Date().toISOString() }],
  }), /不存在的节点/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    edges: [{ id: "bad-loop", from: "shot:SH001", to: "shot:SH001", label: "x", evidence: "", note: "", createdAt: new Date().toISOString() }],
  }), /不能连接到自身/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    sfxCues: [{ id: "bad", label: "雷声", shotCode: "SH999", startMs: 0, endMs: 100 }],
  }), /不存在的分镜/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    sfxCues: [{ id: "bad-time", label: "雷声", shotCode: "SH001", startMs: 0, endMs: 8001 }],
  }), /时间越界/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    sfxCues: [{ id: "bad-negative", label: "雷声", shotCode: "SH001", startMs: -1, endMs: 100 }],
  }), /时间越界/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    sfxCues: [{ id: "bad-zero", label: "雷声", shotCode: "SH001", startMs: 100, endMs: 100 }],
  }), /时间越界/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    nodeNotes: { "shot:SH999": "无效备注" },
  }), /不存在的节点/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    evidence: { "cz:nope": "无效证据" },
  }), /不存在的因果节点/);
  assert.throws(() => saveEpisodePrevisManual(f.episode.id, {
    protectedShotCodes: ["SH999"],
  }), /不存在的分镜/);

  // Manual shot change invalidates canvas edits but does not wipe them.
  updateShot(f.shots[2]!.id, { title: "刺剑（复拍）" });
  const stale = buildEpisodePrevisCanvas(f.episode.id);
  assert.equal(stale.stale, true);
  assert.ok(stale.risks.some((risk) => risk.kind === "stale"));
  assert.equal(stale.manual.edges.length, 1);
  // 过期人工保护/音效/证据不自动套用到当前镜头。
  assert.equal(stale.animatic.protectionZones.some((zone) => zone.shotCode === "SH001" && zone.reason.includes("人工标记")), false);
  assert.equal(stale.animatic.sfxCues.some((cue) => cue.label === "酒液溅开" && cue.source === "manual"), false);
  assert.equal(stale.edges.some((edge) => edge.manual), false);
  const staleFact = stale.nodes.find((node) => node.id === "cz:fact1")!;
  assert.equal((staleFact.detail as Record<string, unknown>).evidenceSource, "auto-plan");
  assert.equal((staleFact.detail as Record<string, unknown>).manualEvidence, "");

  // Project isolation: another episode has none of the first episode's manual edits.
  const drama2 = createDrama({ title: "隔离预演项目" });
  const other = fixture(drama2.id);
  const otherCanvas = buildEpisodePrevisCanvas(other.episode.id);
  assert.equal(otherCanvas.manual.edges.length, 0);
  assert.equal(otherCanvas.nodes.find((node) => node.id === "cz:fact1")?.detail?.evidence === "人工复核：血痕应在刺剑之后出现", false);
});

test("pure continuity check does not flag blood when an earlier cause/setup exists", () => {
  const base = createDrama({ title: "连续性纯测试" });
  const episode = createEpisode({ dramaId: base.id, title: "纯检查", sourceScript: "" });
  const cause = createShot({
    episodeId: episode.id, code: "SH001", title: "刺伤", durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: "侍卫拔剑。", beats: [{ startSec: 0, endSec: 5, action: "侍卫刺中太子，鲜血流出。" }], lastFrame: "太子手臂受伤。" }),
  });
  const blood = createShot({
    episodeId: episode.id, code: "SH002", title: "血痕", durationMs: 5000,
    specJson: JSON.stringify({ firstFrame: "地面出现血痕。", beats: [{ startSec: 0, endSec: 5, action: "镜头掠过血痕。" }], lastFrame: "血痕清晰。" }),
  });
  const risks = inspectPrevisContinuityRisks([cause, blood], {});
  assert.ok(!risks.some((risk) => risk.kind === "state-anomaly"));
});

test("canvas auto layout keeps every asset of multi-asset shots separate from other nodes", () => {
  const drama = createDrama({ title: "自动排版项目" });
  const episode = createEpisode({ dramaId: drama.id, title: "多资产镜头", sourceScript: "" });
  for (const [index, code] of ["SH001", "SH002"].entries()) {
    const shot = createShot({
      episodeId: episode.id, code, title: `多资产镜 ${index + 1}`, ord: index + 1, durationMs: 6000,
      keyframePanels: panels,
      specJson: JSON.stringify({
        firstFrame: `${code} 首帧`, beats: [], lastFrame: `${code} 尾帧`,
        dialogue: [], narration: [],
      }),
    });
    const image = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
      path: join(dir, `${code}.png`), bytes: 10, sha256: `${code}-layout-img`,
    });
    const video = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
      path: join(dir, `${code}.mp4`), bytes: 10, sha256: `${code}-layout-vid`,
    });
    selectAsset(shot.id, image.id);
    selectAsset(shot.id, video.id);
    for (const refIndex of [0, 1]) {
      const item = createAssetItem({
        dramaId: drama.id,
        kind: refIndex === 0 ? "character" : "prop",
        entityCode: `${code}-${refIndex}`,
        entityName: `${code} ${refIndex === 0 ? "人物" : "道具"}`,
        itemType: refIndex === 0 ? "identity-face" : "prop-master",
        title: `${code} 资产 ${refIndex}`,
      });
      run(
        "INSERT INTO shot_asset_refs (id, shot_id, item_id, role, created_at) VALUES (?,?,?,?,?)",
        `sar-${shot.id}-${refIndex}`, shot.id, item.id, refIndex === 0 ? "character" : "prop", new Date().toISOString(),
      );
    }
  }
  const canvas = buildEpisodePrevisCanvas(episode.id);
  for (const code of ["SH001", "SH002"]) {
    const assetNodes = canvas.nodes.filter((node) => node.type === "asset" && node.shotCode === code);
    assert.ok(assetNodes.length >= 3, `${code} must expose at least 3 asset nodes`);
  }
  const layoutNodes = canvas.nodes.filter((node) => node.type === "shot" || node.type === "asset");
  for (let i = 0; i < layoutNodes.length; i += 1) {
    for (let j = i + 1; j < layoutNodes.length; j += 1) {
      const a = layoutNodes[i]!, b = layoutNodes[j]!;
      const overlaps = a.x < b.x + b.width && b.x < a.x + a.width
        && a.y < b.y + b.height && b.y < a.y + a.height;
      assert.equal(overlaps, false, `${a.id} overlaps ${b.id}`);
    }
  }
});

test("animatic keeps single keyframes full and only splits confirmed four-panel images by real position", () => {
  const drama = createDrama({ title: "单幅四格项目" });
  const episode = createEpisode({ dramaId: drama.id, title: "单幅与四格", sourceScript: "" });
  const single = createShot({
    episodeId: episode.id, code: "SH001", title: "单幅", ord: 1, durationMs: 8000,
    keyframePanels: [{ role: "First", position: "左上", description: "单幅关键帧" }],
    specJson: JSON.stringify({ firstFrame: "她站在殿角。", beats: [], dialogue: [], narration: [] }),
  });
  const promptFour = createShot({
    episodeId: episode.id, code: "SH002", title: "提示词四格", ord: 2, durationMs: 8000,
    keyframePanels: [],
    keyframePrompt: [
      "左上（First）：画面中太子站在殿中举杯，神情冷淡。",
      "右上（过渡1）：太子把酒泼在地上，酒液四溅开来。",
      "左下（过渡2）：地上酒液反光，众人低头看去。",
      "右下（Last）：地上出现一道血痕，众人惊疑。",
    ].join("\n"),
    specJson: JSON.stringify({ firstFrame: "太子举杯。", beats: [], dialogue: [], narration: [] }),
  });
  const positionFour = createShot({
    episodeId: episode.id, code: "SH003", title: "乱序四格", ord: 3, durationMs: 6000,
    keyframePanels: [
      { role: "Last", position: "右下", description: "末" },
      { role: "First", position: "左上", description: "首" },
      { role: "过渡2", position: "左下", description: "三" },
      { role: "过渡1", position: "右上", description: "二" },
    ],
    specJson: JSON.stringify({ firstFrame: "四格首帧。", beats: [], dialogue: [], narration: [] }),
  });
  for (const shot of [single, promptFour, positionFour]) {
    const asset = createShotAsset({
      dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
      path: join(dir, `${shot.code}.png`), bytes: 10, sha256: `${shot.code}-panel-img`,
    });
    selectAsset(shot.id, asset.id);
  }
  const canvas = buildEpisodePrevisCanvas(episode.id);
  const byCode = new Map(canvas.animatic.shots.map((shot) => [shot.shotCode, shot]));
  const singleShot = byCode.get("SH001")!;
  assert.equal(singleShot.panelSegments.length, 1);
  assert.equal(singleShot.panelSegments[0]!.crop, "full");
  assert.deepEqual([singleShot.panelSegments[0]!.startMs, singleShot.panelSegments[0]!.endMs], [0, 8000]);
  assert.ok(singleShot.keyframeUrl?.includes("/api/assets/"));

  const promptShot = byCode.get("SH002")!;
  assert.equal(promptShot.panelSegments.length, 4);
  assert.deepEqual(promptShot.panelSegments.map((segment) => segment.position), ["左上", "右上", "左下", "右下"]);
  assert.deepEqual(promptShot.panelSegments.map((segment) => segment.crop), ["top-left", "top-right", "bottom-left", "bottom-right"]);

  const fourShot = byCode.get("SH003")!;
  assert.equal(fourShot.panelSegments.length, 4);
  assert.deepEqual(fourShot.panelSegments.map((segment) => segment.role), ["First", "过渡1", "过渡2", "Last"]);
  assert.deepEqual(fourShot.panelSegments.map((segment) => segment.crop), ["top-left", "top-right", "bottom-left", "bottom-right"]);
  assert.deepEqual(fourShot.panelSegments.map((segment) => [segment.startMs, segment.endMs]), [[0, 1500], [1500, 3000], [3000, 4500], [4500, 6000]]);
});

test("stale manual protections and evidence are not auto-applied after resplit; explicit confirm or rebuild works", () => {
  const f = fixture();
  saveEpisodePrevisManual(f.episode.id, {
    edges: [{
      id: "old-edge", from: "scene:scene1", to: "shot:SH003", label: "旧关系",
      evidence: "旧证据", note: "旧备注", createdAt: new Date().toISOString(),
    }],
    evidence: { "cz:fact1": "旧镜人工证据" },
    nodeNotes: { "shot:SH001": "旧镜备注", "cz:dec1": "旧节点备注" },
    positions: { "shot:SH001": { x: 333, y: 222 } },
    sfxCues: [{ id: "old-sfx", label: "旧音效", shotCode: "SH001", startMs: 0, endMs: 1500 }],
    protectedShotCodes: ["SH001"],
    referenceAudioLabel: "旧音轨.wav",
  });
  // 重拆后沿用旧编号但内容变化，且因果计划也换成新节点（同编号）。
  updateShot(f.shots[0]!.id, {
    title: "泼酒（重拆）",
    specJson: JSON.stringify({
      firstFrame: "重拆后的新首帧。", beats: [], lastFrame: "重拆后的新尾帧。",
      dialogue: [], narration: [],
    }),
  });
  saveEpisodeCausalityPlan(f.episode.id, {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{ id: "scene1", order: 1, title: "金殿", summary: "重拆后的场次。", sourceQuote: "太子：所以，更不能留他。", shotCodes: ["SH001", "SH002", "SH003", "SH004"] }],
    nodes: [{
      id: "fact1", kind: "fact", sceneId: "scene1", character: "太子",
      summary: "重拆后的新事实", sourceQuote: "地上酒液未干，突然出现一道血痕。",
      cues: [{ shotCode: "SH002", startSec: 0, endSec: 2, evidence: "重拆后的声画证据" }],
      prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
    }],
  }, { confirm: false });
  const stale = buildEpisodePrevisCanvas(f.episode.id);
  assert.equal(stale.stale, true);
  assert.ok(stale.manual.protectedShotCodes.includes("SH001"));
  assert.ok(stale.manual.sfxCues.some((cue) => cue.label === "旧音效"));
  assert.equal(stale.animatic.protectionZones.some((zone) => zone.id === "zone:manual:SH001"), false);
  assert.equal(stale.animatic.sfxCues.some((cue) => cue.label === "旧音效"), false);
  assert.equal(stale.animatic.audio.referenceLabel, null);
  assert.equal(stale.nodes.find((node) => node.id === "shot:SH001")?.detail?.note, undefined);
  const staleFact = stale.nodes.find((node) => node.id === "cz:fact1")!;
  assert.equal((staleFact.detail as Record<string, unknown>).manualEvidence, "");
  assert.match(String((staleFact.detail as Record<string, unknown>).evidence), /重拆后的声画证据/);

  // 明确复核后重新保存：重新绑定当前指纹并生效。
  const confirmed = saveEpisodePrevisManual(f.episode.id, {
    evidence: { "cz:fact1": "复核后人工证据" },
    protectedShotCodes: ["SH001"],
  });
  assert.equal(confirmed.stale, false);
  assert.ok(confirmed.animatic.protectionZones.some((zone) => zone.id === "zone:manual:SH001"));
  assert.ok(confirmed.animatic.sfxCues.some((cue) => cue.label === "旧音效" && cue.source === "manual"));
  assert.equal(confirmed.animatic.audio.referenceLabel, "旧音轨.wav");
  assert.equal(
    (confirmed.nodes.find((node) => node.id === "cz:fact1")!.detail as Record<string, unknown>).manualEvidence,
    "复核后人工证据",
  );

  // 也可以清空过期内容重新建立。
  const rebuilt = saveEpisodePrevisManual(f.episode.id, {
    edges: [], evidence: {}, nodeNotes: {}, positions: {}, sfxCues: [],
    protectedShotCodes: [], referenceAudioLabel: null,
  });
  assert.equal(rebuilt.stale, false);
  assert.equal(rebuilt.manual.edges.length, 0);
  assert.equal(rebuilt.animatic.protectionZones.some((zone) => zone.id === "zone:manual:SH001"), false);
  assert.equal(rebuilt.animatic.sfxCues.some((cue) => cue.label === "旧音效"), false);
  assert.equal(rebuilt.animatic.audio.referenceLabel, null);
  assert.equal(
    (rebuilt.nodes.find((node) => node.id === "cz:fact1")!.detail as Record<string, unknown>).manualEvidence,
    "",
  );
});

test("derived causality plan does not auto-lock the whole film with protection zones", () => {
  const drama = createDrama({ title: "派生保护测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "派生计划", sourceScript: "太子：不可留他。" });
  const createTalkShot = (code: string, ord: number, line: string) => createShot({
    episodeId: episode.id, code, title: code, ord, durationMs: 5000,
    specJson: JSON.stringify({
      firstFrame: "太子站在殿中。", beats: [{ startSec: 0, endSec: 2, action: "太子开口说话。" }],
      performance: "太子神情冷淡。", lastFrame: "太子转身。",
      dialogue: [{ speaker: "太子", line, startSec: 0.5, endSec: 2 }], narration: [],
    }),
  });
  createTalkShot("SH001", 1, "不可留他。");
  createTalkShot("SH002", 2, "此事到此为止。");
  saveEpisodeCausalityPlan(episode.id, {
    version: 1, derived: true, needsReview: true, warnings: [],
    scenes: [{ id: "scene1", order: 1, title: "殿中", summary: "", shotCodes: ["SH001", "SH002"] }],
    nodes: [{
      id: "derived-dec", kind: "decision", sceneId: "scene1", character: "太子",
      summary: "太子决定不可留他", sourceQuote: "太子：不可留他。",
      cues: [{ shotCode: "SH001", startSec: 0.5, endSec: 2, evidence: "太子台词" }],
      prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: true,
    }],
  }, { confirm: false });
  const canvas = buildEpisodePrevisCanvas(episode.id);
  assert.equal(canvas.animatic.protectionZones.some((zone) => zone.id.startsWith("zone:derived-dec:")), false);
  assert.equal(canvas.animatic.protectionZones.length, 0);
  const reactionRisk = canvas.risks.find((risk) => risk.kind === "causality" && risk.code === "MISSING_REACTION");
  assert.ok(reactionRisk);
  assert.equal(reactionRisk!.protected, false);
});

test("grounded confirmed causality plan protects silent reaction without false state anomaly", () => {
  const drama = createDrama({ title: "正常版本测试" });
  const episode = createEpisode({
    dramaId: drama.id, title: "正常因果", sourceScript: "侍卫刺中太子。\n她沉默垂眼，握紧玉佩。",
  });
  createShot({
    episodeId: episode.id, code: "SH001", title: "刺伤", durationMs: 5000,
    specJson: JSON.stringify({
      firstFrame: "侍卫拔剑。", beats: [{ startSec: 0, endSec: 2, action: "侍卫刺中太子，鲜血流出。" }],
      performance: "侍卫咬牙。", lastFrame: "太子手臂受伤。", dialogue: [], narration: [],
    }),
  });
  createShot({
    episodeId: episode.id, code: "SH002", title: "无声反应", durationMs: 5000,
    specJson: JSON.stringify({
      firstFrame: "她站在殿角。", beats: [{ startSec: 0, endSec: 3, action: "她沉默垂眼，握紧玉佩。" }],
      performance: "她沉默垂眼握紧玉佩。", lastFrame: "她握紧玉佩退下。", dialogue: [], narration: [],
    }),
  });
  saveEpisodeCausalityPlan(episode.id, {
    version: 1, derived: false, needsReview: false, warnings: [],
    scenes: [{ id: "scene1", order: 1, title: "金殿", summary: "刺伤后她无声反应。", shotCodes: ["SH001", "SH002"] }],
    nodes: [
      {
        id: "trg1", kind: "trigger", sceneId: "scene1", character: "太子",
        summary: "侍卫刺中太子", sourceQuote: "侍卫刺中太子。",
        cues: [{ shotCode: "SH001", startSec: 0, endSec: 2, evidence: "侍卫刺中太子，鲜血流出" }],
        prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: true,
      },
      {
        id: "react1", kind: "reaction", sceneId: "scene1", character: "她",
        summary: "她沉默握紧玉佩", sourceQuote: "她沉默垂眼，握紧玉佩。",
        cues: [{ shotCode: "SH002", startSec: 0, endSec: 2, evidence: "她沉默垂眼握紧玉佩" }],
        prerequisites: ["trg1"], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
      },
    ],
  }, { confirm: true });
  const canvas = buildEpisodePrevisCanvas(episode.id);
  assert.equal(canvas.causalityStatus, "confirmed");
  assert.equal(canvas.risks.some((risk) => risk.kind === "state-anomaly"), false);
  assert.equal(canvas.risks.some((risk) => risk.code === "MISSING_REACTION"), false);
  assert.ok(canvas.animatic.protectionZones.some((zone) => zone.kind === "silent-reaction"
    && zone.shotCode === "SH002" && zone.id.startsWith("zone:react1:")));
});

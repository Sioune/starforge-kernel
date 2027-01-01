import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activePanelAt, buildPanelSegments, protectionZoneAt, resolveAnimaticFrame, shotAtTime, totalAnimaticDuration,
} from "./previs-playback.ts";
import type { PrevisAnimatic, PrevisAnimaticShot } from "./previs-model.ts";

function shot(overrides: Partial<PrevisAnimaticShot> = {}): PrevisAnimaticShot {
  const durationMs = overrides.durationMs ?? 10000;
  const startMs = overrides.startMs ?? 0;
  const panels = [
    { role: "First", position: "左上", description: "首帧" },
    { role: "过渡1", position: "右上", description: "过渡一" },
    { role: "过渡2", position: "左下", description: "过渡二" },
    { role: "Last", position: "右下", description: "尾帧" },
  ];
  return {
    shotId: "s1", shotCode: "SH001", title: "测试镜", ord: 1, sceneId: null,
    startMs, endMs: startMs + durationMs, durationMs,
    keyframeAssetId: "ast1", keyframeUrl: "/api/assets/ast1/file", hasKeyframe: true, hasVideo: false, videoAssetId: null,
    panels, panelSegments: buildPanelSegments(durationMs, panels),
    dialogue: [], narration: [], subtitles: [], protectionZones: [], silentReactionProtected: false, warnings: [],
    ...overrides,
  };
}

test("four-panel keyframe plays panels in order across shot time instead of showing one static sheet", () => {
  const segments = buildPanelSegments(10000, [
    { role: "Last", position: "右下", description: "末" },
    { role: "First", position: "左上", description: "首" },
    { role: "过渡2", position: "左下", description: "二" },
    { role: "过渡1", position: "右上", description: "一" },
  ]);
  assert.deepEqual(segments.map((segment) => segment.role), ["First", "过渡1", "过渡2", "Last"]);
  assert.deepEqual(segments.map((segment) => segment.crop), ["top-left", "top-right", "bottom-left", "bottom-right"]);
  assert.deepEqual(segments.map((segment) => [segment.startMs, segment.endMs]), [[0, 2500], [2500, 5000], [5000, 7500], [7500, 10000]]);
  const sh = shot();
  assert.equal(activePanelAt(sh, 100)?.panelIndex, 0);
  assert.equal(activePanelAt(sh, 2600)?.panelIndex, 1);
  assert.equal(activePanelAt(sh, 5100)?.panelIndex, 2);
  assert.equal(activePanelAt(sh, 9900)?.panelIndex, 3);
  // 单幅/不足四格不盲切成四份，按整幅一次展示。
  const single = buildPanelSegments(8000, []);
  assert.equal(single.length, 1);
  assert.equal(single[0]!.crop, "full");
  assert.equal(single[0]!.startMs, 0);
  assert.equal(single[0]!.endMs, 8000);
});

test("four panels are ordered by real position and crop matches that position", () => {
  const segments = buildPanelSegments(8000, [
    { role: "面板D", position: "右下", description: "末" },
    { role: "面板B", position: "右上", description: "二" },
    { role: "面板A", position: "左上", description: "首" },
    { role: "面板C", position: "左下", description: "三" },
  ]);
  assert.deepEqual(segments.map((segment) => segment.position), ["左上", "右上", "左下", "右下"]);
  assert.deepEqual(segments.map((segment) => segment.crop), ["top-left", "top-right", "bottom-left", "bottom-right"]);
  assert.deepEqual(segments.map((segment) => [segment.startMs, segment.endMs]), [[0, 2000], [2000, 4000], [4000, 6000], [6000, 8000]]);
  // 角色名与位置冲突时以真实位置为准，不盲按顺序切。
  const positionWins = buildPanelSegments(4000, [
    { role: "First", position: "右下", description: "实际右下" },
    { role: "过渡1", position: "左上", description: "实际左上" },
    { role: "过渡2", position: "右上", description: "实际右上" },
    { role: "Last", position: "左下", description: "实际左下" },
  ]);
  assert.deepEqual(positionWins.map((segment) => segment.position), ["左上", "右上", "左下", "右下"]);
  assert.deepEqual(positionWins.map((segment) => segment.crop), ["top-left", "top-right", "bottom-left", "bottom-right"]);
});

test("single keyframe or missing panel plan stays full instead of blind four-way crop", () => {
  const single = buildPanelSegments(6000, [{ role: "First", position: "左上", description: "单幅关键帧" }]);
  assert.equal(single.length, 1);
  assert.equal(single[0]!.crop, "full");
  assert.equal(single[0]!.role, "First");
  assert.equal(single[0]!.position, "左上");
  assert.deepEqual([single[0]!.startMs, single[0]!.endMs], [0, 6000]);

  const unknown = buildPanelSegments(6000, []);
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]!.crop, "full");
  assert.deepEqual([unknown[0]!.startMs, unknown[0]!.endMs], [0, 6000]);
  const sh = shot({ panels: [], panelSegments: single });
  assert.equal(activePanelAt(sh, 3200)?.crop, "full");
  assert.equal(activePanelAt(sh, 3200)?.panelIndex, 0);
});

test("animatic resolves shot, panel, subtitles, sfx and missing media by real timeline time", () => {
  const dialogueCue = {
    id: "SH001:dialogue:1", kind: "dialogue" as const, speaker: "功臣之女", text: "求陛下开恩。",
    shotCode: "SH001", shotId: "s1", startMs: 1000, endMs: 4000, localStartMs: 1000, localEndMs: 4000,
  };
  const subtitleCue = { ...dialogueCue, kind: "subtitle" as const };
  const sh = shot({ dialogue: [dialogueCue], subtitles: [subtitleCue] });
  const sh2 = shot({
    shotId: "s2", shotCode: "SH002", title: "第二镜", ord: 2, startMs: 10000, endMs: 16000, durationMs: 6000,
    hasKeyframe: false, keyframeUrl: null, keyframeAssetId: null,
  });
  const animatic: PrevisAnimatic = {
    episodeId: "ep1", durationMs: 16000, shots: [sh, sh2], scenes: [], sfxCues: [
      { id: "sfx1", label: "雨声", shotCode: "SH001", startMs: 3000, endMs: 5000, source: "spec" },
    ],
    protectionZones: [{ id: "z1", kind: "silent-reaction", shotCode: "SH002", startMs: 13000, endMs: 15000, reason: "无声反应保护" }],
    audio: { referenceLabel: null, hasNarrationOrDialogue: true, localSpeechRecommended: true },
    warnings: ["SH002 缺少优选关键帧"],
  };
  assert.equal(totalAnimaticDuration(animatic), 16000);
  assert.equal(shotAtTime(animatic.shots, 10500)?.shotCode, "SH002");
  const frame = resolveAnimaticFrame(animatic, 3200);
  assert.equal(frame.shot?.shotCode, "SH001");
  assert.equal(frame.panel?.panelIndex, 1);
  assert.equal(frame.activeSubtitles[0]?.text, "求陛下开恩。");
  assert.deepEqual(frame.activeSfx, ["雨声"]);
  assert.equal(frame.activeSpeech?.id, "SH001:dialogue:1");
  assert.ok(frame.missingMedia.some((warning) => warning.includes("未加载人工参考音轨")));
  const missingFrame = resolveAnimaticFrame(animatic, 14000);
  assert.equal(missingFrame.shot?.shotCode, "SH002");
  assert.ok(missingFrame.missingMedia.some((warning) => warning.includes("SH002 缺少优选关键帧")));
  assert.equal(protectionZoneAt(animatic, 14000)?.id, "z1");
  assert.equal(protectionZoneAt(animatic, 5000), null);
  assert.deepEqual(resolveAnimaticFrame(animatic, 2500).activeSfx, []);
});

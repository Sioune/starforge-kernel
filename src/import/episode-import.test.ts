import assert from "node:assert/strict";
import test from "node:test";
import { planEpisodeImport } from "./episode-import.ts";

test("imports structured episode JSON without dropping scripts or character names", () => {
  const planned = planEpisodeImport({
    characters: [{ name: "苏昭宁" }, { name: "谢沉渊" }],
    episodes: [{
      episode: 1,
      title: "大婚之夜，他杀我满门",
      duration_target_seconds: 180,
      shots: [{
        shot: 1,
        timecode: "00:03-00:08",
        scene: "雨夜皇宫长廊",
        shot_type: "稳定器后退跟拍",
        visual: "苏昭宁沿长廊奔跑，发现前方刑台。",
        dialogue: [{ speaker: "苏昭宁", line: "爹！" }],
        voiceover: ["大婚那夜。"],
      }],
    }],
  }, { createShots: false });

  assert.equal(planned.ok, true);
  if (!planned.ok) return;
  const episode = planned.plan.episodes[0];
  assert.equal(episode.code, "E01");
  assert.equal(episode.ord, 1);
  assert.equal(episode.durationMs, 180_000);
  assert.equal(episode.sourceStatus, "structured-shots");
  assert.match(episode.sourceScript, /项目具名角色.*苏昭宁、谢沉渊/);
  assert.match(episode.sourceScript, /\*\*3–8秒｜雨夜皇宫长廊\*\*/);
  assert.match(episode.sourceScript, /对白：苏昭宁：爹！/);
});

test("imports summary/key beats as an outline and reports source quality", () => {
  const planned = planEpisodeImport({
    episodes: [{
      episode: 2,
      title: "这一世，我不嫁了",
      duration_target_seconds: 180,
      summary: "苏昭宁确认重生，并与父亲苏靖重逢。",
      key_beats: ["焚烧嫁衣", "进宫退婚"],
      ending_hook: "萧承煜脸上的笑消失。",
    }],
  }, { createShots: false });

  assert.equal(planned.ok, true);
  if (!planned.ok) return;
  const episode = planned.plan.episodes[0];
  assert.equal(episode.sourceStatus, "outline");
  assert.equal(episode.synopsis, "苏昭宁确认重生，并与父亲苏靖重逢。");
  assert.match(episode.sourceScript, /关键情节：[\s\S]*1\. 焚烧嫁衣/);
  assert.match(episode.sourceScript, /结尾钩子：萧承煜脸上的笑消失/);
  assert.ok(planned.plan.summary.warnings.some((warning) => warning.includes("只有剧情梗概/关键情节")));
});

test("marks title-only rows as missing instead of silently treating them as script", () => {
  const planned = planEpisodeImport({ episodes: [{ episode: 1, title: "只有标题" }] }, { createShots: false });
  assert.equal(planned.ok, true);
  if (!planned.ok) return;
  assert.equal(planned.plan.episodes[0].sourceStatus, "missing");
  assert.equal(planned.plan.episodes[0].sourceScript, "");
  assert.ok(planned.plan.summary.warnings.some((warning) => warning.includes("禁止 AI 拆镜")));
});

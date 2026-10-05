import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-prompt-writer-qc-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset } = await import("../domain.ts");
const { keyframeContinuitySignature } = await import("./keyframe-image-qc.ts");
const { prepareShotPromptRequest, parseShotPromptOutput, applyShotPromptResult } = await import("./prompt-writer.ts");

after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

const drama = createDrama({ title: "关键帧自检返工测试" });
const episode = createEpisode({ dramaId: drama.id, title: "第一集" });
const shot = createShot({ episodeId: episode.id, title: "凤冠落地", prompt: "新娘快步穿过东宫；本镜没有凤冠。" });
const otherShot = createShot({ episodeId: episode.id, title: "其他镜头", prompt: "守卫开门。" });

function recordQc(shotId: string, status: "failed" | "warning" | "passed", at: string, hardIssues: string[], warnings: string[] = []) {
  const asset = createShotAsset({ dramaId: drama.id, shotId, kind: "image", mime: "image/png", path: join(testDataDir, `${at}.png`), bytes: 1, sha256: at });
  const report = {
    version: "keyframe-image-qc-v3", overall: status === "passed" ? "pass" : status === "warning" ? "warning" : "fail",
    score: status === "passed" ? 95 : 50, summary: "旧图检查", hardIssues, warnings,
    feedback: status === "passed" ? "" : "按原剧本修正四格画面", checkedAt: at,
    referenceManifest: "", continuitySignature: keyframeContinuitySignature(shotId, asset.id),
  };
  run(`INSERT INTO keyframe_image_qc
    (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, asset.id, shotId, status, toJson(report), "[]", "", at, at, at);
  return asset;
}

const modelOutput = JSON.stringify({ panels: [
  { position: "左上", role: "First", description: "新娘穿过空旷的东宫长廊，镜头从后方跟随。" },
  { position: "右上", role: "过渡1", description: "新娘继续快步向前，前方宫门逐渐进入画面。" },
  { position: "左下", role: "过渡2", description: "新娘走近宫门，双手扶住门框并向外张望。" },
  { position: "右下", role: "Last", description: "新娘穿过宫门，回头看向身后逐渐关闭的门。" },
] });

test("四格共同道具约束进入实际生图正文，不能被只取 panels 丢掉", () => {
  const output={...JSON.parse(modelOutput),prompt:"所有可见格的纸件严格保持窄长比例、固定折痕和阅读方向右下永久缺角；无字幕。"};
  const parsed=parseShotPromptOutput(otherShot.id,"keyframe",JSON.stringify(output));
  assert.ok(parsed.ok);
  if(parsed.ok)assert.match(parsed.result.prompt,/所有可见格的纸件严格保持窄长比例、固定折痕和阅读方向右下永久缺角/u);
  const forbidden=parseShotPromptOutput(otherShot.id,"keyframe",JSON.stringify({...output,prompt:"在画面下方添加对白字幕"}));
  assert.equal(forbidden.ok,false);
});

test("手动关键帧自检问题进入重新写作输入与最终可复制的生图提示词", () => {
  recordQc(otherShot.id, "failed", "2026-09-28T01:00:00.000Z", ["守卫盔甲颜色错误"]);
  recordQc(shot.id, "failed", "2026-09-28T02:00:00.000Z", ["左下突然出现凤冠，前镜没有"], ["右下宫门位置不清"]);
  const prepared = prepareShotPromptRequest(shot.id, "keyframe");
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;
  assert.match(prepared.request.prompt, /左下突然出现凤冠/u);
  assert.match(prepared.request.prompt, /右下宫门位置不清/u);
  assert.match(prepared.request.prompt, /无剧情依据的突兀人物或道具应从四格描述中删除/u);
  assert.doesNotMatch(prepared.request.prompt, /守卫盔甲颜色错误/u);
  const parsed = parseShotPromptOutput(shot.id, "keyframe", modelOutput, undefined, undefined, undefined, prepared.request.keyframeQcFeedbackBlock);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.match(parsed.result.prompt, /左下突然出现凤冠/u);
  assert.match(parsed.result.prompt, /新图生成后仍需重新自检/u);
  assert.doesNotMatch(parsed.result.prompt, /守卫盔甲颜色错误/u);
  const applied = applyShotPromptResult(shot.id, "keyframe", modelOutput, { keyframeQcFeedbackBlock: prepared.request.keyframeQcFeedbackBlock });
  assert.equal(applied.ok, true);
  // 外部后台通路自动写回后再次轮询同一个任务，不能因自身写回使 QC 变旧而误报失败。
  const repeated = parseShotPromptOutput(shot.id, "keyframe", modelOutput, undefined, undefined, undefined, prepared.request.keyframeQcFeedbackBlock);
  assert.equal(repeated.ok, true);
  run("UPDATE shots SET keyframe_prompt='', keyframe_panels_json='[]' WHERE id=?", shot.id);
  const video = prepareShotPromptRequest(shot.id, "video");
  assert.equal(video.ok, false); // 无优选关键帧时视频写作被现有硬门禁阻止。
});

test("更新的通过报告覆盖旧失败；报告因分镜变更失效时不沿用旧问题", () => {
  const oldRequest = prepareShotPromptRequest(shot.id, "keyframe");
  assert.equal(oldRequest.ok, true);
  if (!oldRequest.ok) return;
  recordQc(shot.id, "passed", "2026-09-28T03:00:00.000Z", []);
  const oldResult = parseShotPromptOutput(shot.id, "keyframe", modelOutput, undefined, undefined, undefined, oldRequest.request.keyframeQcFeedbackBlock);
  assert.equal(oldResult.ok, false);
  if (!oldResult.ok) assert.equal(oldResult.error.code, "KEYFRAME_QC_CHANGED");
  const passed = prepareShotPromptRequest(shot.id, "keyframe");
  assert.equal(passed.ok, true);
  if (!passed.ok) return;
  assert.doesNotMatch(passed.request.prompt, /左下突然出现凤冠/u);
  run("UPDATE shots SET prompt=? WHERE id=?", "新娘经过东宫，剧情已修订。", shot.id);
  const stale = prepareShotPromptRequest(shot.id, "keyframe");
  assert.equal(stale.ok, true);
  if (!stale.ok) return;
  assert.equal(stale.request.keyframeQcFeedbackBlock, "");
});

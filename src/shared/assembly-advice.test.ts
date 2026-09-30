import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAssemblyAdviceClip, resolveAssemblyAdviceTrim } from "./assembly-advice.ts";

const clips = [
  { id: "acl_i1k-kg2L", shotId: "sht_RUanuE2y", shotCode: "SH006", assetId: "ast_-FO8lair", sourceInMs: 0, sourceOutMs: 400, sourceDurationMs: 15072 },
  { id: "acl_E2J7FYiM", shotId: "sht_RUanuE2y", shotCode: "SH006", assetId: "ast_-FO8lair", sourceInMs: 1166, sourceOutMs: 15072, sourceDurationMs: 15072 },
];
test("凤阙 E03 原片段和导演参数：精确匹配后段，恢复766ms，不误改同镜前段", () => {
  const found = resolveAssemblyAdviceClip(clips, { clipId: "acl_E2J7FYiM", shotId: "sht_RUanuE2y", shotCode: "SH006" });
  assert.ok(found.ok); assert.equal(found.index, 1);
  assert.deepEqual(resolveAssemblyAdviceTrim(found.clip, { sourceInMs: 400, sourceOutMs: 15072 }, clips, { allowExpansion: true }),
    { ok: true, sourceInMs: 400, sourceOutMs: 15072, restoredMs: 766, removedMs: 0 });
  assert.deepEqual([clips[0]!.sourceInMs, clips[0]!.sourceOutMs], [0, 400]);
});
test("过期 clipId、标识冲突或多片段歧义不回退到同镜第一段", () => {
  for (const target of [{ clipId: "old", shotCode: "SH006" }, { shotCode: "SH006" }, { shotId: "sht_RUanuE2y" },
    { clipId: "acl_E2J7FYiM", shotCode: "SH005" }, { clipId: "acl_E2J7FYiM", shotId: "other" }, {}])
    assert.equal(resolveAssemblyAdviceClip(clips, target).ok, false);
  assert.equal(resolveAssemblyAdviceClip([clips[1]!], { shotCode: "SH006" }).ok, true);
});
test("非法区间、NaN、空值、布尔值不被强行拉成400ms，也不越过源片", () => {
  for (const p of [{ sourceInMs: 400, sourceOutMs: 400 }, { sourceInMs: 15000, sourceOutMs: 15500 },
    { sourceInMs: -1 }, { sourceInMs: null }, { sourceOutMs: "" }, { sourceInMs: false }, { sourceOutMs: "bad" },
    { sourceInMs: 1000, sourceOutMs: 1200 }, { sourceInMs: Infinity }])
    assert.equal(resolveAssemblyAdviceTrim(clips[1]!, p, clips, { allowExpansion: true }).ok, false);
});
test("安全模式不扩展；自动化恢复不新增同源重叠；人工明确操作仍可重复片段", () => {
  assert.equal(resolveAssemblyAdviceTrim(clips[1]!, { sourceInMs: 400 }, clips, { allowExpansion: false }).ok, false);
  assert.equal(resolveAssemblyAdviceTrim(clips[1]!, { sourceInMs: 200 }, clips, { allowExpansion: true }).ok, false);
  assert.equal(resolveAssemblyAdviceTrim(clips[1]!, { sourceInMs: 200 }, clips, { allowExpansion: true, allowOverlap: true }).ok, true);
  assert.equal(resolveAssemblyAdviceTrim(clips[0]!, { sourceOutMs: 1200 }, clips, { allowExpansion: true }).ok, false);
});
test("缺时长不凭空恢复更长源片；未提供的边界保留当前值", () => {
  const current = { ...clips[1]!, sourceDurationMs: null };
  assert.equal(resolveAssemblyAdviceTrim(current, { sourceOutMs: 16000 }, clips, { allowExpansion: true }).ok, false);
  assert.deepEqual(resolveAssemblyAdviceTrim(current, { sourceOutMs: "15000" }, clips, { allowExpansion: true }),
    { ok: true, sourceInMs: 1166, sourceOutMs: 15000, restoredMs: 0, removedMs: 72 });
});

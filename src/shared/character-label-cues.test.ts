import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeCharacterLabelCues } from "./character-label-cues.ts";

const card = { id: "default", kind: "character", characterLabelId: "label", speaker: "苏昭宁", text: "镇国侯嫡女",
  startMs: 220, endMs: 3820, shotId: "first-shot", styleId: "ink-scroll", anchor: "bottom-left", fadeMs: 400 };
test("existing saved or draft timing, IDs and split cards survive content/style application", () => {
  const dialogue = { ...card, id: "dialogue", kind: "dialogue", startMs: 1850.5, endMs: 2600.5, text: "原对白" };
  const first = { ...card, id: "manual", startMs: 2300, endMs: 3300, shotId: "chosen-shot" };
  const second = { ...first, id: "split", startMs: 3500, endMs: 4200 };
  const result = mergeCharacterLabelCues([dialogue, first, second], [{ ...card, styleId: "imperial-gold", text: "最新身份" }]);
  assert.equal(result[0], dialogue);
  assert.deepEqual(result.slice(1).map(c => [c.id, c.startMs, c.endMs, c.shotId]),
    [["manual", 2300, 3300, "chosen-shot"], ["split", 3500, 4200, "chosen-shot"]]);
  assert(result.slice(1).every(c => c.styleId === "imperial-gold" && c.text === "最新身份"));
  assert.deepEqual(mergeCharacterLabelCues(result, [card]).map(c => [c.id, c.startMs, c.endMs]),
    result.map(c => [c.id, c.startMs, c.endMs]));
});
test("legacy name matching adopts stable identity; only new cards take defaults; disabled cards disappear", () => {
  const legacy: Omit<typeof card, "characterLabelId"> & { characterLabelId?: string } = { ...card, characterLabelId: undefined, id: "legacy", startMs: 900, endMs: 1900 };
  const newCard = { ...card, characterLabelId: "new", speaker: "谢沉渊", id: "new", startMs: 5000, endMs: 8600 };
  const applied = mergeCharacterLabelCues([legacy], [card, newCard]);
  assert.equal(applied[0]!.characterLabelId, "label");
  assert.deepEqual(applied.map(c => [c.id, c.startMs, c.endMs]), [["legacy", 900, 1900], ["new", 5000, 8600]]);
  const renamed = mergeCharacterLabelCues(applied, [{ ...card, speaker: "苏姑娘" }]);
  assert.equal(renamed.length, 1); assert.equal(renamed[0]!.speaker, "苏姑娘"); assert.equal(renamed[0]!.startMs, 900);
  assert.deepEqual(mergeCharacterLabelCues([], [card]), [card]);
});

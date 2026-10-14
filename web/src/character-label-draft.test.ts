import assert from "node:assert/strict";
import { test } from "node:test";
import type { CharacterLabel } from "./api.ts";
import { characterLabelChanges, reconcileCharacterLabelSave, reconcileCharacterLabelRead, missingCharacterLabelDraftIds, discardDeletedCharacterLabelDraft } from "./character-label-draft.ts";

const label = (id: string, name = id): CharacterLabel => ({ id, dramaId: "dra_test", characterName: name,
  subtitle: "职务", enabled: true, styleId: "ink-scroll", anchor: "bottom-left", holdMs: 3600, fadeMs: 400,
  sortOrder: 0, createdAt: "old", updatedAt: "old" });

test("editing one of 68 labels submits one snapshot, and identical edits submit none", () => {
  const saved = Array.from({ length: 68 }, (_, index) => label(`label_${index}`));
  const draft = saved.map((item, index) => index === 14 ? { ...item, subtitle: "新职务" } : item);
  assert.deepEqual(characterLabelChanges(draft, saved).map(item => item.id), ["label_14"]);
  assert.equal(characterLabelChanges(saved.map(item => ({ ...item, updatedAt: "metadata only" })), saved).length, 0);
  const changes = characterLabelChanges(draft, saved);
  draft[14]!.subtitle = "后来输入";
  assert.equal(changes[0]!.subtitle, "新职务", "submitted snapshot must not mutate with the editor");
});

test("successful save accepts server normalization and retains fields typed while saving", () => {
  const before = [label("a"), label("b")];
  const submitted = [{ ...before[0]!, subtitle: "  舰长  " }, before[1]!];
  const current = [{ ...submitted[0]!, anchor: "top-right" as const }, { ...submitted[1]!, subtitle: "后来修改" }];
  const saved = [{ ...submitted[0]!, subtitle: "舰长", updatedAt: "new" }, before[1]!];
  const result = reconcileCharacterLabelSave(current, submitted, saved);
  assert.equal(result[0]!.subtitle, "舰长");
  assert.equal(result[0]!.anchor, "top-right");
  assert.equal(result[0]!.updatedAt, "new");
  assert.equal(result[1]!.subtitle, "后来修改");
  assert.equal(characterLabelChanges(result, saved).length, 2);
});

test("uncertain write reads actual revisions without replay or losing pending edits", () => {
  const baseline = [label("a"), label("b")];
  const current = [{ ...baseline[0]!, subtitle: "本地修改" }, baseline[1]!];
  const actual = [{ ...baseline[0]!, subtitle: "已写入", updatedAt: "new" }, { ...baseline[1]!, subtitle: "其他窗口修改", updatedAt: "other" }];
  const result = reconcileCharacterLabelRead(current, baseline, actual);
  assert.equal(result[0]!.subtitle, "本地修改");
  assert.equal(result[0]!.updatedAt, "new");
  assert.equal(result[1]!.subtitle, "其他窗口修改");
  assert.equal(characterLabelChanges(result, actual).length, 1);
});

test("remote deletion stays an explicit draft conflict; discarding it preserves other new edits without recreating or deleting live rows",()=>{
  const before=[label("deleted"),label("live")],draft=[{...before[0]!,subtitle:"待保留的删除草稿"},{...before[1]!,subtitle:"另一位的新修改"}];
  const actual=[{...before[1]!,updatedAt:"new"}],merged=reconcileCharacterLabelRead(draft,before,actual);
  assert.deepEqual([...missingCharacterLabelDraftIds(merged,actual)],["deleted"]);
  assert.equal(merged.find(item=>item.id==="deleted")!.subtitle,"待保留的删除草稿");
  const remaining=discardDeletedCharacterLabelDraft(merged,actual,"deleted");
  assert.equal(remaining.length,1);assert.equal(remaining[0]!.subtitle,"另一位的新修改");
  assert.equal(missingCharacterLabelDraftIds(remaining,actual).size,0);
  assert.deepEqual(characterLabelChanges(remaining,actual).map(item=>item.id),["live"]);
  assert.deepEqual(discardDeletedCharacterLabelDraft(remaining,actual,"live"),remaining,"An existing server row cannot be removed by local discard");
});

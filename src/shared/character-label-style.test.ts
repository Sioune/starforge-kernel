import assert from "node:assert/strict";
import { test } from "node:test";
import { ANCIENT_CHARACTER_STYLE_IDS, ancientCharacterCard, ancientCharacterPhase } from "./character-label-style.ts";

test("古装名片在480P、720P和横屏保持边界，长姓名和职务完整换行", () => {
  for (const style of ANCIENT_CHARACTER_STYLE_IDS) for (const [w, h] of [[480, 640], [720, 960], [1920, 1080], [192, 256]]) {
    const name = "苏昭宁".repeat(10), subtitle = "镇国侯嫡女与侯府掌事".repeat(5);
    const card = ancientCharacterCard(style, name, subtitle, w!, h!);
    assert(card.width < w! * .84); assert(card.height < h! * .68);
    assert.equal(card.lines.filter(l => l.font === "KaiTi" || l.bold).map(l => l.text).join(""), name);
    for (const shape of card.shapes) for (const [x, y] of shape.points) { assert(x >= 0 && x <= card.width); assert(y >= 0 && y <= card.height); }
    for (const line of card.lines) { assert(line.x >= 0 && line.y >= 0 && line.y + line.size <= card.height); }
  }
});
test("名片只有姓名时不留空职务行；不允许ASS控制字符进入字面文字", () => {
  const card = ancientCharacterCard("ink-scroll", "苏昭宁{\\pos(0,0)}", "", 480, 640);
  assert.equal(card.lines.length, 1); assert(!card.lines[0]!.text.includes("\\")); assert(!card.lines[0]!.text.includes("{"));
});
test("网页预览按真实时间轴渐入渐出，暂停和跳转不重新播放入场", () => {
  assert.equal(ancientCharacterPhase(1000, 5000, 400, 999).opacity, 0);
  assert.equal(ancientCharacterPhase(1000, 5000, 400, 1200).reveal, .5);
  assert.equal(ancientCharacterPhase(1000, 5000, 400, 2500).opacity, 1);
  assert.equal(ancientCharacterPhase(1000, 5000, 400, 4800).opacity, .5);
  assert.equal(ancientCharacterPhase(1000, 5000, 400, 5000).opacity, 0);
  assert.deepEqual(ancientCharacterPhase(1000, 5000, 0, 2000), {opacity:1,reveal:1,fade:0});
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { auditDialogueNaturalness, type DialogueNaturalnessShot } from "./dialogue-naturalness.ts";

const names = ["苏昭宁", "谢沉渊"];
const shot = (...lines: [string, string][]): DialogueNaturalnessShot => ({
  dialogue: lines.map(([speaker, line]) => ({ speaker, line })),
});
const exchange = [
  shot(["苏昭宁", "谢沉渊，我苏昭宁要你停下。"], ["谢沉渊", "苏昭宁，我谢沉渊必须进去。"]),
  shot(["苏昭宁", "谢沉渊，我苏昭宁不会让路。"], ["谢沉渊", "苏昭宁，我谢沉渊会自己找答案。"]),
];

test("canonical speaker metadata does not count as spoken name repetition", () => {
  assert.deepEqual(auditDialogueNaturalness([
    shot(["苏昭宁", "你先出去。"], ["谢沉渊", "我还没问完。"], ["苏昭宁", "他已经走了，明天再来。"]),
  ], names), []);
});

test("occasional first introductions and natural urgent addresses remain valid", () => {
  assert.deepEqual(auditDialogueNaturalness([
    shot(["苏昭宁", "我叫苏昭宁。"], ["谢沉渊", "我是谢沉渊。"]),
    shot(["苏昭宁", "谢沉渊，小心！"], ["谢沉渊", "快走！"]),
  ], names), []);
});

test("repeated invented self identification across adjacent shots is identified without changing text", () => {
  const shots = [
    shot(["苏昭宁", "我是苏昭宁，放我进去。"]),
    shot(["苏昭宁", "我，苏昭宁，只想问清楚。"]),
    shot(["苏昭宁", "我叫苏昭宁，你应该记得。"]),
  ];
  const before = JSON.stringify(shots);
  const issues = auditDialogueNaturalness(shots, names);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "REPEATED_SELF_IDENTIFICATION");
  assert.deepEqual(issues[0].shotIndexes, [0, 1, 2]);
  assert.equal(JSON.stringify(shots), before);
  assert.match(issues[0].message, /新增台词/);
});

test("reciprocal rollcall is found when both characters identify themselves in every exchange", () => {
  const unnatural = [
    shot(["苏昭宁", "我苏昭宁说，谢沉渊你先出去。"], ["谢沉渊", "我谢沉渊问，苏昭宁你说清楚。"]),
    shot(["苏昭宁", "我苏昭宁不会答，谢沉渊你走吧。"], ["谢沉渊", "我谢沉渊还要问，苏昭宁你别躲。"]),
  ];
  assert.ok(auditDialogueNaturalness(unnatural, names).some((issue) => issue.code === "RECIPROCAL_NAME_ROLLCALL"));
  assert.ok(auditDialogueNaturalness(exchange, names).some((issue) => issue.code === "RECIPROCAL_NAME_ROLLCALL"));
});

test("source speaker dialogue is preserved including quoted annotated speech and split fragments", () => {
  const lines = ["我是苏昭宁，放我进去。", "我，苏昭宁，只想问清楚。", "我叫苏昭宁，你应该记得。"];
  const source = lines.map((line) => `对白：苏昭宁（低声）：“${line}”`).join("\n");
  assert.deepEqual(auditDialogueNaturalness(lines.map((line) => shot(["苏昭宁", line])), names, source), []);
  const joined = `苏昭宁：${lines.join("")}`;
  assert.deepEqual(auditDialogueNaturalness(lines.map((line) => shot(["苏昭宁", line])), names, joined), []);
});

test("a name roster or stage direction is not evidence that invented dialogue was in the original", () => {
  const shots = ["我是苏昭宁，放我进去。", "我，苏昭宁，只想问清楚。", "我叫苏昭宁，你应该记得。"]
    .map((line) => shot(["苏昭宁", line]));
  const source = `【项目具名角色】苏昭宁、谢沉渊\n舞台描述：${shots.map((s) => s.dialogue[0].line).join("")}`;
  assert.ok(auditDialogueNaturalness(shots, names, source).some((issue) => issue.code === "REPEATED_SELF_IDENTIFICATION"));
});

test("original lines from a different speaker cannot protect invented self introductions", () => {
  const shots = ["我是苏昭宁，放我进去。", "我，苏昭宁，只想问清楚。", "我叫苏昭宁，你应该记得。"]
    .map((line) => shot(["苏昭宁", line]));
  const source = shots.map((s) => `谢沉渊：${s.dialogue[0].line}`).join("\n");
  assert.ok(auditDialogueNaturalness(shots, names, source).length);
});

test("one newly invented self introduction is still reviewed after two source introductions", () => {
  const shots = ["我是苏昭宁，放我进去。", "我，苏昭宁，只想问清楚。", "我叫苏昭宁，你应该记得。"]
    .map((line) => shot(["苏昭宁", line]));
  const source = shots.slice(0, 2).map((s) => `苏昭宁：${s.dialogue[0].line}`).join("\n");
  assert.ok(auditDialogueNaturalness(shots, names, source).some((issue) => issue.code === "REPEATED_SELF_IDENTIFICATION"));
});

test("relationships and calling someone over are not self identification", () => {
  const lines = ["我是苏昭宁的姐姐。", "我叫苏昭宁过来。", "我是苏昭宁和谢沉渊的朋友。"];
  assert.deepEqual(auditDialogueNaturalness(lines.map((line) => shot(["苏昭宁", line])), names), []);
});

test("distant scenes do not accumulate a global self introduction limit", () => {
  const shots = [
    shot(["苏昭宁", "我是苏昭宁。"]), shot(), shot(), shot(),
    shot(["苏昭宁", "我叫苏昭宁。"]), shot(), shot(), shot(),
    shot(["苏昭宁", "我，苏昭宁。"]),
  ];
  assert.deepEqual(auditDialogueNaturalness(shots, names), []);
});

test("dense naming is advisory and still explains legitimate commands and shouts", () => {
  const shots = [
    shot(["苏昭宁", "谢沉渊，你等一下。"], ["谢沉渊", "苏昭宁，你先说。"]),
    shot(["苏昭宁", "谢沉渊，把信给我。"], ["谢沉渊", "苏昭宁，你拿稳。"]),
    shot(["苏昭宁", "谢沉渊，别碰封印。"], ["谢沉渊", "苏昭宁，我知道。"]),
  ];
  const issues = auditDialogueNaturalness(shots, names);
  assert.deepEqual(issues.map((issue) => issue.code), ["DENSE_NAME_REPETITION"]);
  assert.match(issues[0].message, /命令、呼喊和剧情必要/);
  assert.match(issues[0].message, /不是称名次数限制/);
});

test("dense original dialogue does not ask the model to rewrite the approved script", () => {
  const lines = Array.from({ length: 6 }, (_, index) => `谢沉渊，第${index + 1}次警告，别碰封印。`);
  const source = lines.map((line) => `苏昭宁：${line}`).join("\n");
  assert.deepEqual(auditDialogueNaturalness(lines.map((line) => shot(["苏昭宁", line])), names, source), []);
});

test("no roster and regular dialogue do not create invented identity checks", () => {
  assert.deepEqual(auditDialogueNaturalness(exchange, []), []);
});

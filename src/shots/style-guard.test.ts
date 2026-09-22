import assert from "node:assert/strict";
import test from "node:test";
import {
  contractRequiresRealisticFootage,
  findStyleConflicts,
  sanitizeStyleAgainstContract,
} from "./style-guard.ts";

const REALISTIC = "完全真人实拍古装电视剧质感。所有人物必须呈现为真实中国真人演员……禁止动漫脸、建模脸、游戏CG脸、塑料皮肤及过度磨皮。";
const ANIME_OK = "电影化写实动漫，主体清晰，信息密度高；国漫3D渲染。";

test("只在契约明确要求真人实拍时才判定冲突", () => {
  assert.equal(contractRequiresRealisticFootage(REALISTIC), true);
  assert.equal(contractRequiresRealisticFootage(ANIME_OK), false);
  assert.deepEqual(findStyleConflicts("国漫3D渲染，画面干净", ANIME_OK), []);
});

test("真人实拍契约下清掉写死的国漫3D风格", () => {
  const result = sanitizeStyleAgainstContract("起始画面：人物站在刑台前。国漫3D渲染，电影感光影。", { visualLanguage: REALISTIC });
  assert.ok(!result.prompt.includes("国漫"));
  assert.ok(!result.prompt.includes("3D"));
  assert.ok(result.prompt.includes("人物站在刑台前"));
  assert.ok(result.prompt.includes("真实中国真人演员"));
  assert.ok(result.removed.length > 0);
});

test("整句都是风格词时清空但补上契约硬约束", () => {
  const result = sanitizeStyleAgainstContract("国漫3D渲染，", { visualLanguage: REALISTIC });
  assert.ok(!result.prompt.includes("国漫3D渲染"));
  assert.ok(result.prompt.includes("本片视觉语言硬约束"));
});

test("清风格时保留分句里其它有效内容", () => {
  const result = sanitizeStyleAgainstContract("古装权谋题材写实三维渲染人物群像设定图，", { visualLanguage: REALISTIC });
  assert.ok(result.prompt.includes("古装权谋题材写实人物群像设定图"));
  assert.ok(!result.prompt.includes("三维渲染"));
});

test("负向提示词只清理、不追加正向风格约束", () => {
  const result = sanitizeStyleAgainstContract("卡通脸，二次元平涂，", { visualLanguage: REALISTIC }, { appendHardConstraint: false });
  assert.equal(result.prompt.trim(), "");
  assert.ok(result.removed.length > 0);
});

test("契约本身是动漫风格时不做任何改动", () => {
  const source = "国漫3D渲染，电影感光影，画面干净";
  const result = sanitizeStyleAgainstContract(source, { visualLanguage: ANIME_OK });
  assert.equal(result.prompt, source);
  assert.deepEqual(result.removed, []);
});

test("契约里的禁止性表述必须原样保留（幂等）", () => {
  const source = "起始画面：人物站在刑台前。【本片视觉语言硬约束】完全真人实拍古装电视剧质感。禁止动漫脸、建模脸、游戏CG脸、塑料皮肤及过度磨皮。";
  const first = sanitizeStyleAgainstContract(source, { visualLanguage: REALISTIC });
  assert.ok(first.prompt.includes("禁止动漫脸、建模脸、游戏CG脸"));
  const second = sanitizeStyleAgainstContract(first.prompt, { visualLanguage: REALISTIC });
  assert.equal(second.prompt, first.prompt, "重复执行不能继续改动提示词");
  assert.deepEqual(second.removed, []);
});

test("负向提示词模式只清理风格要求、不删要避免的风格词", () => {
  const source = "卡通脸，二次元平涂，3D塑料感，低分辨率";
  const result = sanitizeStyleAgainstContract(source, { visualLanguage: REALISTIC }, { mode: "negative" });
  assert.equal(result.prompt, source);
  assert.deepEqual(result.removed, []);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type {
  ResplitSource,
} from "./shot-resplit.ts";

// shot-resplit 会经由文本引擎加载 SQLite。测试必须在动态导入前隔离数据目录，
// 否则并行发布验证可能打开开发库，并在 journal_mode 初始化时互相锁住。
const testDataDir = mkdtempSync(join(tmpdir(), "starforge-shot-resplit-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const {
  buildSystemPrompt,
  buildUserPrompt,
  extractSourceCharacterNames,
  extractSourceGenericCharacterNames,
  resplitSourceProblem,
  validateResplitPlan,
} = await import("./shot-resplit.ts");
const { db } = await import("../db.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("both manual and automatic prompt contracts distinguish speaker identity from spoken pronouns", () => {
  for (const cognitionBrief of [undefined, {
    version: "character-cognition-v1", episodeCode: "E01", directives: [{
      characterName: "苏昭宁", roleTier: "main" as const, familiarityBefore: 0,
      requiredTask: "introduce" as const, audienceGoal: "首次出现时用姓名强化识别。",
    }],
  }]) {
    const options = { minSeconds: 10, maxSeconds: 15, knownCharacterNames: ["苏昭宁"], cognitionBrief };
    for (const prompt of [buildSystemPrompt(options), buildUserPrompt(source, options)]) {
      assert.match(prompt, /dialogue\.line.*允许自然/);
      assert.match(prompt, /不能为向观众介绍身份.*每句自报姓名/);
      assert.match(prompt, /职务只取已确认资料/);
      assert.match(prompt, /后期字幕.*不在关键帧/);
      assert.doesNotMatch(prompt, /凡对应这些人物，必须使用原姓名/);
    }
  }
});

test("repeated invented introductions enter bounded advisory repair without blocking canonical dialogue", () => {
  const base = {
    title: "雨夜寻父", durationSec: 10, logline: "苏昭宁寻找父亲。",
    firstFrame: "苏昭宁站在长廊入口，视线锁定前方刑台。",
    performance: "苏昭宁压住急促呼吸，持续看向前方。",
    camera: "中景固定机位，沿长廊保持同一轴线。",
    lastFrame: "苏昭宁停在刑台前方，视线与苏靖相接。",
    focusCharacters: [], cognitionTasks: [], narration: [],
  };
  const plan = { shots: [10, 11, 12].map((durationSec, index) => ({
    ...base, durationSec,
    beats: [{ startSec: 0, endSec: durationSec, action: "苏昭宁冲过积水奔向刑台，抬头看清被缚在前方的人。" }],
    dialogue: [{ speaker: "苏昭宁", line: `我是苏昭宁，第${index + 1}次问你，让我进去。`, startSec: 1, endSec: 5 }],
  })) };
  const options = { minSeconds: 10, maxSeconds: 15, targetSeconds: 90, knownCharacterNames: ["苏昭宁", "苏靖"] };
  const validation = validateResplitPlan(plan, options, source);
  assert.deepEqual(validation.problems, []);
  assert.ok(validation.advisories.some((message) => message.includes("对白自然度") && message.includes("反复自报姓名")));
  const sourceWithDialogue = { ...source, sourceScript: plan.shots.map((s) => `苏昭宁：${s.dialogue[0].line}`).join("\n") };
  assert.deepEqual(validateResplitPlan(plan, options, sourceWithDialogue).advisories, []);
  const natural = { shots: plan.shots.map((s) => ({ ...s, dialogue: [{ ...s.dialogue[0], line: "你让开，我要见他。" }] })) };
  const valid = validateResplitPlan(natural, options, source);
  assert.deepEqual(valid.problems, []);
  assert.deepEqual(valid.advisories, []);
  assert.equal(valid.shots[0].dialogue[0].speaker, "苏昭宁");
  assert.equal(valid.shots[0].dialogue[0].line, "你让开，我要见他。");
});

const source: ResplitSource = {
  code: "E01",
  title: "大婚之夜，他杀我满门",
  synopsis: "苏昭宁在雨夜寻找父亲苏靖。",
  sourceScript: "【项目具名角色（仅用于姓名对应，不表示全部在本集出场）】苏昭宁、苏靖、谢沉渊\n\n对白：苏昭宁：爹！",
  durationSec: 90,
};

test("blocks resplitting when both original script and synopsis are empty", () => {
  const problem = resplitSourceProblem({ ...source, sourceScript: "", synopsis: "" });
  assert.match(problem ?? "", /禁止启动 AI 拆镜/);
  assert.equal(resplitSourceProblem(source), null);
});

test("extracts and injects the immutable character-name roster", () => {
  assert.deepEqual(extractSourceCharacterNames(source), ["苏昭宁", "苏靖", "谢沉渊"]);
  const prompt = buildUserPrompt(source, {
    minSeconds: 10,
    maxSeconds: 15,
    knownCharacterNames: extractSourceCharacterNames(source),
  });
  assert.match(prompt, /具名角色姓名锁（硬约束）/);
  assert.match(prompt, /苏昭宁、苏靖、谢沉渊/);
});

test("allows an unnamed role only when the original script explicitly uses that role", () => {
  const sourceWithGuard = { ...source, sourceScript: `${source.sourceScript}\n对白：侍卫：请止步。` };
  assert.deepEqual(extractSourceGenericCharacterNames(sourceWithGuard), ["侍卫"]);
  const plan = {
    shots: [{
      title: "宫门阻拦",
      durationSec: 10,
      logline: "侍卫在宫门前拦住苏昭宁。",
      firstFrame: "苏昭宁站在宫门前，侍卫抬手挡住去路。",
      beats: [{ startSec: 0, endSec: 10, action: "侍卫抬手示意止步，苏昭宁停下并看向紧闭的宫门。" }],
      performance: "苏昭宁压住急促呼吸，侍卫保持警惕并观察她。",
      camera: "中景固定机位，画面同时容纳苏昭宁和守门侍卫。",
      dialogue: [{ speaker: "侍卫", line: "请止步。", startSec: 2, endSec: 4 }],
      narration: [],
      lastFrame: "苏昭宁停在警戒线外，侍卫仍守住宫门。",
      focusCharacters: ["苏昭宁"],
      cognitionTasks: [],
    }],
  };
  const validation = validateResplitPlan(plan, {
    minSeconds: 10,
    maxSeconds: 15,
    knownCharacterNames: ["苏昭宁"],
    allowedGenericCharacterNames: extractSourceGenericCharacterNames(sourceWithGuard),
  });
  assert.ok(!validation.problems.some((problem) => problem.includes("泛化角色名「侍卫」")));
});

test("rejects generic dialogue identities when named characters are known", () => {
  const validation = validateResplitPlan({
    shots: [{
      title: "雨夜寻父",
      durationSec: 10,
      logline: "苏昭宁冲入雨夜长廊寻找父亲。",
      firstFrame: "苏昭宁站在长廊入口，视线锁定前方刑台。",
      beats: [{ startSec: 0, endSec: 10, action: "苏昭宁冲过积水奔向刑台，抬头看清被缚在前方的人。" }],
      performance: "苏昭宁呼吸急促，目光从搜寻迅速转为惊恐。",
      camera: "中景后退跟拍，镜头沿长廊保持同一轴线移动。",
      dialogue: [{ speaker: "我", line: "爹！", startSec: 7, endSec: 9 }],
      narration: [],
      lastFrame: "苏昭宁停在刑台前方，视线与苏靖相接。",
      focusCharacters: ["我"],
      cognitionTasks: [],
    }],
  }, {
    minSeconds: 10,
    maxSeconds: 15,
    targetSeconds: 90,
    knownCharacterNames: ["苏昭宁", "苏靖"],
  });

  assert.ok(validation.problems.some((problem) => problem.includes("dialogue.speaker") && problem.includes("泛化角色名「我」")));
  assert.ok(validation.problems.some((problem) => problem.includes("focusCharacters") && problem.includes("泛化角色名「我」")));
});

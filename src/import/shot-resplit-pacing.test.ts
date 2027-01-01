import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// shot-resplit 会经由因果/文本模块加载 SQLite；与其他拆镜测试一样先隔离数据目录。
const testDataDir = mkdtempSync(join(tmpdir(), "starforge-shot-resplit-pacing-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const {
  buildSystemPrompt,
  buildUserPrompt,
  extractJson,
  validateResplitPlan,
  RESPLIT_OUTPUT_SCHEMA,
} = await import("./shot-resplit.ts");
const { db } = await import("../db.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

const source = {
  code: "E01",
  title: "雨夜寻父",
  synopsis: "苏昭宁在雨夜寻找父亲苏靖。",
  sourceScript: "苏昭宁在雨夜寻找父亲苏靖。\n苏昭宁快步穿过长廊，停在刑台前。",
  durationSec: 90,
};

function makeShot(durationSec: number, index = 1) {
  return {
    title: `第${index}镜行动`,
    durationSec,
    logline: "苏昭宁沿长廊寻找前方目标并停在刑台。",
    firstFrame: "苏昭宁站在长廊入口，视线锁定前方刑台。",
    beats: [{
      startSec: 0,
      endSec: durationSec,
      action: "苏昭宁快步走向前方刑台，抬手扶住栏杆并停在原处。",
    }],
    performance: "苏昭宁呼吸平稳，目光一直锁定前方目标。",
    camera: "中景固定机位，沿长廊保持同一拍摄轴线。",
    dialogue: [],
    narration: [],
    lastFrame: "苏昭宁停在刑台前方，手仍扶着栏杆。",
    focusCharacters: [],
    cognitionTasks: [],
  };
}

test("recommended 6/12/120 project keeps prompt, example and validation within pacing and total budget", () => {
  const options = { minSeconds: 6, maxSeconds: 12, targetSeconds: 120, narrativeEnhancement: false };
  const system = buildSystemPrompt(options);
  const user = buildUserPrompt(source, options);
  assert.match(system, /不得超过 120 秒/);
  assert.match(system, /6–12 秒/);
  assert.match(system, /【6–7 秒】/);
  assert.match(system, /【8–9 秒】/);
  assert.match(system, /【10–12 秒】/);
  assert.match(system, /"durationSec": 8/);
  assert.doesNotMatch(system, /"durationSec": 12/);
  assert.match(system, /SH001、SH002/);
  assert.match(user, /目标总时长：120 秒/);
  assert.match(user, /单镜仍需保持 6–12 秒/);
  assert.match(user, /SH001、SH002/);
  assert.doesNotMatch(user, /目标总时长：90 秒/);

  const diverse = validateResplitPlan(
    { shots: [6, 8, 10, 12].map((duration, index) => makeShot(duration, index + 1)) },
    options,
    source,
  );
  assert.deepEqual(diverse.problems, []);
  assert.ok(!diverse.advisories.some((message) => message.includes("时长完全相同") || message.includes("种时长")));

  const overBudget = validateResplitPlan(
    { shots: Array.from({ length: 11 }, (_, index) => makeShot(12, index + 1)) },
    options,
    source,
  );
  assert.ok(overBudget.problems.some((message) => message.includes("超过硬上限 120 秒")));
});

test("10–10 locked pacing removes impossible diversity demands and accepts only 10 second shots", () => {
  const options = { minSeconds: 10, maxSeconds: 10, targetSeconds: 90, narrativeEnhancement: false };
  const system = buildSystemPrompt(options);
  assert.match(system, /10–10 秒之间/);
  assert.match(system, /"durationSec": 10/);
  assert.doesNotMatch(system, /"durationSec": 12/);
  assert.doesNotMatch(system, /【10–11 秒】|【12–13 秒】|【14–10 秒】/);
  assert.doesNotMatch(system, /至少出现 3 种不同的时长取值/);
  assert.doesNotMatch(system, /连续三镜以上使用相同时长/);
  assert.doesNotMatch(system, /三档/);
  assert.match(system, /SH001、SH002/);

  const user = buildUserPrompt(source, options);
  assert.match(user, /单镜固定为 10 秒/);
  assert.match(user, /SH001、SH002/);

  const valid = validateResplitPlan(
    { shots: [10, 10, 10, 10].map((duration, index) => makeShot(duration, index + 1)) },
    options,
    source,
  );
  assert.deepEqual(valid.problems, []);
  assert.ok(!valid.advisories.some((message) =>
    message.includes("时长完全相同") || message.includes("连续 4 个镜头") || message.includes("种时长")));

  const outside = validateResplitPlan({ shots: [makeShot(11)] }, options, source);
  assert.ok(outside.problems.some((message) => message.includes("超出 10–10 秒")));
});

test("6–8 narrow pacing adapts bands and still requires three distinct durations when feasible", () => {
  const options = { minSeconds: 6, maxSeconds: 8, targetSeconds: 36, narrativeEnhancement: false };
  const system = buildSystemPrompt(options);
  assert.match(system, /6–8 秒之间/);
  assert.match(system, /【6 秒】/);
  assert.match(system, /【7 秒】/);
  assert.match(system, /【8 秒】/);
  assert.match(system, /至少出现 3 种不同的时长取值/);
  assert.match(system, /"durationSec": 8/);
  assert.doesNotMatch(system, /"durationSec": 12/);
  assert.doesNotMatch(system, /【9 秒】|【10 秒】|【8–9 秒】|【9–10 秒】|【10–11 秒】/);
  assert.match(system, /SH001、SH002/);

  const user = buildUserPrompt(source, options);
  assert.match(user, /单镜仍需保持 6–8 秒/);
  assert.match(user, /目标总时长：36 秒/);
  assert.match(user, /SH001、SH002/);

  const diverse = validateResplitPlan(
    { shots: [6, 7, 8].map((duration, index) => makeShot(duration, index + 1)) },
    options,
    source,
  );
  assert.deepEqual(diverse.problems, []);
  assert.ok(!diverse.advisories.some((message) => message.includes("时长完全相同") || message.includes("连续")));

  const flat = validateResplitPlan(
    { shots: [6, 6, 6].map((duration, index) => makeShot(duration, index + 1)) },
    options,
    source,
  );
  assert.ok(flat.advisories.some((message) => message.includes("时长完全相同") && message.includes("6、7、8 秒")));

  const outside = validateResplitPlan({ shots: [makeShot(9)] }, options, source);
  assert.ok(outside.problems.some((message) => message.includes("超出 6–8 秒")));
});

test("default 10–15 pacing keeps normal diversity checks and disabled enhancement prompt stays consistent", () => {
  const options = { minSeconds: 10, maxSeconds: 15 };
  const system = buildSystemPrompt(options);
  const user = buildUserPrompt(source, options);
  assert.match(system, /不得超过 90 秒/);
  assert.match(system, /10–15 秒/);
  assert.match(system, /【10–11 秒】/);
  assert.match(system, /【12–13 秒】/);
  assert.match(system, /【14–15 秒】/);
  assert.match(system, /"durationSec": 12/);
  for (const prompt of [system, user]) {
    assert.match(prompt, /SH001、SH002/);
    assert.match(prompt, /shotCode/);
  }
  assert.match(system, /每个 object 都必须带齐 schema 中 required 列出的全部字段/);
  assert.doesNotMatch(system, /这一次|林见星|石砾|陶瓷片|铜线/);
  assert.match(user, /目标总时长：90 秒/);

  const disabled = buildSystemPrompt({ ...options, narrativeEnhancement: false });
  assert.match(disabled, /storyPlan/);
  assert.match(disabled, /不执行“对白优先／有声覆盖率”配额/);
  assert.match(disabled, /可见反应/);
  assert.match(disabled, /有意留白|故意保留的悬念/);
  assert.match(disabled, /原剧本/);
  assert.doesNotMatch(disabled, /对白优先是硬规则/);
  assert.doesNotMatch(disabled, /45%–65%/);
  assert.doesNotMatch(disabled, /这一次|林见星|石砾|陶瓷片|铜线/);

  const enabled = buildSystemPrompt({ ...options, narrativeEnhancement: true });
  assert.match(enabled, /对白优先是硬规则/);
  assert.doesNotMatch(enabled, /这一次|林见星|石砾|陶瓷片|铜线/);

  const pacing = { minSeconds: 10, maxSeconds: 15, targetSeconds: 90, narrativeEnhancement: false };
  const diverse = validateResplitPlan(
    { shots: [10, 11, 12].map((duration, index) => makeShot(duration, index + 1)) },
    pacing,
    source,
  );
  assert.deepEqual(diverse.problems, []);
  assert.ok(!diverse.advisories.some((message) =>
    message.includes("时长完全相同") || message.includes("时长取值") || message.includes("连续")));

  const flat = validateResplitPlan(
    { shots: [12, 12, 12].map((duration, index) => makeShot(duration, index + 1)) },
    pacing,
    source,
  );
  assert.ok(flat.advisories.some((message) => message.includes("时长完全相同") && message.includes("10–15 秒")));

  const twoKinds = validateResplitPlan(
    { shots: [10, 10, 11, 11, 11].map((duration, index) => makeShot(duration, index + 1)) },
    pacing,
    source,
  );
  assert.ok(twoKinds.advisories.some((message) => message.includes("只用了 2 种时长取值")));

  const longRun = validateResplitPlan(
    { shots: [10, 10, 10, 10, 11].map((duration, index) => makeShot(duration, index + 1)) },
    pacing,
    source,
  );
  assert.ok(longRun.advisories.some((message) => message.includes("连续 4 个镜头")));
});

test("explicit storyPlan passes through extraction to the validated plan result with sequential SH codes", () => {
  const options = {
    minSeconds: 10,
    maxSeconds: 15,
    targetSeconds: 90,
    narrativeEnhancement: false,
    knownCharacterNames: ["苏昭宁", "苏靖"],
  };
  const rawPlan = {
    storyPlan: {
      version: 1,
      derived: false,
      needsReview: true,
      warnings: [],
      scenes: [{
        id: "scene-1",
        order: 1,
        title: "雨夜寻父",
        summary: "苏昭宁在雨夜长廊寻找父亲苏靖。",
        sourceQuote: "苏昭宁在雨夜寻找父亲苏靖。",
        shotCodes: ["SH001", "SH002"],
      }],
      nodes: [
        {
          id: "node-1",
          kind: "goal",
          sceneId: "scene-1",
          character: "苏昭宁",
          summary: "苏昭宁想找到父亲苏靖。",
          sourceQuote: "苏昭宁在雨夜寻找父亲苏靖。",
          cues: [{ shotCode: "SH001", startSec: 0, endSec: 10, evidence: "苏昭宁站在长廊入口望向刑台。" }],
          prerequisites: [],
          intentionalSuspense: false,
          suspenseReason: "",
          expectsReaction: false,
        },
        {
          id: "node-2",
          kind: "fact",
          sceneId: "scene-1",
          character: "苏昭宁",
          summary: "苏昭宁在刑台前看见被缚的父亲。",
          sourceQuote: "苏昭宁快步穿过长廊，停在刑台前。",
          cues: [{ shotCode: "SH002", startSec: 0, endSec: 12, evidence: "苏昭宁停在刑台前，视线落在被缚的人身上。" }],
          prerequisites: ["node-1"],
          intentionalSuspense: false,
          suspenseReason: "",
          expectsReaction: false,
        },
      ],
    },
    shots: [makeShot(10, 1), makeShot(12, 2)],
  };
  const parsed = extractJson(`\`\`\`json\n${JSON.stringify(rawPlan)}\n\`\`\``);
  const result = validateResplitPlan(parsed, options, source);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.advisories, []);
  assert.ok(result.storyPlan);
  assert.equal(result.storyPlan.derived, false);
  assert.equal(result.storyPlan.needsReview, true);
  assert.deepEqual(result.storyPlan.scenes[0]!.shotCodes, ["SH001", "SH002"]);
  assert.equal(result.storyPlan.nodes[0]!.cues[0]!.shotCode, "SH001");
  assert.equal(result.storyPlan.nodes[1]!.cues[0]!.shotCode, "SH002");
});

test("legacy output without storyPlan stays compatible and is marked derived pending review", () => {
  const options = { minSeconds: 10, maxSeconds: 15, targetSeconds: 90, narrativeEnhancement: false };
  const result = validateResplitPlan(
    { shots: [makeShot(10, 1), makeShot(12, 2)] },
    options,
    source,
  );
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.advisories, []);
  assert.ok(result.storyPlan);
  assert.equal(result.storyPlan.derived, true);
  assert.equal(result.storyPlan.needsReview, true);
  assert.ok(result.storyPlan.warnings.some((message) => message.includes("待核对")));
  assert.deepEqual(result.storyPlan.scenes[0]!.shotCodes, ["SH001", "SH002"]);
  assert.deepEqual(result.storyPlan.nodes.map((node) => node.cues[0]!.shotCode), ["SH001", "SH002"]);
  assert.ok(result.storyPlan.nodes.every((node) => node.derived === true && node.verification === "pending"));
});

test("output schema stays strict JSON Schema with every object field required and project-compatible", () => {
  type JsonSchema = {
    type?: string;
    additionalProperties?: unknown;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    items?: JsonSchema;
  };
  const visit = (node: JsonSchema | undefined, path: string) => {
    if (!node) return;
    if (node.type === "object") {
      assert.equal(node.additionalProperties, false, `${path} 必须禁止额外字段`);
      assert.ok(node.properties, `${path} 必须声明 properties`);
      assert.ok(Array.isArray(node.required), `${path} 必须声明 required`);
      assert.deepEqual(
        [...node.required].sort(),
        Object.keys(node.properties).sort(),
        `${path} 的 required 必须覆盖全部 object 字段`,
      );
    }
    if (node.properties) {
      for (const [key, child] of Object.entries(node.properties)) visit(child, `${path}.${key}`);
    }
    if (node.items) visit(node.items, `${path}[]`);
  };
  const root = RESPLIT_OUTPUT_SCHEMA as unknown as JsonSchema;
  visit(root, "root");
  assert.deepEqual([...(root.required ?? [])].sort(), ["shots", "storyPlan"]);
  const properties = root.properties!;
  assert.deepEqual(
    [...(properties.shots.items!.required ?? [])].sort(),
    [
      "beats", "camera", "cognitionTasks", "dialogue", "durationSec", "firstFrame",
      "focusCharacters", "lastFrame", "logline", "narration", "performance", "title",
    ].sort(),
  );
  assert.deepEqual(
    [...(properties.storyPlan.properties!.nodes.items!.properties!.cues.items!.required ?? [])].sort(),
    ["endSec", "evidence", "shotCode", "startSec"],
  );
  assert.deepEqual(
    [...(properties.storyPlan.required ?? [])].sort(),
    ["derived", "needsReview", "nodes", "scenes", "version", "warnings"],
  );
});

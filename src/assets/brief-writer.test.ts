import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// brief-writer 经 invoke → providers/registry 间接打开数据库；测试必须先把握数据
// 目录指到临时目录，否则会与正在运行的开发内核争用 ./data/kernel.sqlite。
const testDataDir = mkdtempSync(join(tmpdir(), "starforge-asset-brief-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const {
  ASSET_BRIEF_OUTPUT_CONTRACT,
  ASSET_BRIEF_OUTPUT_SCHEMA,
  parseAssetBriefOutput,
  prepareAssetBriefRequest,
  assetReviewContext,
} = await import("./brief-writer.ts");
const { db } = await import("../db.ts");
const { createDrama } = await import("../domain.ts");
const { createAssetItem } = await import("./asset-items.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

const flatBrief = {
  visualIdentity: "一只低矮圆形透明浅口收集皿，宽口平底，强调废土检测用途。",
  artDirection: "继承《流放垃圾星》视觉母系统，国漫3D渲染，硬表面材质与锈蚀设备反差。",
  materialsAndPalette: "耐热透明工业复合材质为主，辅以冷灰、灰蓝结构色与少量暖橙反光。",
  atmosphere: "低照度工业检测区，压抑冷硬并带灰黄粉尘感。",
  usageContext: "用于承接并观察呼吸滤片析出的黑色结晶，跨镜保持形制与透明度一致。",
  consistencyRules: ["皿体形制不得改动", "透明度与尺度感跨镜保持一致"],
  prompt: "国漫3D渲染的废土科幻检测台面特写，一只低矮圆形透明浅口收集皿居中放置，宽口平底，壁厚均匀，"
    + "皿壁带轻微磨损与细粉尘附着，可透过皿壁清楚看到少量哑黑色不规则结晶，冷蓝机械光自左上方打亮轮廓，"
    + "少量暖橙警示灯在背景设备上形成边缘反光，深灰旧合金台面与锈蚀线槽交代废土世界观，构图居中，中等景深，干净中性背景。",
  negativePrompt: "人物，手部，文字，编号，水印，拼贴，画中画",
  warnings: ["视觉母系统未明确收集皿尺度，建议人工复核"],
};

test("accepts the flat schema that a schema-enforcing agent returns", () => {
  const parsed = parseAssetBriefOutput(JSON.stringify(flatBrief), "Codex · 本机智能体");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.result.visualIdentity, flatBrief.visualIdentity);
  assert.equal(parsed.result.prompt, flatBrief.prompt);
  assert.deepEqual(parsed.result.consistencyRules, flatBrief.consistencyRules);
  assert.deepEqual(parsed.result.warnings, flatBrief.warnings);
  assert.equal(parsed.result.profileLabel, "Codex · 本机智能体");
});

// DeepSeek 一类外部 API 只有 response_format=json_object，看不到 schema，实测会
// 自造键名（stableIdentity / crossShotConsistencyRules）并把字段写成嵌套对象。
test("normalizes the nested, renamed JSON that DeepSeek actually returns", () => {
  const deepseekBrief = {
    assetName: "诊疗区",
    category: "location",
    type: "location-recurring / location-master",
    stableIdentity: {
      空间类型: "废土科幻聚居地内部的紧凑诊疗舱，单一封闭舱室",
      功能定位: "诊断扫描与初步处置",
      固定锚点: [{ 名称: "扫描台", 位置: "舱室几何中心偏内", 形态: "低矮厚重合金台体" }],
    },
    artDirection: {
      风格: "国漫3D渲染，废土科幻写实向",
      光影: "冷蓝诊疗主光自上而下，暖橙状态灯点缀",
    },
    materialsAndPalette: {
      主材质: ["深灰旧合金舱壁", "锈蚀金属构件"],
      主色: "冷蓝诊疗光",
      点缀色: "暖橙警示灯",
    },
    atmosphere: { 主氛围: "压抑、逼仄、冷静而带有失效感的诊疗环境" },
    spatialLayout: { 动线: "出入口—医护站位—扫描台—设备墙" },
    crossShotConsistencyRules: ["扫描台始终居中，头端朝舱内设备墙", "医护站位始终在扫描台左侧", "冷蓝主光方向恒定"],
    singleShotElementsExcluded: ["仰卧的病人"],
    prompt: flatBrief.prompt,
    negativePrompt: "人物，病人，血",
  };
  const parsed = parseAssetBriefOutput(JSON.stringify(deepseekBrief), "DeepSeek · deepseek-flash");
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error.message);
  if (!parsed.ok) return;
  assert.match(parsed.result.visualIdentity, /扫描台/);
  assert.match(parsed.result.artDirection, /国漫3D渲染/);
  assert.match(parsed.result.materialsAndPalette, /冷蓝/);
  assert.match(parsed.result.atmosphere, /压抑/);
  assert.equal(parsed.result.consistencyRules.length, 3);
  assert.equal(parsed.result.prompt, flatBrief.prompt);
  assert.equal(parsed.result.negativePrompt, "人物，病人，血");
  assert.ok(
    parsed.result.warnings.some((warning) => warning.includes("归一化")),
    "改写字段名时必须留下可追溯的提示",
  );
  assert.ok(
    parsed.result.warnings.some((warning) => warning.includes("嵌套结构")),
    "嵌套结构展平后必须留下可追溯的提示",
  );
});

test("unwraps a brief nested inside a wrapper object", () => {
  const parsed = parseAssetBriefOutput(JSON.stringify({ asset: flatBrief }), "DeepSeek · deepseek-v4-pro");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.match(parsed.result.visualIdentity, /收集皿/);
  assert.ok(parsed.result.warnings.some((warning) => warning.includes("已自动取出")));
});

test("still rejects output that genuinely misses required fields", () => {
  const parsed = parseAssetBriefOutput(JSON.stringify({ prompt: flatBrief.prompt }));
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.error.code, "ASSET_BRIEF_INCOMPLETE");
  assert.match(parsed.error.message, /稳定视觉身份/);
});

test("rejects a prompt that is too short to constrain generation", () => {
  const parsed = parseAssetBriefOutput(JSON.stringify({ ...flatBrief, prompt: "一只收集皿" }));
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.error.code, "ASSET_BRIEF_PROMPT_TOO_SHORT");
});

test("output contract spells out every schema key for non-schema providers", () => {
  for (const key of Object.keys(ASSET_BRIEF_OUTPUT_SCHEMA.properties)) {
    assert.ok(ASSET_BRIEF_OUTPUT_CONTRACT.includes(`"${key}"`), `输出契约缺少字段 ${key}`);
  }
  assert.ok(ASSET_BRIEF_OUTPUT_CONTRACT.includes("不要自造同义键"));
});

test("车夫面部完善使用头肩契约，旧工作流说明不污染设计输入", () => {
  const drama = createDrama({ title: "凤阙九死", description: "古装真人电视剧" });
  const item = createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "COACHMAN", entityName: "车夫",
    itemType: "identity-face", title: "车夫面部身份锚点", prompt: "五十岁男性，黑褐短须，左颊浅疤。",
    specJson: JSON.stringify({ 说明: "由挂载分析自动创建，仅补齐提示词，未触发生图。请人工复核视觉描述后再生成。",
      continuity: { locks: ["左颊浅疤，不得移到右颊"] }, assetPreparationWorkflow: { status: "brief-required" },
      autoReview: { brief: { feedback: "必须先人工批准母系统" } } }) });
  const result = prepareAssetBriefRequest(item.id);
  assert.ok(result.ok);
  assert.match(result.request.prompt, /这是面部身份锚点，只展示头部至肩部/);
  assert.match(result.request.prompt, /缺少母系统仅记为提醒/);
  assert.match(result.request.prompt, /左颊浅疤，不得移到右颊/);
  assert.match(result.request.prompt, /项目制作策略/);
  assert.doesNotMatch(result.request.prompt, /请人工复核视觉描述后再生成/);
  assert.doesNotMatch(result.request.prompt, /必须先人工批准母系统/);
  assert.doesNotMatch(result.request.systemPrompt, /输出只用于人工审核/);
});

test("审核上下文不跨剧，不把未确认草稿或自身当成正式母版", () => {
  const current = createDrama({ title: "当前古装剧" }), other = createDrama({ title: "另一部科幻剧" });
  const ownStyle = createAssetItem({ dramaId: current.id, kind: "visual-system", entityCode: "STYLE", entityName: "风格", itemType: "style-master", title: "待建立古风母系统", prompt: "古风" });
  createAssetItem({ dramaId: other.id, kind: "visual-system", entityCode: "STYLE", entityName: "风格", itemType: "style-master", title: "不应泄漏科幻风格", prompt: "赛博科幻" });
  assert.deepEqual(assetReviewContext(ownStyle).visualSystems, []);
  const face = createAssetItem({ dramaId: current.id, kind: "character", entityCode: "FACE", entityName: "车夫", itemType: "identity-face", title: "面部", prompt: "短须" });
  const context = assetReviewContext(face);
  assert.equal(context.visualSystems?.length, 1);
  assert.equal(context.visualSystems?.[0].confirmed, false);
  assert.equal(context.visualSystems?.[0].title, "待建立古风母系统");
  assert.equal(context.projectTitle, "当前古装剧");
});

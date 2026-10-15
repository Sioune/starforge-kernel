import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSET_SOURCE_DETAIL_RULE, ASSET_REVIEW_CONTRACT_VERSION, assetVisualNotes, buildAssetReviewContract, cleanAssetWorkflowBoilerplate } from "./asset-review-contract.ts";

test("来源未给姓名缩写和确切日期时，生成与审核共用可执行视觉规则，保留已确认事实", () => {
  const contract = buildAssetReviewContract({ itemType: "prop-master" });
  assert.equal(contract.version, ASSET_REVIEW_CONTRACT_VERSION);
  for (const text of [contract.generationRules, contract.briefRubric, contract.imageRubric]) {
    assert(text.includes(ASSET_SOURCE_DETAIL_RULE));
    assert.match(text, /不得反向要求剧本不存在的姓名/);
    assert.match(text, /不得编造这些剧情事实/);
    assert.match(text, /不得使用空白占位/);
    assert.match(text, /来源已明确给出的文字、日期和人工造型约束仍须准确遵守/);
  }
});

test("identity-face 生成和审核共享头肩范围，不要求全身/腰带", () => {
  const contract = buildAssetReviewContract({ itemType: "identity-face" });
  for (const rules of [contract.generationRules, contract.briefRubric, contract.imageRubric]) {
    assert.match(rules, /只展示头部至肩部/);
    assert.match(rules, /不得要求全身/);
    assert.match(rules, /历史全身造型.*不得挪到/);
  }
  assert.match(contract.imageRubric, /头肩裁切本身不是主体残缺/);
});

test("按类型保留真实造型、道具与空间硬标准，不放宽为统一免检", () => {
  assert.match(buildAssetReviewContract({ itemType: "stage-outfit" }).imageRubric, /完整的头部至脚部/);
  assert.match(buildAssetReviewContract({ itemType: "prop-master" }).imageRubric, /完整关键形制、材质和比例/);
  assert.match(buildAssetReviewContract({ itemType: "location-master" }).imageRubric, /稳定空间结构、固定布局/);
  assert.match(buildAssetReviewContract({ itemType: "style-master" }).briefRubric, /不要求先存在另一份视觉母系统/);
});

test("没有已确认视觉母系统时使用项目策略，不制造循环人工前置要求", () => {
  const contract = buildAssetReviewContract({ itemType: "identity-face" }, {
    projectTitle: "凤阙九死", projectDescription: "古装真人风格",
    projectPolicy: { visualLanguage: "古装真人", palette: "红金", worldRules: "古代", characterRules: "唯一身份", forbiddenContent: "水印" },
    visualSystems: [{ title: "未确认的风格", prompt: "卡通风格", confirmed: false }],
  });
  assert.match(contract.styleContext, /项目制作策略.*古装真人/);
  assert.match(contract.styleContext, /未确认草稿（不作为必须匹配的母版）/);
  assert.match(contract.briefRubric, /缺少母系统仅记为提醒/);
  assert.match(contract.briefRubric, /不得制造人工先确认/);
  assert.match(contract.briefRubric, /合理年龄段/);
  assert.doesNotMatch(contract.briefRubric, /必须继承项目视觉母系统/);
});

test("已有已确认风格仍要求匹配，未附图片时不得猜测像素差异", () => {
  const contract = buildAssetReviewContract({ itemType: "prop-master" }, {
    visualSystems: [{ title: "正式母版", prompt: "冷灰工业科幻", confirmed: true }],
  });
  assert.match(contract.styleContext, /已确认视觉母系统.*\n- 正式母版：冷灰工业科幻/);
  assert.match(contract.imageRubric, /核验.*明确画风.*实质冲突/);
  assert.match(contract.imageRubric, /不猜测像素级差异/);
});

test("历史系统人工复核占位句不作为视觉条件，用户造型限制仍完整保留", () => {
  const original = { 来源: "AI 从分镜内容推导", 说明: "由挂载分析自动创建，仅补齐提示词，未触发生图。请人工复核视觉描述后再生成。",
    手工要求: "请人工复核时确保没有腰间装饰，左颊有浅疤。", continuity: { locks: ["身高不得高于父亲", "褐色瞳孔"] },
    aiDesignBrief: { visualIdentity: "五十岁男性车夫", warnings: ["人工先确认年龄"] },
    assetPreparationWorkflow: { status: "brief-required" }, autoReview: { brief: { feedback: "先有母系统" } } };
  const sanitized = assetVisualNotes(JSON.stringify(original));
  assert.equal(sanitized.说明, undefined);
  assert.equal(sanitized.assetPreparationWorkflow, undefined);
  assert.equal(sanitized.autoReview, undefined);
  assert.equal(sanitized.手工要求, original.手工要求);
  assert.deepEqual(sanitized.continuity, original.continuity);
  assert.deepEqual(sanitized.aiDesignBrief, { visualIdentity: "五十岁男性车夫" });
  assert.equal(cleanAssetWorkflowBoilerplate("褐衣。请人工复核视觉描述后再生成。左颊浅疤。"), "褐衣。左颊浅疤。");
  assert.deepEqual(assetVisualNotes("[1,2]"), {});
  assert.deepEqual(assetVisualNotes("invalid"), {});
});

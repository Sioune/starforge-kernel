import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-auto-review-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../db.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { autoReviewAllowsProgress, autoReviewRequest, parseAutoReview, runAutoReview, skippedAutoReview } = await import("./auto-review.ts");
after(() => { db.close(); delete process.env.AUTO_REVIEW_TEST_SECRET; rmSync(directory, { recursive: true, force: true }); });

upsertProfile({ id: "review-codex", label: "Codex 审核", capability: "text", adapter: "codex-agent", config: {} });
process.env.AUTO_REVIEW_TEST_SECRET = "test-only";
upsertProfile({ id: "review-deepseek", label: "DeepSeek 审核", capability: "text", adapter: "deepseek-chat", priority: 0,
  secretRef: "AUTO_REVIEW_TEST_SECRET", config: {} });

test("policy / not-capable / technical skipped 可区分，技术失败不能通过", () => {
  const permissive = { allowPolicySkip: true, allowCapabilitySkip: true };
  for (const kind of ["policy", "not-capable", "technical"] as const) {
    const review = skippedAutoReview(kind, "测试原因");
    assert.equal(review.skippedKind, kind);
    assert.equal(autoReviewAllowsProgress(review), false);
    assert.equal(autoReviewAllowsProgress(review, permissive), kind !== "technical");
  }
  const legacy = { status: "skipped" as const, score: 0, issues: [], feedback: "", skippedReason: "旧记录未区分失败与跳过" };
  assert.equal(autoReviewAllowsProgress(legacy, permissive), false);
  assert.equal(autoReviewAllowsProgress(skippedAutoReview("technical", "超时", { retryable: false }), permissive), false);
});

test("非阻断 warnings 可以通过，真实硬性问题不能通过，旧四字段输出仍兼容", () => {
  const pass = parseAutoReview(JSON.stringify({ status: "pass", score: 65, issues: [], feedback: "", warnings: ["暂无母系统"] }));
  assert.equal(autoReviewAllowsProgress(pass), true);
  assert.deepEqual(pass.warnings, ["暂无母系统"]);
  const fail = parseAutoReview(JSON.stringify({ status: "fail", score: 90, issues: ["已确认左颊浅疤被移到右颊"], feedback: "恢复左颊浅疤" }));
  assert.equal(autoReviewAllowsProgress(fail), false);
  assert.equal(fail.status, "fail");
  assert.deepEqual(fail.warnings, []);
});

test("非法/矛盾的审核输出是技术失败，不成为素材拒绝或质量通过", () => {
  for (const text of ["截断", JSON.stringify({ status: "fail", score: 40, issues: [], feedback: "" }),
    JSON.stringify({ status: "pass", score: 90, issues: ["身份不符"], feedback: "" }),
    JSON.stringify({ status: "pass", score: 90, issues: [], feedback: "", warnings: [5] })]) {
    const result = parseAutoReview(text);
    assert.equal(result.status, "skipped");
    assert.equal(result.skippedKind, "technical");
    assert.equal(result.errorCode, "AUTO_REVIEW_INVALID_OUTPUT");
    assert.equal(result.retryable, true);
    assert.equal(autoReviewAllowsProgress(result, { allowPolicySkip: true, allowCapabilitySkip: true }), false);
  }
});

test("复核证据不是内容否决或质量通过，警告级复核不阻断", () => {
  const f = { ruleId: "IDENTITY", applicability: "applicable", condition: "正式人物为黑发", severity: "error", message: "发色需要核对",
    evidence: [{ sourceId: "artifact", location: "人物描述", observation: "深色头发" }], expected: "确认发色一致",
    repair: { action: "review-evidence", instruction: "核对原文是否确指黑发" } };
  const result = parseAutoReview(JSON.stringify({ status: "fail", score: 45, issues: [f.message], warnings: [], feedback: f.repair.instruction, findings: [f] }),
    "测试", { kind: "asset-brief", imageCount: 0 });
  assert.equal(result.status, "skipped"); assert.equal(result.skippedKind, "technical");
  assert.equal(result.errorCode, "REVIEW_EVIDENCE_REQUIRED"); assert.equal(result.retryable, true);
  assert.equal(result.feedback, ""); assert.deepEqual(result.findings, [f]);
  assert.equal(autoReviewAllowsProgress(result, { allowPolicySkip: true, allowCapabilitySkip: true }), false);
  const warning = parseAutoReview(JSON.stringify({ status: "pass", score: 80, issues: [], warnings: [f.message], feedback: "",
    findings: [{ ...f, severity: "warning", applicability: "uncertain" }] }), "测试", { kind: "asset-brief", imageCount: 0 });
  assert.equal(warning.status, "pass");
});

test("通用提示明确证据与硬软分界，非 schema 通道也获得 warnings 契约", () => {
  const request = autoReviewRequest({ kind: "asset-brief", profileId: "review-deepseek", content: "车夫面部", rubric: "只审头肩" });
  assert.match(request.prompt, /硬性问题写 issues/);
  assert.match(request.prompt, /没有明确硬性问题时 pass/);
  assert.match(request.prompt, /warnings 为非阻断提醒字符串数组/);
});

test("各产物审核发送的规则枚举与实际解析范围一致，不把图片和台词规则灌入资产设定", async () => {
  const { REVIEW_RULES } = await import("./review-rules.ts");
  for (const kind of ["asset-brief", "asset-image", "keyframe-prompt", "keyframe-image", "video-prompt"] as const) {
    const request = autoReviewRequest({ kind, profileId: "review-codex", content: "原产物", rubric: "确认要求" });
    const schema = request.options!.codexOutputSchema as any;
    assert.deepEqual(schema.properties.findings.items.properties.ruleId.enum,
      REVIEW_RULES.filter(rule => rule.kinds.includes(kind)).map(rule => rule.id), kind);
  }
});

test("缺失审核配置和缺失图片是技术/配置失败；DeepSeek 看图不可执行单独归类", async () => {
  const input = { kind: "asset-image" as const, content: "车夫面部", rubric: "只审头肩", imagePaths: ["test.png"] };
  const missing = await runAutoReview({ ...input, profileId: "does-not-exist" });
  assert.equal(missing.skippedKind, "technical");
  assert.equal(missing.errorCode, "PROFILE_NOT_FOUND");
  const noImage = await runAutoReview({ ...input, imagePaths: [], profileId: "review-codex" });
  assert.equal(noImage.errorCode, "AUTO_REVIEW_IMAGE_MISSING");
  const noVision = await runAutoReview({ ...input, profileId: "review-deepseek" });
  assert.equal(noVision.skippedKind, "not-capable");
  assert.equal(noVision.retryable, false);
  assert.equal(autoReviewAllowsProgress(noVision), false);
});

test("Codex 审核超时保留技术失败，不误路由更高优先级 DeepSeek", async () => {
  const adapter = getAdapter("codex-agent")!, other = getAdapter("deepseek-chat")!;
  const original = adapter.run, otherOriginal = other.run;
  let calls = 0;
  adapter.run = async (ctx) => {
    calls++;
    assert.equal(ctx.profile.id, "review-codex");
    return { ok: false, error: { code: "CODEX_TIMEOUT", message: "本机等待超时", retryable: true } };
  };
  other.run = async () => { throw new Error("禁止跨模式回退"); };
  try {
    const result = await runAutoReview({ kind: "asset-brief", profileId: "review-codex", content: "车夫面部", rubric: "只审头肩" });
    assert.equal(calls, 1);
    assert.equal(result.skippedKind, "technical");
    assert.equal(result.errorCode, "CODEX_TIMEOUT");
    assert.equal(result.retryable, true);
    assert.equal(autoReviewAllowsProgress(result, { allowPolicySkip: true, allowCapabilitySkip: true }), false);
  } finally { adapter.run = original; other.run = otherOriginal; }
});

test("DeepSeek 文本审核保留指定组合，不因支持 Codex 自动切换", async () => {
  const adapter = getAdapter("deepseek-chat")!;
  const original = adapter.run;
  adapter.run = async (ctx) => {
    assert.equal(ctx.profile.id, "review-deepseek");
    return { ok: true, output: { kind: "text", text: JSON.stringify({ status: "pass", score: 95, issues: [], feedback: "", warnings: [], findings: [] }) } };
  };
  try {
    const result = await runAutoReview({ kind: "asset-brief", profileId: "review-deepseek", content: "车夫面部", rubric: "只审头肩" });
    assert.equal(result.status, "pass");
    assert.equal(result.profileLabel, "DeepSeek 审核");
  } finally { adapter.run = original; }
});

test("新审核强制结构化发现，矛盾/缺证据是技术故障；旧格式仅在旧记录解析入口兼容", () => {
  const context = { kind: "asset-brief" as const, imageCount: 0 };
  const f = { ruleId: "IDENTITY", applicability: "applicable", condition: "确认黑发", severity: "error", message: "写成金发",
    evidence: [{ sourceId: "artifact", location: "人物外貌", observation: "金发" }], expected: "黑发",
    repair: { action: "rewrite-prompt", instruction: "恢复黑发" } };
  const value = { status: "fail", score: 70, issues: ["写成金发"], feedback: "不应采纳的额外改稿", warnings: [], findings: [f] };
  const result = parseAutoReview(JSON.stringify(value), undefined, context);
  assert.equal(result.status, "fail"); assert.equal(result.feedback, "恢复黑发");
  assert.equal(result.findings?.[0].ruleId, "IDENTITY");
  for (const broken of [{ ...value, findings: undefined }, { ...value, issues: ["并非发现中的问题"] },
    { ...value, findings: [{ ...f, evidence: [] }] }, { ...value, findings: [{ ...f, applicability: "uncertain" }] }]) {
    const failed = parseAutoReview(JSON.stringify(broken), undefined, context);
    assert.equal(failed.status, "skipped"); assert.equal(failed.skippedKind, "technical");
    assert.equal(failed.errorCode, "AUTO_REVIEW_INVALID_OUTPUT");
  }
  const old = parseAutoReview(JSON.stringify({ ...value, findings: undefined }));
  assert.equal(old.status, "fail"); assert.equal(old.reviewContractVersion, undefined);
  const warning = { ...f, ruleId: "PRESENTATION", severity: "warning" };
  assert.equal(parseAutoReview(JSON.stringify({ status: "pass", score: 5, issues: [], warnings: [f.message], feedback: "", findings: [warning] }), undefined, context).status, "pass");
});

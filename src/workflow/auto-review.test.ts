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

test("通用提示明确证据与硬软分界，非 schema 通道也获得 warnings 契约", () => {
  const request = autoReviewRequest({ kind: "asset-brief", profileId: "review-deepseek", content: "车夫面部", rubric: "只审头肩" });
  assert.match(request.prompt, /硬性问题写 issues/);
  assert.match(request.prompt, /没有明确硬性问题时 pass/);
  assert.match(request.prompt, /warnings 为非阻断提醒字符串数组/);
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
    return { ok: true, output: { kind: "text", text: JSON.stringify({ status: "pass", score: 95, issues: [], feedback: "", warnings: [] }) } };
  };
  try {
    const result = await runAutoReview({ kind: "asset-brief", profileId: "review-deepseek", content: "车夫面部", rubric: "只审头肩" });
    assert.equal(result.status, "pass");
    assert.equal(result.profileLabel, "DeepSeek 审核");
  } finally { adapter.run = original; }
});

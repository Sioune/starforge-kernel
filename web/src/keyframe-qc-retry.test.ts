import assert from "node:assert/strict";
import { test } from "node:test";
import { keyframeQcRetryPresentation as present } from "./keyframe-qc-retry.ts";

const now = Date.parse("2026-10-20T03:10:00.000Z");
const future = new Date(now + 60_000).toISOString();
const qc = (attempts = 1, nextCheckAt: string | undefined = future) => ({ status: "error", error: {
  code: "CODEX_RATE_LIMITED", message: "raw CLI diagnostic",
  manualAutoQc: { jobId: "job-original", attempts, nextCheckAt },
} });

test("质检429显示原图冷却说明和真实次数，不渲染CLI错误或画面不合格", () => {
  const value = present(qc(), now)!;
  assert.equal(value.state, "waiting"); assert.equal(value.label, "质检服务限流 · 等待重审");
  assert.match(value.message, /1\/3/); assert.match(value.message, /本地时间/); assert.match(value.message, /检查重审原图/);
  assert.doesNotMatch(value.message, /raw CLI|不合格|未通过|自动优选|必定/);
});

test("共同账号冷却更晚时显示较晚实际期限", () => {
  const value = qc(2); const later = new Date(now + 120_000);
  const result = present({ ...value, error: { ...value.error, rateLimit: { nextCheckAt: later.toISOString() } } }, now)!;
  const expected = later.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  assert.ok(result.message.includes(expected)); assert.match(result.message, /2\/3/);
});

test("三次已耗尽即使残留future期限也不显示仍在等待", () => {
  for (const attempts of [3, 4]) {
    const result = present(qc(attempts), now)!;
    assert.equal(result.state, "exhausted"); assert.match(result.message, new RegExp(`${attempts}/3`));
    assert.match(result.message, /可稍后重新质检原图/); assert.doesNotMatch(result.message, /本地时间|冷却至|等待重审/);
  }
});

test("legacy CODEX_RUN_FAILED纯429可读显示，但不猜历史次数和期限", () => {
  const result = present({ status: "error", error: { code: "CODEX_RUN_FAILED", message: "response stream failed after retries: HTTP 429 Too Many Requests" } }, now)!;
  assert.equal(result.state, "attention"); assert.equal(result.message, "质检服务限流，原图保留，稍后重审。");
  assert.doesNotMatch(result.message, /\d\/3|本地时间|response stream/);
});

test("缺失、失效及过去期限仅待处理，不承诺继续自动审核", () => {
  for (const time of [undefined, "", "invalid", new Date(now - 1).toISOString()]) {
    const original = qc(1);
    const value = { ...original, error: { ...original.error, manualAutoQc: {
      jobId: original.error.manualAutoQc.jobId, attempts: 1, ...(time === undefined ? {} : { nextCheckAt: time }),
    } } };
    const result = present(value, now)!;
    assert.equal(result.state, "attention"); assert.doesNotMatch(result.message, /本地时间|冷却至|Invalid Date/);
  }
  assert.equal(present({ status: "error", error: { code: "CODEX_RATE_LIMITED", message: "raw", rateLimit: { nextCheckAt: future } } }, now)?.state, "attention");
});

test("错误或缺失计数不假造剩余次数", () => {
  for (const attempts of [0, -1, 1.5, Number.NaN]) assert.equal(present(qc(attempts), now)?.state, "attention");
});

test("通过、内容失败、其他异常、暂停取消及失效上下文保持原语义", () => {
  for (const status of ["passed", "warning", "failed", "running", "pending", "stale", "paused", "cancelled"])
    assert.equal(present({ ...qc(), status }, now), null);
  assert.equal(present({ status: "error", error: { code: "KEYFRAME_IMAGE_QC_INVALID", message: "not 429" } }, now), null);
  assert.equal(present({ ...qc(), manualReview: { valid: true } }, now), null);
  assert.equal(present(null, now), null);
});

test("legacy早期429不能覆盖认证或配置终错的显示", () => {
  for (const message of ["429 then Unauthorized", "429 then HTTP 401", "429 model_not_found", "429 unsupported_model"])
    assert.equal(present({ status: "error", error: { code: "CODEX_RUN_FAILED", message } }, now), null);
});

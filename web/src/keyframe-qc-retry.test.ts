import assert from "node:assert/strict";
import { test } from "node:test";
import { keyframeQcRetryPresentation as present } from "./keyframe-qc-retry.ts";

const future = "2099-10-20T03:10:00.000Z";
const qc = (attempts = 1) => ({ status: "error", error: {
  code: "CODEX_RATE_LIMITED", message: "HTTP 429 Too Many Requests: actual provider error",
  manualAutoQc: { jobId: "job-original", attempts, nextCheckAt: future },
  rateLimit: { nextCheckAt: future },
} });

test("技术429明确未完成且逐字保留API错误，不添加等待或成功承诺", () => {
  const value = qc(), result = present(value)!;
  assert.equal(result.state, "incomplete"); assert.equal(result.label, "自动质检未完成");
  assert.equal(result.message, value.error.message);
  assert.doesNotMatch(JSON.stringify(result), /冷却|等待重审|本地时间|2099|质检通过|画面不合格|自动优选/);
});

test("自动次数满三次提示重新质检原图，残留future元数据不变成等待状态", () => {
  for (const attempts of [3, 4]) {
    const value = qc(attempts), result = present(value)!;
    assert.equal(result.state, "exhausted"); assert.equal(result.label, "自动质检未完成 · 需重新质检");
    assert.equal(result.message, value.error.message); assert.doesNotMatch(JSON.stringify(result), /等待|冷却|2099/);
  }
});

test("缺计数或时间不推断次数和恢复计划", () => {
  const result = present({ status: "error", error: { code: "CODEX_RUN_FAILED", message: "Actual legacy HTTP 429" } })!;
  assert.equal(result.state, "incomplete"); assert.equal(result.message, "Actual legacy HTTP 429");
  assert.doesNotMatch(JSON.stringify(result), /\d\/3|本地时间|等待|冷却/);
});

test("legacy认证、配置、超时不被根据旧429文本推断为限流流程", () => {
  for (const message of ["429 then Unauthorized", "429 then HTTP 401", "429 model_not_found", "Request timed out"])
    assert.deepEqual(present({ status: "error", error: { code: "CODEX_RUN_FAILED", message } }),
      { state: "incomplete", label: "自动质检未完成", message });
});

test("无效自动计数不能冒充耗尽或授权等待", () => {
  for (const attempts of [0, -1, 1.5, Number.NaN]) assert.equal(present(qc(attempts))?.state, "incomplete");
  const value = qc(3); value.error.manualAutoQc.jobId = "";
  assert.equal(present(value)?.state, "incomplete");
});

test("通过、内容失败、检测中、失效、暂停和取消不被渲染成技术异常", () => {
  for (const status of ["passed", "warning", "failed", "running", "pending", "stale", "paused", "cancelled"])
    assert.equal(present({ ...qc(), status }), null);
});

test("有效人工决定不被未完成说明覆盖，普通技术error保留原原因", () => {
  assert.equal(present({ ...qc(), manualReview: { valid: true } }), null);
  const message = "结构化观察缺失，请重审当前图";
  assert.deepEqual(present({ status: "error", error: { code: "KEYFRAME_IMAGE_QC_INVALID", message } }),
    { state: "incomplete", label: "自动质检未完成", message });
});

test("无错误记录不造状态，空错误可说明重审原图但不伪造供应商原因", () => {
  assert.equal(present(null), null); assert.equal(present({ status: "error", error: null }), null);
  const result = present({ status: "error", error: { code: "UNKNOWN", message: "" } })!;
  assert.equal(result.message, "未取得有效质检结论，可重新质检原图。");
  assert.doesNotMatch(result.message, /429|冷却|等待|成功/);
});

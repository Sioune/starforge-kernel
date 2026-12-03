import assert from "node:assert/strict";
import test from "node:test";
import { isUpstreamBlocked, parseQuotaRetryAt, UPSTREAM_BACKOFF_MS, UPSTREAM_MAX_ATTEMPTS, upstreamBackoffMs } from "./upstream-recovery.ts";

test("额度/鉴权/网络类错误判定为上游可恢复", () => {
  assert.equal(isUpstreamBlocked({ code: "AUTHENTICATION", message: "账号未授权" }), true);
  assert.equal(isUpstreamBlocked({ code: "CODEX_RUN_FAILED", message: "Codex 当前账号或额度明确拒绝本次请求" }), true);
  assert.equal(isUpstreamBlocked({ code: "UPSTREAM_UNAVAILABLE", message: "rmcp::transport channel closed" }), true);
  assert.equal(isUpstreamBlocked({ code: "CODEX_RUN_FAILED", message: "failed to refresh available models: request timed out" }), true);
  assert.equal(isUpstreamBlocked({ code: "RATE_LIMITED", message: "HTTP 429" }), true);
});

test("内容/人工决策类错误不会被自动重试", () => {
  assert.equal(isUpstreamBlocked({ code: "ASSET_DISCOVERY_DECISION", message: "机械臂侧别冲突，需人工裁定" }), false);
  assert.equal(isUpstreamBlocked({ code: "DIRECTOR_REPAIR_INCOMPLETE", message: "还有 2 项导演返工未完成" }), false);
  assert.equal(isUpstreamBlocked({ code: "SHOT_CHECKPOINT_RESUME_UNAVAILABLE", message: "关键帧验收未通过" }), false);
  assert.equal(isUpstreamBlocked(null), false);
});

test("退避从 3 分钟起递增，封顶 3 小时", () => {
  assert.equal(upstreamBackoffMs(0), 3 * 60_000);
  assert.equal(upstreamBackoffMs(1), 10 * 60_000);
  assert.equal(upstreamBackoffMs(4), 180 * 60_000);
  assert.equal(upstreamBackoffMs(99), UPSTREAM_BACKOFF_MS[UPSTREAM_BACKOFF_MS.length - 1]);
  assert.ok(UPSTREAM_MAX_ATTEMPTS > UPSTREAM_BACKOFF_MS.length);
});

test("能从额度提示里解析出恢复时间", () => {
  const evening = new Date(2026, 11, 2, 18, 0, 0);
  assert.equal(parseQuotaRetryAt("usage limit; try again at 8:37 PM", evening)?.getHours(), 20);
  assert.equal(parseQuotaRetryAt("usage limit; try again at 8:37 PM", evening)?.getMinutes(), 37);
  const late = new Date(2026, 11, 2, 21, 30, 0);
  assert.equal(parseQuotaRetryAt("try again at 8:37 PM", late)?.getDate(), 3);
  assert.equal(parseQuotaRetryAt("try again at 2026-12-02 20:37", evening)?.getHours(), 20);
  assert.equal(parseQuotaRetryAt("retry after 90 minutes", evening)?.getMinutes(), 30);
  assert.equal(parseQuotaRetryAt("已命中额度上限", evening), null);
});

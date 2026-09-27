import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdapterContext } from "../types.ts";
import { deepseekChatAdapter } from "./deepseek-chat.ts";

function context(content: string, finishReason: string): AdapterContext {
  return {
    profile: { id: "deepseek-budget-test", label: "DeepSeek Flash 测试组合", capability: "text",
      adapter: "deepseek-chat", enabled: true, priority: 0, config: { model: "deepseek-flash", maxTokens: 32768 },
      transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" }, features: {} },
    secret: "test-only", dataDir: ".", signal: new AbortController().signal, log: () => {},
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; max_tokens: number };
      assert.equal(body.model, "deepseek-flash");
      assert.equal(body.max_tokens, 32768);
      return new Response(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }],
        usage: { completion_tokens: 32768, completion_tokens_details: { reasoning_tokens: 32000 } } }),
      { status: 200 });
    },
  };
}

test("DeepSeek 截断报错标明实际模型和预算，不再写死 V4 Pro", async () => {
  const result = await deepseekChatAdapter.run!(context("", "length"), { prompt: "审片" });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "OUTPUT_BUDGET_EXHAUSTED");
  assert.match(result.error.message, /deepseek-flash/);
  assert.match(result.error.message, /maxTokens=32768/);
  assert.doesNotMatch(result.error.message, /V4 Pro/);
});

test("即使有部分正文，length 截断也不得当完整建议采纳", async () => {
  const result = await deepseekChatAdapter.run!(context('{"reply":"未完成', "length"), { prompt: "审片" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "OUTPUT_BUDGET_EXHAUSTED");
});

test("未截断的 DeepSeek 回答保持正常返回", async () => {
  const result = await deepseekChatAdapter.run!(context("完整答复", "stop"), { prompt: "审片" });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.output, { kind: "text", text: "完整答复" });
});

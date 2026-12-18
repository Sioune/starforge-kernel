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


test("DeepSeek Flash 多模态：referenceImages 按顺序编码为 image_url data URL", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "deepseek-vision-test-"));
  const a = join(dir, "candidate.png"), b = join(dir, "reference.jpg");
  writeFileSync(a, Buffer.from([0x89, 0x50, 0x4e, 0x47])); writeFileSync(b, Buffer.from([0xff, 0xd8, 0xff]));
  try {
    let captured: any;
    const ctx: AdapterContext = { ...context("完整答复", "stop"), fetch: async (_url, init) => {
      captured = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "完整答复" } }] }), { status: 200 });
    } };
    const result = await deepseekChatAdapter.run!(ctx, { prompt: "审核关键帧", referenceImages: [
      { role: "visual-evidence", path: a, title: "候选图" }, { role: "visual-evidence", path: b, title: "参考图" },
    ] });
    assert.equal(result.ok, true);
    const content = captured.messages.find((m: any) => m.role === "user").content;
    assert.ok(Array.isArray(content));
    assert.equal(content.length, 3);
    assert.equal(content[0].type, "text");
    assert.match(content[1].image_url.url, /^data:image\/png;base64,/);
    assert.match(content[2].image_url.url, /^data:image\/jpeg;base64,/);
    assert.equal(content[1].image_url.detail, "high");
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
});

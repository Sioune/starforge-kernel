import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "./api.ts";

test("四类任务结果默认只读；只有显式推进才发送业务命令", async () => {
  const original = globalThis.fetch;
  const calls: { method: string; path: string }[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ path: String(input), method: init?.method ?? "GET" });
    return Response.json({ ok: true, status: "pending", job: { id: "original" }, needsReconciliation: true });
  };
  try {
    const entries = [
      [api.codexPromptTask, "/api/shots/target/write-prompt/codex/original"],
      [api.assetBriefTask, "/api/asset-items/target/design-brief/original"],
      [api.codexMountTask, "/api/episodes/target/mount-assets/codex/original"],
      [api.codexResplitTask, "/api/episodes/target/resplit/codex/original"],
    ] as const;
    for (const [read, path] of entries) {
      assert.equal((await read("target", "original")).status, "pending");
      assert.deepEqual(calls.at(-1), { method: "GET", path });
      await read("target", "original", true);
      assert.deepEqual(calls.at(-1), { method: "GET", path });
      await read("target", "original", false);
      assert.deepEqual(calls.at(-1), { method: "POST", path });
    }
    assert.equal(calls.length, 12);
  } finally { globalThis.fetch = original; }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createDraftReadFence } from "./draft-read-fence.ts";

test("首次响应迟到只填未编辑字段，清空输入也算编辑", () => {
  const fence = createDraftReadFence<"prompt" | "keyframe" | "video">();
  const original = fence.capture("prompt");
  fence.changed("prompt"); // Including editing to an empty string.
  assert.equal(fence.canApply(original), false);
  assert.equal(fence.pristine("prompt"), false);
  assert.equal(fence.pristine("keyframe"), true);
  assert.equal(fence.canApply(fence.capture("video")), true);
  assert.equal(fence.canApply(fence.capture("prompt")), false);
});

test("显式AI写作可以替换此前编辑，但不能覆盖等待期间的新修改", () => {
  const fence = createDraftReadFence<"prompt">();
  fence.changed("prompt");
  const first = fence.capture("prompt", true);
  assert.equal(fence.canApply(first), true);
  fence.changed("prompt");
  assert.equal(fence.canApply(first), false);
  const next = fence.capture("prompt", true);
  assert.equal(fence.canApply(next), true);
  fence.changed("prompt"); // Applying a result is also a local revision.
  assert.equal(fence.canApply(next), false);
});

test("后台恢复与刷新不能重新授权已编辑字段，其他字段不被误拦", () => {
  const fence = createDraftReadFence<"prompt" | "aliases">();
  fence.changed("aliases");
  for (let i = 0; i < 20; i++) assert.equal(fence.canApply(fence.capture("aliases")), false);
  assert.equal(fence.canApply(fence.capture("prompt")), true);
});

test("相同字段版本的其他页面或重挂载结果不能跨编辑器应用", () => {
  const old = createDraftReadFence<"prompt">(), next = createDraftReadFence<"prompt">();
  assert.equal(next.canApply(old.capture("prompt", true)), false);
  assert.equal(next.canApply(next.capture("prompt")), true);
});

test("保存回执只确认提交快照，新编辑、清空和改回原文都不冒充已保存", () => {
  const fence = createDraftReadFence<"prompt" | "negative" | "aliases">();
  fence.changed("prompt");
  const design = fence.captureWrite(["prompt", "negative"]);
  const continuity = fence.captureWrite(["aliases"]);
  assert.equal(fence.isCurrentWrite(design), true);
  fence.changed("negative"); // Includes deletion to an empty string.
  assert.equal(fence.isCurrentWrite(design), false);
  assert.equal(fence.isCurrentWrite(continuity), true);
  fence.changed("negative"); // Editing back is still a newer local operation.
  assert.equal(fence.isCurrentWrite(design), false);
  assert.equal(fence.isCurrentWrite(fence.captureWrite(["prompt", "negative"])), true);
});

test("离页和StrictMode重新挂载都使旧保存/后续命令失效，不抹掉本地字段版本", () => {
  const fence = createDraftReadFence<"prompt">();
  fence.changed("prompt");
  const old = fence.captureWrite(["prompt"]);
  fence.close();
  assert.equal(fence.isOpen(), false);
  assert.equal(fence.isCurrentWrite(old), false);
  fence.open();
  assert.equal(fence.pristine("prompt"), false);
  assert.equal(fence.canApply(old[0]), false);
  assert.equal(fence.isCurrentWrite(fence.captureWrite(["prompt"])), true);
});

test("显式取消编辑可恢复同步，但不得复活取消前的保存回执", () => {
  const fence = createDraftReadFence<"script" | "synopsis">();
  fence.changed("script"); fence.changed("synopsis");
  const old = fence.captureWrite(["script"]);
  fence.reset("script");
  assert.equal(fence.pristine("script"), true);
  assert.equal(fence.pristine("synopsis"), false);
  assert.equal(fence.canApply(fence.capture("script")), true);
  assert.equal(fence.isCurrentWrite(old), false);
  fence.changed("script");
  assert.equal(fence.pristine("script"), false);
});

test("新编辑仍允许展示原提交回执，但离页或重新挂载不允许任何旧后续动作", () => {
  const fence = createDraftReadFence<"config" | "secret">();
  const old = fence.captureWrite(["config", "secret"]);
  fence.changed("config");
  assert.equal(fence.isActiveWrite(old), true);
  assert.equal(fence.isCurrentWrite(old), false);
  assert.equal(fence.canApply(old[1]), true);
  fence.close(); fence.open();
  assert.equal(fence.isActiveWrite(old), false);
  assert.equal(fence.canApply(old[1]), false);
});

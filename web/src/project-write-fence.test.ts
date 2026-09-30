import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectWriteFence } from "./project-write-fence.ts";

test("opening/switching projects is read-only and does not imply a pending save", () => {
  const fence = new ProjectWriteFence();
  for (const id of ["a", "b", "a"]) { fence.activate(id); assert.equal(fence.busy(), false); }
  assert.equal(fence.begin("b", "text"), undefined);
});
test("a late mode response or failure cannot cross A→B→A", () => {
  const fence = new ProjectWriteFence(); fence.activate("a");
  const token = fence.begin("a", "*")!;
  fence.activate("b"); fence.activate("a");
  assert.equal(fence.current(token), false); assert.equal(fence.finish(token), false);
  assert.equal(fence.busy(), false);
});
test("out-of-order saves of the same preference cannot rollback the latest value", () => {
  const fence = new ProjectWriteFence(); fence.activate("a");
  const first = fence.begin("a", "text")!, second = fence.begin("a", "text")!;
  assert.equal(fence.current(first), false); assert.equal(fence.finish(first), false);
  assert.equal(fence.busy(), true); assert.equal(fence.finish(second), true);
  assert.equal(fence.current(first), false); assert.equal(fence.busy(), false);
});
test("different preference keys can save independently without full-record rollback", () => {
  const fence = new ProjectWriteFence(); fence.activate("a");
  const first = fence.begin("a", "text")!, second = fence.begin("a", "image")!;
  assert.equal(fence.finish(second), true); assert.equal(fence.busy(), true);
  assert.equal(fence.current(first), true); assert.equal(fence.finish(first), true);
  assert.equal(fence.busy(), false);
});
test("mode changes and field changes do not race each other", () => {
  const fence = new ProjectWriteFence(); fence.activate("a");
  const field = fence.begin("a", "text")!;
  assert.equal(fence.begin("a", "*"), undefined); fence.finish(field);
  const mode = fence.begin("a", "*")!;
  assert.equal(fence.begin("a", "text"), undefined); assert.equal(fence.begin("a", "*"), undefined);
  fence.finish(mode); assert.ok(fence.begin("a", "text"));
});
test("leaving the mounted workspace invalidates pending callbacks", () => {
  const fence = new ProjectWriteFence(); fence.activate("a"); const token = fence.begin("a", "text")!;
  fence.close(); fence.activate("a"); assert.equal(fence.current(token), false);
});

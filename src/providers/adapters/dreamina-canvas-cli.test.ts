import assert from "node:assert/strict";
import test from "node:test";
import {
  dreaminaCanvasCliAdapter,
  isJimengVideoAdapter,
  resolveCliModel,
} from "./dreamina-canvas-cli.ts";

test("Jimeng UI model names map to the live dreamina-canvas model IDs", () => {
  assert.equal(resolveCliModel("Seedance 2.6 Flash")?.id, "seedance_2.6_flash");
  assert.equal(resolveCliModel("seedance_2.6_flash")?.id, "seedance_2.6_flash");
  assert.equal(resolveCliModel("即梦 Seedance 2.5")?.id, "seedance_2.5");
  assert.equal(resolveCliModel("Seedance 2.5 (样片模式)")?.id, "seedance_2.5_draft");
  assert.equal(resolveCliModel("Seedance 2.0 mini")?.id, "seedance_2.0_mini");
  assert.equal(resolveCliModel("unknown model"), undefined);
});

test("the CLI adapter keeps the Jimeng reference/manifest conventions and reports no fiat cost", () => {
  assert.equal(isJimengVideoAdapter("dreamina-canvas-cli"), true);
  assert.equal(isJimengVideoAdapter("jimeng-browser"), true);
  assert.equal(isJimengVideoAdapter("vidu-video"), false);
  assert.equal(dreaminaCanvasCliAdapter.capability, "video");
  assert.equal(dreaminaCanvasCliAdapter.execution, "async-poll");
  assert.equal(dreaminaCanvasCliAdapter.referenceDelivery, "multipart");
  assert.equal(dreaminaCanvasCliAdapter.id, "dreamina-canvas-cli");
});

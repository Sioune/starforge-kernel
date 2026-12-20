import assert from "node:assert/strict";
import test from "node:test";
import { sourcePreservingPixelFormat } from "./video-quality.ts";

test("yuvj420p is accepted as full-range 4:2:0 and normalized without reducing chroma", () => {
  assert.equal(sourcePreservingPixelFormat(["yuvj420p"]), "yuv420p");
  assert.equal(sourcePreservingPixelFormat(["yuv420p", "yuvj420p"]), "yuv420p");
  assert.equal(sourcePreservingPixelFormat(["yuvj420p", "yuv422p"]), "yuv422p");
  assert.equal(sourcePreservingPixelFormat(["yuvj420p", "yuv420p10le"]), "yuv420p10le");
});

test("unknown pixel formats still fail closed rather than silently downscaling", () => {
  assert.throws(() => sourcePreservingPixelFormat(["rgb24"]), /yuvj|源像素格式|未知/);
});

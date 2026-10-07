import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { declareAvcTrackRequirements } from "./avc-track-config.ts";

function box(type: string, payload: Buffer, wide = false) {
  const head = Buffer.alloc(wide ? 16 : 8);
  head.writeUInt32BE(wide ? 1 : payload.length + 8, 0); head.write(type, 4, "ascii");
  if (wide) head.writeBigUInt64BE(BigInt(payload.length + 16), 8);
  return Buffer.concat([head, payload]);
}
function movie(profile: number, level: number, flags = 0, wide = false) {
  const entry = box("avc3", Buffer.concat([Buffer.alloc(78), box("avcC", Buffer.from([1, profile, flags, level, 255, 225, 0]))]));
  const stsd = Buffer.alloc(8); stsd.writeUInt32BE(1, 4);
  let track = box("stsd", Buffer.concat([stsd, entry]));
  for (const type of ["stbl", "minf", "mdia", "trak", "moov"]) track = box(type, track, wide && type === "moov");
  // A byte-search must never mistake video payload for a configuration box.
  return Buffer.concat([box("mdat", Buffer.from("coded pictures avcC and sound stay exactly unchanged")), track]);
}

test("混合 High 正片和无损预告声明整条轨道需求，只改容器的三个字节，扩展 box 与画面里的同名文本不干扰", async () => {
  const dir = mkdtempSync(join(tmpdir(), "avc-config-"));
  try {
    const body = join(dir, "body.mp4"), tail = join(dir, "tail.mp4"), output = join(dir, "final.mp4");
    writeFileSync(body, movie(100, 31, 8)); writeFileSync(tail, movie(244, 40));
    const original = movie(100, 31, 8, true); writeFileSync(output, original);
    await declareAvcTrackRequirements(output, [body, tail]);
    const expected = Buffer.from(original), offset = expected.lastIndexOf(Buffer.from("avcC"));
    expected.set([244, 0, 40], offset + 5);
    assert.deepEqual(readFileSync(output), expected, "SPS/PPS, media bytes, offsets and clocks must remain untouched");
    await declareAvcTrackRequirements(output, [body, tail]);
    assert.deepEqual(readFileSync(output), expected, "repeated declarations are harmless");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("兼容片段保留原来的容器声明", async () => {
  const dir = mkdtempSync(join(tmpdir(), "avc-config-"));
  try {
    const path = join(dir, "compatible.mp4"), original = movie(100, 31, 8); writeFileSync(path, original);
    await declareAvcTrackRequirements(path, [path, path]);
    assert.deepEqual(readFileSync(path), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("无效或多重轨道配置拒绝写入，不盲目寻找 avcC 文本改文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "avc-config-"));
  try {
    const tail = join(dir, "tail.mp4"), out = join(dir, "bad.mp4"); writeFileSync(tail, movie(244, 31));
    for (const original of [Buffer.from("not an MP4 avcC"), box("mdat", Buffer.from("avcC")),
      Buffer.concat([movie(100, 31), movie(100, 31)])]) {
      writeFileSync(out, original);
      await assert.rejects(declareAvcTrackRequirements(out, [tail]), /MP4|AVC/);
      assert.deepEqual(readFileSync(out), original);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

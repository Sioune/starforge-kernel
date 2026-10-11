import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants, getPriority } from "node:os";
import { budgetMediaProcessArgs, mediaProcessThreads, lowerMediaProcessPriority } from "./media-process-budget.ts";

test("media budget caps decoder/encoder/filter threads without changing quality or copy settings", () => {
  const original = ["-y", "-i", "source.mp4", "-vf", "subtitles=track.ass", "-c:v", "libx264", "-crf", "0", "-c:a", "copy", "out.mp4"];
  const args = budgetMediaProcessArgs("ffmpeg.exe", original);
  assert.ok(mediaProcessThreads() >= 1 && mediaProcessThreads() <= 2);
  assert.deepEqual(original, ["-y", "-i", "source.mp4", "-vf", "subtitles=track.ass", "-c:v", "libx264", "-crf", "0", "-c:a", "copy", "out.mp4"]);
  assert.equal(args[args.indexOf("-crf") + 1], "0"); assert.equal(args[args.indexOf("-c:a") + 1], "copy");
  assert.equal(args.at(-1), "out.mp4"); assert.equal(args[args.indexOf("-filter_threads") + 1], String(mediaProcessThreads()));
  assert.equal(args.filter(x => x === "-threads").length, 2);
  const copy = budgetMediaProcessArgs("ffmpeg", ["-i", "a.mp4", "-c:v", "copy", "-c:a", "copy", "b.mp4"]);
  assert.equal(copy[copy.indexOf("-c:v") + 1], "copy"); assert.equal(copy[copy.indexOf("-c:a") + 1], "copy");
  assert.deepEqual(budgetMediaProcessArgs("ffprobe.exe", original), original);
});

test("owned media process gets lower OS scheduling priority; API/control processes remain untouched", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { windowsHide: true });
  const exited = once(child, "exit");
  try {
    await once(child, "spawn");
    const before = getPriority(child.pid!);
    assert.equal(lowerMediaProcessPriority("ffprobe.exe", child.pid!), false);
    assert.equal(getPriority(child.pid!), before);
    assert.equal(lowerMediaProcessPriority("ffmpeg.exe", child.pid!), true);
    assert.equal(getPriority(child.pid!), constants.priority.PRIORITY_BELOW_NORMAL);
  } finally { child.kill(); await exited; }
  assert.equal(lowerMediaProcessPriority("ffmpeg", 2147483647), false, "a failed hint cannot fail a render");
});

test("explicit single-thread codecs stay single-thread and unlimited parallelism is bounded", () => {
  const args = budgetMediaProcessArgs("ffmpeg", ["-i", "in.mp4", "-threads", "1", "-filter_complex_threads", "0", "out.jpg"]);
  assert.equal(args[args.lastIndexOf("-threads") + 1], "1", "explicit output codec remains single-threaded");
  assert.equal(args[args.indexOf("-threads") + 1], String(mediaProcessThreads()), "input decoding has its own bounded budget");
  assert.equal(args[args.indexOf("-filter_complex_threads") + 1], String(mediaProcessThreads()));
  const configured = process.env.KERNEL_MEDIA_PROCESS_THREADS;
  try {
    process.env.KERNEL_MEDIA_PROCESS_THREADS = "32"; assert.ok(mediaProcessThreads() <= 2);
    process.env.KERNEL_MEDIA_PROCESS_THREADS = "0.5"; assert.equal(mediaProcessThreads(), 1);
  }
  finally { if (configured === undefined) delete process.env.KERNEL_MEDIA_PROCESS_THREADS; else process.env.KERNEL_MEDIA_PROCESS_THREADS = configured; }
});

test("progress options after the output and multiple inputs/outputs all retain bounded independent codec options", () => {
  const args = budgetMediaProcessArgs("ffmpeg", ["-y", "-i", "one.mp4", "-i", "two.mp4", "-threads", "1",
    "-c:v", "copy", "one-out.mp4", "-c:v", "libx264", "two-out.mp4", "-progress", "pipe:1", "-nostats"]);
  for (const name of ["one-out.mp4", "two-out.mp4"]) {
    const index = args.indexOf(name);
    const preceding = args.slice(args.lastIndexOf(name === "one-out.mp4" ? "two.mp4" : "one-out.mp4") + 1, index);
    assert.ok(preceding.includes("-threads"), name);
  }
  assert.equal(args.filter(arg => arg === "-threads").length, 4);
  assert.equal(args[args.indexOf("-progress") + 1], "pipe:1");
  assert.equal(args.at(-1), "-nostats");
  assert.deepEqual(budgetMediaProcessArgs("ffmpeg", ["-version"]), ["-version"]);
});

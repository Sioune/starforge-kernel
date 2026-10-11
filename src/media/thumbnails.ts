import { createHash } from "node:crypto";
import { mkdir, stat, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ASSET_DIR } from "../db.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";
import { recordWorker } from "../performance/metrics.ts";
import { runObservedProcess } from "../runtime/process-watchdog.ts";

const inflight = new Map<string, Promise<string>>();
let active = 0;
const waiting: Array<() => void> = [];
const root = join(ASSET_DIR, "derived", "thumbnails");
const version = (s: Awaited<ReturnType<typeof stat>>) => `${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
/** Derived files only. FFmpeg runs outside the API thread; two bounded slots. */
export async function thumbnail(path: string, size: number): Promise<string> {
  const edge = size === 256 ? 256 : 512;
  const before = await stat(path);
  if (!before.isFile()) throw new Error("源文件不存在");
  const stamp = version(before);
  const key = createHash("sha256").update(`${path}:${stamp}:${edge}:v1`).digest("hex");
  const output = join(root, `${key}.jpg`);
  if (await stat(output).then(s => s.size > 0).catch(() => false)) return output;
  const hit = inflight.get(key);
  if (hit) return hit;
  if (waiting.length >= 64) throw new Error("缩略图队列繁忙，请稍后重试");
  const request = (async () => {
    if (active >= 2) await new Promise<void>(resolve => waiting.push(resolve));
    else active++;
    const temp = join(root, `${key}.${process.pid}.tmp.jpg`);
    const started=performance.now();
    try {
      await mkdir(root, { recursive: true });
      await runObservedProcess(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", "-i", path,
        "-frames:v", "1", "-vf", `scale=${edge}:${edge}:force_original_aspect_ratio=decrease`, "-q:v", "5", "-threads", "1", "-filter_threads", "1", temp],
        { timeoutMs: 20_000, idleTimeoutMs: 20_000, resourceUnits: 1 });
      if (version(await stat(path)) !== stamp) throw new Error("源文件已变化，请重新获取缩略图");
      await rename(temp, output);
      return output;
    } finally {
      await unlink(temp).catch(() => {});
      const next=waiting.shift();
      if(next) next(); else active--;
      recordWorker("thumbnail",performance.now()-started);
    }
  })();
  inflight.set(key, request);
  try { return await request; } finally { inflight.delete(key); }
}

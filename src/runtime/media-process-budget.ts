import { availableParallelism, constants, setPriority } from "node:os";
import { basename } from "node:path";

function isFfmpeg(executable: string): boolean {
  return basename(executable).replace(/\.exe$/iu, "").toLowerCase() === "ffmpeg";
}

/** OS scheduling preference only; process ownership, deadlines and quality are unchanged. */
export function lowerMediaProcessPriority(executable: string, pid: number): boolean {
  if (!isFfmpeg(executable)) return false;
  try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL); return true; }
  catch { return false; } // An exited child or denied OS hint cannot fail an otherwise valid render.
}

export function mediaProcessThreads(): number {
  const configured = Number(process.env.KERNEL_MEDIA_PROCESS_THREADS);
  const ceiling = Math.max(1, Math.min(2, Math.floor(availableParallelism() / 4)));
  return Number.isFinite(configured) && configured > 0 ? Math.max(1, Math.min(ceiling, Math.trunc(configured))) : ceiling;
}

/** Bound decoder, encoder and filter parallelism. Copy codecs, dimensions, fps,
 * bitrate, quality settings and explicit single-thread codecs remain untouched. */
export function budgetMediaProcessArgs(executable: string, original: string[]): string[] {
  if (!isFfmpeg(executable)) return original;
  if (original.some(arg => ["-version", "-h", "-help", "-encoders", "-decoders", "-filters", "-formats"].includes(arg))) return original;
  const threads = mediaProcessThreads();
  const args = original.slice();
  const threadOption = /^-threads(?::[a-z](?::\d+)?)?$/u;
  for (let i = 0; i < args.length - 1; i++) {
    if (threadOption.test(args[i]) || ["-filter_threads", "-filter_complex_threads"].includes(args[i])) {
      const old = Number(args[i + 1]);
      if (Number.isFinite(old) && (old === 0 || old > threads)) args[i + 1] = String(threads);
    }
  }
  const prefix: string[] = [];
  for (const option of ["-filter_threads", "-filter_complex_threads"]) if (!args.includes(option)) prefix.push(option, String(threads));
  // Each input/output has its own codec options. Output paths can precede global
  // progress options, and explicit output threads must not leave input decoding unlimited.
  const switches = new Set(["-hide_banner", "-nostdin", "-y", "-n", "-vn", "-an", "-sn", "-dn",
    "-shortest", "-stats", "-nostats", "-re", "-copyts", "-start_at_zero", "-bitexact", "-report"]);
  const defaults: number[] = [];
  let sectionHasThreads = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (threadOption.test(arg)) { sectionHasThreads = true; i++; continue; }
    if (arg === "-i") {
      if (!sectionHasThreads) defaults.push(i);
      sectionHasThreads = false; i++; continue;
    }
    if (switches.has(arg)) continue;
    if (arg.startsWith("-") && arg !== "-") { i++; continue; }
    if (!sectionHasThreads) defaults.push(i);
    sectionHasThreads = false;
  }
  for (const index of defaults.reverse()) args.splice(index, 0, "-threads", String(threads));
  return [...prefix, ...args];
}

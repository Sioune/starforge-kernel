/** Part of input receipts: older lossy exports cannot satisfy this policy. */
export const ASSEMBLY_VIDEO_POLICY = "source-pixels-lossless-v1";

export function losslessVideoArgs(pixelFormat = "yuv420p"): string[] {
  return ["-c:v", "libx264", "-preset", "medium", "-qp", "0", "-pix_fmt", pixelFormat,
    "-enc_time_base", "filter", "-fps_mode", "vfr"];
}

/** Grow the canvas rather than shrinking any source to a nominal model size. */
export function sourcePreservingCanvas(width: number, height: number,
  sources: { width?: number | null; height?: number | null }[]) {
  const factor = Math.max(1, ...sources.map(s => Math.max((s.width ?? width) / width, (s.height ?? height) / height)));
  return { width: Math.ceil(width * factor / 2) * 2, height: Math.ceil(height * factor / 2) * 2 };
}

/**
 * A shared filter format must never reduce chroma resolution or bit depth.
 * `yuvj420p` is the same 8-bit 4:2:0 chroma layout as `yuv420p`, just with a
 * full-range JPEG flag (Seedance 2.6 / recap previews can emit it). Accept it
 * and let the existing swscale filter normalize it to standard yuv420p;
 * this is not a chroma/bit-depth downgrade.
 */
export function sourcePreservingPixelFormat(formats: (string | undefined)[]): string {
  let chroma = 420, depth = 8;
  for (const format of formats) {
    const m = /^(?:yuv)j?(420|422|444)p(?:(10)le)?$/.exec(format ?? "");
    if (!m) throw new Error(`无损总装暂不支持源像素格式 ${format ?? "未知"}，不会自动降级画质`);
    chroma = Math.max(chroma, Number(m[1])); depth = Math.max(depth, Number(m[2] ?? 8));
  }
  return `yuv${chroma}p${depth === 10 ? "10le" : ""}`;
}

export function concatFileEntry(path: string): string {
  return `file '${path.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
}

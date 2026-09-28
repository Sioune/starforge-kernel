import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { countMediaBytes } from "../performance/metrics.ts";

export function parseByteRange(value: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || size <= 0 || (!match[1] && !match[2])) return null;
  let start = Number(match[1] || 0), end = match[2] ? Number(match[2]) : size - 1;
  if (!match[1]) { if (end <= 0) return null; start = Math.max(0, size - end); end = size - 1; }
  end = Math.min(end, size - 1);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < size && end >= start ? { start, end } : null;
}
/** True bounded I/O, including disconnect cleanup. Mutable files revalidate. */
export async function mediaResponse(request: Request, filePath: string, mime: string, downloadName?: string): Promise<Response> {
  let info;
  try { info = await stat(filePath); if (!info.isFile()) throw new Error(); }
  catch { return Response.json({ ok: false, error: { code: "FILE_MISSING", message: "文件不存在" } }, { status: 404 }); }
  const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}-${info.ctimeMs.toString(16)}"`;
  const headers: Record<string, string> = { "content-type": mime || "application/octet-stream",
    "accept-ranges": "bytes", "cache-control": "private, no-cache", etag,
    "last-modified": info.mtime.toUTCString(), ...(downloadName ? {
      "content-disposition": `attachment; filename="media"; filename*=UTF-8''${encodeURIComponent(downloadName)}` } : {}) };
  if (request.headers.get("if-none-match")?.split(",").map(v => v.trim()).some(v => v === etag || v === "*")) return new Response(null, { status: 304, headers });
  const rangeHeader = request.headers.get("range");
  const ifRange = request.headers.get("if-range");
  const useRange = Boolean(rangeHeader && (!ifRange || ifRange === etag || ifRange === headers["last-modified"]));
  const range = useRange ? parseByteRange(rangeHeader!, info.size) : null;
  if (useRange && !range) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${info.size}` } });
  const start = range?.start ?? 0, end = range?.end ?? info.size - 1;
  headers["content-length"] = String(range ? end - start + 1 : info.size);
  if (range) headers["content-range"] = `bytes ${start}-${end}/${info.size}`;
  if (request.method === "HEAD" || info.size === 0) return new Response(null, { status: range ? 206 : 200, headers });
  const stream = createReadStream(filePath, { start, end, highWaterMark: Math.min(64 * 1024, end - start + 1) });
  stream.on("data",chunk=>countMediaBytes(chunk.length));
  const abort = () => stream.destroy();
  request.signal.addEventListener("abort", abort, { once: true });
  stream.once("close", () => request.signal.removeEventListener("abort", abort));
  if (request.signal.aborted) abort();
  return new Response(Readable.toWeb(stream) as ReadableStream, { status: range ? 206 : 200, headers });
}

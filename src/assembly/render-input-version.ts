import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { fromJson, get, toJson } from "../db.ts";
import { ASSEMBLY_VIDEO_POLICY } from "./video-quality.ts";
import { selectedAssets } from "../domain.ts";
import { assemblyStatusMemo } from "./status-read-context.ts";

/** Constant-time file identity, not a synchronous read/hash of entire videos.
 * ctime catches same-path replacement even when mtime was preserved. */
export function mediaInputFileVersion(path: string | null | undefined) {
  if (!path) return null;
  return assemblyStatusMemo(`file:${path}`, () => {
  try {
    const s = statSync(path, { bigint: true });
    return { path, file: s.isFile(), size: String(s.size), mtime: String(s.mtimeNs),
      ctime: String(s.ctimeNs), device: String(s.dev), inode: String(s.ino) };
  } catch { return { path, missing: true }; }
  });
}

/** Only clips used by this render participate; unrelated shots/titles/progress
 * and subtitle-only packaging must not invalidate an expensive master. */
export function assemblyRenderInputVersion(assemblyId: string): string | undefined {
  return assemblyStatusMemo(`master:${assemblyId}`, () => {
  const row = get<{ edl_json: string; canvas_width: number; canvas_height: number; fps: number }>(
    "SELECT edl_json,canvas_width,canvas_height,fps FROM assemblies WHERE id=?", assemblyId);
  if (!row) return undefined;
  const edl = fromJson<{ clips?: { shotId: string; assetId: string }[] }>(row.edl_json, {});
  const sources = (edl.clips ?? []).map(clip => {
    const selected = selectedAssets(clip.shotId, "video");
    return { shot: clip.shotId, asset: selected?.id, sha: selected?.sha256,
      file: mediaInputFileVersion(selected?.path) };
  });
  return createHash("sha256").update(toJson({ version: 2, videoPolicy: ASSEMBLY_VIDEO_POLICY, assemblyId, ...row, sources })).digest("hex");
  });
}

export function assemblyRenderInputCurrent(assemblyId: string, version: string | null | undefined): boolean {
  // Historical receipts lack proof of their original inputs. Preserve their
  // files/history; never manufacture a historical signature from current data.
  return Boolean(version && version === assemblyRenderInputVersion(assemblyId));
}

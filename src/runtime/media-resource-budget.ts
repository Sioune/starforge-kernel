import { basename } from "node:path";
export { acquireMediaResources, mediaResourceLimit, mediaResourceSnapshot, mediaResourceDiagnostics,
  mediaResourceDatabasePath, type MediaResourcePermit } from "./machine-media-resources.ts";
export function mediaProcessUnits(executable: string): number {
  const name = basename(executable).toLowerCase().replace(/\.exe$/u, "");
  return name === "ffmpeg" || /^python(?:\d+(?:\.\d+)*)?$/u.test(name) ? 2 : name === "ffprobe" ? 1 : 0;
}

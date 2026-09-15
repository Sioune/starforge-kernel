import { extname, join } from "node:path";

export type ShotMediaNamingInput = {
  assetDir: string;
  dramaId: string;
  dramaTitle: string;
  seasonNo?: number | null;
  episodeCode: string;
  shotCode: string;
  assetType?: string;
  createdAt: string;
  sha256: string;
  assetId: string;
  path: string;
};

function safeSegment(value: string, maxLength = 32): string {
  const cleaned = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/[《》，。！？、：；（）()【】]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-. ]+|[-. ]+$/g, "");
  const chars = Array.from(cleaned || "untitled");
  return chars.slice(0, maxLength).join("");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function compactLocalTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown-time";
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("") + "-" + [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join("");
}

export function shotMediaDirectory(input: {
  assetDir: string;
  dramaId: string;
  dramaTitle: string;
  episodeCode: string;
  shotCode: string;
}): string {
  const dramaFolder = `${safeSegment(input.dramaTitle, 40)}_${safeSegment(input.dramaId, 20)}`;
  return join(
    input.assetDir,
    "shot-media",
    dramaFolder,
    safeSegment(input.episodeCode, 20),
    safeSegment(input.shotCode, 20),
  );
}

export function shotMediaFileName(input: ShotMediaNamingInput): string {
  const ext = extname(input.path).toLowerCase() || ".bin";
  const season = `S${pad(Math.max(0, Number(input.seasonNo ?? 0)))}`;
  const episode = safeSegment(input.episodeCode || "E00", 20);
  const shot = safeSegment(input.shotCode || "SH000", 20);
  const type = safeSegment(input.assetType || "MEDIA", 8).toUpperCase();
  const stamp = compactLocalTimestamp(input.createdAt);
  const hash = input.sha256.slice(0, 8) || "nohash";
  return [
    safeSegment(input.dramaTitle, 32),
    season,
    episode,
    shot,
    type,
    stamp,
    hash,
    safeSegment(input.assetId, 24),
  ].join("_") + ext;
}

export function buildShotMediaPath(input: ShotMediaNamingInput): string {
  return join(shotMediaDirectory(input), shotMediaFileName(input));
}

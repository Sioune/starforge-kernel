import { existsSync, openSync, readSync, closeSync, fstatSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

export type DistributionPoster = {
  path: string;
  fileName: string;
  exists: boolean;
  width: number | null;
  height: number | null;
  ratio: string | null;
  requiredRatio: DistributionPosterRatio;
  valid: boolean;
};

export type DistributionPosterRatio = "3:4" | "4:3" | "16:9";

export const DISTRIBUTION_POSTERS_DIR = resolve(
  process.env.KERNEL_DISTRIBUTION_POSTERS_DIR ?? join("data", "assets", "posters"),
);

function pngSize(buffer: Buffer) {
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegSize(buffer: Buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + length + 2 > buffer.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += length + 2;
  }
  return null;
}

type SizeProbe = { offset: number; hex: string };
const dimensionCache = new Map<string, { version: string; size: { width: number; height: number } | null; probes: SizeProbe[] }>();
function imageSize(path: string) {
  try {
    const fd = openSync(path, "r");
    let size: { width: number; height: number } | null = null;
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      const bytes = Number(info.size);
      const version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      const cached = dimensionCache.get(path);
      // NTFS/coarse timestamps can coincide on fast same-size replacements.
      // Verify only the bytes that established the dimensions, including JPEG
      // marker/length headers; never hash or read the full poster/ICC payload.
      if (cached?.version === version && cached.probes.every(probe => {
        const buffer = Buffer.alloc(probe.hex.length / 2);
        return readSync(fd, buffer, 0, buffer.length, probe.offset) === buffer.length && buffer.toString("hex") === probe.hex;
      })) return cached.size;
      const probes: SizeProbe[] = [];
      const capture = (buffer: Buffer, offset: number) => {
        const count = readSync(fd, buffer, 0, buffer.length, offset);
        probes.push({ offset, hex: buffer.subarray(0, count).toString("hex") });
        return count;
      };
      const head = Buffer.alloc(24);
      const count = capture(head, 0);
      size = pngSize(head.subarray(0, count));
      if (!size && head[0] === 0xff && head[1] === 0xd8) {
        // Skip JPEG APP/ICC payloads by offset; never read an entire poster.
        let offset = 2;
        const marker = Buffer.alloc(9);
        for (let n = 0; n < 4096 && offset + 4 < bytes; n++) {
          const read = capture(marker, offset);
          if (read < 4) break;
          if (marker[0] !== 0xff || marker[1] === 0xff) { offset++; continue; }
          if ([0xd9, 0xda].includes(marker[1])) break;
          const length = marker.readUInt16BE(2);
          if (length < 2 || offset + length + 2 > bytes) break;
          if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker[1]) && read >= 9) {
            size = { height: marker.readUInt16BE(5), width: marker.readUInt16BE(7) }; break;
          }
          offset += length + 2;
        }
      }
      if (dimensionCache.size >= 512) dimensionCache.delete(dimensionCache.keys().next().value!);
      dimensionCache.set(path, { version, size, probes });
    } finally { closeSync(fd); }
    return size;
  } catch {
    dimensionCache.delete(path);
    return null;
  }
}

function matchesRatio(width: number, height: number, ratio: DistributionPosterRatio) {
  if (width <= 0 || height <= 0) return false;
  const expected = ratio === "3:4" ? 3 / 4 : ratio === "4:3" ? 4 / 3 : 16 / 9;
  // 封面经过生图、裁切或无损导出后，边长可能相差 1～数个像素。
  // 使用 0.5% 的相对画幅容差，既能接纳 E04 的 1447×1087（4:3 偏差
  // 约 0.16%），又不会把 3:4、4:3、16:9 等明显不同的比例混为一谈。
  const actual = width / height;
  return Math.abs(actual - expected) / expected <= 0.005;
}

export function distributionPoster(path: string | null | undefined, requiredRatio: DistributionPosterRatio = "3:4"): DistributionPoster | null {
  if (!path) return null;
  const absolute = resolve(path);
  const exists = existsSync(absolute);
  const size = exists ? imageSize(absolute) : null;
  return {
    path: absolute,
    fileName: basename(absolute),
    exists,
    width: size?.width ?? null,
    height: size?.height ?? null,
    ratio: size ? `${size.width}:${size.height}` : null,
    requiredRatio,
    valid: Boolean(size && matchesRatio(size.width, size.height, requiredRatio)),
  };
}

function normalized(value: string) {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function findDistributionPoster(episodeCode: string, episodeTitle: string, requiredRatio: DistributionPosterRatio): DistributionPoster | null {
  if (!existsSync(DISTRIBUTION_POSTERS_DIR)) return null;
  const code = episodeCode.trim();
  const codePattern = new RegExp(`(^|[_\\-\\s])${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([_\\-\\s.]|$)`, "i");
  const titleKey = normalized(episodeTitle);
  const candidates = readdirSync(DISTRIBUTION_POSTERS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && [".png", ".jpg", ".jpeg"].includes(extname(entry.name).toLowerCase()))
    .filter((entry) => codePattern.test(entry.name))
    .map((entry) => {
      const poster = distributionPoster(join(DISTRIBUTION_POSTERS_DIR, entry.name), requiredRatio)!;
      const fileKey = normalized(entry.name.slice(0, -extname(entry.name).length));
      const titleMatched = Boolean(titleKey && fileKey.includes(titleKey));
      const ratioToken = requiredRatio.replace(":", "x");
      const namedForRatio = new RegExp(`(?:^|[_\\-])${ratioToken}(?:[_\\-.]|$)`, "i").test(entry.name);
      return { poster, score: (poster.valid ? 100 : 0) + (titleMatched ? 50 : 0) + (namedForRatio ? 10 : 0) };
    })
    .sort((a, b) => b.score - a.score || a.poster.fileName.localeCompare(b.poster.fileName, "zh-CN"));
  return candidates[0]?.poster ?? null;
}

export function findKuaishouPoster(episodeCode: string, episodeTitle: string): DistributionPoster | null {
  return findDistributionPoster(episodeCode, episodeTitle, "3:4");
}

export function findBilibiliPosters(episodeCode: string, episodeTitle: string) {
  return {
    fourByThree: findDistributionPoster(episodeCode, episodeTitle, "4:3"),
    sixteenByNine: findDistributionPoster(episodeCode, episodeTitle, "16:9"),
  };
}

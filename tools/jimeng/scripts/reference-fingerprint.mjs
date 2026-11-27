import { readFileSync } from "node:fs";
import { extname } from "node:path";

function referenceMimeType(filePath) {
  const extension = extname(filePath).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".webp") return "image/webp";
  if (extension === ".gif") return "image/gif";
  if (extension === ".bmp") return "image/bmp";
  return "image/jpeg";
}

export async function visualFingerprints(page, sources, { centerCrop = false } = {}) {
  return page.evaluate(async ({sourceList, centerCrop}) => {
    function bitsToHex(bits) {
      let output = "";
      for (let offset = 0; offset < bits.length; offset += 8) {
        let value = 0;
        for (let bit = 0; bit < 8; bit += 1) value = (value << 1) | (bits[offset + bit] ?? 0);
        output += value.toString(16).padStart(2, "0");
      }
      return output;
    }

    async function fingerprint(source) {
      const image = new Image();
      image.decoding = "async";
      if (/^https?:/i.test(source)) image.crossOrigin = "anonymous";
      image.src = source;
      if (typeof image.decode === "function") {
        let timeout;
        try { await Promise.race([image.decode(), new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("reference image decode timed out")), 20000);
        })]); } finally { clearTimeout(timeout); }
      } else {
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error("image load failed"));
        });
      }
      const canvas = document.createElement("canvas");
      canvas.width = 17;
      canvas.height = 16;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("canvas context unavailable");
      if (centerCrop) {
        const width = image.naturalWidth || image.width, height = image.naturalHeight || image.height;
        const side = Math.min(width, height);
        context.drawImage(image, (width-side)/2, (height-side)/2, side, side, 0, 0, canvas.width, canvas.height);
      } else context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const gray = new Array(canvas.width * canvas.height);
      for (let index = 0; index < gray.length; index += 1) {
        const offset = index * 4;
        gray[index] = pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114;
      }
      let sum = 0;
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) sum += gray[y * 17 + x];
      }
      const average = sum / 256;
      const aBits = new Array(256);
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) aBits[y * 16 + x] = gray[y * 17 + x] >= average ? 1 : 0;
      }
      const dBits = new Array(256);
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) dBits[y * 16 + x] = gray[y * 17 + x] > gray[y * 17 + x + 1] ? 1 : 0;
      }
      return {
        ahash: bitsToHex(aBits),
        dhash: bitsToHex(dBits),
        width: centerCrop ? 1 : image.naturalWidth || image.width,
        height: centerCrop ? 1 : image.naturalHeight || image.height,
      };
    }

    const result = [];
    for (let index = 0; index < sourceList.length; index += 1) {
      try {
        result.push({ ok: true, ...(await fingerprint(sourceList[index])) });
      } catch (error) {
        result.push({ ok: false, error: String(error?.message || error) });
      }
    }
    return result;
  }, {sourceList:sources, centerCrop});
}

export async function localVisualFingerprints(page, paths, options = {}) {
  const sources = paths.map((filePath) => {
    const bytes = readFileSync(filePath);
    return `data:${referenceMimeType(filePath)};base64,${bytes.toString("base64")}`;
  });
  const fingerprints = await visualFingerprints(page, sources, options);
  const failed = fingerprints.findIndex((item) => item.ok !== true);
  if (failed >= 0) {
    throw new Error(`无法生成本地参考图视觉指纹：第 ${failed + 1} 张 ${fingerprints[failed]?.error ?? "unknown error"}`);
  }
  return fingerprints;
}

function hexBitDistance(left, right) {
  if (left.length !== right.length) return Number.MAX_SAFE_INTEGER;
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    let value = Number.parseInt(left[index], 16) ^ Number.parseInt(right[index], 16);
    while (value) {
      distance += value & 1;
      value >>= 1;
    }
  }
  return distance;
}

export function visualDistance(left, right) {
  const ahashDistance = hexBitDistance(left.ahash, right.ahash);
  const dhashDistance = hexBitDistance(left.dhash, right.dhash);
  const leftAspect = left.width > 0 && left.height > 0 ? left.width / left.height : 1;
  const rightAspect = right.width > 0 && right.height > 0 ? right.width / right.height : 1;
  const aspectPenalty = Math.min(48, Math.round(Math.abs(Math.log(leftAspect / rightAspect)) * 24));
  return ahashDistance + dhashDistance + aspectPenalty;
}


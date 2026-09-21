import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { assetPath, ensureParent, sha256Hex } from "./shared.ts";
import { FFMPEG_EXECUTABLE } from "../../system-tools.ts";

/**
 * 本地适配器：不访问任何外部供应商，用于在没有密钥时把整条管线跑通。
 * 产物是真实文件（图片/视频可播放），所以 UI、产物登记、后续组装都能真实验证。
 */

function runFfmpeg(args: string[], ctx: AdapterContext): { ok: boolean; message: string } {
  const result = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) return { ok: false, message: String(result.error) };
  if (result.status !== 0) {
    return { ok: false, message: (result.stderr || result.stdout || "").trim().slice(0, 500) };
  }
  void ctx;
  return { ok: true, message: "" };
}

/** 由提示词派生一个稳定的颜色，便于肉眼区分不同分镜 */
function colorFromSeed(seed: string): string {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const r = (hash & 0xff).toString(16).padStart(2, "0");
  const g = ((hash >> 8) & 0xff).toString(16).padStart(2, "0");
  const b = ((hash >> 16) & 0xff).toString(16).padStart(2, "0");
  return `0x${r}${g}${b}`;
}

function sizeForAspect(aspect: string, width = 720): string {
  const [w, h] = aspect.split(":").map(Number);
  if (!w || !h) return `${width}x${Math.round((width * 16) / 9)}`;
  return `${width}x${Math.round((width * h) / w)}`;
}

function padToEven(size: string): string {
  const [w, h] = size.split("x").map(Number);
  return `${w - (w % 2)}x${h - (h % 2)}`;
}

export const mockTextAdapter: ProviderAdapter = {
  id: "local-text",
  label: "本地文本（占位，不调用外部）",
  capability: "text",
  execution: "sync",
  validate() {
    return [];
  },
  async run(_ctx, request): Promise<AdapterResult<SyncOutput>> {
    const lines = request.prompt.split("\n").map((l) => l.trim()).filter(Boolean);
    const subject = lines[0] ?? "未命名分镜";
    return {
      ok: true,
      output: {
        kind: "text",
        text: [
          `【本地占位输出】${subject}`,
          "",
          "画面：主体居中，环境交代清楚，光线来自侧后方。",
          "镜头：中景，缓慢推近，主体保持在同一侧以维持视线连续性。",
          "注意：本段由本地适配器生成，未调用真实模型。",
        ].join("\n"),
      },
      meta: { adapter: "local-text" },
    };
  },
};

export const mockImageAdapter: ProviderAdapter = {
  id: "local-image",
  label: "本地生图（ffmpeg 占位图，不调用外部）",
  capability: "image",
  execution: "sync",
  validate() {
    return [];
  },
  async run(ctx, request): Promise<AdapterResult<SyncOutput>> {
    const aspect = String(request.options?.aspectRatio ?? "9:16");
    const size = sizeForAspect(aspect, Number(request.options?.width ?? 720));
    const color = colorFromSeed(request.prompt);
    const path = assetPath(ctx.dataDir, "local-placeholder", ".png");
    ensureParent(path);
    const done = runFfmpeg(
      ["-f", "lavfi", "-i", `color=c=${color}:s=${size}`, "-frames:v", "1", path],
      ctx,
    );
    if (!done.ok) {
      return { ok: false, error: { code: "FFMPEG_FAILED", message: done.message } };
    }
    const bytes = readFileSync(path);
    ctx.log("本地占位图已生成", { path, size });
    return {
      ok: true,
      output: {
        kind: "file",
        path,
        mime: "image/png",
        bytes: bytes.byteLength,
        width: Number(size.split("x")[0]),
        height: Number(size.split("x")[1]),
        raw: { placeholder: true, color },
      },
      meta: { sha256: sha256Hex(bytes), adapter: "local-image" },
    };
  },
};

export const mockVideoAdapter: ProviderAdapter = {
  id: "local-video",
  label: "本地生视频（ffmpeg 占位片，不调用外部）",
  capability: "video",
  execution: "sync",
  validate() {
    return [];
  },
  async run(ctx, request): Promise<AdapterResult<SyncOutput>> {
    const seconds = Math.max(1, Math.min(30, Number(request.options?.durationSeconds ?? 5)));
    const aspect = String(request.options?.aspectRatio ?? "9:16");
    const size = padToEven(sizeForAspect(aspect, Number(request.options?.width ?? 720)));
    const color = colorFromSeed(request.prompt);
    const fps = Number(request.options?.fps ?? 24);
    const path = assetPath(ctx.dataDir, "local-placeholder", ".mp4");
    ensureParent(path);
    const done = runFfmpeg(
      [
        "-f", "lavfi",
        "-i", `color=c=${color}:s=${size}:d=${seconds}:r=${fps}`,
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        path,
      ],
      ctx,
    );
    if (!done.ok) {
      return { ok: false, error: { code: "FFMPEG_FAILED", message: done.message } };
    }
    ctx.log("本地占位片已生成", { path, size, seconds });
    return {
      ok: true,
      output: {
        kind: "file",
        path,
        mime: "video/mp4",
        bytes: 0,
        width: Number(size.split("x")[0]),
        height: Number(size.split("x")[1]),
        durationMs: seconds * 1000,
        raw: { placeholder: true, color },
      },
      meta: { adapter: "local-video" },
    };
  },
};

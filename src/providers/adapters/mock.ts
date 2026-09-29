import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
} from "../types.ts";
import { assetPath, ensureParent, sha256Hex } from "./shared.ts";
import { FFMPEG_EXECUTABLE } from "../../system-tools.ts";
import { ProcessWatchdogError, runObservedProcess } from "../../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../../runtime/media-work.ts";

/**
 * 本地适配器：不访问任何外部供应商，用于在没有密钥时把整条管线跑通。
 * 产物是真实文件（图片/视频可播放），所以 UI、产物登记、后续组装都能真实验证。
 */

function assertActive(ctx: AdapterContext): void {
  assertMediaWorkCurrent();
  if (ctx.signal.aborted) throw new ProcessWatchdogError("PROCESS_CANCELLED", "本地占位生成已取消");
}

async function renderPlaceholder(ctx: AdapterContext, kind: "image" | "video", args: string[], path: string,
  output: SyncOutput): Promise<AdapterResult<SyncOutput>> {
  try {
    return await withMediaWork(`local-placeholder-${kind}`, ctx.jobId ?? path,
      JSON.stringify([ctx.jobAttempt ?? 0, args]), async () => {
        assertActive(ctx);
        await runObservedProcess(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
          signal: ctx.signal, timeoutMs: 120_000, idleTimeoutMs: 60_000,
        });
        const bytes = kind === "image" ? await readFile(path) : undefined;
        const size = bytes?.byteLength ?? (await stat(path)).size;
        assertActive(ctx);
        ctx.log(`本地占位${kind === "image" ? "图" : "片"}已生成`, { path, bytes: size });
        return { ok: true as const, output: { ...output, bytes: size },
          meta: { adapter: `local-${kind}`, ...(bytes ? { sha256: sha256Hex(bytes) } : {}) } };
      });
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { ok: false, error: {
      code: code && /^(PROCESS_|MEDIA_)/u.test(code) ? code : "FFMPEG_FAILED",
      message: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      ...((code === "PROCESS_TIMEOUT" || code === "PROCESS_STALLED" || code === "MEDIA_WORK_BUSY") ? { retryable: true } : {}),
    } };
  }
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
    const path = assetPath(ctx.dataDir, `local-placeholder/${randomUUID()}`, ".png");
    ensureParent(path);
    return renderPlaceholder(ctx, "image",
      ["-f", "lavfi", "-i", `color=c=${color}:s=${size}`, "-frames:v", "1", path],
      path, {
        kind: "file",
        path,
        mime: "image/png",
        width: Number(size.split("x")[0]),
        height: Number(size.split("x")[1]),
        raw: { placeholder: true, color },
      });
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
    const path = assetPath(ctx.dataDir, `local-placeholder/${randomUUID()}`, ".mp4");
    ensureParent(path);
    return renderPlaceholder(ctx, "video",
      [
        "-f", "lavfi",
        "-i", `color=c=${color}:s=${size}:d=${seconds}:r=${fps}`,
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        path,
      ],
      path, {
        kind: "file",
        path,
        mime: "video/mp4",
        width: Number(size.split("x")[0]),
        height: Number(size.split("x")[1]),
        durationMs: seconds * 1000,
        raw: { placeholder: true, color },
      });
  },
};

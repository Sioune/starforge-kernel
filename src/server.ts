import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REF_DIR, cleanupSelfHostedRefs } from "./reference-host.ts";
import { api } from "./api.ts";
import {
  pruneQueuedDuplicateAutoRetries,
  recoverInterruptedLocalJobs,
  tick,
  WORKER_LANES,
  WORKER_LANE_LABELS,
  type WorkerLane,
} from "./engine/runner.ts";
import { recoverInterruptedAssemblyRenders, tickAssemblyRender } from "./assembly/assembly.ts";
import { recoverInterruptedSubtitleRenders, tickAssemblySubtitleRender } from "./assembly/subtitles.ts";
import { seedProfilesIfEmpty } from "./providers/seed.ts";
import { getReferenceHostConfig } from "./reference-host.ts";
import { repairCharacterAssetRefPairs, repairShotAssetRefRoles } from "./assets/shot-refs.ts";
import { repairStageOutfitFaceDependencies } from "./assets/asset-items.ts";
import { tickEpisodePipelines } from "./pipeline/episode-pipeline.ts";

const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? "127.0.0.1";

const seeded = seedProfilesIfEmpty();
if (seeded.seeded) {
  console.log(`[内核] 已写入 ${seeded.count} 条默认供应商组合`);
} else {
  console.log(`[内核] 已有 ${seeded.count} 条供应商组合`);
}

const repairedRefs = repairShotAssetRefRoles();
if (repairedRefs > 0) {
  console.log(`[内核] 已修复 ${repairedRefs} 条分镜资产引用的错误角色分类`);
}
const repairedPairs = repairCharacterAssetRefPairs();
if (repairedPairs > 0) {
  console.log(`[内核] 已补齐 ${repairedPairs} 条角色全身/面部成对引用`);
}
const repairedOutfitFaces = repairStageOutfitFaceDependencies();
if (repairedOutfitFaces.added > 0 || repairedOutfitFaces.corrected > 0 || repairedOutfitFaces.missing > 0) {
  console.log(
    `[内核] 全身造型面部依赖：新增 ${repairedOutfitFaces.added}，纠正 ${repairedOutfitFaces.corrected}，缺少面部锚点 ${repairedOutfitFaces.missing}`,
  );
}

const app = new Hono();

/**
 * 自建图床的公开读取端点。
 *
 * 刻意放在根路径而不是 /api 下：
 *  - 它必须**无需鉴权**，因为供应商的下载器不会带任何凭据
 *  - 文件名是随机 base64url，不可枚举
 *  - 只允许读 public-refs 目录，且只直接拼随机名，不接受路径穿越
 */
app.get("/ref/:file", async (c) => {
  const file = c.req.param("file");
  if (!/^[A-Za-z0-9_-]{8,}\.(png|jpe?g|webp|gif)$/i.test(file)) {
    return c.json({ ok: false, error: "invalid reference path" }, 400);
  }
  try {
    const bytes = await readFile(join(REF_DIR, file));
    const ext = file.split(".").pop()!.toLowerCase();
    const mime =
      ext === "png" ? "image/png"
      : ext === "webp" ? "image/webp"
      : ext === "gif" ? "image/gif"
      : "image/jpeg";
    return new Response(bytes, {
      headers: {
        "content-type": mime,
        // 参考图内容不可变（文件名带随机串），可放心长缓存；过期由服务端清理
        "cache-control": "public, max-age=86400, immutable",
        "access-control-allow-origin": "*",
      },
    });
  } catch {
    return c.json({ ok: false, error: "reference not found" }, 404);
  }
});

app.route("/api", api);

const removedRefs = await cleanupSelfHostedRefs();
if (removedRefs > 0) console.log(`[内核] 已清理 ${removedRefs} 个过期参考图`);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`[内核] API 已启动 http://${hostname}:${info.port}`);
  const cfg = getReferenceHostConfig();
  if (cfg.adapter === "self" || cfg.publicBaseUrl) {
    console.log(`[内核] 参考图公网地址：${cfg.publicBaseUrl ?? "（未配置）"}`);
  }
});

// Node 默认 requestTimeout 约 5 分钟，v4 Pro 整集拆镜可能超过这个时间。
// 这里显式提高，与 invokeText 的 20 分钟默认等待时间配合，避免服务端先断开。
const longRunningServer = server as unknown as {
  requestTimeout: number;
  setTimeout(milliseconds: number): void;
};
longRunningServer.requestTimeout = 30 * 60 * 1000;
longRunningServer.setTimeout(30 * 60 * 1000);

/** 后台任务按用途分池并发，每个 Codex 任务会创建独立 Thread。 */
const tickMs = Number(process.env.KERNEL_TICK_MS ?? 2000);
function readConcurrency(name: string, fallback: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(16, Math.floor(parsed))) : fallback;
}

const laneLimits: Record<WorkerLane, number> = {
  "codex-keyframe-image": readConcurrency(
    "KERNEL_CODEX_KEYFRAME_IMAGE_CONCURRENCY",
    readConcurrency("KERNEL_CODEX_IMAGE_CONCURRENCY", 2),
  ),
  "codex-asset-image": readConcurrency(
    "KERNEL_CODEX_ASSET_IMAGE_CONCURRENCY",
    readConcurrency("KERNEL_CODEX_IMAGE_CONCURRENCY", 2),
  ),
  "codex-asset-brief": readConcurrency("KERNEL_CODEX_ASSET_BRIEF_CONCURRENCY", 2),
  "codex-prompt-writing": readConcurrency("KERNEL_CODEX_PROMPT_CONCURRENCY", 2),
  "codex-episode-resplit": readConcurrency(
    "KERNEL_CODEX_EPISODE_RESPLIT_CONCURRENCY",
    readConcurrency("KERNEL_CODEX_ANALYSIS_CONCURRENCY", 1),
  ),
  "codex-asset-mount": readConcurrency(
    "KERNEL_CODEX_ASSET_MOUNT_CONCURRENCY",
    readConcurrency("KERNEL_CODEX_ANALYSIS_CONCURRENCY", 1),
  ),
  "codex-analysis": readConcurrency("KERNEL_CODEX_ANALYSIS_CONCURRENCY", 1),
  "browser-automation": readConcurrency("KERNEL_BROWSER_AUTOMATION_CONCURRENCY", 1),
  external: readConcurrency("KERNEL_EXTERNAL_CONCURRENCY", 4),
};
const laneActive = new Map<WorkerLane, number>(WORKER_LANES.map((lane) => [lane, 0]));

const recoveredJobs = recoverInterruptedLocalJobs();
if (recoveredJobs > 0) console.log(`[内核] 已恢复 ${recoveredJobs} 个被重启中断的本地任务`);
const recoveredSubtitleRenders = recoverInterruptedSubtitleRenders();
if (recoveredSubtitleRenders > 0) console.log(`[内核] 已恢复 ${recoveredSubtitleRenders} 个被重启中断的字幕渲染任务`);
const recoveredAssemblyRenders = recoverInterruptedAssemblyRenders();
if (recoveredAssemblyRenders > 0) console.log(`[内核] 已恢复 ${recoveredAssemblyRenders} 个被重启中断的总装渲染任务`);
const prunedDuplicateRetries = pruneQueuedDuplicateAutoRetries();
if (prunedDuplicateRetries > 0) console.log(`[内核] 已清理 ${prunedDuplicateRetries} 个重复排队的自动修正任务`);
console.log(
  "[内核] 并发智能体池",
  Object.fromEntries(WORKER_LANES.map((lane) => [WORKER_LANE_LABELS[lane], laneLimits[lane]])),
);

function pumpLane(lane: WorkerLane) {
  const vacancies = laneLimits[lane] - (laneActive.get(lane) ?? 0);
  for (let index = 0; index < vacancies; index += 1) {
    laneActive.set(lane, (laneActive.get(lane) ?? 0) + 1);
    void tick((message, extra) => console.log(message, extra ?? ""), lane)
      .catch((error) => console.error(`[${WORKER_LANE_LABELS[lane]}] 推进任务出错`, error))
      .finally(() => laneActive.set(lane, Math.max(0, (laneActive.get(lane) ?? 1) - 1)));
  }
}

function pumpAllLanes() {
  for (const lane of WORKER_LANES) pumpLane(lane);
}

setInterval(pumpAllLanes, tickMs);
pumpAllLanes();

// 剧集流水线只负责推进持久化检查点；具体 AI / 生图 / 生视频仍进入上面的专属任务池。
// 页面关闭不会影响它，服务重启后也会从 episode_pipelines 的检查点继续。
let episodePipelineBusy = false;
setInterval(async () => {
  if (episodePipelineBusy) return;
  episodePipelineBusy = true;
  try {
    const result = await tickEpisodePipelines(`http://${hostname}:${port}`);
    if (result.did) console.log("[剧集流水线] 推进", result);
  } catch (error) {
    console.error("[剧集流水线] 推进出错", error);
  } finally {
    episodePipelineBusy = false;
  }
}, tickMs);

// 字幕版成片单独排队：不覆盖无字幕母版，也不阻塞总装渲染队列。
let assemblySubtitleBusy = false;
setInterval(async () => {
  if (assemblySubtitleBusy) return;
  assemblySubtitleBusy = true;
  try {
    const result = await tickAssemblySubtitleRender();
    if (result.did) console.log("[字幕] 渲染推进", result);
  } catch (error) {
    console.error("[字幕] 渲染推进出错", error);
  } finally {
    assemblySubtitleBusy = false;
  }
}, tickMs);

// 总装渲染独立队列；不和模型生成任务争用 runner 的状态机。
let assemblyBusy = false;
setInterval(async () => {
  if (assemblyBusy) return;
  assemblyBusy = true;
  try {
    const result = await tickAssemblyRender();
    if (result.did) console.log("[总装] 渲染推进", result);
  } catch (error) {
    console.error("[总装] 渲染推进出错", error);
  } finally {
    assemblyBusy = false;
  }
}, tickMs);

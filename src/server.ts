import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { DATA_DIR, ROOT, currentWorkspace, runInWorkspace } from "./db.ts";
import { internalApiHeaders } from "./internal-api.ts";
import { activeWorkspaces, internalToken } from "./auth/service.ts";
import { selfHostedReferenceResponse, cleanupSelfHostedRefs } from "./reference-host.ts";
import { api } from "./api.ts";
import { createPromptResultHandoff } from "./engine/prompt-result-handoff.ts";
import {
  getJob,
  configureWorkerLaneCapacity,
  pruneQueuedDuplicateAutoRetries,
  recoverInterruptedLocalJobs,
  tick,
  withJobAdmissionBatch,
  WORKER_LANES,
  WORKER_LANE_LABELS,
  type WorkerLane,
} from "./engine/runner.ts";
import { recoverInterruptedAssemblyRenders, tickAssemblyRender } from "./assembly/assembly.ts";
import { tickJimengRecoveryPatrol } from "./engine/jimeng-recovery-patrol.ts";
import { reconcileDirectorRepairAttention, repairZombieShotPipelines, resumeEpisodePipeline, resumeEpisodeShotPipelineWithQuiescence } from "./pipeline/episode-pipeline.ts";
import { recoverInterruptedSubtitleRenders, tickAssemblySubtitleRender } from "./assembly/subtitles.ts";
import { recoverInterruptedSpeechAlignments, tickSpeechAlignment } from "./assembly/speech-alignment.ts";
import { recoverInterruptedRecapRenders, tickRecapRender } from "./assembly/recap.ts";
import { recoverInterruptedKeyframeImageQcs } from "./shots/keyframe-image-qc.ts";
import { recoverInterruptedTextInvocations } from "./engine/durable-invoke.ts";
import { recoverInterruptedMediaWork } from "./runtime/media-work.ts";
import { reconcileMediaQueueOwners } from "./runtime/media-queue-owner.ts";
import { refreshProviderOwnerIdentities } from "./engine/provider-account-lease.ts";
import { reserveJimengTakeover, jimengTakeoverAction, recordJimengWorkerHealth, recoverJimengTakeoverOwners, listJimengTakeoverOwners } from "./providers/takeover-owner.ts";
import { launchReservedJimengTakeover } from "./providers/takeover-launch.ts";
import { jimengControllerEnv } from "./providers/codex-runtime-env.ts";
import { createJimengTakeoverPump } from "./providers/takeover-pump.ts";
import { fileURLToPath } from "node:url";
import { createFairWorkPump } from "./runtime/fair-work-pump.ts";
import { createLanePump } from "./engine/lane-pump.ts";
import { seedProfilesIfEmpty } from "./providers/seed.ts";
import { listPendingRejectionRemediationReviews } from "./shots/rejection-remediation.ts";
import { tickRejectionAssetRecoveries } from "./shots/rejection-asset-recovery.ts";
import { tickVideoPromptAudits } from "./shots/video-prompt-audit.ts";
import { recoverInterruptedManualVideoEdits, tickManualVideoEdits } from "./shots/manual-video-edit.ts";
import { getReferenceHostConfig } from "./reference-host.ts";
import { repairCharacterAssetRefPairs, repairShotAssetRefRoles } from "./assets/shot-refs.ts";
import { repairApprovedAssetSelections, repairStageOutfitFaceDependencies } from "./assets/asset-items.ts";
import { tickEpisodePipelines } from "./pipeline/episode-pipeline.ts";
import { dispatchManualKeyframeQc } from "./pipeline/manual-keyframe-qc.ts";
import { reconcileSavedRemediations } from "./shots/remediation-reconciliation.ts";
import {
  assignJimengWorkerSlot,
  getJimengBrowserTask,
  freezeJimengTakeoverController,
  listJimengBrowserTasks,
  releaseJimengBrowserTask,
  type JimengBrowserTask,
  type JimengTakeoverController,
  type JimengWorkerSlot,
} from "./providers/adapters/jimeng-browser.ts";
import { automationModeForDramaId } from "./workflow/automation-mode.ts";
import {
  isBackgroundAutomationEnabled,
  isDistributionAutomationEnabled,
  isJimengAutoTakeoverEnabled,
  localKernelApiBaseUrl,
} from "./runtime.ts";
import { inspectSystemTools, powershellExecutable } from "./system-tools.ts";
import { mediaResponse } from "./media/serve.ts";
import { measureBackground } from "./performance/metrics.ts";
import { tickUpstreamRecovery, tickUpstreamRecoveryParent } from "./engine/upstream-recovery.ts";
import { readCostSummary } from "./performance/statistics-reader.ts";
import { ensureApiProcessPriority } from "./runtime/api-process-priority.ts";
import {
  listPendingDistributionTasks,
  migrateXiaohongshuTasksToAssisted,
  queueDueDistributionReconciliations,
  recoverInterruptedDistributionTasks,
  repairDistributionCoverBindings,
  repairPendingDistributionMetadata,
  repairDistributionSubtitleBindings,
} from "./distribution/distribution.ts";

ensureApiProcessPriority();
const migratedXiaohongshuTasks = migrateXiaohongshuTasksToAssisted();
if (migratedXiaohongshuTasks > 0) {
  console.log(`[小红书辅助发行] 已将 ${migratedXiaohongshuTasks} 条旧自动化任务迁移为等待人工发布`);
}

const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? "127.0.0.1";
const internalApiBaseUrl = localKernelApiBaseUrl();
import { bootstrapAccounts } from "./auth/service.ts";
const backgroundAutomationEnabled = isBackgroundAutomationEnabled();
bootstrapAccounts();
const distributionAutomationEnabled = isDistributionAutomationEnabled();
const serveWeb = process.env.KERNEL_SERVE_WEB === "1" || process.env.NODE_ENV === "production";
const webDistDir = resolve(process.env.KERNEL_WEB_DIST_DIR ?? join(ROOT, "dist", "web"));
const unavailableSystemTools = Object.entries(inspectSystemTools())
  .filter(([, diagnostic]) => !diagnostic.available)
  .map(([name, diagnostic]) => `${name}: ${diagnostic.error ?? diagnostic.executable}`);
if (unavailableSystemTools.length > 0) {
  console.error("[内核] 外部运行时预检失败", unavailableSystemTools);
} else {
  console.log("[内核] 外部运行时预检通过：PowerShell / FFmpeg / FFprobe / Python");
}

if (backgroundAutomationEnabled) {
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
} else {
  console.log("[内核] 安全验收模式：跳过后台修复、生成、渲染和发行队列");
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
app.get("/ref/:file", (c) => selfHostedReferenceResponse(c.req.raw, c.req.param("file")));

app.route("/api", api);

// 生产环境由同一个进程提供 Vite 构建产物，避免再维持一套开发服务器。
// /api 与 /ref 始终优先，SPA fallback 只处理浏览器页面路由。
if (serveWeb) {
  const indexPath = join(webDistDir, "index.html");
  if (!existsSync(indexPath)) {
    throw new Error(`生产前端不存在：${indexPath}；请先运行 npm run build:web`);
  }
  app.get("/assets/*", async (c,next) => {
    if (!/^\/assets\/[A-Za-z0-9._-]+\.(js|css)$/.test(c.req.path)) return next();
    const accepted = (c.req.header("accept-encoding") ?? "").split(",").map(value => value.trim().split(";"));
    const allows=(encoding:string) => accepted.some(([name,q]) => name===encoding && !/^q=0(?:\.0*)?$/.test(q?.trim() ?? ""));
    const encoding=allows("br") ? "br" : allows("gzip") ? "gzip" : "";
    const path=join(webDistDir,c.req.path.slice(1)+ (encoding==="br" ? ".br" : ".gz"));
    if (!encoding || !existsSync(path)) return next();
    const response=await mediaResponse(c.req.raw,path,c.req.path.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8");
    response.headers.set("content-encoding",encoding);
    response.headers.set("vary","Accept-Encoding");
    response.headers.set("cache-control","public, max-age=31536000, immutable");
    return response;
  });
  app.use(
    "/*",
    serveStatic({
      root: webDistDir,
      onFound: (path, c) => {
        if (/[/\\]assets[/\\]/.test(path)) {
          c.header("cache-control", "public, max-age=31536000, immutable");
          if (/\.(js|css)$/.test(path)) c.header("vary", "Accept-Encoding");
        }
      },
    }),
  );
  app.get("*", async (c) => {
    if (/^\/(?:api|ref)(?:\/|$)/.test(c.req.path)) return c.notFound();
    const html = await readFile(indexPath);
    return new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  });
}

const removedRefs = await cleanupSelfHostedRefs();
if (removedRefs > 0) console.log(`[内核] 已清理 ${removedRefs} 个过期参考图`);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`[内核] API 已启动 http://${hostname}:${info.port}`);
  if (serveWeb) console.log(`[内核] 生产前端已启用：${webDistDir}`);
  const cfg = getReferenceHostConfig();
  if (cfg.adapter === "self" || cfg.publicBaseUrl) {
    console.log(`[内核] 参考图公网地址：${cfg.publicBaseUrl ?? "（未配置）"}`);
  }
});
// Display-only cold statistics warm independently after the socket is listening.
// Never make page startup wait for this worker, and never invoke a provider.
if (serveWeb) setTimeout(() => {
  void readCostSummary().catch(error => console.warn("[费用统计] 预热暂未完成，页面读取可重试", String(error)));
}, 500).unref();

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

// 后台推进按工作区逐个执行：每个用户有独立 SQLite，tick 必须在自己的工作区里跑。
// Only the same (workspace, tick kind) is exclusive. A slow subtitle render tick
// must not stop the pipeline/alignment/recovery ticks for the same workspace.
const workspaceInFlight = new Set<string>();
async function tickEveryWorkspace(label: string, work: () => Promise<unknown> | unknown): Promise<{ did: boolean }> {
  let did = false;
  for (const workspace of activeWorkspaces()) {
    const inFlightKey = `${workspace.key}\u0000${label}`;
    if (workspaceInFlight.has(inFlightKey)) continue;
    workspaceInFlight.add(inFlightKey);
    try {
      const result = await runInWorkspace(workspace, async () => work());
      if ((result as { did?: unknown } | undefined)?.did) did = true;
    } catch (error) { console.error(`[多工作区] ${label} 出错`, workspace.key || "default", error); }
    finally { workspaceInFlight.delete(inFlightKey); }
  }
  return { did };
}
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
  "codex-keyframe-prompt": readConcurrency(
    "KERNEL_CODEX_KEYFRAME_PROMPT_CONCURRENCY",
    readConcurrency("KERNEL_CODEX_PROMPT_CONCURRENCY", 2),
  ),
  "codex-video-prompt": readConcurrency(
    "KERNEL_CODEX_VIDEO_PROMPT_CONCURRENCY",
    readConcurrency("KERNEL_CODEX_PROMPT_CONCURRENCY", 2),
  ),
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
  "antigravity-text": readConcurrency("KERNEL_ANTIGRAVITY_TEXT_CONCURRENCY", 1),
  "antigravity-image": readConcurrency("KERNEL_ANTIGRAVITY_IMAGE_CONCURRENCY", 1),
  "gemini-app-image": readConcurrency("KERNEL_GEMINI_APP_IMAGE_CONCURRENCY", 1),
  "browser-automation": readConcurrency("KERNEL_BROWSER_AUTOMATION_CONCURRENCY", 1),
  "external-text": readConcurrency("KERNEL_EXTERNAL_TEXT_CONCURRENCY", 4),
  "external-image": readConcurrency("KERNEL_EXTERNAL_IMAGE_CONCURRENCY", 4),
  "external-video": readConcurrency("KERNEL_EXTERNAL_VIDEO_CONCURRENCY", 4),
  "external-voice": readConcurrency("KERNEL_EXTERNAL_VOICE_CONCURRENCY", 2),
  external: readConcurrency("KERNEL_EXTERNAL_CONCURRENCY", 2),
};
configureWorkerLaneCapacity(laneLimits);

const JIMENG_AUTO_TAKEOVER = isJimengAutoTakeoverEnabled();
if (backgroundAutomationEnabled && !JIMENG_AUTO_TAKEOVER) {
  console.log("[内核] 即梦浏览器自动接管已关闭；即梦视频任务不会进入网页执行");
}
const JIMENG_AUTOMATION_PROJECT = process.env.KERNEL_JIMENG_AUTOMATION_PROJECT
  ?? join(process.env.USERPROFILE ?? "C:\\Users\\赵元章", "Documents", "codex", "2026-09-14", "jimeng-browser-automation");
const JIMENG_CODEX_TAKEOVER_MODEL = process.env.KERNEL_JIMENG_CODEX_TAKEOVER_MODEL
  ?? process.env.KERNEL_JIMENG_TAKEOVER_MODEL
  ?? "gpt-6.3-astra";
// 即梦确认同账号最多允许两个并发。这里硬限制为 1..2，环境变量不能突破上限。
const JIMENG_WORKER_COUNT = Math.min(2, Math.max(1, Number(process.env.KERNEL_JIMENG_WORKER_COUNT ?? 2) || 2));
const JIMENG_TAKEOVER_CDP_PORT = Number(process.env.KERNEL_JIMENG_CDP_PORT ?? 9222) || 9222;
const JIMENG_WORKERS: { slot: JimengWorkerSlot; cdpPort: number; profileDir: string }[] = [
  { slot: "A" as const, cdpPort: JIMENG_TAKEOVER_CDP_PORT, profileDir: process.env.KERNEL_JIMENG_PROFILE_A ?? "chrome-profile" },
  { slot: "B" as const, cdpPort: JIMENG_TAKEOVER_CDP_PORT + 1, profileDir: process.env.KERNEL_JIMENG_PROFILE_B ?? "chrome-profile-2" },
].slice(0, JIMENG_WORKER_COUNT);
function jimengController(task: JimengBrowserTask): JimengTakeoverController {
  if (task.controller) return task.controller;
  // 兼容升级前已经落盘的在途任务；新任务全部在创建时固化 controller。
  const job = getJob(task.jobId);
  const mode = automationModeForDramaId(job?.dramaId);
  const inferred: JimengTakeoverController = {
    mode,
    kind: mode === "codex" ? "codex-agent" : "deepseek-compatible",
    label: mode === "codex" ? "Codex 智能接管（兼容旧任务）" : "DeepSeek 兼容规则接管（兼容旧任务）",
    frozenAt: new Date().toISOString(),
  };
  // 将兼容推断立即落盘；后续即使用户切换项目模式，这个在途任务也不会换接管器。
  return freezeJimengTakeoverController(task.id, inferred) ?? inferred;
}

/**
 * 即梦仍是同一条视频生成通道与同一个浏览器互斥队列；差异只在接管层：
 * Codex 模式使用 Codex 智能体，DeepSeek 模式使用已验证的确定性 CDP/Playwright 流程，
 * 后者不调用 Codex，从而继续遵守项目大模式的边界。
 */
// 即梦浏览器按工作区隔离：默认工作区沿用本机已登录的 profile，其他账号各自一份，互不共用登录态。
function jimengWorkerProfileDir(worker: { slot: JimengWorkerSlot; profileDir: string }): string {
  const key = currentWorkspace().key;
  if (!key) return worker.profileDir;
  return join(DATA_DIR, "users", key, "browser-profiles", `jimeng-${worker.slot.toLowerCase()}`);
}

async function startJimengTakeover(
  task: JimengBrowserTask,
  worker: { slot: JimengWorkerSlot; cdpPort: number; profileDir: string },
): Promise<void> {
  const jobId = task.id;
  const projectDir = JIMENG_AUTOMATION_PROJECT;
  const script = join(projectDir, "scripts", "start-takeover.ps1");
  if (!existsSync(script)) {
    console.error("[即梦接管] 找不到接管脚本", { script, projectDir });
    return;
  }
  const reserved = await reserveJimengTakeover(task, worker);
  if (!reserved.ok) return;
  const reservation = reserved.reservation;
  const prefix = `[即梦工作位 ${worker.slot} ${jobId}]`;
  await launchReservedJimengTakeover(reservation, {
    isCurrent: () => {
      const latest = getJimengBrowserTask(jobId);
      return Boolean(latest && latest.workerSlot === worker.slot && jimengTakeoverAction(latest));
    },
    spawn: () => {
      const latest = getJimengBrowserTask(jobId);
      if (!latest) throw new Error("原即梦任务不存在，未启动接管");
      const controller = jimengController(latest);
      const args = [
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-File", fileURLToPath(new URL("../scripts/jimeng-takeover-owned.ps1", import.meta.url)),
        "-AttemptId", reservation.attemptId,
        "-TakeoverScript", script,
        "-DeterministicScript", fileURLToPath(new URL("../tools/jimeng/scripts/chrome-takeover.mjs", import.meta.url)),
        "-JobId", jobId,
        "-ControllerMode", controller.kind === "codex-agent" ? "Codex" : "DeepSeekCompatible",
        ...(controller.kind === "codex-agent" ? ["-Model", JIMENG_CODEX_TAKEOVER_MODEL] : []),
        "-KernelApi", internalApiBaseUrl,
        "-CdpPort", String(worker.cdpPort),
        "-WorkerSlot", worker.slot,
        "-ProfileDir", jimengWorkerProfileDir(worker),
      ];
      const powershell = powershellExecutable("KERNEL_JIMENG_POWERSHELL");
      const child = spawn(powershell, args, {
        cwd: projectDir,
        windowsHide: true,
        env: { ...process.env, ...jimengControllerEnv(controller.kind), KERNEL_NODE_EXECUTABLE: process.execPath,
          KERNEL_INTERNAL_TOKEN: internalToken(), KERNEL_WORKSPACE_KEY: currentWorkspace().key },
        stdio: ["pipe", "pipe", "pipe"],
      });
      jimengActiveChildren += 1;
      return child;
    },
    onOutput: (text, stderr) => (stderr ? console.error : console.log)(prefix, text),
    onError: error => console.error(`${prefix} 接管生命周期异常`, error),
    onFinished: ({ exitCode, error }) => {
      console.log(`${prefix} 接管进程结案`, { exitCode, error });
      recordJimengWorkerHealth(worker, { status: exitCode === 0 ? "ready" : "unknown",
        detail: exitCode === 0 ? "当前接管检查点完成" : "接管失败；仅当前工作位退避，另一工作位继续", retryAfterMs: 60_000 });
      releaseJimengChild();
    },
  });
}

const jimengTakeoverPump = createJimengTakeoverPump({ workers: JIMENG_WORKERS,
  list: listJimengBrowserTasks, get: getJimengBrowserTask, assign: assignJimengWorkerSlot,
  start: startJimengTakeover, onError: (error, slot) => console.error("[即梦接管] 调度失败", { slot, error }) });

// 浏览器是共享资源：同一时刻只让一个工作区在跑接管，避免两个工作区抢同一个 Chrome。
let jimengActiveChildren = 0;
function releaseJimengChild(): void { jimengActiveChildren = Math.max(0, jimengActiveChildren - 1); }
function pumpJimengTakeovers(): void {
  if (!JIMENG_AUTO_TAKEOVER || jimengActiveChildren > 0) return;
  for (const workspace of activeWorkspaces()) {
    if (jimengActiveChildren > 0) break;
    try { runInWorkspace(workspace, () => { if (jimengActiveChildren === 0) jimengTakeoverPump.pump(); }); }
    catch (error) { console.error("[即梦接管] 工作区调度失败", workspace.key || "default", error); }
  }
}
// 先异步核对 OS 进程出生时间，避免 PID 被复用时把失联 owner 当成仍在执行。
// 核对失败时保守保留租约；各业务恢复器再按原任务证据处理，不批量重新付费提交。
await refreshProviderOwnerIdentities();
// A host restart kills the stdin-gated takeover wrapper. Finish attempts whose
// wrapper was proven dead, then release only task leases with no surviving
// owner attempt; otherwise a stale 10-minute lease blocks its Chrome slot
// even though the new host has no takeover child. Living/unreadable owners
// are never evicted.
const recoveredTakeoverOwners = await recoverJimengTakeoverOwners();
const liveTakeoverOwners = new Set(listJimengTakeoverOwners().map(owner => owner.taskId));
let releasedJimengLeases = 0;
for (const task of listJimengBrowserTasks(true)) {
  const lease = task.automation.lease;
  if (!lease || liveTakeoverOwners.has(task.id)) continue;
  if (releaseJimengBrowserTask(task.id, lease.token)) releasedJimengLeases += 1;
}
if (recoveredTakeoverOwners > 0 || releasedJimengLeases > 0) {
  console.log(`[即梦接管] 已核对 ${recoveredTakeoverOwners} 个失联接管进程，释放 ${releasedJimengLeases} 个孤儿网页租约`);
}
const recoveredJobs = recoverInterruptedLocalJobs();
const recoveredMedia = await recoverInterruptedMediaWork();
reconcileMediaQueueOwners();
if (recoveredMedia > 0) console.log(`[本地媒体] 已标记 ${recoveredMedia} 个进程确已结束的执行，等待原业务检查点恢复`);
const recoveredInvocations = recoverInterruptedTextInvocations();
if (recoveredInvocations > 0) console.log(`[文本执行] 已标记 ${recoveredInvocations} 个中断审核，等待原业务重接；不批量重做`);
if (recoveredJobs > 0) {
  console.log(
    backgroundAutomationEnabled
      ? `[内核] 已恢复 ${recoveredJobs} 个被重启中断的本地任务`
      : `[内核] 后台 worker 已关闭：已将 ${recoveredJobs} 个中断任务恢复为排队，等待 worker 开启`,
  );
}
const recoveredManualEdits = recoverInterruptedManualVideoEdits();
const recoveredImageQcs = recoverInterruptedKeyframeImageQcs();
if (recoveredImageQcs > 0) console.log(`[关键帧审核] 已标记 ${recoveredImageQcs} 个失联审核，原图保留待原工作流重审`);
const recoveredRecaps = recoverInterruptedRecapRenders();
if (recoveredRecaps > 0) console.log(`[回顾/预告] 已恢复 ${recoveredRecaps} 个中断渲染`);
if (recoveredManualEdits > 0) console.log(`[人工精剪] 已恢复 ${recoveredManualEdits} 个中断的本地合成任务`);

// 人工提交的本地 FFmpeg 合成与 AI 自动流水线无关；关闭后台自动化时仍可手工精剪。
let manualVideoEditBusy = false;
setInterval(async () => {
  if (manualVideoEditBusy) return;
  manualVideoEditBusy = true;
  try {
    await tickEveryWorkspace("manual-video-edits", () => tickManualVideoEdits());
  } catch (error) {
    console.error("[人工精剪] 任务调度失败", error);
  } finally {
    manualVideoEditBusy = false;
  }
}, tickMs);

if (backgroundAutomationEnabled) {
  const repairedZombieShots = repairZombieShotPipelines();
  if (repairedZombieShots > 0) console.log(`[内核] 已收敛 ${repairedZombieShots} 个僵尸分镜检查点`);
  const reconciledDirectorRepairs = reconcileDirectorRepairAttention();
  if (reconciledDirectorRepairs > 0) console.log(`[内核] 已自动对账 ${reconciledDirectorRepairs} 个导演返工卡点`);
  setInterval(() => {
    void measureBackground("director-repair-reconcile", async () => {
      const count = reconcileDirectorRepairAttention();
      if (count > 0) console.log(`[内核] 已自动对账 ${count} 个导演返工卡点`);
    }).catch(error => console.error("[内核] 导演返工对账出错，下轮继续", error));
  }, 5 * 60_000);
  const repairedAssetSelections = repairApprovedAssetSelections();
  if (repairedAssetSelections > 0) console.log(`[内核] 已修复 ${repairedAssetSelections} 个已批准资产的选中状态`);
  // 额度/上游恢复后自动接续：只重试"上游暂时不可用"类卡点，按退避递增，内容决策仍等人工。
  const runUpstreamRecovery = () => {
    void measureBackground("upstream-recovery", async () => {
      let count = 0;
      await tickEveryWorkspace("upstream-recovery", async () => {
        count += await tickUpstreamRecovery((episodeId, shotId, options) =>
          resumeEpisodeShotPipelineWithQuiescence(episodeId, shotId, options));
      });
      if (count > 0) console.log(`[内核] 上游恢复：已自动接续 ${count} 个检查点`);
      const parents = await tickUpstreamRecoveryParent(episodeId => resumeEpisodePipeline(episodeId));
      if (parents > 0) console.log(`[内核] 上游恢复：已重新调度 ${parents} 个整集流水线`);
    }).catch(error => console.error("[内核] 上游恢复检查出错，下轮继续", error));
  };
  runUpstreamRecovery();
  setInterval(runUpstreamRecovery, 3 * 60_000);
  const recoveredSubtitleRenders = recoverInterruptedSubtitleRenders();
  if (recoveredSubtitleRenders > 0) console.log(`[内核] 已恢复 ${recoveredSubtitleRenders} 个被重启中断的字幕渲染任务`);
  const recoveredAssemblyRenders = recoverInterruptedAssemblyRenders();
  if (recoveredAssemblyRenders > 0) console.log(`[内核] 已恢复 ${recoveredAssemblyRenders} 个被重启中断的总装渲染任务`);
}
if (distributionAutomationEnabled) {
  const recoveredDistributionTasks = recoverInterruptedDistributionTasks();
  if (recoveredDistributionTasks > 0) {
    console.log(`[发行中心] 已释放 ${recoveredDistributionTasks} 个被重启中断的网页发行任务`);
  }
  const repairedDistributionMedia = repairDistributionSubtitleBindings();
  if (repairedDistributionMedia.rebound > 0 || repairedDistributionMedia.blocked > 0) {
    console.log("[发行中心] 已校正自动发行平台字幕成片绑定", repairedDistributionMedia);
  }
  const repairedDistributionCovers = repairDistributionCoverBindings();
  if (repairedDistributionCovers.rebound > 0 || repairedDistributionCovers.invalid > 0) {
    console.log("[发行中心] 已校正发行平台封面绑定", repairedDistributionCovers);
  }
  const repairedDistributionMetadata = repairPendingDistributionMetadata();
  if (repairedDistributionMetadata > 0) {
    console.log(`[发行中心] 已同步 ${repairedDistributionMetadata} 个待发行任务的作品标题与描述`);
  }
} else {
  console.log("[发行中心] 安全验收模式：跳过任务恢复、绑定修复和三平台自动发行队列；小红书始终为人工辅助发行");
}
if (backgroundAutomationEnabled) {
  const prunedDuplicateRetries = pruneQueuedDuplicateAutoRetries();
  if (prunedDuplicateRetries > 0) console.log(`[内核] 已清理 ${prunedDuplicateRetries} 个重复排队的自动修正任务`);
}
console.log(
  "[内核] 并发智能体池",
  Object.fromEntries(WORKER_LANES.map((lane) => [WORKER_LANE_LABELS[lane], laneLimits[lane]])),
);
console.log("[内核] 即梦网页双工作位", JIMENG_WORKERS);

const pumpLanes = createLanePump({
  lanes: WORKER_LANES,
  limit: lane => laneLimits[lane],
  dispatch: lane => withJobAdmissionBatch(() => tick((message, extra) => console.log(message, extra ?? ""), lane)),
  onError: (lane, error) => console.error(`[${WORKER_LANE_LABELS[lane]}] 推进任务出错`, error),
});

function pumpAllLanes() {
  void measureBackground("video-prompt-audits", () => tickEveryWorkspace("video-prompt-audits", () => tickVideoPromptAudits()))
    .catch((error) => console.error("[视频提示词审核] 推进出错，下轮继续", error));
  void pumpLanes().catch(error => console.error("[内核] 任务派发出错，下轮继续", error));
}

if (backgroundAutomationEnabled) {
  setInterval(pumpAllLanes, tickMs);

  // 即梦网页任务不属于 DeepSeek/Codex 模型模式；它始终由独立本机浏览器接管线程推进。
  setInterval(pumpJimengTakeovers, Math.max(3_000, tickMs));
// 即梦恢复巡检：卡在"已提交但找不到会话"的任务，空闲时自动跑一次恢复扫描。
if (JIMENG_AUTO_TAKEOVER) setInterval(() => {
  void measureBackground("jimeng-recovery-patrol", () => tickJimengRecoveryPatrol())
    .catch(error => console.error("[即梦恢复巡检] 执行出错，下轮继续", error));
}, 5 * 60_000);
  pumpJimengTakeovers();
  pumpAllLanes();
}

// 平台发行使用独立 Chrome Profile，与即梦两个工作位完全隔离。快手先保持单线程：
// 一个账号的发布页有草稿状态，串行才能保证成片、文案和最终确认不会串单。
let kuaishouPublisherBusy = false;
function pumpKuaishouPublisher(): void {
  if (kuaishouPublisherBusy) return;
  queueDueDistributionReconciliations();
  const task = listPendingDistributionTasks(1, "kuaishou")[0];
  if (!task) return;
  kuaishouPublisherBusy = true;
  const script = join(process.cwd(), "scripts", "run-kuaishou-task.ps1");
  const powershell = powershellExecutable("KERNEL_KUAISHOU_POWERSHELL");
  const cdpPort = Number(process.env.KERNEL_KUAISHOU_CDP_PORT ?? 9330) || 9330;
  const profileDir = process.env.KERNEL_KUAISHOU_PROFILE ?? "data\\browser-profiles\\kuaishou";
  const child = spawn(powershell, [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
    "-TaskId", task.id, "-KernelApi", internalApiBaseUrl, "-NodePath", process.execPath,
    "-CdpPort", String(cdpPort), "-ProfileDir", profileDir,
  ], { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = `[快手发行 ${task.id}]`;
  child.stdout?.on("data", (chunk) => console.log(prefix, String(chunk).trim()));
  child.stderr?.on("data", (chunk) => console.error(prefix, String(chunk).trim()));
  child.on("error", (error) => { console.error(`${prefix} 启动失败`, error); kuaishouPublisherBusy = false; });
  child.on("exit", (code) => { console.log(`${prefix} 接管结束`, { code }); kuaishouPublisherBusy = false; });
}
if (distributionAutomationEnabled) {
  setInterval(pumpKuaishouPublisher, Math.max(3_000, tickMs));
  pumpKuaishouPublisher();
}

// 小红书为纯人工辅助发行，不注册后台发布器，也不会启动浏览器或读取平台页面。

// 抖音拥有独立 Chrome Profile、CDP 端口和严格串行队列。它不与
// 快手或即梦共享工作页，Kernel 页面切换也不会影响接管进程。
let douyinPublisherBusy = false;
function pumpDouyinPublisher(): void {
  if (douyinPublisherBusy) return;
  const task = listPendingDistributionTasks(1, "douyin")[0];
  if (!task) return;
  douyinPublisherBusy = true;
  const script = join(process.cwd(), "scripts", "run-douyin-task.ps1");
  const powershell = powershellExecutable("KERNEL_DOUYIN_POWERSHELL");
  const cdpPort = Number(process.env.KERNEL_DOUYIN_CDP_PORT ?? 9350) || 9350;
  const profileRoot = process.env.KERNEL_DOUYIN_PROFILE_ROOT ?? process.env.KERNEL_DOUYIN_PROFILE ?? "data\\browser-profiles\\douyin";
  const profileDir = join(profileRoot, task.dramaId);
  const child = spawn(powershell, [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
    "-TaskId", task.id, "-KernelApi", internalApiBaseUrl, "-NodePath", process.execPath,
    "-CdpPort", String(cdpPort), "-ProfileDir", profileDir,
  ], { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = `[抖音发行 ${task.id}]`;
  child.stdout?.on("data", (chunk) => console.log(prefix, String(chunk).trim()));
  child.stderr?.on("data", (chunk) => console.error(prefix, String(chunk).trim()));
  child.on("error", (error) => { console.error(`${prefix} 启动失败`, error); douyinPublisherBusy = false; });
  child.on("exit", (code) => { console.log(`${prefix} 接管结束`, { code }); douyinPublisherBusy = false; });
}
if (distributionAutomationEnabled) {
  setInterval(pumpDouyinPublisher, Math.max(3_000, tickMs));
  pumpDouyinPublisher();
}

// 哔哩哔哩使用第四套独立 Chrome Profile、CDP 端口和严格串行队列。
// Profile 按 dramaId 分目录，避免多部剧的账号、草稿、封面和回执互相污染。
let bilibiliPublisherBusy = false;
function pumpBilibiliPublisher(): void {
  if (bilibiliPublisherBusy) return;
  const task = listPendingDistributionTasks(1, "bilibili")[0];
  if (!task) return;
  bilibiliPublisherBusy = true;
  const script = join(process.cwd(), "scripts", "run-bilibili-task.ps1");
  const powershell = powershellExecutable("KERNEL_BILIBILI_POWERSHELL");
  const cdpPort = Number(process.env.KERNEL_BILIBILI_CDP_PORT ?? 9360) || 9360;
  const profileRoot = process.env.KERNEL_BILIBILI_PROFILE_ROOT ?? process.env.KERNEL_BILIBILI_PROFILE ?? "data\\browser-profiles\\bilibili";
  const profileDir = join(profileRoot, task.dramaId);
  const child = spawn(powershell, [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
    "-TaskId", task.id, "-KernelApi", internalApiBaseUrl, "-NodePath", process.execPath,
    "-CdpPort", String(cdpPort), "-ProfileDir", profileDir,
  ], { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = `[哔哩哔哩发行 ${task.id}]`;
  child.stdout?.on("data", (chunk) => console.log(prefix, String(chunk).trim()));
  child.stderr?.on("data", (chunk) => console.error(prefix, String(chunk).trim()));
  child.on("error", (error) => { console.error(`${prefix} 启动失败`, error); bilibiliPublisherBusy = false; });
  child.on("exit", (code) => { console.log(`${prefix} 接管结束`, { code }); bilibiliPublisherBusy = false; });
}
if (distributionAutomationEnabled) {
  setInterval(pumpBilibiliPublisher, Math.max(3_000, tickMs));
  pumpBilibiliPublisher();
}

// Ordinary writers also hand off their original result with the page closed.
const promptResults = createPromptResultHandoff(async (shotId, jobId) => {
  const response = await fetch(`${internalApiBaseUrl}/api/shots/${encodeURIComponent(shotId)}/write-prompt/codex/${encodeURIComponent(jobId)}`,
    { method: "POST", headers: { ...internalApiHeaders(), "x-kernel-prompt-handoff": "1" }, signal: AbortSignal.timeout(30 * 60_000) });
  if (!response.ok && response.status !== 409) throw new Error(`提示词结果交接失败 ${response.status}`);
});
if (backgroundAutomationEnabled) setInterval(() => {
  void measureBackground("prompt-result-handoff", () => promptResults.tick())
    .catch(error => console.error("[提示词结果交接]", error));
}, tickMs);

// 提示词写作任务完成后，即使页面已关闭也要自动执行驳回吸收审计与一次定向返工。
const remediationReviews = createFairWorkPump<ReturnType<typeof listPendingRejectionRemediationReviews>[number]>({
  limit: 4, key: item => item.jobId, project: item => getJob(item.jobId)?.dramaId ?? item.shotId,
  work: async item => {
      const response = await fetch(
        `${internalApiBaseUrl}/api/shots/${encodeURIComponent(item.shotId)}/write-prompt/codex/${encodeURIComponent(item.jobId)}`,
        { method: "POST", headers: internalApiHeaders(), signal: AbortSignal.timeout(30 * 60_000) },
      );
      if (!response.ok) throw new Error(`自动审计请求失败 ${response.status}`);
  }, onError: (error, item) => console.error("[驳回修复] 自动审计出错", item.jobId, error),
});
if (backgroundAutomationEnabled) setInterval(() => {
  try { reconcileSavedRemediations(); }
  catch (error) { console.error("[驳回修复] 保存状态对账失败，下轮继续", error); }
  remediationReviews.tick(listPendingRejectionRemediationReviews(20));
}, tickMs);

// 驳回审计在后期发现新资产时，独立补齐并质检；不依赖页面打开或主流水线当前阶段。
let remediationAssetsBusy = false;
if (backgroundAutomationEnabled) setInterval(async () => {
  if (remediationAssetsBusy) return;
  remediationAssetsBusy = true;
  try {
    await tickRejectionAssetRecoveries(internalApiBaseUrl, { wait: false });
  } catch (error) {
    console.error("[驳回修复] 资产缺口恢复出错，下轮继续", error);
  } finally {
    remediationAssetsBusy = false;
  }
}, tickMs);

// 剧集流水线只负责推进持久化检查点；具体 AI / 生图 / 生视频仍进入上面的专属任务池。
// 页面关闭不会影响它，服务重启后也会从 episode_pipelines 的检查点继续。
let episodePipelineBusy = false;
if (backgroundAutomationEnabled) setInterval(() => {
  try { dispatchManualKeyframeQc(); }
  catch (error) { console.error("[人工关键帧] 自动质检派发失败，下轮继续", error); }
}, tickMs);
if (backgroundAutomationEnabled) setInterval(async () => {
  if (episodePipelineBusy) return;
  episodePipelineBusy = true;
  try {
    const result = await tickEveryWorkspace("episode-pipelines", () => tickEpisodePipelines(internalApiBaseUrl));
    if (result.did) console.log("[剧集流水线] 推进", result);
  } catch (error) {
    console.error("[剧集流水线] 推进出错", error);
  } finally {
    episodePipelineBusy = false;
  }
}, tickMs);

// 字幕版成片单独排队：不覆盖无字幕母版，也不阻塞总装渲染队列。
let assemblySubtitleBusy = false;
// Local speech also serves manual render requests when automatic generation is off.
let subtitleSpeechBusy=false;
setInterval(async()=>{
  if(subtitleSpeechBusy)return;
  subtitleSpeechBusy=true;
  try { await tickEveryWorkspace("speech-alignment", () => tickSpeechAlignment()); }
  catch(error) {console.error("[字幕时间校准] 队列推进出错",error);}
  finally {subtitleSpeechBusy=false;}
},tickMs);
if (backgroundAutomationEnabled) setInterval(async () => {
  if (assemblySubtitleBusy) return;
  assemblySubtitleBusy = true;
  try {
    const result = await tickEveryWorkspace("assembly-subtitle", () => tickAssemblySubtitleRender());
    if (result.did) console.log("[字幕] 渲染推进", result);
  } catch (error) {
    console.error("[字幕] 渲染推进出错", error);
  } finally {
    assemblySubtitleBusy = false;
  }
}, tickMs);

// 回顾/预告不依赖字幕任务先返回；各自执行，实际媒体进程仍共用资源预算。
let recapBusy = false;
if (backgroundAutomationEnabled) setInterval(async () => {
  if (recapBusy) return;
  recapBusy = true;
  try {
    const result = await tickEveryWorkspace("recap-render", () => tickRecapRender());
    if (result.did) console.log("[回顾/预告] 渲染推进", result);
  } catch (error) { console.error("[回顾/预告] 渲染推进出错", error); }
  finally { recapBusy = false; }
}, tickMs);

// 排队扫描暂时让过仍被持有的目标；后台核对其实际进程退出后恢复候选资格。
// 独立循环，慢进程身份探测不占住总装/字幕/回顾的派发调用。
let mediaRecoveryBusy = false;
setInterval(async () => {
  if (mediaRecoveryBusy) return;
  mediaRecoveryBusy = true;
  try {
    const count = await recoverInterruptedMediaWork();
    reconcileMediaQueueOwners();
    if (count) console.log("[媒体执行] 原执行器及子进程均已结束，可从原业务检查点接回", count);
    // Reconcile even if the receipt was recovered by another service or before our last restart.
    // Manual edits run with automation disabled; do not strand their interrupted business rows.
    let resumed = recoverInterruptedManualVideoEdits() + recoverInterruptedSpeechAlignments();
    if (backgroundAutomationEnabled) resumed += recoverInterruptedAssemblyRenders()
      + recoverInterruptedSubtitleRenders() + recoverInterruptedRecapRenders();
    if (resumed) console.log("[媒体执行] 已按原任务编号接回本地合成", resumed);
  } catch (error) { console.error("[媒体执行] 核对执行器出错", error); }
  finally { mediaRecoveryBusy = false; }
}, Math.max(tickMs, 5000));

// 总装渲染独立队列；不和模型生成任务争用 runner 的状态机。
let assemblyBusy = false;
if (backgroundAutomationEnabled) setInterval(async () => {
  if (assemblyBusy) return;
  assemblyBusy = true;
  try {
    const result = await tickEveryWorkspace("assembly-render", () => tickAssemblyRender());
    if (result.did) console.log("[总装] 渲染推进", result);
  } catch (error) {
    console.error("[总装] 渲染推进出错", error);
  } finally {
    assemblyBusy = false;
  }
}, tickMs);

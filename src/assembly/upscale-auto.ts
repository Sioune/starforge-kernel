/**
 * 自动超分：把原来「导出待超分正片 → 手工开超分软件 → 上传 720P」两步合成一步。
 *
 * 流程：
 *   1. 按当前剪辑/字幕/BGM 配置导出待超分正片（与页面"下载待超分正片"同一套导出）；
 *   2. 调用本机配置的超分命令（KERNEL_UPSCALE_COMMAND，{input}/{output} 占位；按 PowerShell 语法执行）；
 *   3. 命令成功后，把产物按"上传 720P 超分正片"同一套校验接收；
 *   4. 续跑原流水线，或排队正式总装（与手工上传后的行为一致）。
 *
 * 超分软件不绑定具体厂商：Topaz Video AI 的 ffmpeg、Real-ESRGAN、Video2X 等
 * 只要能通过命令行读入一个文件、写出一个文件即可。
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { get, newId, nowIso, projectAssetDir, run } from "../db.ts";
import { resumeAwaitingAssemblyUpscale } from "../pipeline/episode-pipeline.ts";
import { queueAssemblySubtitleRender } from "./subtitles.ts";
import { assemblyDeliveryMode, readUpscaleState } from "./upscale-state.ts";
import { assemblyFeatureFile, exportLatestAssemblyFeature, uploadAssemblyUpscale } from "./upscale.ts";

export class UpscaleAutoError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const RUNNING = new Map<string, { child: ChildProcess; startedAt: number }>();

export type AutoUpscaleRun = {
  id: string;
  assembly_id: string;
  feature_id: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  command: string;
  input_path: string;
  output_path: string | null;
  exit_code: number | null;
  error: string | null;
  log_tail: string | null;
  started_at: string;
  finished_at: string | null;
};

export function upscaleCommandTemplate(): string {
  return String(process.env.KERNEL_UPSCALE_COMMAND ?? "").trim();
}

export function upscaleCommandConfigured(): boolean {
  return upscaleCommandTemplate().length > 0;
}

/** 只做占位替换；命令原样交给 cmd /c 执行，允许带管道和引号。 */
export function buildUpscaleCommand(template: string, inputPath: string, outputPath: string): string {
  return template.split("{input}").join(inputPath).split("{output}").join(outputPath);
}

function latestRun(assemblyId: string): AutoUpscaleRun | null {
  return (get<AutoUpscaleRun>(
    "SELECT * FROM assembly_upscale_runs WHERE assembly_id=? ORDER BY started_at DESC LIMIT 1",
    assemblyId,
  ) ?? null) as AutoUpscaleRun | null;
}

export function autoUpscaleStatus(assemblyId: string) {
  return {
    configured: upscaleCommandConfigured(),
    running: RUNNING.has(assemblyId),
    run: latestRun(assemblyId),
  };
}

function markRun(id: string, patch: Partial<AutoUpscaleRun> & { status: AutoUpscaleRun["status"] }, logTail: string): void {
  run(
    `UPDATE assembly_upscale_runs
        SET status=?, exit_code=?, error=?, log_tail=?, updated_at=?, finished_at=?
      WHERE id=?`,
    patch.status,
    patch.exit_code ?? null,
    patch.error ?? null,
    logTail.slice(-8000),
    nowIso(),
    patch.finished_at ?? null,
    id,
  );
}

export async function startAutoUpscale(assemblyId: string) {
  if (!get("SELECT id FROM assemblies WHERE id=?", assemblyId)) {
    throw new UpscaleAutoError("ASSEMBLY_NOT_FOUND", "总装不存在", 404);
  }
  if (assemblyDeliveryMode(assemblyId) !== "upscale") {
    throw new UpscaleAutoError("UPSCALE_MODE_REQUIRED", "请先选择「先超分正片 · 上传后正式总装」模式");
  }
  if (RUNNING.has(assemblyId)) {
    throw new UpscaleAutoError("UPSCALE_AUTO_RUNNING", "这个总装的自动超分已经在跑，先等它结束");
  }
  const template = upscaleCommandTemplate();
  if (!template) {
    throw new UpscaleAutoError(
      "UPSCALE_COMMAND_MISSING",
      "还没配置超分命令：在 production.env 里设置 KERNEL_UPSCALE_COMMAND（用 {input} 和 {output} 占位），重启内核后再试",
      503,
    );
  }

  // 与页面"下载待超分正片"同一套导出；导出期间会先保存当前剪辑。
  const info = await exportLatestAssemblyFeature(assemblyId, false);
  const feature = info.feature ?? readUpscaleState(assemblyId).feature;
  if (!feature) throw new UpscaleAutoError("UPSCALE_FEATURE_UNAVAILABLE", "待超分正片导出失败，请刷新后重试");

  // 同一版待超分正片已成功回传时不再重复超分。VideoSRStudio 按输入哈希去重：
  // 同一文件再次送入不会创建新任务，包装脚本只会等到超时（2026-12-15 E46 卡点）。
  const uploaded = readUpscaleState(assemblyId).upload;
  if (uploaded?.featureId === feature.id) {
    throw new UpscaleAutoError("UPSCALE_ALREADY_UPLOADED",
      `本版正片已完成超分并回传（${uploaded.name} · ${uploaded.width}×${uploaded.height}），无需再次超分`, 409);
  }
  const inputPath = assemblyFeatureFile(assemblyId, feature.id, false);
  const dramaId = get<{ drama_id: string }>(
    "SELECT e.drama_id FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?",
    assemblyId,
  )!.drama_id;
  const outputPath = join(projectAssetDir(dramaId), "assembly-upscale", assemblyId, `${newId("upscale")}-auto.mp4`);
  await mkdir(dirname(outputPath), { recursive: true });

  const command = buildUpscaleCommand(template, inputPath, outputPath);
  const id = newId("uprun"), startedAt = nowIso();
  run(
    `INSERT INTO assembly_upscale_runs (id, assembly_id, feature_id, status, command, input_path, output_path, started_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    id, assemblyId, feature.id, "running", command, inputPath, outputPath, startedAt, startedAt,
  );

  // 用 PowerShell 执行：命令行以 Unicode 传给子进程，含中文的素材路径不会乱码。
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  RUNNING.set(assemblyId, { child, startedAt: Date.now() });
  let tail = "";
  const collect = (chunk: unknown) => { tail = `${tail}${String(chunk)}`.slice(-16_000); };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const timeoutMs = Number(process.env.KERNEL_UPSCALE_TIMEOUT_MS ?? 2 * 60 * 60_000) || 2 * 60 * 60_000;
  const timer = setTimeout(() => {
    tail += `\n[超时] 超过 ${Math.round(timeoutMs / 60_000)} 分钟，已结束超分进程`;
    try { child.kill(); } catch { /* 已退出 */ }
  }, timeoutMs);

  const finish = (status: AutoUpscaleRun["status"], exitCode: number | null, error: string | null) => {
    RUNNING.delete(assemblyId);
    markRun(id, { status, exit_code: exitCode, error, finished_at: nowIso() }, tail);
  };

  child.on("error", error => {
    clearTimeout(timer);
    finish("failed", null, `超分命令启动失败：${error.message}`);
  });
  child.on("close", code => {
    clearTimeout(timer);
    // 取消会杀掉整个进程树并已把记录标为 cancelled；这里的 close 回调不能把它改写成 failed。
    const latestStatus = get<{ status?: string }>("SELECT status FROM assembly_upscale_runs WHERE id=?", id)?.status;
    if (latestStatus === "cancelled") { RUNNING.delete(assemblyId); return; }
    if (code !== 0) {
      finish("failed", code, `超分命令退出码 ${code ?? "unknown"}${tail ? `：${tail.trim().split("\n").slice(-2).join(" | ")}` : ""}`);
      return;
    }
    if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
      finish("failed", code, "超分命令结束了，但没有生成输出文件");
      return;
    }
    void (async () => {
      try {
        const upscale = await uploadAssemblyUpscale(assemblyId, feature.id, {
          path: outputPath,
          name: basename(outputPath),
          size: statSync(outputPath).size,
        });
        const resumed = resumeAwaitingAssemblyUpscale(assemblyId);
        const activeOwner = get<{ id: string; status: string }>(
          `SELECT p.id,p.status FROM episode_pipelines p JOIN assemblies a ON a.episode_id=p.episode_id
             WHERE a.id=? AND p.status IN ('running','waiting-upload','paused','attention','cancelled')
               AND json_extract(p.state_json,'$.assemblyId')=a.id`, assemblyId,
        );
        const queued = !resumed && !activeOwner && !upscale.finalReady ? queueAssemblySubtitleRender(assemblyId) : undefined;
        finish("succeeded", 0, null);
        tail += `\n[后续] ${resumed ? "原流水线继续正式总装" : queued?.ok ? "正式总装已排队" : upscale.finalReady ? "正式成片已完成" : "等待原流水线接续"}`;
      } catch (error) {
        finish("failed", 0, `超分已完成，但回传被拒绝：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });

  return autoUpscaleStatus(assemblyId);
}

export function cancelAutoUpscale(assemblyId: string) {
  const running = RUNNING.get(assemblyId);
  if (!running) throw new UpscaleAutoError("UPSCALE_AUTO_NOT_RUNNING", "自动超分没有在跑", 404);
  const pid = running.child.pid;
  if (pid) {
    // powershell 下面还有 node upscale-videosr 子进程；只 kill powershell 会让它成为孤儿继续等待，
    // close 事件也因管道未关闭而不触发，前端就一直显示"自动超分进行中"。
    try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); }
    catch { try { running.child.kill(); } catch { /* 已退出 */ } }
  } else { try { running.child.kill(); } catch { /* 已退出 */ } }
  const latest = latestRun(assemblyId);
  if (latest?.status === "running") markRun(latest.id, { status: "cancelled", finished_at: nowIso() }, "");
  return autoUpscaleStatus(assemblyId);
}

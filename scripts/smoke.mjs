// Starforge Kernel 冒烟测试
//
// 默认使用本地占位供应商，不调用真实付费模型：
//   1. 建漫剧 → 建剧集 → 建分镜
//   2. 写入固定四格关键帧结构
//   3. 生成并优选关键帧
//   4. 生成并优选视频
//   5. 总装渲染 → 字幕底稿 → 字幕烧录
//   6. 小红书辅助材料 → 禁止自动发布 → 人工反馈
//   7. 校验图/视频/母版/字幕版产物和优选状态
//
// 用法：
//   npm run dev
//   node scripts/smoke.mjs
//
// 可选环境变量：
//   KERNEL_API=http://127.0.0.1:8787
//   KERNEL_SMOKE_IMAGE_PROFILE=image-local
//   KERNEL_SMOKE_VIDEO_PROFILE=video-local
//   KERNEL_SMOKE_TIMEOUT_MS=120000
//   KERNEL_SMOKE_KEEP=1                保留测试漫剧，便于现场检查

const BASE = (process.env.KERNEL_API ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const IMAGE_PROFILE = process.env.KERNEL_SMOKE_IMAGE_PROFILE ?? "image-local";
const VIDEO_PROFILE = process.env.KERNEL_SMOKE_VIDEO_PROFILE ?? "video-local";
const JOB_TIMEOUT_MS = Math.max(10_000, Number(process.env.KERNEL_SMOKE_TIMEOUT_MS ?? 120_000));
const KEEP = process.env.KERNEL_SMOKE_KEEP === "1";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(method, path, body) {
  const response = await fetch(BASE + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 保留原始响应用于报错 */ }
  if (!response.ok || json?.ok === false) {
    const detail = json?.error?.message ?? json?.error ?? text;
    throw new Error(`${method} ${path} -> ${response.status}: ${detail}`);
  }
  return json;
}

async function waitJob(jobId) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = (await request("GET", `/api/jobs/${encodeURIComponent(jobId)}`)).job;
    if (["succeeded", "failed", "cancelled"].includes(last.status)) {
      if (last.status !== "succeeded") {
        throw new Error(`任务 ${jobId} 终态为 ${last.status}${last.error ? `：${last.error.message}` : ""}`);
      }
      return last;
    }
    await sleep(500);
  }
  throw new Error(`任务 ${jobId} 在 ${Math.round(JOB_TIMEOUT_MS / 1000)} 秒内未结束，最后状态：${last?.status ?? "unknown"}`);
}

async function waitAssemblyRender(renderId) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = (await request("GET", `/api/assembly-renders/${encodeURIComponent(renderId)}`)).render;
    if (["succeeded", "failed", "cancelled"].includes(last.status)) {
      if (last.status !== "succeeded") {
        throw new Error(`母版渲染 ${renderId} 终态为 ${last.status}${last.error ? `：${last.error.message}` : ""}`);
      }
      return last;
    }
    await sleep(500);
  }
  throw new Error(`母版渲染 ${renderId} 在 ${Math.round(JOB_TIMEOUT_MS / 1000)} 秒内未结束，最后状态：${last?.status ?? "unknown"}`);
}

async function waitSubtitleTrack(assemblyId) {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = (await request("GET", `/api/assemblies/${encodeURIComponent(assemblyId)}/subtitles`)).track;
    if (last && ["succeeded", "failed", "cancelled"].includes(last.status)) {
      if (last.status !== "succeeded") {
        throw new Error(`字幕渲染 ${last.id} 终态为 ${last.status}${last.error ? `：${last.error.message}` : ""}`);
      }
      return last;
    }
    await sleep(500);
  }
  throw new Error(`字幕渲染在 ${Math.round(JOB_TIMEOUT_MS / 1000)} 秒内未结束，最后状态：${last?.status ?? "unknown"}`);
}

async function assertRangeFile(path, label) {
  const response = await fetch(BASE + path, { headers: { range: "bytes=0-1023" } });
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert(response.status === 206 || response.status === 200, `${label}读取失败，HTTP ${response.status}`);
  assert(bytes.byteLength > 0, `${label}为空`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function logStep(label, detail = "") {
  console.log(`[smoke] ${label}${detail ? `：${detail}` : ""}`);
}

let dramaId = "";
let dramaTitle = "";
try {
  const health = await request("GET", "/api/health");
  assert(health.ok === true, "API 健康检查失败");

  const drama = (await request("POST", "/api/dramas", { title: `内核验证剧 ${new Date().toISOString()}` })).drama;
  dramaId = drama.id;
  dramaTitle = drama.title;
  logStep("建漫剧", `${drama.id} ${drama.title}`);
  const normalizedMode = (await request("PATCH", `/api/dramas/${drama.id}`, {
    enginePreferences: {
      automationMode: "deepseek",
      "kernel.engine.pipeline.text": "text-codex-local",
      "kernel.engine.pipeline.image": "image-codex-local",
      "kernel.engine.keyframe.image": "image-codex-local",
    },
  })).drama;
  assert(normalizedMode.enginePreferences["kernel.engine.pipeline.text"] === "text-deepseek", "DeepSeek 模式未覆盖 Codex 文本通道");
  assert(normalizedMode.enginePreferences["kernel.engine.pipeline.image"] === "image-image2", "DeepSeek 模式未覆盖 Codex 图像通道");
  assert(normalizedMode.enginePreferences["kernel.engine.keyframe.image"] === "image-image2", "DeepSeek 模式未覆盖关键帧生图通道");
  logStep("运行模式通道固化", "DeepSeek 模式已移除 Codex 默认组合");

  const codexMode = (await request("PATCH", `/api/dramas/${drama.id}/automation-mode`, { mode: "codex" })).drama;
  assert(codexMode.enginePreferences.automationMode === "codex", "Codex 模式没有被显式保存");
  assert(codexMode.enginePreferences["kernel.engine.pipeline.text"] === "text-codex-local", "Codex 模式没有覆盖流水线文本通道");
  const afterPreferencePatch = (await request("PATCH", `/api/dramas/${drama.id}/engine-preferences`, {
    patch: { "kernel.engine.asset-brief.text": "text-deepseek" },
  })).drama;
  assert(afterPreferencePatch.enginePreferences.automationMode === "codex", "单项偏好更新覆盖了已保存的运行模式");
  assert(afterPreferencePatch.enginePreferences["kernel.engine.asset-brief.text"] === "text-codex-local", "不匹配当前模式的单项偏好未被纠正");
  const restoredDeepSeek = (await request("PATCH", `/api/dramas/${drama.id}/automation-mode`, { mode: "deepseek" })).drama;
  const rereadDrama = (await request("GET", `/api/dramas/${drama.id}`)).drama;
  assert(restoredDeepSeek.enginePreferences.automationMode === "deepseek", "DeepSeek 模式恢复失败");
  assert(rereadDrama.enginePreferences.automationMode === "deepseek", "重新读取项目时没有记住运行模式");
  logStep("运行模式持久化", "模式切换、增量偏好更新与重新读取均保持一致");

  const episode = (await request("POST", `/api/dramas/${drama.id}/episodes`, {
    title: "第一集",
    durationMs: 5000,
  })).episode;
  logStep("建剧集", `${episode.id} ${episode.code}`);

  const shot = (await request("POST", `/api/episodes/${episode.id}/shots`, {
    code: "SH001",
    title: "角色回头看向窗外",
    prompt: "角色从窗边观察室外，随后警觉转身。",
    durationMs: 5000,
  })).shot;
  logStep("建分镜", `${shot.id} ${shot.code}`);
  const codexBlocked = await fetch(`${BASE}/api/shots/${shot.id}/write-prompt/codex`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target: "keyframe", profileId: "text-codex-local" }),
  });
  assert(codexBlocked.status === 409, `DeepSeek 模式下 Codex 入口未被阻止，实际 HTTP ${codexBlocked.status}`);
  logStep("Codex 入口模式守卫", "DeepSeek 模式返回 409");
  const remediationRetry = await fetch(`${BASE}/api/shots/${shot.id}/rejection-remediation/retry`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profileId: "text-codex-local" }),
  });
  const remediationRetryBody = await remediationRetry.json();
  assert(remediationRetry.status === 409, `无驳回时重试应返回业务校验，实际 HTTP ${remediationRetry.status}`);
  assert(remediationRetryBody?.error?.code === "NO_ACTIVE_REJECTION", `DeepSeek 模式下重试被模式守卫拦截：${remediationRetryBody?.error?.code ?? "unknown"}`);
  logStep("DeepSeek 驳回修复入口", "未再被模式守卫拦截，进入业务校验");

  // 回归：分镜顶部人工提示词保存后，结构化字段必须同步覆盖，AI 写作不得继续引用旧台词。
  const manualPrompt = [
    "起始画面：角色站在窗前，从画面左侧起幅，安静看向窗外。",
    "动作过程：0-2秒 角色身体略微前倾观察外边；2-5秒 角色警觉地转头看向室内。",
    "摄影：中景，缓慢推近。",
    "台词与口型：角色在2-4秒说「不能再用旧台词了。」。",
    "结束画面：角色完全转身面向镜头，准备走向门边。",
    "时长约 5 秒。",
  ].join("");
  const synced = await request("PATCH", `/api/shots/${shot.id}`, { prompt: manualPrompt });
  const syncedSpec = JSON.parse(synced.shot.specJson || "{}");
  assert(synced.shot.prompt === manualPrompt, "人工分镜提示词没有保存到 shots.prompt");
  assert(syncedSpec.manualPrompt === manualPrompt, "人工分镜提示词没有同步到 spec_json.manualPrompt");
  assert(syncedSpec.dialogue?.[0]?.line === "不能再用旧台词了。", "人工台词没有覆盖 spec_json.dialogue");
  assert(syncedSpec.durationSec === 5, `人工时长没有同步，实际 ${syncedSpec.durationSec}`);
  logStep("人工提示词同步回归", "manualPrompt / dialogue / duration 已生效");

  const panels = [
    { position: "左上", role: "First", description: "角色站在窗前，从画面左侧起幅，安静看向窗外。" },
    { position: "右上", role: "过渡1", description: "角色身体略微前倾，右手扶住窗框观察外边。" },
    { position: "左下", role: "过渡2", description: "角色转头朝向室内，眼神变得警觉。" },
    { position: "右下", role: "Last", description: "角色完全转身面向镜头，准备走向门边。" },
  ];
  await request("PATCH", `/api/shots/${shot.id}`, {
    keyframePrompt: "生成一张 2×2 四宫格关键帧总图，四格连续展示角色从窗边观察到警觉转身的过程。",
    keyframePanels: panels,
  });
  logStep("写入四格关键帧结构");

  const imageStart = await request("POST", `/api/shots/${shot.id}/generate`, {
    capability: "image",
    profileId: IMAGE_PROFILE,
    options: { aspectRatio: "3:4" },
  });
  logStep("发起关键帧生成", `${imageStart.job.id} · ${imageStart.job.profileLabel}`);
  const imageJob = await waitJob(imageStart.job.id);
  logStep("关键帧任务完成", imageJob.id);

  const imageAssets = (await request("GET", `/api/shots/${shot.id}/assets`)).assets;
  const image = imageAssets.find((asset) => asset.kind === "image" && asset.jobId === imageJob.id)
    ?? imageAssets.find((asset) => asset.kind === "image");
  assert(image, "关键帧任务成功，但没有找到图片产物");
  assert(Number(image.bytes) > 0, `关键帧产物为空：${image.id}`);
  assert(Number(image.width) > 0 && Number(image.height) > 0, `关键帧尺寸无效：${image.width}x${image.height}`);
  await request("POST", `/api/shots/${shot.id}/assets/${image.id}/select`);
  logStep("优选关键帧", `${image.id} ${image.width}x${image.height} ${image.bytes} bytes`);

  const videoStart = await request("POST", `/api/shots/${shot.id}/generate`, {
    capability: "video",
    profileId: VIDEO_PROFILE,
    options: { aspectRatio: "3:4", durationSeconds: 5 },
  });
  logStep("发起视频生成", `${videoStart.job.id} · ${videoStart.job.profileLabel}`);
  const videoJob = await waitJob(videoStart.job.id);
  logStep("视频任务完成", videoJob.id);

  const finalAssets = (await request("GET", `/api/shots/${shot.id}/assets`)).assets;
  const video = finalAssets.find((asset) => asset.kind === "video" && asset.jobId === videoJob.id)
    ?? finalAssets.find((asset) => asset.kind === "video");
  assert(video, "视频任务成功，但没有找到视频产物");
  assert(Number(video.bytes) > 0, `视频产物为空：${video.id}`);
  assert(String(video.mime).startsWith("video/"), `视频 MIME 无效：${video.mime}`);
  await request("POST", `/api/shots/${shot.id}/assets/${video.id}/select`);
  logStep("优选视频", `${video.id} ${video.bytes} bytes ${video.mime}`);

  const selected = (await request("GET", `/api/shots/${shot.id}/assets`)).assets;
  assert(selected.some((asset) => asset.id === image.id && asset.selected), "关键帧优选状态未保存");
  assert(selected.some((asset) => asset.id === video.id && asset.selected), "视频优选状态未保存");

  const assembly = (await request("POST", "/api/assemblies", { episodeId: episode.id })).assembly;
  const qc = await request("POST", `/api/assemblies/${assembly.id}/qc`);
  assert(qc.report?.ok === true, "总装 QC 未通过");
  logStep("总装 QC", `${assembly.id} · ${qc.report.clipCount} 个片段`);

  const renderStart = await request("POST", `/api/assemblies/${assembly.id}/render`);
  const render = await waitAssemblyRender(renderStart.render.id);
  assert(render.outputPath, "母版渲染成功但没有输出路径");
  await assertRangeFile(`/api/assembly-renders/${render.id}/file`, "无字幕母版");
  logStep("母版渲染完成", `${render.id} · ${render.width}x${render.height} · ${render.durationMs}ms`);

  const subtitleDraft = (await request("POST", `/api/assemblies/${assembly.id}/subtitles/generate`, { renderId: render.id })).track;
  assert(Array.isArray(subtitleDraft.cues) && subtitleDraft.cues.length > 0, "字幕底稿没有提取到人工台词");
  const subtitleStart = (await request("POST", `/api/assemblies/${assembly.id}/subtitles/render`)).track;
  const subtitle = await waitSubtitleTrack(assembly.id);
  assert(subtitle.id === subtitleStart.id, "字幕队列返回了意外任务");
  await assertRangeFile(`/api/assembly-subtitles/${subtitle.id}/file?kind=video`, "字幕版成片");
  await assertRangeFile(`/api/assembly-subtitles/${subtitle.id}/file?kind=srt`, "SRT 字幕");
  logStep("字幕烧录完成", `${subtitle.id} · ${subtitle.cues.length} 条字幕`);

  const distribution = (await request("POST", "/api/distribution/tasks", {
    dramaId: drama.id,
    platform: "xiaohongshu",
    renderId: render.id,
  })).task;
  const assisted = (await request("POST", `/api/distribution/tasks/${distribution.id}/actions/prepare-assisted`, {})).task;
  assert(assisted.status === "awaiting_manual_publish", `小红书辅助任务状态异常：${assisted.status}`);
  assert(assisted.browser?.manualOnly === true, "小红书辅助任务没有标记 manualOnly");
  const forbiddenAutomation = await fetch(`${BASE}/api/distribution/tasks/${distribution.id}/actions/queue-prepare`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert(forbiddenAutomation.status === 409, `小红书自动发布入口未被阻止，实际 HTTP ${forbiddenAutomation.status}`);
  const feedback = (await request("POST", `/api/distribution/tasks/${distribution.id}/actions/manual-needs-revision`, {
    feedback: "冒烟测试：人工确认回路正常",
  })).task;
  assert(feedback.status === "needs_revision", `小红书人工反馈状态异常：${feedback.status}`);
  logStep("小红书辅助发行", "材料就绪、自动入口阻断、人工反馈均正常");

  console.log(`\n[smoke] PASS：建剧 → 建集 → 建分镜 → 关键帧 → 视频 → 总装 → 字幕 → 辅助发行 全链路正常`);
  console.log(`[smoke] 使用组合：image=${IMAGE_PROFILE} / video=${VIDEO_PROFILE}`);
} catch (error) {
  console.error(`\n[smoke] FAIL：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (dramaId) {
    if (KEEP) {
      console.log(`[smoke] KERNEL_SMOKE_KEEP=1，保留测试漫剧 ${dramaId}`);
    } else {
      try {
        await request("DELETE", `/api/dramas/${dramaId}`, { confirmTitle: dramaTitle });
        console.log(`[smoke] 已清理测试漫剧 ${dramaId}`);
      } catch (error) {
        // 发行任务落库后平台记录不允许随项目删除（这是产品侧的硬约束）。
        // 本脚本必须建一条发行任务才能验证辅助发行，所以清理失败不代表功能失败：
        // 报出残留编号让人工/后续清理，但不把整轮冒烟判为失败。
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[smoke] 测试漫剧未能自动清理（${message}）`);
        console.warn(`[smoke] 残留测试漫剧：${dramaId}《${dramaTitle}》，如需清理请先处理其发行任务。`);
      }
    }
  }
}

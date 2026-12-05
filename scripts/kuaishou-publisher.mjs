import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function args() {
  const result = {};
  for (let i = 2; i < process.argv.length; i += 1) {
    if (!process.argv[i].startsWith("--")) continue;
    const key = process.argv[i].slice(2);
    const value = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : "1";
    result[key] = value;
  }
  return result;
}

const options = args();
const taskId = String(options.taskId || "");
const kernelApi = String(options.kernelApi || "").replace(/\/$/, "");
const cdpUrl = String(options.cdpUrl || "http://127.0.0.1:9330");
if (!taskId) throw new Error("缺少 --taskId");
if (!kernelApi) throw new Error("缺少 --kernelApi；拒绝猜测开发或生产内核地址");

const playwrightPath = join(process.env.USERPROFILE || "C:\\Users\\赵元章", "node_modules", "playwright-core", "index.js");
if (!existsSync(playwrightPath)) throw new Error(`缺少浏览器自动化运行时：${playwrightPath}`);
const { default: playwright } = await import(pathToFileURL(playwrightPath).href);

function internalAuthHeaders(extra = {}) {
  const token = process.env.KERNEL_INTERNAL_TOKEN;
  const workspace = process.env.KERNEL_WORKSPACE_KEY;
  return { ...(token ? { "x-starforge-session": token } : {}), ...(workspace ? { "x-starforge-workspace": workspace } : {}), ...extra };
}

async function request(path, init = {}) {
  const response = await fetch(`${kernelApi}${path}`, { ...init, headers: internalAuthHeaders(init.headers ?? {}) });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  if (!response.ok || payload?.ok === false) throw new Error(`${init?.method || "GET"} ${path} -> ${response.status}: ${JSON.stringify(payload).slice(0, 1000)}`);
  return payload;
}

const getTask = async () => (await request(`/api/distribution/tasks/${encodeURIComponent(taskId)}`)).task;
const action = async (name, detail = {}) => (await request(`/api/distribution/tasks/${encodeURIComponent(taskId)}/actions/${name}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(detail),
})).task;

async function assertTaskNotCancelled(stage) {
  const latest = await getTask();
  if (latest.status === "cancelled") throw new Error(`快手发行任务已取消，停止${stage}`);
  return latest;
}

async function safeFail(error) {
  const message = error instanceof Error ? error.message : String(error);
  const loginRequired = /尚未登录|扫码登录|手机号登录|密码登录|登录后发布/.test(message);
  const code = loginRequired ? "KUAISHOU_LOGIN_REQUIRED"
    : /作品管理页未找到|提交后.*未在/.test(message) ? "KUAISHOU_RECEIPT_NOT_FOUND"
      : "KUAISHOU_AUTOMATION_FAILED";
  try { await action("failed", { code, message }); } catch {}
  throw error;
}

function visible(locator) { return locator.isVisible().catch(() => false); }

function isKuaishouPublishUrl(value) {
  return String(value || "").includes("cp.kuaishou.com/article/publish/video");
}

async function waitForPublishWorkspace(page) {
  let lastBody = "";
  for (let attempt = 0; attempt < 40; attempt += 1) {
    lastBody = await page.locator("body").innerText().catch(() => "");
    const uploadInputCount = await page.locator('input[type="file"]').count().catch(() => 0);
    const workspaceReady = isKuaishouPublishUrl(page.url()) && (
      uploadInputCount > 0
      || lastBody.includes("上传视频")
      || lastBody.includes("发布视频")
      || lastBody.includes("作品描述")
      || lastBody.includes("重新上传")
    );
    if (workspaceReady) return lastBody;

    const explicitLoginPage = /(?:扫码登录|手机号登录|密码登录|登录后发布)/.test(lastBody)
      || /(?:\/login|passport)/i.test(page.url());
    if (explicitLoginPage) {
      throw new Error("快手独立浏览器尚未登录，请在弹出的快手工作区人工登录一次后重试");
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`快手发布页未完成加载，当前地址：${page.url()}；页面摘要：${lastBody.replace(/\s+/g, " ").slice(0, 180) || "空白"}`);
}

async function discardStaleDraft(page) {
  const hint = page.getByText("还有上次未发布的视频，是否继续编辑？", { exact: true }).first();
  if (!(await visible(hint))) return false;
  const discard = page.getByText("放弃", { exact: true }).last();
  if (!(await visible(discard))) return false;
  await discard.click();
  await hint.waitFor({ state: "hidden", timeout: 10000 }).catch(() => {});
  return true;
}

async function waitForVideoUpload(page) {
  await page.waitForFunction(() => {
    const text = document.body?.innerText || "";
    if (/上传失败|上传出错|上传异常/.test(text)) throw new Error("快手视频上传失败");
    const uploading = /上传中|视频处理中|正在处理视频/.test(text);
    const hasCompletedEntry = text.includes("重新上传");
    return hasCompletedEntry && !uploading;
  }, null, { timeout: 20 * 60_000 });
  await page.waitForTimeout(1000);
}

async function setLocalFileInput(page, selector, filePath, index = 0) {
  const session = await page.context().newCDPSession(page);
  try {
    const document = await session.send("DOM.getDocument", { depth: 1, pierce: true });
    const result = await session.send("DOM.querySelectorAll", { nodeId: document.root.nodeId, selector });
    const nodeId = result.nodeIds[index];
    if (!nodeId) throw new Error(`页面未找到本地文件输入控件：${selector}[${index}]`);
    await session.send("DOM.setFileInputFiles", { files: [resolve(filePath)], nodeId });
  } finally {
    await session.detach().catch(() => {});
  }
}

async function dismissJoyride(page) {
  const portal = page.locator("#react-joyride-portal");
  for (let step = 0; step < 8 && await visible(portal); step += 1) {
    const labels = ["下一步", "完成", "知道了", "我知道了", "跳过"];
    let advanced = false;
    for (const label of labels) {
      const target = portal.getByText(label, { exact: true }).last();
      if (!(await visible(target))) continue;
      await target.click({ force: true });
      advanced = true;
      await page.waitForTimeout(350);
      break;
    }
    if (!advanced) {
      await portal.evaluate((element) => element.remove());
      break;
    }
  }
}

function localDateTimeInput(value) {
  const date = new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function setScheduledDateTime(page, value) {
  const [datePart, timePart] = String(value || "").split(" ");
  const [hour = "00", minute = "00", second = "00"] = String(timePart || "").split(":");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart || "")) throw new Error(`定时发布时间无效：${value}`);

  const input = page.locator('input[placeholder="选择日期时间"]').first();
  await input.waitFor({ state: "visible", timeout: 10000 });
  await input.click();
  const popup = page.locator(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)").last();
  await popup.waitFor({ state: "visible", timeout: 10000 });

  const dateCell = popup.locator(`td[title="${datePart}"]:not(.ant-picker-cell-disabled)`).first();
  await dateCell.waitFor({ state: "visible", timeout: 10000 });
  await dateCell.click();

  const columns = popup.locator(".ant-picker-time-panel-column");
  for (const [index, part] of [[0, hour], [1, minute], [2, second]]) {
    const option = columns.nth(index).getByText(part, { exact: true }).first();
    await option.scrollIntoViewIfNeeded();
    await option.click();
  }
  await popup.getByRole("button", { name: "确定", exact: true }).click();
  await popup.waitFor({ state: "hidden", timeout: 10000 });

  const actual = await input.inputValue();
  if (actual !== value) throw new Error(`快手定时发布时间设置失败：期望 ${value}，页面显示 ${actual || "空白"}`);
}

async function selectByLabel(page, label, option) {
  const labelNode = page.getByText(label, { exact: true }).first();
  if (!(await visible(labelNode))) return false;
  let combo = labelNode.locator("xpath=following::*[@role='combobox'][1]");
  if (!(await visible(combo))) combo = labelNode.locator("xpath=following::*[contains(@class,'select')][1]");
  if (!(await visible(combo))) return false;
  await combo.click();
  const item = page.getByText(option, { exact: true }).last();
  await item.waitFor({ state: "visible", timeout: 5000 });
  await item.click();
  return true;
}

async function setChecked(page, text, desired) {
  const control = page.getByRole("checkbox", { name: new RegExp(text) }).first();
  if (!(await visible(control))) return false;
  if ((await control.isChecked()) !== desired) await control.click();
  return true;
}

function mimeForImage(path) {
  return /\.png$/i.test(path) ? "image/png" : "image/jpeg";
}

async function comparePlatformCover(page, localPath, remoteUrl) {
  const localDataUrl = `data:${mimeForImage(localPath)};base64,${readFileSync(localPath).toString("base64")}`;
  let remoteSource = remoteUrl;
  if (/^https?:/i.test(remoteUrl)) {
    const response = await page.context().request.get(remoteUrl);
    if (!response.ok()) throw new Error(`快手封面回读失败：HTTP ${response.status()}`);
    const mime = response.headers()["content-type"] || "image/jpeg";
    remoteSource = `data:${mime};base64,${(await response.body()).toString("base64")}`;
  }
  return page.evaluate(async ({ localSource, platformSource }) => {
    const load = (source) => new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error(`图片解码失败：${String(source).slice(0, 80)}`));
      image.src = source;
    });
    const [localImage, platformImage] = await Promise.all([load(localSource), load(platformSource)]);
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(localImage, 0, 0, 32, 32);
    const localPixels = context.getImageData(0, 0, 32, 32).data;
    context.clearRect(0, 0, 32, 32);
    context.drawImage(platformImage, 0, 0, 32, 32);
    const platformPixels = context.getImageData(0, 0, 32, 32).data;
    let absoluteError = 0;
    for (let index = 0; index < localPixels.length; index += 4) {
      absoluteError += Math.abs(localPixels[index] - platformPixels[index]);
      absoluteError += Math.abs(localPixels[index + 1] - platformPixels[index + 1]);
      absoluteError += Math.abs(localPixels[index + 2] - platformPixels[index + 2]);
    }
    return {
      similarity: 1 - absoluteError / (32 * 32 * 3 * 255),
      localSize: `${localImage.naturalWidth}x${localImage.naturalHeight}`,
      platformSize: `${platformImage.naturalWidth}x${platformImage.naturalHeight}`,
    };
  }, { localSource: localDataUrl, platformSource: remoteSource });
}

async function readCoverCandidateUrls(root) {
  return root.evaluate((element) => {
    const result = [];
    for (const node of [element, ...element.querySelectorAll("*")]) {
      if (node instanceof HTMLImageElement && node.src) result.push(node.src);
      const background = getComputedStyle(node).backgroundImage || "";
      for (const match of background.matchAll(/url\(["']?([^"')]+)["']?\)/g)) result.push(match[1]);
    }
    return [...new Set(result)].filter((url) => /cover\/view\?coverKey=|cp_video_upload_cover|^blob:/.test(url));
  });
}

async function readAppliedCover(page, task, root, timeoutMs = 45000) {
  const coverPath = String(task.coverPath || task.cover?.path || "");
  const deadline = Date.now() + timeoutMs;
  let best = null;
  let candidateCount = 0;
  let lastReadError = "";

  // “封面应用成功”会先于封面预览的 React 节点/CDN 地址刷新出现；同时节点里
  // 可能保留视频自动截帧。逐轮比较全部候选，避免把第一个旧地址误判成正式封面。
  while (Date.now() < deadline) {
    const urls = await readCoverCandidateUrls(root).catch((error) => {
      lastReadError = error instanceof Error ? error.message : String(error);
      return [];
    });
    candidateCount = Math.max(candidateCount, urls.length);
    for (let index = 0; index < urls.length; index += 1) {
      const remoteUrl = urls[index];
      try {
        const comparison = await comparePlatformCover(page, coverPath, remoteUrl);
        const candidate = { remoteUrl, candidateIndex: index, candidateCount: urls.length, ...comparison };
        if (!best || candidate.similarity > best.similarity) best = candidate;
        if (candidate.similarity >= 0.82) return candidate;
      } catch (error) {
        lastReadError = error instanceof Error ? error.message : String(error);
      }
    }
    await page.waitForTimeout(1000);
  }

  if (!best) {
    throw new Error(`快手提示封面应用成功，但等待 ${Math.round(timeoutMs / 1000)} 秒仍未回读到可用封面候选`
      + `${candidateCount ? `（最多发现 ${candidateCount} 个候选）` : ""}${lastReadError ? `：${lastReadError}` : ""}`);
  }
  throw new Error(`快手实际保存的封面与本集正式封面不一致：${candidateCount} 个候选中的最高相似度 ${(best.similarity * 100).toFixed(1)}%`
    + `（本地 ${best.localSize}，平台 ${best.platformSize}，候选 #${best.candidateIndex + 1}）`);
}

async function publishButton(page, task, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let state = { found: false, text: "", disabled: true };
  while (Date.now() < deadline) {
    const exactLabel = task.publishMode === "scheduled" ? /^(定时发布|发布)$/ : /^发布$/;
    // 快手不同版本分别使用原生 button、role=button 或 button-primary div。
    const candidates = page.locator('button, [role="button"], [class*="button-primary"]').filter({ hasText: exactLabel });
    const count = await candidates.count().catch(() => 0);
    for (let index = count - 1; index >= 0; index -= 1) {
      const candidate = candidates.nth(index);
      if (!(await visible(candidate))) continue;
      const text = (await candidate.innerText().catch(() => "")).trim();
      if (!exactLabel.test(text)) continue;
      state = {
        found: true,
        text,
        disabled: await candidate.evaluate((element) => (
          ("disabled" in element && Boolean(element.disabled))
          || element.getAttribute("aria-disabled") === "true"
          || /(?:^|\s)(?:disabled|is-disabled)(?:\s|$)/.test(element.className || "")
        )).catch(() => true),
      };
      if (!state.disabled) return candidate;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`快手${task.publishMode === "scheduled" ? "定时发布" : "发布"}控件在等待 ${Math.round(timeoutMs / 1000)} 秒后仍未就绪：${JSON.stringify(state)}`);
}

async function uploadCover(page, task) {
  const coverPath = String(task.coverPath || task.cover?.path || "");
  if (!coverPath || !existsSync(coverPath)) throw new Error(`快手 3:4 封面不存在：${coverPath || "任务未绑定封面"}`);

  const coverEntry = page.locator('[class*="_high-cover-editor-main_"] [class*="_default-cover_"]').first();
  await coverEntry.waitFor({ state: "visible", timeout: 180000 });
  await coverEntry.click();
  const dialog = page.getByRole("dialog").last();
  await dialog.waitFor({ state: "visible", timeout: 10000 });
  await dialog.getByText("上传封面", { exact: true }).click();

  const chooserPromise = page.waitForEvent("filechooser", { timeout: 10000 });
  await dialog.getByRole("button", { name: "上传图片", exact: true }).click();
  await (await chooserPromise).setFiles(coverPath);
  await dialog.getByText("清空上传", { exact: true }).waitFor({ state: "visible", timeout: 30000 });

  await dialog.getByText("3:4", { exact: true }).click();
  const confirm = dialog.getByRole("button", { name: "确认", exact: true });
  await confirm.click();
  await dialog.waitFor({ state: "hidden", timeout: 90000 });
  await page.getByText("封面应用成功", { exact: true }).last().waitFor({ state: "visible", timeout: 30000 });
  const applied = await readAppliedCover(page, task, coverEntry);
  return { coverPath, coverFileName: task.cover?.fileName || coverPath.split(/[\\/]/).pop(), coverRatio: "3:4", ...applied };
}

async function waitForWorkInManager(page, task, timeoutMs = 120000) {
  if (!page.url().includes("/article/manage/video")) {
    await page.goto("https://cp.kuaishou.com/article/manage/video", { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await page.getByText("视频管理", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
  const tabLabel = task.publishMode === "scheduled" ? "待发布" : "已发布";
  const tab = page.getByText(tabLabel, { exact: true }).last();
  if (await visible(tab)) await tab.click();
  const needle = String(task.description || task.title || "").trim();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await page.locator("body").innerText().catch(() => "");
    const index = body.indexOf(needle);
    if (index >= 0) {
      const textNode = page.getByText(needle, { exact: false }).first();
      const card = textNode.locator("xpath=ancestor::*[.//img[contains(@src,'cover')]][1]");
      const coverImage = card.locator("img[src*='cover']").first();
      const remoteUrl = await coverImage.getAttribute("src").catch(() => null);
      if (!remoteUrl) throw new Error(`快手${tabLabel}列表找到了作品，但没有找到最终封面`);
      const comparison = await comparePlatformCover(page, String(task.coverPath || task.cover?.path || ""), remoteUrl);
      if (comparison.similarity < 0.82) {
        throw new Error(`快手${tabLabel}列表中的最终封面错误：相似度 ${(comparison.similarity * 100).toFixed(1)}%`);
      }
      return { body, snippet: body.slice(index, index + 600), remoteUrl, comparison };
    }
    await page.waitForTimeout(2000);
  }
  throw new Error(`快手提交后 ${Math.round(timeoutMs / 1000)} 秒内未在“${tabLabel}”列表找到“${needle}”，禁止将任务误报为成功`);
}

async function prepare(page, task) {
  if (task.browser?.submitClickedAt) {
    await action("prepared", { worker: "kuaishou-cdp-v2", resumedAfterSubmit: true, coverUploaded: true });
    await action("confirm-publish", { worker: "kuaishou-cdp-v2", resumedAfterSubmit: true });
    const publishingTask = await action("publishing", { worker: "kuaishou-cdp-v2", resumedAfterSubmit: true, submitClickedAt: task.browser.submitClickedAt });
    return reconcileManualPublish(page, publishingTask, true);
  }
  await action("preparing", { worker: "kuaishou-cdp-v1" });
  await page.goto("https://cp.kuaishou.com/article/publish/video?tabType=1", { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitForPublishWorkspace(page);
  await discardStaleDraft(page);

  const mediaPath = String(task.media?.outputPath || "");
  if (!mediaPath || !existsSync(mediaPath)) throw new Error(`发行成片不存在：${mediaPath || "未记录路径"}`);
  const uploadInputs = page.locator('input[type="file"]');
  if (await uploadInputs.count()) {
    // connectOverCDP 会把 setInputFiles 当作远程传输，超过 50MB 即失败。
    // 浏览器与服务实际位于同一台机器，直接通过 CDP 让 Chrome 读取本地文件路径。
    await setLocalFileInput(page, 'input[type="file"]', mediaPath, 0);
  } else {
    const reupload = page.getByText("重新上传", { exact: true });
    if (await visible(reupload)) {
      const chooser = page.waitForEvent("filechooser", { timeout: 5000 });
      await reupload.click();
      (await chooser).setFiles(mediaPath);
    } else {
      throw new Error("快手页面未找到视频上传控件");
    }
  }
  await page.getByText("作品描述", { exact: true }).waitFor({ state: "visible", timeout: 180000 });
  // “作品描述”会在视频尚未传完时提前出现；此时点击封面入口没有反应。
  // 必须等上传/平台处理结束后再操作封面，否则会把默认视频帧带入最终提交。
  await waitForVideoUpload(page);
  await dismissJoyride(page);
  const coverAudit = await uploadCover(page, task);
  const editor = page.locator("#work-description-edit");
  await editor.waitFor({ state: "visible", timeout: 30000 });
  const description = `${task.description || task.title}\n${(task.hashtags || []).map((tag) => `#${String(tag).replace(/^#/, "")}`).join(" ")}`.trim();
  await editor.evaluate((element, value) => {
    element.focus();
    element.textContent = value;
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, description);

  await selectByLabel(page, "作者声明", "内容为AI生成");
  if (task.collectionName) await selectByLabel(page, "加入合集", task.collectionName);
  await setChecked(page, "允许别人跟我拍同框", Boolean(task.interaction?.allowDuet));
  await setChecked(page, "允许下载此作品", Boolean(task.interaction?.allowDownload));
  await setChecked(page, "作品展示在同城页", Boolean(task.interaction?.showInLocal));

  const visibility = task.visibility === "friends" ? "好友可见" : task.visibility === "private" ? "仅自己可见" : "所有人可见";
  const visibilityRadio = page.getByRole("radio", { name: new RegExp(visibility) }).first();
  if (await visible(visibilityRadio)) await visibilityRadio.check();
  const timing = task.publishMode === "scheduled" ? "定时发布" : "立即发布";
  const timingRadio = page.getByRole("radio", { name: new RegExp(timing) }).first();
  if (await visible(timingRadio)) await timingRadio.check();
  if (task.publishMode === "scheduled") {
    const value = localDateTimeInput(task.scheduledAt);
    if (value) await setScheduledDateTime(page, value);
  }

  const outputDir = resolve("logs", "distribution");
  mkdirSync(outputDir, { recursive: true });
  const screenshotPath = join(outputDir, `${taskId}-prepared.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await action("prepared", {
    worker: "kuaishou-cdp-v1", screenshotPath, pageUrl: page.url(),
    coverUploaded: true,
    cover: coverAudit,
    visibleAudit: {
      title: task.title,
      description: task.description,
      authorDeclaration: "内容为AI生成",
      collectionName: task.collectionName,
      visibility,
      timing,
      cover: "3:4 自定义封面",
    },
  });
  // 快手通道采用全自动发布：表单与封面复核通过后立即确认并提交，
  // 不再停留在“去确认发布”等待人工操作。
  const queued = await action("confirm-publish", { worker: "kuaishou-cdp-v1", autoConfirmed: true });
  await publish(page, queued);
}

async function publish(page, task) {
  if (task.browser?.submitClickedAt) return reconcileManualPublish(page, task, true);
  const submitClickedAt = new Date().toISOString();
  await action("publishing", { worker: "kuaishou-cdp-v2", submitAttemptId: task.id, submitClickedAt });
  const control = await publishButton(page, task);
  await assertTaskNotCancelled("点击发布");
  await control.click();
  // 部分账号会多弹一层最终确认。用户已启用全自动发行，因此在内容审计通过后
  // 可以继续确认；不匹配的风控/错误弹窗不会被误点。
  const dialog = page.getByRole("dialog").last();
  if (await dialog.waitFor({ state: "visible", timeout: 2000 }).then(() => true).catch(() => false)) {
    const confirm = dialog.getByRole("button", { name: /^(确认发布|确认|确定)$/ }).last();
    if (await visible(confirm)) {
      await assertTaskNotCancelled("确认发布");
      await confirm.click();
    }
  }
  let bodyText = "";
  let url = page.url();
  let succeeded = false;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    bodyText = await page.locator("body").innerText().catch(() => "");
    url = page.url();
    succeeded = bodyText.includes("发布成功") || bodyText.includes("作品管理") || !isKuaishouPublishUrl(url);
    if (succeeded) break;
    await page.waitForTimeout(1000);
  }
  if (!succeeded) throw new Error("已点击发布，但未识别到快手成功回执；任务保持失败状态，禁止自动重复提交");
  const verified = await waitForWorkInManager(page, task);
  bodyText = verified.body;
  url = page.url();
  if (task.publishMode === "scheduled") {
    const remoteStatus = /审核中/.test(verified.snippet) ? "审核中" : "待发布";
    await action("platform-scheduled", {
      worker: "kuaishou-cdp-v1",
      autoConfirmed: true,
      remoteStatus,
      nextCheckAt: task.scheduledAt || null,
      platformPostUrl: url,
      receiptText: verified.snippet,
      finalCoverUrl: verified.remoteUrl,
      finalCoverSimilarity: verified.comparison.similarity,
    });
  } else {
    await action("published", {
      worker: "kuaishou-cdp-v1", autoConfirmed: true, platformPostUrl: url,
      receiptText: verified.snippet, finalCoverUrl: verified.remoteUrl,
      finalCoverSimilarity: verified.comparison.similarity,
    });
  }
}

function nextReconcileAt(task) {
  const now = Date.now();
  const scheduled = Date.parse(String(task.scheduledAt || ""));
  return new Date(Math.max(now + 60_000, Number.isFinite(scheduled) ? scheduled : 0)).toISOString();
}

async function reconcileManualPublish(page, task, afterSubmit = false) {
  if (task.status === "queued_reconcile") {
    await action("reconciling", { worker: "kuaishou-cdp-v2", reconciliation: "manual-platform-action" });
  } else if (!afterSubmit && task.status !== "reconciling") {
    throw new Error(`快手任务状态 ${task.status} 不能执行只读平台核对`);
  }
  await page.goto("https://cp.kuaishou.com/article/manage/video", { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByText("视频管理", { exact: true }).waitFor({ state: "visible", timeout: 30000 });

  const inspectTab = async (label) => {
    const tab = page.getByText(label, { exact: true }).last();
    if (!(await visible(tab))) return null;
    await tab.click();
    await page.waitForTimeout(1200);
    const bodyText = await page.locator("body").innerText().catch(() => "");
    const needle = String(task.description || task.title || "");
    const index = bodyText.indexOf(needle);
    if (index < 0) return null;
    return { bodyText, snippet: bodyText.slice(index, index + 600), url: page.url() };
  };

  const pending = await inspectTab("待发布");
  if (pending) {
    const scheduledText = pending.snippet.match(/定时发布\s*[:：]\s*([^\n]+)/)?.[1]?.trim() ?? "平台待发布";
    await action("platform-scheduled", {
      worker: "kuaishou-cdp-v1",
      manualReconciled: true,
      remoteStatus: "待发布",
      scheduledText,
      nextCheckAt: nextReconcileAt(task),
      platformPostUrl: pending.url,
      receiptText: pending.snippet,
    });
    return;
  }

  const published = await inspectTab("已发布");
  if (published) {
    await action("published", {
      worker: "kuaishou-cdp-v1",
      manualReconciled: true,
      remoteStatus: "已发布",
      platformPostUrl: published.url,
      receiptText: published.snippet,
    });
    return;
  }

  throw new Error(`快手作品管理页未找到“${task.description || task.title}”；请确认当前登录账号与作品描述`);
}

let browser;
try {
  const task = await getTask();
  browser = await playwright.chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? await browser.newContext();
  const pages = context.pages();
  const page = pages.find((item) => isKuaishouPublishUrl(item.url()))
    ?? pages.find((item) => item.url().includes("cp.kuaishou.com"))
    ?? await context.newPage();
  if (task.status === "queued_prepare") await prepare(page, task);
  else if (task.status === "awaiting_confirmation") {
    const queued = await action("confirm-publish", { worker: "kuaishou-cdp-v1", autoConfirmed: true, resumed: true });
    await publish(page, queued);
  }
  else if (task.status === "queued_publish") await publish(page, task);
  else if (task.status === "queued_reconcile") await reconcileManualPublish(page, task);
  else throw new Error(`任务状态 ${task.status} 不需要网页接管`);
  await browser.close();
} catch (error) {
  try { await browser?.close(); } catch {}
  const latest = await getTask().catch(() => null);
  if (latest?.status === "cancelled") console.log(`[快手发行 ${taskId}] 任务已取消，接管安全结束`);
  else await safeFail(error);
}

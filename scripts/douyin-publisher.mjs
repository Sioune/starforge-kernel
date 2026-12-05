import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function parseArgs() {
  const result = {};
  for (let index = 2; index < process.argv.length; index += 1) {
    if (!process.argv[index].startsWith("--")) continue;
    const key = process.argv[index].slice(2);
    result[key] = process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[++index] : "1";
  }
  return result;
}

const options = parseArgs();
const taskId = String(options.taskId || "");
const kernelApi = String(options.kernelApi || "").replace(/\/$/, "");
const cdpUrl = String(options.cdpUrl || "http://127.0.0.1:9350");
const manageUrl = "https://creator.douyin.com/creator-micro/content/manage";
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
  if (latest.status === "cancelled") throw new Error(`抖音发行任务已取消，停止${stage}`);
  return latest;
}
const visible = (locator) => locator.isVisible().catch(() => false);

async function safeFail(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = /尚未登录|扫码登录|手机号登录|密码登录|登录后/.test(message) ? "DOUYIN_LOGIN_REQUIRED"
    : /验证码|账号风险|身份验证|安全验证|风控/.test(message) ? "DOUYIN_RISK_VERIFICATION_REQUIRED"
      : /工作页被改动|页面被人工切换/.test(message) ? "DOUYIN_WORKSPACE_INTERRUPTED"
        : /合集集数不可用/.test(message) ? "DOUYIN_COLLECTION_EPISODE_UNAVAILABLE"
          : /作品管理页在只读核对时未找到/.test(message) ? "DOUYIN_RECEIPT_NOT_FOUND"
            : "DOUYIN_AUTOMATION_FAILED";
  try { await action("failed", { code, message }); } catch {}
  throw error;
}

async function guardRisk(page) {
  const body = await page.locator("body").innerText().catch(() => "");
  if (/扫码登录|手机号登录|密码登录|登录后发布/.test(body) || /login|passport/i.test(page.url())) {
    throw new Error("抖音独立浏览器尚未登录，请在弹出的抖音工作区人工登录一次后重试；原任务可直接恢复，不会重复创建");
  }
  if (/验证码|账号存在风险|身份验证|安全验证|异常操作/.test(body)) {
    throw new Error("抖音出现验证码、账号风险或身份验证，请在独立工作区处理后重试；系统不会绕过验证或重复提交");
  }
  const currentUrl = page.url();
  // 发布成功后抖音会跳到 content 下的不同成功/管理子路由。这里只允许
  // creator-micro/content 工作区，既避免把正常成功页误判为人工干扰，也阻止
  // 用户切到首页、数据中心等页面后自动化继续盲点。
  if (currentUrl.includes("creator.douyin.com") && !/creator-micro\/content(?:\/|$)/.test(currentUrl)) {
    throw new Error(`检测到抖音工作页被人工切换或改动，已安全暂停：${currentUrl}`);
  }
  return body;
}

async function locateVideoFileInput(page) {
  const inputs = page.locator('input[type="file"]');
  let fallback = null;
  for (let index = 0; index < await inputs.count(); index += 1) {
    const input = inputs.nth(index);
    const audit = await input.evaluate((element) => {
      let current = element;
      let nearby = "";
      for (let depth = 0; current && depth < 5; depth += 1, current = current.parentElement) {
        nearby += ` ${current.innerText || current.textContent || ""}`;
      }
      return {
        accept: element.getAttribute("accept") || "",
        nearby: nearby.replace(/\s+/g, " ").trim().slice(0, 600),
      };
    });
    // 旧编辑页通常仍有 3~5 个封面图片 input。只有 accept 明确为视频，或上传
    // 页面语义明确且不是图片 input 时，才允许作为成片上传控件。
    if (/video|\.mp4|\.mov|\.webm|\.mkv|\.avi|\.wmv|\.flv/i.test(audit.accept)) return input;
    const imageOnly = /image\//i.test(audit.accept) && !/video/i.test(audit.accept);
    if (!imageOnly && /点击上传|上传视频|拖入此区域|视频文件/i.test(audit.nearby) && !/上传封面|设置封面|图片/i.test(audit.nearby)) {
      fallback = fallback ?? input;
    }
  }
  return fallback;
}

async function setLocalVideoFile(page, input, filePath) {
  // connectOverCDP 下 Playwright 会尝试把大文件通过协议传输并限制为 50MB。
  // 给已精确识别的视频 input 临时打标，再让浏览器所在本机直接读取绝对路径。
  const marker = `data-starforge-video-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await input.evaluate((element, attribute) => element.setAttribute(attribute, "1"), marker);
  const session = await page.context().newCDPSession(page);
  try {
    const document = await session.send("DOM.getDocument", { depth: 1, pierce: true });
    const result = await session.send("DOM.querySelector", { nodeId: document.root.nodeId, selector: `[${marker}="1"]` });
    if (!result.nodeId) throw new Error("抖音视频文件输入控件在上传前已失效");
    await session.send("DOM.setFileInputFiles", { files: [resolve(filePath)], nodeId: result.nodeId });
  } finally {
    await session.detach().catch(() => {});
    await input.evaluate((element, attribute) => element.removeAttribute(attribute), marker).catch(() => {});
  }
  return { transport: "cdp-local-path", fileName: basename(filePath) };
}

async function dismissStaleEditorOverlay(page) {
  const overlay = page.locator(".dy-creator-content-modal-wrap").filter({ visible: true }).last();
  if (!(await visible(overlay))) return { appeared: false, action: null };
  const text = (await overlay.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  // 只关闭上一任务遗留的编辑弹窗，不触碰验证码、风控、确认发布等需要保留的弹窗。
  if (/验证码|账号风险|身份验证|安全验证|确认发布|定时发布/.test(text)) {
    throw new Error(`抖音上一工作页仍有不可自动关闭的确认或安全弹窗，已安全暂停：${text.slice(0, 180)}`);
  }
  if (!/设置.*封面|上传封面|封面预览|AI封面|裁剪封面/.test(text)) {
    throw new Error(`抖音上一工作页仍有未知弹窗，已安全暂停以避免误操作：${text.slice(0, 180)}`);
  }

  await page.keyboard.press("Escape").catch(() => {});
  await overlay.waitFor({ state: "hidden", timeout: 1500 }).catch(() => {});
  if (await visible(overlay)) {
    const cancel = overlay.getByText("取消", { exact: true }).filter({ visible: true }).last();
    if (!(await visible(cancel))) throw new Error("抖音上一任务遗留封面弹窗，但没有找到“取消”按钮");
    // 某些封面生成遮罩会暂时拦截 Playwright 的常规点击；取消是关闭旧编辑态的
    // 无副作用动作，因此在弹窗内部精确命中后调用 DOM click。
    await cancel.evaluate((element) => element.click());
    await overlay.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  }
  if (await visible(overlay)) throw new Error("抖音上一任务遗留封面弹窗未能关闭，已停止以避免串用旧稿件");
  return { appeared: true, action: "取消旧封面编辑" };
}

async function dismissPreviousDraftPrompt(page) {
  const notice = page.getByText(/还有上次未发布的视频，是否继续编辑/).filter({ visible: true }).first();
  if (!(await visible(notice))) return { appeared: false, action: null };
  const abandon = page.getByText("放弃", { exact: true }).filter({ visible: true }).last();
  if (!(await visible(abandon))) throw new Error("抖音检测到上一条未发布视频，但没有找到“放弃”初始化按钮");
  await abandon.click();
  await notice.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  if (await visible(notice)) throw new Error("抖音上一条未发布视频未能放弃，已停止以避免串用旧稿件");
  return { appeared: true, action: "放弃上一条未发布视频" };
}

async function openVideoPublishWorkspace(page) {
  // 抖音当前真实入口是左上角“作品发布”：点击后直接进入视频上传页，没有
  // 第二层“发布视频”菜单。禁止先反复 goto/reload 视频管理页，也禁止再点页面
  // 中其它同名文本。
  if (!page.url().includes("creator.douyin.com/creator-micro/content")) {
    await page.goto(manageUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await guardRisk(page);
  const staleOverlay = await dismissStaleEditorOverlay(page);

  let publishEntry = null;
  const entryDeadline = Date.now() + 30_000;
  while (Date.now() < entryDeadline) {
    await guardRisk(page);
    const candidates = [
      page.locator("#douyin-creator-master-side-upload").filter({ visible: true }).first(),
      page.getByRole("button", { name: "作品发布", exact: true }).filter({ visible: true }).first(),
      page.getByText("作品发布", { exact: true }).filter({ visible: true }).first(),
    ];
    for (const candidate of candidates) {
      if (await visible(candidate)) { publishEntry = candidate; break; }
    }
    if (publishEntry) break;
    await page.waitForTimeout(250);
  }
  if (!publishEntry) throw new Error(`抖音当前页面左上角没有找到“作品发布”入口：${page.url()}`);

  const beforeUrl = page.url();
  await publishEntry.click();
  const inputDeadline = Date.now() + 45_000;
  let staleDraftPrompt = { appeared: false, action: null };
  while (Date.now() < inputDeadline) {
    await guardRisk(page);
    if (!staleDraftPrompt.appeared) staleDraftPrompt = await dismissPreviousDraftPrompt(page);
    const input = await locateVideoFileInput(page);
    if (input) {
      return {
        input,
        initializedFromEntry: true,
        entryText: "作品发布",
        beforeUrl,
        uploadUrl: page.url(),
        staleOverlay,
        staleDraftPrompt,
      };
    }
    await page.waitForTimeout(250);
  }
  const inputAudit = await page.locator('input[type="file"]').evaluateAll((elements) => elements.map((element) => ({
    accept: element.getAttribute("accept") || "",
    className: String(element.className || ""),
  }))).catch(() => []);
  throw new Error(`点击左上角“作品发布”后 45 秒仍未进入视频上传页：${page.url()}；文件控件：${JSON.stringify(inputAudit)}`);
}

async function waitForPublishForm(page) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await guardRisk(page);
    const title = page.locator('input[placeholder="填写作品标题，为作品获得更多流量"]');
    if (await visible(title)) return;
    await page.waitForTimeout(1000);
  }
  throw new Error(`抖音上传后 120 秒仍未显示发布表单：${page.url()}`);
}

async function waitForVideoReady(page) {
  const deadline = Date.now() + 30 * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    last = await guardRisk(page);
    if (/上传失败|上传出错|上传异常|转码失败/.test(last)) throw new Error("抖音视频上传或处理失败");
    const uploading = /上传过程中请不要删除\/移动文件|剩余时间：|取消上传/.test(last);
    const processing = /视频处理中|正在处理视频|正在转码/.test(last);
    if (!uploading && !processing && await visible(page.getByRole("button", { name: "发布", exact: true }))) {
      await page.waitForTimeout(1200);
      return;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`抖音视频在 30 分钟内没有完成上传处理：${last.replace(/\s+/g, " ").slice(-240)}`);
}

function localDateTime(value) {
  const date = new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) throw new Error(`抖音定时发布时间无效：${value}`);
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function selectCheckOption(page, label) {
  const checkbox = page.getByRole("checkbox", { name: label, exact: true }).first();
  await checkbox.waitFor({ state: "visible", timeout: 10000 });
  if (!(await checkbox.isChecked())) await checkbox.click();
  if (!(await checkbox.isChecked())) throw new Error(`抖音选项“${label}”未保持选中`);
}

async function comparePlatformCover(page, localPath, remoteUrl) {
  const mime = /\.png$/i.test(localPath) ? "image/png" : "image/jpeg";
  const localDataUrl = `data:${mime};base64,${readFileSync(localPath).toString("base64")}`;
  let remoteSource = remoteUrl;
  if (/^https?:/i.test(remoteUrl)) {
    const response = await page.context().request.get(remoteUrl);
    if (!response.ok()) throw new Error(`抖音封面回读失败：HTTP ${response.status()}`);
    remoteSource = `data:${response.headers()["content-type"] || "image/jpeg"};base64,${(await response.body()).toString("base64")}`;
  }
  return page.evaluate(async ({ localSource, platformSource }) => {
    const load = (source) => new Promise((resolveImage, reject) => {
      const image = new Image(); image.onload = () => resolveImage(image); image.onerror = reject; image.src = source;
    });
    const [localImage, platformImage] = await Promise.all([load(localSource), load(platformSource)]);
    const canvas = document.createElement("canvas"); canvas.width = 64; canvas.height = 64;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const sample = (image) => {
      context.clearRect(0, 0, 64, 64);
      context.drawImage(image, 0, 0, 64, 64);
      const pixels = context.getImageData(0, 0, 64, 64).data;
      const grayscale = new Float64Array(64 * 64);
      for (let index = 0; index < grayscale.length; index += 1) {
        const offset = index * 4;
        grayscale[index] = pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114;
      }
      return { pixels, grayscale };
    };
    const local = sample(localImage);
    const platform = sample(platformImage);
    let error = 0;
    for (let index = 0; index < local.pixels.length; index += 4) {
      error += Math.abs(local.pixels[index] - platform.pixels[index]);
      error += Math.abs(local.pixels[index + 1] - platform.pixels[index + 1]);
      error += Math.abs(local.pixels[index + 2] - platform.pixels[index + 2]);
    }
    const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const localMean = mean(local.grayscale);
    const platformMean = mean(platform.grayscale);
    let numerator = 0;
    let localVariance = 0;
    let platformVariance = 0;
    for (let index = 0; index < local.grayscale.length; index += 1) {
      const left = local.grayscale[index] - localMean;
      const right = platform.grayscale[index] - platformMean;
      numerator += left * right;
      localVariance += left * left;
      platformVariance += right * right;
    }
    const normalizedCorrelation = numerator / Math.sqrt(Math.max(1, localVariance * platformVariance));
    const differenceHash = (values) => {
      const bits = [];
      for (let y = 0; y < 8; y += 1) {
        const row = Math.round((y + 0.5) * 8 - 0.5);
        for (let x = 0; x < 8; x += 1) {
          const leftColumn = Math.round((x + 0.5) * 64 / 9 - 0.5);
          const rightColumn = Math.round((x + 1.5) * 64 / 9 - 0.5);
          bits.push(values[row * 64 + leftColumn] > values[row * 64 + rightColumn] ? 1 : 0);
        }
      }
      return bits;
    };
    const localHash = differenceHash(local.grayscale);
    const platformHash = differenceHash(platform.grayscale);
    let equalBits = 0;
    for (let index = 0; index < localHash.length; index += 1) if (localHash[index] === platformHash[index]) equalBits += 1;
    return {
      similarity: 1 - error / (64 * 64 * 3 * 255),
      normalizedCorrelation,
      hashSimilarity: equalBits / localHash.length,
      localSize: `${localImage.naturalWidth}x${localImage.naturalHeight}`,
      platformSize: `${platformImage.naturalWidth}x${platformImage.naturalHeight}`,
    };
  }, { localSource: localDataUrl, platformSource: remoteSource });
}

function platformCoverMatches(comparison) {
  return comparison.normalizedCorrelation >= 0.88 && comparison.hashSimilarity >= 0.78;
}

async function uploadCover(page, task) {
  const coverPath = String(task.coverPath || task.cover?.path || "");
  if (!coverPath || !existsSync(coverPath)) throw new Error(`抖音 3:4 正式封面不存在：${coverPath || "任务未绑定封面"}`);
  const verticalCard = page.locator(".coverControl-CjlzqC").filter({ hasText: "竖封面3:4" }).first();
  await verticalCard.waitFor({ state: "visible", timeout: 240000 });
  const previousRemoteUrl = await verticalCard.locator("img").first().getAttribute("src").catch(() => null);
  await verticalCard.locator(".cover-Jg3T4p").click();
  await page.getByText("竖封面预览（3:4）", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
  const coverDialog = page.getByRole("dialog").filter({ hasText: "设置竖封面" }).last();
  await coverDialog.waitFor({ state: "visible", timeout: 10000 });
  const coverInputs = coverDialog.locator("input.semi-upload-hidden-input");
  const coverInputCount = await coverInputs.count();
  if (coverInputCount < 2) throw new Error(`抖音封面弹窗结构异常：只找到 ${coverInputCount} 个封面文件输入控件`);
  // 弹窗中第一个上传控件属于“AI 封面生成参考图”，最后一个才是“上传封面”。
  // 必须把正式海报交给后者，否则页面看似上传成功，最终仍会保存视频默认帧。
  await coverInputs.last().setInputFiles(resolve(coverPath));
  const done = page.getByRole("button", { name: "完成", exact: true }).last();
  await done.waitFor({ state: "visible", timeout: 10000 });
  const deadline = Date.now() + 120000;
  while (await done.isDisabled().catch(() => true)) {
    if (Date.now() > deadline) throw new Error("抖音封面检测超过 120 秒仍未完成");
    await page.waitForTimeout(1000);
  }
  await done.click();
  const skipLandscape = page.getByRole("button", { name: "暂不设置", exact: true });
  if (await skipLandscape.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false)) await skipLandscape.click();
  await page.getByText("竖封面预览（3:4）", { exact: true }).waitFor({ state: "hidden", timeout: 120000 });
  await page.waitForTimeout(800);
  const coverImage = verticalCard.locator("img").first();
  let remoteUrl = await coverImage.getAttribute("src");
  if (!remoteUrl) throw new Error("抖音封面保存后没有返回可复核的封面地址");
  const changedDeadline = Date.now() + 30000;
  while (previousRemoteUrl && remoteUrl === previousRemoteUrl && Date.now() < changedDeadline) {
    await page.waitForTimeout(500);
    remoteUrl = await coverImage.getAttribute("src");
  }
  const comparison = await comparePlatformCover(page, coverPath, remoteUrl);
  if (!platformCoverMatches(comparison)) {
    throw new Error(
      `抖音实际保存封面与本集正式封面不一致：结构相关度 ${(comparison.normalizedCorrelation * 100).toFixed(1)}%，` +
      `感知哈希 ${(comparison.hashSimilarity * 100).toFixed(1)}%，像素相似度 ${(comparison.similarity * 100).toFixed(1)}%`,
    );
  }
  return { coverPath, coverFileName: task.cover?.fileName || basename(coverPath), coverRatio: "3:4", remoteUrl, ...comparison };
}

async function fillMetadata(page, task) {
  const titleValue = String(task.title || "").slice(0, 30);
  const descriptionValue = String(task.description || "").trim();
  const hashtags = (task.hashtags || []).map((tag) => String(tag).replace(/^#/, "").trim()).filter(Boolean);
  const title = page.locator('input[placeholder="填写作品标题，为作品获得更多流量"]');
  await title.fill(titleValue);
  const editor = page.locator('[data-slate-editor="true"][contenteditable="true"]');
  await editor.waitFor({ state: "visible", timeout: 30000 });
  await editor.fill(descriptionValue);
  const hashtagAudit = [];
  // 抖音话题是 Slate 的结构化 mention，不能把“#话题”当普通文本整段粘贴。
  // 逐个输入、等待平台候选并选择第一项，完成后再核对 data-mention 节点。
  for (let hashtagIndex = 0; hashtagIndex < hashtags.length; hashtagIndex += 1) {
    const hashtag = hashtags[hashtagIndex];
    // 结构化 mention 后用普通 End 键可能仍落在上一个不可编辑节点。直接用
    // Selection API 把光标固定到 Slate 末尾，再通过键盘逐字输入当前话题。
    await editor.evaluate((element) => {
      element.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.type(` #${hashtag}`);
    const firstSuggestion = page.locator('.mention-suggest-mount-dom:visible [class*="mention-suggest-item-container"]').first();
    const suggestionDeadline = Date.now() + 15000;
    let suggestionText = "";
    while (Date.now() < suggestionDeadline) {
      if (await visible(firstSuggestion)) {
        suggestionText = String(await firstSuggestion.locator('[class*="tag-hash-view-name"]').first().textContent().catch(() => "")).replace(/\s+/g, "");
        if (suggestionText.includes(hashtag.replace(/\s+/g, ""))) {
          await page.waitForTimeout(220);
          const stableText = String(await firstSuggestion.locator('[class*="tag-hash-view-name"]').first().textContent().catch(() => "")).replace(/\s+/g, "");
          if (stableText.includes(hashtag.replace(/\s+/g, ""))) { suggestionText = stableText; break; }
        }
      }
      await page.waitForTimeout(120);
    }
    // 页面会先短暂展示“集名”等旧推荐词，再异步替换为刚输入的话题。
    // 必须等第一项确实变成当前话题后再点，避免把旧推荐词写入简介。
    if (!suggestionText.includes(hashtag.replace(/\s+/g, ""))) {
      throw new Error(`抖音话题“#${hashtag}”在 15 秒内未出现匹配的第一候选；当前第一项：${suggestionText || "空"}`);
    }
    await firstSuggestion.click();
    const mentionDeadline = Date.now() + 5000;
    while (Date.now() < mentionDeadline && await editor.locator('[data-mention="#"]').count() < hashtagIndex + 1) {
      await page.waitForTimeout(100);
    }
    const selectedMention = String((await editor.locator('[data-mention="#"]').nth(hashtagIndex).innerText().catch(() => ""))).replace(/[\s#]/g, "");
    if (!selectedMention.includes(hashtag.replace(/\s+/g, ""))) {
      throw new Error(`抖音话题“#${hashtag}”结构化选择异常：平台实际选中“#${selectedMention || "空"}”`);
    }
    hashtagAudit.push({ requested: `#${hashtag}`, selected: `#${selectedMention}` });
  }
  // 选择最后一个候选后正常应已收起；Escape 只用于关闭偶发残留浮层。
  await editor.press("Escape").catch(() => {});
  await page.getByText("基础信息", { exact: true }).first().click({ force: true }).catch(() => {});
  await page.waitForTimeout(250);
  if ((await title.inputValue()).trim() !== titleValue) throw new Error("抖音标题回读不一致");
  const actualBody = (await editor.innerText()).replace(/\u200b/g, "").trim();
  const mentionTexts = await editor.locator('[data-mention="#"]').allInnerTexts();
  if (
    !actualBody.includes(descriptionValue)
    || mentionTexts.length !== hashtags.length
    || hashtagAudit.length !== hashtags.length
  ) {
    throw new Error(`抖音简介或话题回读不一致：${actualBody.slice(0, 240)}`);
  }
  return { title: titleValue, description: descriptionValue, hashtags, platformBody: actualBody, structuredHashtags: mentionTexts, hashtagAudit };
}

function episodeNumber(code) {
  const match = String(code || "").match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

async function configureCollection(page, task) {
  const collectionPolicy = task.platformOptions?.collectionPolicy === "omit" ? "omit" : "required";
  if (collectionPolicy === "omit") {
    return { collectionName: null, collectionEpisode: null, collectionPolicy, collectionDeferred: true };
  }
  if (!task.collectionName) return { collectionName: null, collectionEpisode: null };
  const current = page.getByText(task.collectionName, { exact: true }).last();
  if (!(await visible(current))) {
    await page.getByText("请选择合集", { exact: true }).click();
    const option = page.getByRole("option").filter({ hasText: task.collectionName }).last();
    await option.waitFor({ state: "visible", timeout: 10000 });
    await option.click();
  }
  const number = episodeNumber(task.episodeCode);
  if (number) {
    const currentEpisode = page.getByText(/^第\d+集$/).first();
    await currentEpisode.waitFor({ state: "visible", timeout: 10000 });
    if ((await currentEpisode.innerText()).trim() !== `第${number}集`) {
      await currentEpisode.click();
      const option = page.getByRole("option", { name: `第${number}集`, exact: true });
      const optionVisible = await option.waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
      if (!optionVisible) {
        const available = await page.getByRole("option").allInnerTexts().catch(() => []);
        const availableEpisodes = [...new Set(available.map((item) => item.trim()).filter((item) => /^第\d+集$/.test(item)))];
        throw new Error(
          `抖音合集集数不可用：需要第${number}集，当前可选${availableEpisodes.length ? availableEpisodes.join("、") : "列表为空"}。`
          + "任务已停在可恢复状态且未点击发布；如确需先发后补，请在发行中心明确选择“不加入合集”。",
        );
      }
      await option.click();
    }
  }
  if (!(await visible(page.getByText(task.collectionName, { exact: true }).last()))) throw new Error(`抖音合集“${task.collectionName}”未选中`);
  return { collectionName: task.collectionName, collectionEpisode: number ? `第${number}集` : null, collectionPolicy };
}

async function configureDeclaration(page) {
  const selected = page.getByText("内容由AI生成", { exact: true }).first();
  if (!(await visible(selected))) {
    await page.getByText("请选择自主声明", { exact: true }).click();
    const radio = page.getByRole("radio", { name: "内容由AI生成", exact: true });
    await radio.waitFor({ state: "visible", timeout: 10000 });
    await radio.click();
    const confirm = page.getByRole("button", { name: "确定", exact: true }).last();
    await confirm.click();
  }
  if (!(await visible(page.getByText("内容由AI生成", { exact: true }).first()))) throw new Error("抖音 AI 生成内容声明未生效");
  // 当前抖音网页的“自主声明”为单选，无法再同时选第二项“原创”。系统保留
  // 项目的 #原创 标签，并把真实平台声明值写入审计，绝不伪报双重勾选。
  return { aiDisclosure: "内容由AI生成", originalDeclaration: "平台无独立原创勾选项；保留项目原创标签" };
}

async function configurePublishing(page, task) {
  await selectCheckOption(page, "不同时发布");
  const visibility = task.visibility === "private" ? "仅自己可见" : task.visibility === "friends" ? "好友可见" : "公开";
  await selectCheckOption(page, visibility);
  await selectCheckOption(page, task.interaction?.allowDownload === false ? "不允许" : "允许");
  const scheduled = task.publishMode === "scheduled";
  await selectCheckOption(page, scheduled ? "定时发布" : "立即发布");
  let actualScheduled = null;
  if (scheduled) {
    const input = page.locator('input[placeholder="日期和时间"]');
    await input.waitFor({ state: "visible", timeout: 10000 });
    const expected = localDateTime(task.scheduledAt);
    await input.fill(expected);
    await input.press("Enter").catch(() => {});
    await page.getByText("发布时间", { exact: true }).click({ force: true });
    await page.waitForTimeout(350);
    actualScheduled = (await input.inputValue()).trim();
    if (actualScheduled !== expected) throw new Error(`抖音定时发布时间设置失败：期望 ${expected}，页面显示 ${actualScheduled || "空白"}`);
  }
  return { simultaneousPublish: "不同时发布", visibility, download: task.interaction?.allowDownload === false ? "不允许" : "允许", timing: scheduled ? "定时发布" : "立即发布", scheduledAt: actualScheduled };
}

async function waitForSubmitReady(page, timeoutMs = 8 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  let state = {};
  while (Date.now() < deadline) {
    await guardRisk(page);
    const button = page.getByRole("button", { name: "发布", exact: true }).last();
    if (await visible(button)) {
      state = await button.evaluate((element) => ({ disabled: Boolean(element.disabled), ariaDisabled: element.getAttribute("aria-disabled"), className: element.className }));
      if (!state.disabled && state.ariaDisabled !== "true" && !/(?:^|\s)(?:disabled|is-disabled)(?:\s|$)/.test(state.className || "")) return button;
    }
    await page.waitForTimeout(1000);
  }
  const hints = await page.locator('[class*="error"]:visible, .semi-form-field-error-message:visible').allInnerTexts().catch(() => []);
  throw new Error(`抖音发布控件等待 ${Math.round(timeoutMs / 1000)} 秒后仍未就绪：${JSON.stringify({ ...state, validationHints: hints.slice(0, 8) })}`);
}

async function captureEvidence(page, suffix) {
  const outputDir = resolve("logs", "distribution"); mkdirSync(outputDir, { recursive: true });
  const path = join(outputDir, `${taskId}-douyin-${suffix}.png`);
  const session = await page.context().newCDPSession(page);
  try {
    const shot = await session.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
    writeFileSync(path, Buffer.from(shot.data, "base64"));
    return path;
  } finally { await session.detach().catch(() => {}); }
}

async function prepare(page, task) {
  if (task.browser?.submitClickedAt) {
    // 服务恰好在点击提交后中断时，绝不重新上传或再次点击发布。先恢复到
    // publishing 状态，再只读核对作品管理页。
    await action("prepared", { worker: "douyin-cdp-v2", workerVersion: 2, resumedAfterSubmit: true, coverUploaded: true });
    await action("confirm-publish", { worker: "douyin-cdp-v2", workerVersion: 2, resumedAfterSubmit: true });
    const publishingTask = await action("publishing", { worker: "douyin-cdp-v2", workerVersion: 2, resumedAfterSubmit: true, submitClickedAt: task.browser.submitClickedAt });
    return reconcile(page, publishingTask, true);
  }
  await action("preparing", { worker: "douyin-cdp-v2", workerVersion: 2 });
  const mediaPath = String(task.media?.outputPath || "");
  if (!mediaPath || !existsSync(mediaPath)) throw new Error(`抖音发行字幕成片不存在：${mediaPath || "未记录路径"}`);
  let body = await guardRisk(page);
  const mediaName = String(task.media?.fileName || basename(mediaPath));
  const titleInput = page.locator('input[placeholder="填写作品标题，为作品获得更多流量"]');
  const existingTitle = await titleInput.inputValue().catch(() => "");
  const existingBody = await page.locator('[data-slate-editor="true"][contenteditable="true"]').innerText().catch(() => "");
  // 上传卡片会把长文件名截断，不能再用可见文件名判断是否为同一任务；改用
  // 当前页面已经写入并独立保存的标题 + 本集描述双重匹配，避免失败恢复时重复上传。
  const resumable = task.browser?.forceFreshUpload !== true
    && page.url().includes("creator-micro/content/post/video")
    && existingTitle.trim() === String(task.title || "").slice(0, 30)
    && existingBody.replace(/\u200b/g, "").includes(String(task.description || "").trim());
  let workspaceInitialization = {
    initializedFromEntry: false,
    route: "同任务编辑页恢复",
    beforeUrl: page.url(),
    uploadUrl: page.url(),
  };
  if (!resumable) {
    const workspace = await openVideoPublishWorkspace(page);
    workspaceInitialization = { ...workspace, route: "左上角作品发布直达" };
    body = await guardRisk(page);
    const fileInput = workspace.input ?? await locateVideoFileInput(page);
    if (!fileInput) throw new Error("进入抖音视频上传页后没有找到视频文件控件");
    workspaceInitialization.fileTransport = await setLocalVideoFile(page, fileInput, mediaPath);
  }
  await waitForPublishForm(page);
  const metadata = await fillMetadata(page, task);
  const cover = await uploadCover(page, task);
  const collection = await configureCollection(page, task);
  const declaration = await configureDeclaration(page);
  const publishing = await configurePublishing(page, task);
  await waitForVideoReady(page);
  await waitForSubmitReady(page);
  const screenshotPath = await captureEvidence(page, "prepared").catch(() => null);
  await action("prepared", {
    worker: "douyin-cdp-v2", workerVersion: 2, pageUrl: page.url(), forceFreshUpload: false, coverUploaded: true, cover, screenshotPath,
    workspaceInitialization,
    visibleAudit: { mediaFile: mediaName, mediaKind: "subtitle-burned", ...metadata, ...cover, ...collection, ...declaration, ...publishing },
  });
  const queued = await action("confirm-publish", { worker: "douyin-cdp-v2", workerVersion: 2, autoConfirmed: true });
  await publish(page, queued);
}

async function confirmFinalDialog(page) {
  const dialog = page.getByRole("dialog").last();
  if (!(await dialog.waitFor({ state: "visible", timeout: 2500 }).then(() => true).catch(() => false))) return false;
  const body = await dialog.innerText().catch(() => "");
  if (/验证码|账号风险|身份验证|安全验证/.test(body)) throw new Error(`抖音要求人工安全验证：${body.slice(0, 200)}`);
  const confirm = dialog.getByRole("button", { name: /^(确认发布|确认|确定|继续发布)$/ }).last();
  if (await visible(confirm)) {
    await assertTaskNotCancelled("确认发布");
    await confirm.click();
    return true;
  }
  return false;
}

async function publish(page, task) {
  if (task.browser?.submitClickedAt) return reconcile(page, task, true);
  const submitClickedAt = new Date().toISOString();
  await action("publishing", { worker: "douyin-cdp-v2", workerVersion: 2, submitAttemptId: task.id, submitClickedAt });
  const button = await waitForSubmitReady(page);
  await assertTaskNotCancelled("点击发布");
  await button.click();
  await confirmFinalDialog(page);
  const deadline = Date.now() + 90_000;
  let body = "";
  while (Date.now() < deadline) {
    body = await guardRisk(page);
    if (/发布成功|已发布|作品管理|发布完成|定时发布成功/.test(body) || /content\/manage|publish-success/.test(page.url())) break;
    if (/发布失败|提交失败/.test(body)) throw new Error(`抖音返回发布失败：${body.slice(-300)}`);
    await page.waitForTimeout(1000);
  }
  if (Date.now() >= deadline) throw new Error("抖音已点击发布但 90 秒内未识别成功回执；已记录提交标记，禁止自动重复点击");
  await reconcile(page, await getTask(), true);
}

function nextCheckAt(task) {
  const scheduled = Date.parse(String(task.scheduledAt || ""));
  return new Date(Math.max(Date.now() + 60_000, Number.isFinite(scheduled) ? scheduled : 0)).toISOString();
}

async function reconcile(page, task, afterSubmit = false) {
  if (task.status !== "reconciling") {
    if (task.status === "publishing" || task.status === "failed") {
      // 已点击提交的失败任务只能只读核对。failed 无法直接进入 reconciling，
      // 由人工/恢复动作转 queued_reconcile 后再执行；当前提交回合可直接读页面。
    } else if (task.status === "queued_reconcile") await action("reconciling", { worker: "douyin-cdp-v2", workerVersion: 2 });
  }
  if (!afterSubmit || !/content\/manage/.test(page.url())) await page.goto(manageUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  const needle = String(task.description || "").trim();
  // 刚提交后作品管理列表通常还会经历服务端入库与审核状态刷新。持续做只读
  // 核对，绝不因暂时未出现而重新点击发布。
  const deadline = Date.now() + (afterSubmit ? 600_000 : 120_000);
  const startedAt = Date.now();
  const refreshSchedule = afterSubmit ? [15_000, 45_000, 90_000, 180_000, 300_000, 420_000, 540_000] : [15_000, 35_000, 75_000];
  let refreshIndex = 0;
  let body = "";
  let index = -1;
  while (Date.now() < deadline) {
    // 前两分钟高频轮询快速命中；之后作品入库本来就慢，改用十秒级轮询，
    // 避免长时间只读核对把工作页刷得太频繁。
    await page.waitForTimeout(Date.now() - startedAt < 120_000 ? 1800 : 10_000);
    body = await guardRisk(page);
    index = body.indexOf(needle);
    if (index >= 0) break;
    // 作品入库存在延迟，但不需要每 1.8 秒刷新一次管理页。采用有限次数的
    // 阶梯刷新，避免用户看到页面持续闪烁，也避免核对任务干扰新的投稿入口。
    const elapsed = Date.now() - startedAt;
    if (refreshIndex < refreshSchedule.length && elapsed >= refreshSchedule[refreshIndex]) {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
      refreshIndex += 1;
    }
  }
  if (index < 0) throw new Error(`抖音作品管理页在只读核对时未找到“${needle}”；已保留提交标记，系统不会再次点击发布。作品可能仍在服务端入库：回到发行中心点“已在平台处理，核对状态”可再次只读核对，不需要重新发布`);
  const snippet = body.slice(Math.max(0, index - 120), index + 700);
  const postLink = await page.getByText(needle, { exact: false }).first().locator("xpath=ancestor::a[1]").getAttribute("href").catch(() => null);
  const platformPostUrl = postLink ? new URL(postLink, page.url()).href : page.url();
  const platformPostId = platformPostUrl.match(/(?:item|video|aweme)[_\/-]?(?:id)?[=\/-]([A-Za-z0-9_-]+)/i)?.[1] ?? null;
  const scheduled = /定时|待发布/.test(snippet) || task.publishMode === "scheduled" && Date.now() < Date.parse(String(task.scheduledAt || ""));
  const receiptScreenshotPath = await captureEvidence(page, scheduled ? "platform-scheduled" : "published").catch(() => null);
  const receipt = { worker: "douyin-cdp-v2", workerVersion: 2, remoteStatus: scheduled ? "待发布" : "已发布", platformPostUrl, platformPostId, receiptText: snippet, receiptScreenshotPath, reconciledAt: new Date().toISOString() };
  if (scheduled) await action("platform-scheduled", { ...receipt, scheduledText: localDateTime(task.scheduledAt), nextCheckAt: nextCheckAt(task) });
  else await action("published", receipt);
}

let browser;
try {
  const task = await getTask();
  browser = await playwright.chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? await browser.newContext();
  const pages = context.pages();
  const page = pages.find((candidate) => candidate.url().includes("creator.douyin.com")) ?? await context.newPage();
  if (task.status === "queued_prepare") await prepare(page, task);
  else if (task.status === "awaiting_confirmation") {
    const queued = await action("confirm-publish", { worker: "douyin-cdp-v2", workerVersion: 2, autoConfirmed: true, resumed: true });
    await publish(page, queued);
  } else if (task.status === "queued_publish") await publish(page, task);
  else if (task.status === "queued_reconcile") await reconcile(page, task);
  else throw new Error(`任务状态 ${task.status} 不需要抖音网页接管`);
  await browser.close();
} catch (error) {
  try { await browser?.close(); } catch {}
  const latest = await getTask().catch(() => null);
  if (latest?.status === "cancelled") console.log(`[抖音发行 ${taskId}] 任务已取消，接管安全结束`);
  else await safeFail(error);
}

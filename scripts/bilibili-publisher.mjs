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
const cdpUrl = String(options.cdpUrl || "http://127.0.0.1:9360");
const uploadUrl = "https://member.bilibili.com/platform/upload/video/frame";
const manageUrl = "https://member.bilibili.com/platform/upload-manager/article";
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
  if (!response.ok || payload?.ok === false) throw new Error(`${init?.method || "GET"} ${path} -> ${response.status}: ${JSON.stringify(payload).slice(0, 1200)}`);
  return payload;
}

const getTask = async () => (await request(`/api/distribution/tasks/${encodeURIComponent(taskId)}`)).task;
const action = async (name, detail = {}) => (await request(`/api/distribution/tasks/${encodeURIComponent(taskId)}/actions/${name}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(detail),
})).task;

async function assertTaskNotCancelled(stage) {
  const latest = await getTask();
  if (latest.status === "cancelled") throw new Error(`哔哩哔哩发行任务已取消，停止${stage}`);
  return latest;
}
const visible = (locator) => locator.isVisible().catch(() => false);

async function safeFail(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = /尚未登录|扫码登录|密码登录|登录后/.test(message) ? "BILIBILI_LOGIN_REQUIRED"
    : /验证码|账号风险|身份验证|安全验证|风控/.test(message) ? "BILIBILI_RISK_VERIFICATION_REQUIRED"
      : /工作页被改动|人工切换|人工干扰/.test(message) ? "BILIBILI_WORKSPACE_INTERRUPTED"
        : /双封面|4:3|16:9|等比例/.test(message) ? "BILIBILI_DUAL_COVER_INVALID"
          : /稿件管理页没有找到|提交标记或平台稿件编号/.test(message) ? "BILIBILI_RECEIPT_NOT_FOUND"
            : "BILIBILI_AUTOMATION_FAILED";
  try { await action("failed", { code, message }); } catch {}
  throw error;
}

async function guardRisk(page) {
  const body = await page.locator("body").innerText().catch(() => "");
  if (/扫码登录|密码登录|短信登录|登录后投稿|请先登录/.test(body) || /passport\.bilibili\.com|\/login/i.test(page.url())) {
    throw new Error("哔哩哔哩独立浏览器尚未登录，请在弹出的 B 站工作区人工登录一次后重试；原任务会原地恢复，不会重复创建");
  }
  if (/验证码|账号存在风险|身份验证|安全验证|异常操作|滑动验证/.test(body)) {
    throw new Error("哔哩哔哩出现验证码、账号风险或身份验证，请在独立工作区处理后重试；系统不会绕过验证或重复投稿");
  }
  const currentUrl = page.url();
  if (currentUrl.includes("member.bilibili.com") && !/platform\/(?:upload|upload-manager)(?:[\/?#]|$)/.test(currentUrl)) {
    throw new Error(`检测到哔哩哔哩工作页被人工切换或改动，已安全暂停：${currentUrl}`);
  }
  return body;
}

async function captureEvidence(page, suffix) {
  const outputDir = resolve("logs", "distribution");
  mkdirSync(outputDir, { recursive: true });
  const path = join(outputDir, `${taskId}-bilibili-${suffix}.png`);
  const session = await page.context().newCDPSession(page);
  try {
    const shot = await session.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
    writeFileSync(path, Buffer.from(shot.data, "base64"));
    return path;
  } finally { await session.detach().catch(() => {}); }
}

async function setLocalFileInput(page, locator, filePath) {
  const absolutePath = resolve(filePath);
  if (!existsSync(absolutePath)) throw new Error(`本机上传文件不存在：${absolutePath}`);
  // connectOverCDP 会被 Playwright 视为“远端浏览器”，locator.setInputFiles 对超过
  // 50MB 的文件会尝试跨连接传输并直接拒绝。这里给目标 input 加一次性标记，随后
  // 使用 Chrome DevTools Protocol 让同一台电脑上的 Chrome 直接读取磁盘路径。
  const marker = `starforge-${taskId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await locator.evaluate((element, value) => element.setAttribute("data-starforge-local-upload", value), marker);
  const session = await page.context().newCDPSession(page);
  try {
    const evaluated = await session.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(`[data-starforge-local-upload="${marker}"]`)})`,
      objectGroup: "starforge-local-upload",
      returnByValue: false,
    });
    const objectId = evaluated?.result?.objectId;
    if (!objectId) throw new Error("无法将网页上传控件映射到本机 Chrome，已停止上传");
    await session.send("DOM.setFileInputFiles", { objectId, files: [absolutePath] });
    const audit = await locator.evaluate((element) => {
      const input = /** @type {HTMLInputElement} */ (element);
      return Array.from(input.files || []).map((file) => ({ name: file.name, size: file.size, type: file.type }));
    });
    if (audit.length !== 1 || audit[0].name !== basename(absolutePath)) {
      throw new Error(`Chrome 本地文件挂载后回读不一致：${JSON.stringify(audit)}`);
    }
    return { transport: "cdp-local-path", file: audit[0] };
  } finally {
    await locator.evaluate((element) => element.removeAttribute("data-starforge-local-upload")).catch(() => {});
    await session.send("Runtime.releaseObjectGroup", { objectGroup: "starforge-local-upload" }).catch(() => {});
    await session.detach().catch(() => {});
  }
}

async function findVideoSubmissionEntry(page) {
  const candidates = [
    page.getByRole("link", { name: /^(视频投稿|视频)$/ }).filter({ visible: true }).first(),
    page.getByRole("menuitem", { name: /^(视频投稿|视频)$/ }).filter({ visible: true }).first(),
    page.getByRole("button", { name: /^(视频投稿|视频)$/ }).filter({ visible: true }).first(),
    page.locator('a[href*="/platform/upload/video"]:not([href*="interactive"])').filter({ visible: true }).first(),
    page.getByText(/^(视频投稿|视频)$/, { exact: true }).filter({ visible: true }).first(),
  ];
  for (const candidate of candidates) {
    if (await visible(candidate)) return candidate;
  }
  return null;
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
        nearby: nearby.replace(/\s+/g, " ").trim().slice(0, 500),
      };
    });
    if (/video|\.mp4|\.mov|\.flv|\.mkv|\.avi|\.wmv|\.webm/i.test(audit.accept)) return input;
    if (/上传视频|视频文件|点击上传|拖入此区域/i.test(audit.nearby) && !/封面|图片|头像/i.test(audit.nearby)) fallback = fallback ?? input;
  }
  return fallback;
}

async function dismissPreviousDraftPrompt(page) {
  const notice = page.getByText(/本地浏览器存在\s*\d+\s*个未提交的视频/).filter({ visible: true }).first();
  if (!(await visible(notice))) return { appeared: false, choice: null };
  const content = notice.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " content ")][1]');
  const decline = content.getByText("不用了", { exact: true }).filter({ visible: true }).first();
  if (!(await visible(decline))) {
    throw new Error("哔哩哔哩检测到上次未提交视频，但没有找到“不用了”初始化按钮；已停止以避免串用旧稿件");
  }
  await decline.click();
  await notice.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  if (await visible(notice)) throw new Error("哔哩哔哩上次未提交视频提示未能关闭，已停止以避免接管旧稿件");
  return { appeared: true, choice: "不用了" };
}

async function sameTaskUploadWorkspace(page, task, mediaPath) {
  if (!page.url().includes("member.bilibili.com/platform/upload/video")) return null;
  const input = await locateVideoFileInput(page);
  if (!input) return null;
  if (task.browser?.forceFreshUpload === true) return null;
  const body = await guardRisk(page);
  const fileName = basename(mediaPath);
  const mediaStem = fileName.replace(/\.[^.]+$/, "");
  const hasForm = /基本信息|基本设置|稿件标题|创作声明|选择分区|视频封面|添加封面/.test(body);
  const sameMedia = body.includes(fileName) || body.includes(mediaStem);
  return hasForm && sameMedia ? input : null;
}

async function openPublishWorkspace(page, task, mediaPath) {
  // B 站创作中心必须从左上角“投稿”入口进入，直接拼接 upload URL 在部分账号下
  // 只会加载外壳或旧编辑态。仅当页面明确显示当前任务的同一视频文件时才恢复；
  // 停在上一条任务编辑页、投稿结果页或稿件管理页时，一律重新走入口初始化。
  const resumableInput = await sameTaskUploadWorkspace(page, task, mediaPath);
  if (resumableInput) return { input: resumableInput, resumedSameTask: true, initializedFromEntry: false };

  await page.goto(manageUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await guardRisk(page);
  const entryCandidates = [
    page.locator(".nav-upload-btn.newApp").filter({ visible: true }).first(),
    page.locator("#nav_upload_btn").filter({ visible: true }).first(),
    page.getByRole("button", { name: "投稿", exact: true }).filter({ visible: true }).first(),
    page.getByRole("link", { name: "投稿", exact: true }).filter({ visible: true }).first(),
    page.getByText("投稿", { exact: true }).filter({ visible: true }).first(),
  ];
  let entry = null;
  const entryDeadline = Date.now() + 30_000;
  while (Date.now() < entryDeadline && !entry) {
    await guardRisk(page);
    for (const candidate of entryCandidates) {
      if (await visible(candidate)) { entry = candidate; break; }
    }
    if (!entry) await page.waitForTimeout(200);
  }
  if (!entry) throw new Error("哔哩哔哩创作中心左上角没有找到“投稿”按钮，已停止以避免误操作");
  // 真实入口是：点击左上角“投稿” -> 浮动菜单 -> “视频投稿”。不再依赖 hover，
  // 避免浏览器停在上一任务页面时菜单并未真正展开却误命中页面其它“视频”文字。
  await entry.click();
  let videoEntry = null;
  const typeDeadline = Date.now() + 15_000;
  while (Date.now() < typeDeadline) {
    await guardRisk(page);
    // 部分版本点击“投稿”会直接进入默认的“视频投稿”页，此时无需再次点击菜单，
    // 但仍必须以真正的视频文件 input 出现作为入口初始化成功依据。
    const directVideoInput = await locateVideoFileInput(page);
    if (page.url().includes("/platform/upload/video") && directVideoInput) {
      const staleDraftPrompt = await dismissPreviousDraftPrompt(page);
      return { input: directVideoInput, resumedSameTask: false, initializedFromEntry: true, staleDraftPrompt };
    }
    videoEntry = await findVideoSubmissionEntry(page);
    if (videoEntry) break;
    await page.waitForTimeout(200);
  }
  if (!videoEntry) {
    const choices = await page.locator('a:visible, [role="menuitem"]:visible').allInnerTexts().catch(() => []);
    throw new Error(`展开左上角“投稿”后没有找到“视频投稿”选项，已停止以避免进入错误投稿类型；可见入口：${JSON.stringify(choices.slice(0, 16))}`);
  }
  await videoEntry.click();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await guardRisk(page);
    const candidate = await locateVideoFileInput(page);
    if (/member\.bilibili\.com\/platform\/upload(?:[\/?#]|\/video)/.test(page.url()) && candidate) {
      const staleDraftPrompt = await dismissPreviousDraftPrompt(page);
      return { input: candidate, resumedSameTask: false, initializedFromEntry: true, staleDraftPrompt };
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`选择“视频投稿”后未进入视频上传页：${page.url()}`);
}

async function waitForUploadForm(page) {
  const deadline = Date.now() + 30 * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    last = await guardRisk(page);
    if (/上传失败|转码失败|视频处理失败|重新上传/.test(last)) throw new Error(`哔哩哔哩视频上传或处理失败：${last.slice(-260)}`);
    if (/基本信息|基本设置|稿件标题|创作声明|选择分区|视频封面|添加封面|信息填完后.*投稿/.test(last)) return;
    await page.waitForTimeout(1000);
  }
  throw new Error(`哔哩哔哩上传后 30 分钟仍未显示投稿表单：${last.slice(-260)}`);
}

async function fieldInventory(page) {
  return page.locator('input:not([type="file"]), textarea, [contenteditable="true"]').evaluateAll((nodes) => nodes.map((node, index) => {
    let parent = node;
    let nearby = "";
    for (let depth = 0; depth < 3 && parent; depth += 1, parent = parent.parentElement) {
      nearby += ` ${(parent.innerText || parent.textContent || "").slice(0, 240)}`;
    }
    const style = window.getComputedStyle(node);
    const bounds = node.getBoundingClientRect();
    return {
      index,
      tag: node.tagName,
      type: node.getAttribute("type") || "",
      placeholder: node.getAttribute("placeholder") || node.getAttribute("data-placeholder") || node.getAttribute("aria-label") || "",
      maxLength: node.getAttribute("maxlength") || "",
      nearby: nearby.replace(/\s+/g, " ").trim(),
      visible: style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) > 0 && bounds.width > 0 && bounds.height > 0,
    };
  }));
}

async function locateTextField(page, purpose) {
  const inventory = await fieldInventory(page);
  const rules = purpose === "title"
    ? [/稿件标题|视频标题|标题/, /title/i]
    : purpose === "description"
      ? [/简介|描述|更多的人能找到|稿件介绍/, /desc/i]
      : [/标签|tag|回车.*标签|输入.*标签/i];
  let best = null;
  for (const item of inventory) {
    if (!item.visible || item.type === "hidden") continue;
    const haystack = `${item.placeholder} ${item.nearby}`;
    let score = 0;
    if (rules.some((rule) => rule.test(item.placeholder))) score += 100;
    else if (rules.some((rule) => rule.test(haystack))) score += 20;
    if (purpose === "title" && item.tag === "INPUT") score += 8;
    if (purpose === "title" && Number(item.maxLength) >= 20 && Number(item.maxLength) <= 100) score += 5;
    if (purpose === "description" && (item.tag === "TEXTAREA" || item.tag === "DIV")) score += 12;
    if (purpose === "tags" && item.tag === "INPUT") score += 8;
    if (!best || score > best.score) best = { ...item, score };
  }
  if (!best || best.score < 20) throw new Error(`哔哩哔哩页面未找到${purpose === "title" ? "标题" : purpose === "description" ? "简介" : "标签"}输入控件：${JSON.stringify(inventory.slice(0, 12))}`);
  return page.locator('input:not([type="file"]), textarea, [contenteditable="true"]').nth(best.index);
}

async function fillMetadata(page, task) {
  const titleValue = String(task.title || "").trim().slice(0, 80);
  const descriptionValue = String(task.platformOptions?.synopsis || task.description || "").trim();
  const activityName = String(task.platformOptions?.activityName ?? task.platformOptions?.participatingTopic ?? "").trim();
  // 活动由页面下方的活动控件单独勾选，即使旧任务仍带着同名标签也必须在这里剔除。
  const hashtags = (task.hashtags || [])
    .map((tag) => String(tag).replace(/^#/, "").trim())
    .filter((tag) => tag && tag !== activityName && tag !== "影视未来星企划");
  if (!titleValue || !descriptionValue) throw new Error("哔哩哔哩标题或简介为空，不能投稿");
  const title = await locateTextField(page, "title");
  const description = await locateTextField(page, "description");
  await title.fill(titleValue);
  await description.fill(descriptionValue);
  const tagInput = await locateTextField(page, "tags");
  const tagContainer = tagInput.locator("xpath=ancestor::*[@id='tag-container'][1]");
  // B 站会根据视频内容自动塞入游戏类标签。先逐个移除不在项目配置中的标签，
  // 再补齐目标标签，避免把“沙盒游戏/演示/实况解说”等无关词带到正式稿件。
  for (let guard = 0; guard < 12; guard += 1) {
    const items = tagContainer.locator(".label-item-v2-container");
    const count = await items.count();
    let removed = false;
    for (let index = 0; index < count; index += 1) {
      const item = items.nth(index);
      const label = (await item.locator(".label-item-v2-content").innerText().catch(() => "")).trim();
      if (label && !hashtags.includes(label)) {
        await item.locator(".close").click();
        await page.waitForTimeout(120);
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }
  const selectedTags = [];
  for (const tag of hashtags) {
    const existing = tagContainer.locator(".label-item-v2-content").filter({ hasText: new RegExp(`^${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }).first();
    if (await visible(existing)) { selectedTags.push(tag); continue; }
    await tagInput.fill(tag);
    const suggestion = page.locator('[role="option"]:visible, [class*="suggest"]:visible li, [class*="recommend"]:visible [class*="item"]').filter({ hasText: tag }).first();
    if (await visible(suggestion)) await suggestion.click();
    else await tagInput.press("Enter");
    const tagDeadline = Date.now() + 3000;
    while (Date.now() < tagDeadline && !(await visible(existing))) await page.waitForTimeout(100);
    if (!(await visible(existing))) {
      // 不再用整页同名文字兜底：参与话题区可能也有完全相同的词，点击它不会
      // 新增标签，却会造成“看似成功”的假象。这里只认可标签容器里的胶囊项。
      throw new Error(`哔哩哔哩标签“${tag}”输入后没有进入标签容器`);
    }
    selectedTags.push(tag);
  }
  await tagInput.fill("").catch(() => {});
  const actualTags = (await tagContainer.locator(".label-item-v2-content").allInnerTexts()).map((tag) => tag.trim()).filter(Boolean);
  if (actualTags.length !== hashtags.length || hashtags.some((tag) => !actualTags.includes(tag))) {
    throw new Error(`哔哩哔哩标签回读不一致：期望 ${hashtags.join("、")}，页面显示 ${actualTags.join("、")}`);
  }
  const actualTitle = (await title.inputValue().catch(() => title.innerText())).trim();
  const actualDescription = (await description.inputValue().catch(() => description.innerText())).trim();
  if (actualTitle !== titleValue) throw new Error(`哔哩哔哩标题回读不一致：${actualTitle}`);
  if (!actualDescription.includes(descriptionValue)) throw new Error(`哔哩哔哩作品描述回读不一致：${actualDescription.slice(0, 200)}`);
  return { title: titleValue, description: descriptionValue, hashtags: selectedTags };
}

async function clickTextChoice(page, text, required = true) {
  const exact = page.getByText(text, { exact: true }).last();
  if (await visible(exact)) { await exact.click(); return true; }
  const fuzzy = page.getByText(text, { exact: false }).last();
  if (await visible(fuzzy)) { await fuzzy.click(); return true; }
  if (required) throw new Error(`哔哩哔哩页面没有找到选项“${text}”`);
  return false;
}

async function configurePartition(page, task) {
  const primary = String(task.platformOptions?.partitionPrimary || "影视").trim();
  const secondary = String(task.platformOptions?.partitionSecondary || "").trim();
  // 不能用整页文字判断：B 站会把所有分区选项保留在 DOM 中，且“分区”标题本身
  // 也可能被误点。必须限定到分区表单项，点击真正的 select-controller，并回读
  // select-item-cont 当前值。
  const section = page.locator(".video-human-type").filter({
    has: page.locator(".section-title-content-main", { hasText: /^\s*分区\s*$/ }),
  }).filter({ visible: true }).first();
  await section.waitFor({ state: "visible", timeout: 15000 });
  const controller = section.locator(".select-controller").filter({ visible: true }).first();
  const selected = section.locator(".select-item-cont").filter({ visible: true }).first();
  await controller.waitFor({ state: "visible", timeout: 15000 });

  const choose = async (value) => {
    const current = (await selected.innerText().catch(() => "")).trim();
    if (current === value) return current;
    await controller.click();
    const option = section.locator(`.human-type-list .drop-list-v2-item[title="${value.replace(/"/g, '\\"')}"]`).filter({ visible: true }).first();
    await option.waitFor({ state: "visible", timeout: 10000 }).catch(async () => {
      const visibleChoices = await section.locator(".human-type-list .drop-list-v2-item:visible").allInnerTexts().catch(() => []);
      throw new Error(`哔哩哔哩分区下拉框没有找到“${value}”；当前可选：${visibleChoices.join("、") || "空"}`);
    });
    await option.click();
    await page.waitForFunction(
      ({ selector, expected }) => String(document.querySelector(selector)?.textContent || "").trim() === expected,
      { selector: ".video-human-type .select-item-cont", expected: value },
      { timeout: 10000 },
    ).catch(() => {});
    return (await selected.innerText().catch(() => "")).trim();
  };

  const actualPrimary = await choose(primary);
  if (actualPrimary !== primary) throw new Error(`哔哩哔哩分区回读不一致：期望“${primary}”，页面显示“${actualPrimary || "空白"}”`);

  // 当前 B 站新版页只有一级分区；保留旧配置的二级字段，但仅当页面实际出现第二个
  // 分区选择器时才处理，避免把标签或活动误当成二级分区。
  if (secondary) {
    const secondController = section.locator(".select-controller").filter({ visible: true }).nth(1);
    if (await visible(secondController)) {
      await secondController.click();
      const secondOption = section.locator(`.drop-list-v2-item[title="${secondary.replace(/"/g, '\\"')}"]`).filter({ visible: true }).first();
      await secondOption.waitFor({ state: "visible", timeout: 10000 });
      await secondOption.click();
      const secondActual = (await section.locator(".select-item-cont").filter({ visible: true }).nth(1).innerText()).trim();
      if (secondActual !== secondary) throw new Error(`哔哩哔哩二级分区回读不一致：期望“${secondary}”，页面显示“${secondActual || "空白"}”`);
    }
  }
  return { partitionPrimary: primary, partitionSecondary: secondary, selectedText: actualPrimary };
}

async function configureOriginalityAndAi(page, task) {
  const creationStatement = String(task.platformOptions?.creationStatement || "含AI生成内容").trim();
  const selectInput = page.locator('input[placeholder*="创作声明"]').filter({ visible: true }).first();
  if (await visible(selectInput)) {
    if ((await selectInput.inputValue()).trim() !== creationStatement) {
      const option = page.getByText(creationStatement, { exact: true }).filter({ visible: true }).first();
      if (!(await visible(option))) await selectInput.click();
      await option.waitFor({ state: "visible", timeout: 10000 });
      await option.click();
    }
    const actual = (await selectInput.inputValue()).trim();
    if (actual !== creationStatement) throw new Error(`哔哩哔哩创作声明回读不一致：期望“${creationStatement}”，页面显示“${actual || "空白"}”`);
    return { creationStatement: actual };
  }
  // 兼容尚未更新的旧版投稿页。
  const opener = page.getByText(/请选择创作声明|创作声明/, { exact: false }).filter({ visible: true }).first();
  await opener.waitFor({ state: "visible", timeout: 15000 });
  await opener.click();
  await clickTextChoice(page, creationStatement);
  return { creationStatement };
}

async function activitySelectionState(locator) {
  return locator.evaluate((element) => {
    let current = element;
    const traces = [];
    for (let depth = 0; current && depth < 7; depth += 1, current = current.parentElement) {
      const className = String(current.className || "");
      const ariaChecked = current.getAttribute?.("aria-checked");
      const ariaPressed = current.getAttribute?.("aria-pressed");
      const input = current.matches?.('input[type="checkbox"], input[type="radio"]')
        ? current
        : current.querySelector?.('input[type="checkbox"], input[type="radio"]');
      traces.push({ tag: current.tagName, className, ariaChecked, ariaPressed, inputChecked: input ? Boolean(input.checked) : null });
      if (input?.checked || ariaChecked === "true" || ariaPressed === "true" || /(?:^|[\s_-])(selected|active|checked|chosen)(?:[\s_-]|$)/i.test(className)) {
        return { selected: true, traces };
      }
    }
    return { selected: false, traces };
  });
}

async function locateActivityControl(page, activityName) {
  const escaped = activityName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactPattern = new RegExp(`^\\s*${escaped}\\s*$`);
  // 当前 B 站投稿页的“参与话题”不是 checkbox：真正可点击节点是
  // .hot-tag-container，选中后类名变为 .hot-tag-container-selected。
  // 不可点击外层 .tag-topic-wrp；它虽然包含活动文字，却不会改变任何状态。
  const primary = page.locator('.tag-topic-list .hot-tag-container, .tag-topic-list [data-reporter-id]').filter({ hasText: exactPattern });
  for (let index = 0; index < await primary.count(); index += 1) {
    const candidate = primary.nth(index);
    if (!(await visible(candidate))) continue;
    const text = (await candidate.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (text === activityName) return candidate;
  }
  const candidates = page.locator('label, button, [role="checkbox"], [role="radio"], [aria-checked], [aria-pressed], [class*="activity"]').filter({ hasText: exactPattern });
  let best = null;
  for (let index = 0; index < await candidates.count(); index += 1) {
    const candidate = candidates.nth(index);
    if (!(await visible(candidate))) continue;
    const text = (await candidate.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (!text.includes(activityName)) continue;
    if (!best || text.length < best.text.length) best = { locator: candidate, text };
  }
  if (best) return best.locator;
  const exact = page.getByText(activityName, { exact: true }).filter({ visible: true });
  for (let index = 0; index < await exact.count(); index += 1) {
    const text = exact.nth(index);
    if (!(await visible(text))) continue;
    const card = text.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " hot-tag-container ")][1]');
    if (await visible(card)) return card;
  }
  return null;
}

async function selectedActivityEvidence(page, activityName) {
  const escaped = activityName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactPattern = new RegExp(`^\\s*${escaped}\\s*$`);
  const selectedCard = page.locator('.tag-topic-list .hot-tag-container-selected').filter({ hasText: exactPattern }).first();
  const cardSelected = await visible(selectedCard);
  // 选中活动后，B 站还会在标签容器内生成带 topic-icon 的活动胶囊。
  // 这不是项目配置中的普通标签，但可作为平台真实接收活动的第二份证据。
  const activityPill = page.locator('#tag-container .label-item-v2-container').filter({ hasText: exactPattern }).filter({ has: page.locator('.topic-icon') }).first();
  const pillSelected = await visible(activityPill);
  return { selected: cardSelected || pillSelected, cardSelected, pillSelected };
}

async function configureActivity(page, task) {
  // 兼容旧任务字段，但新任务只使用 activityName；活动绝不能写进普通标签容器。
  const activityName = String(task.platformOptions?.activityName ?? task.platformOptions?.participatingTopic ?? "").trim();
  if (!activityName) return { activityName: null, activitySelected: false, supported: false };
  let control = await locateActivityControl(page, activityName);
  if (!control) {
    const search = page.locator('input[placeholder*="活动"], input[placeholder*="话题"]').filter({ visible: true }).last();
    if (!(await visible(search))) throw new Error(`哔哩哔哩页面没有找到活动区域，无法勾选“${activityName}”`);
    await search.fill(activityName);
    await page.waitForTimeout(400);
    control = await locateActivityControl(page, activityName);
  }
  if (!control) throw new Error(`哔哩哔哩活动列表中没有找到“${activityName}”`);
  let state = await activitySelectionState(control);
  let evidence = await selectedActivityEvidence(page, activityName);
  if (!state.selected && !evidence.selected) {
    await control.click();
    const deadline = Date.now() + 4000;
    do {
      await page.waitForTimeout(120);
      control = await locateActivityControl(page, activityName);
      if (!control) continue;
      state = await activitySelectionState(control);
      evidence = await selectedActivityEvidence(page, activityName);
    } while (Date.now() < deadline && !state.selected && !evidence.selected);
  }
  if (!control) throw new Error(`勾选后无法重新定位哔哩哔哩活动“${activityName}”`);
  if (!state.selected && !evidence.selected) {
    throw new Error(`哔哩哔哩活动“${activityName}”点击后未检测到选中状态：${JSON.stringify({ traces: state.traces.slice(0, 5), evidence })}`);
  }
  return { activityName, activitySelected: true, supported: true, activityEvidence: evidence };
}

async function configureCollection(page, task) {
  const collection = String(task.collectionName || "").trim();
  if (!collection) return { collectionName: null, supported: false };
  const body = await page.locator("body").innerText();
  if (!/合集|系列|视频合集/.test(body)) return { collectionName: null, supported: false, reason: "当前账号投稿页未显示合集控件" };
  if (!body.includes(collection)) {
    const opener = page.getByText(/选择合集|请选择合集|添加合集/, { exact: false }).filter({ visible: true }).last();
    if (!(await visible(opener))) return { collectionName: null, supported: false, reason: "当前账号无可用合集入口" };
    await opener.click();
    await clickTextChoice(page, collection);
  }
  if (!(await page.locator("body").innerText()).includes(collection)) throw new Error(`哔哩哔哩合集“${collection}”未选中`);
  return { collectionName: collection, supported: true };
}

async function fileInputInventory(page) {
  return page.locator('input[type="file"]').evaluateAll((nodes) => nodes.map((node, index) => {
    let parent = node;
    let nearby = "";
    for (let depth = 0; depth < 7 && parent; depth += 1, parent = parent.parentElement) {
      nearby += ` ${(parent.innerText || parent.textContent || "").slice(0, 400)}`;
    }
    return { index, accept: node.getAttribute("accept") || "", nearby: nearby.replace(/\s+/g, " ").trim() };
  }));
}

async function ensureIndependentCovers(page) {
  const editor = page.locator(".cover-editor").filter({ visible: true }).last();
  const newSyncControls = editor.locator('.sync.ratio_4_3 input[type="checkbox"], .sync.ratio_16_9 input[type="checkbox"]');
  if (await newSyncControls.count() === 2) {
    const audit = [];
    for (const ratio of ["4:3", "16:9"]) {
      const className = ratio === "4:3" ? "ratio_4_3" : "ratio_16_9";
      const title = ratio === "4:3" ? "首页推荐封面" : "个人空间封面";
      const panel = editor.locator(".cover-editor-panel-canvas > div").filter({ hasText: title }).first();
      if (!(await visible(panel))) throw new Error(`哔哩哔哩双封面编辑器未显示 ${ratio} 配置面板`);
      if (!(await panel.evaluate((element) => element.classList.contains("active")))) {
        await panel.click();
        await page.waitForTimeout(200);
      }
      const checkbox = editor.locator(`.sync.${className} input[type="checkbox"]`).first();
      if (await checkbox.isChecked()) {
        const label = editor.locator(`.sync.${className} label.sync-checkbox`).first();
        await label.click();
        await page.waitForTimeout(150);
      }
      const checked = await checkbox.isChecked();
      if (checked) throw new Error(`哔哩哔哩 ${ratio} 封面的“双比例同步改动”仍处于开启状态`);
      audit.push({ ratio, checked: false });
    }
    return { controlText: "双比例同步改动", mode: "independent-when-unchecked", checked: false, controls: audit };
  }

  const phrases = [/去除.*等比例/, /取消.*等比例/, /不保持.*等比例/, /封面独立设置/];
  for (const phrase of phrases) {
    const checkbox = page.getByRole("checkbox", { name: phrase }).first();
    if (await visible(checkbox)) {
      if (!(await checkbox.isChecked())) await checkbox.click();
      if (!(await checkbox.isChecked())) throw new Error("哔哩哔哩“去除等比例关系”没有保持选中");
      return { controlText: await checkbox.getAttribute("aria-label").catch(() => "去除等比例关系"), checked: true };
    }
    const text = page.getByText(phrase, { exact: false }).last();
    if (await visible(text)) {
      await text.click();
      await page.waitForTimeout(250);
      const nearbyCheckbox = text.locator("xpath=ancestor::*[self::label or @role='checkbox' or contains(@class,'checkbox')][1]//input[@type='checkbox']").first();
      if (await nearbyCheckbox.count() && !(await nearbyCheckbox.isChecked())) throw new Error("哔哩哔哩“去除等比例关系”点击后仍未选中");
      return { controlText: await text.innerText(), checked: true };
    }
  }
  throw new Error("哔哩哔哩双封面编辑器未找到“去除等比例关系”控件；为避免两种比例互相覆盖，已停止投稿");
}

async function waitForCoverEditor(page) {
  if (await visible(page.locator(".cover-editor").last())) return;
  const body = await page.locator("body").innerText();
  if (/4:3/.test(body) && /16:9/.test(body) && /等比例/.test(body)) return;
  const coverSlot = page.locator(".cover .cover-img").first();
  const opener = await visible(coverSlot)
    ? coverSlot
    : page.getByText(/设置封面|封面设置|添加封面|上传封面|更换封面|编辑封面/, { exact: false }).filter({ visible: true }).last();
  await opener.waitFor({ state: "visible", timeout: 180000 });
  await opener.click();
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const text = await page.locator("body").innerText();
    if (/4:3/.test(text) && /16:9/.test(text)) return;
    await page.waitForTimeout(250);
  }
  throw new Error("哔哩哔哩封面编辑器打开后未显示 4:3 与 16:9 双封面区域");
}

async function activateCoverRatio(page, ratio) {
  const editor = page.locator(".cover-editor").filter({ visible: true }).last();
  const title = ratio === "4:3" ? "首页推荐封面" : "个人空间封面";
  const panel = editor.locator(".cover-editor-panel-canvas > div").filter({ hasText: title }).first();
  if (!(await visible(panel))) throw new Error(`哔哩哔哩双封面编辑器无法定位 ${ratio} 配置面板`);
  if (!(await panel.evaluate((element) => element.classList.contains("active")))) {
    await panel.click();
    await page.waitForTimeout(250);
  }
  if (!(await panel.evaluate((element) => element.classList.contains("active")))) {
    throw new Error(`哔哩哔哩 ${ratio} 封面面板点击后未激活`);
  }
  return panel;
}

async function uploadCoverToActiveRatio(page, ratio, filePath) {
  const editor = page.locator(".cover-editor").filter({ visible: true }).last();
  await activateCoverRatio(page, ratio);
  const input = editor.locator('input[type="file"][accept*="image"]').first();
  if (await input.count() !== 1) throw new Error(`哔哩哔哩新版双封面编辑器的图片上传控件数量异常：${await input.count()}`);
  const preview = ratio === "4:3"
    ? editor.locator(".cover-phone-view-home-video-img img").first()
    : editor.locator(".cover-phone-view-space-video-img img").first();
  const before = await preview.getAttribute("src").catch(() => null);
  const transport = await setLocalFileInput(page, input, filePath);
  const deadline = Date.now() + 30000;
  let previewAudit = null;
  while (Date.now() < deadline) {
    previewAudit = await preview.evaluate((image) => ({
      src: image.currentSrc || image.src || "",
      width: image.naturalWidth,
      height: image.naturalHeight,
    })).catch(() => null);
    if (previewAudit?.src && previewAudit.src !== before && previewAudit.width > 0 && previewAudit.height > 0) break;
    await page.waitForTimeout(250);
  }
  if (!previewAudit?.src || previewAudit.src === before) throw new Error(`哔哩哔哩 ${ratio} 封面上传后预览没有更新`);
  const actualRatio = previewAudit.width / previewAudit.height;
  const expectedRatio = ratio === "4:3" ? 4 / 3 : 16 / 9;
  if (Math.abs(actualRatio - expectedRatio) > 0.03) {
    throw new Error(`哔哩哔哩 ${ratio} 封面预览比例异常：${previewAudit.width}x${previewAudit.height}`);
  }
  return { inputAudit: { mode: "single-input-active-ratio", ratio, transport }, preview: previewAudit };
}

async function locateRatioFileInput(page, ratio, excluded = new Set()) {
  const inventory = await fileInputInventory(page);
  const imageInputs = inventory.filter((item) => /image|png|jpe?g|webp/i.test(item.accept) && !excluded.has(item.index));
  const exact = imageInputs.find((item) => item.nearby.includes(ratio));
  if (exact) return { locator: page.locator('input[type="file"]').nth(exact.index), index: exact.index, audit: exact };
  // 某些版本把比例标题和 input 分置在同一弹窗的兄弟节点，附近文本不会继承。
  // 只有恰好存在两个未使用的图片输入时才允许按视觉顺序映射，数量不明确就安全失败。
  if (imageInputs.length === (ratio === "4:3" ? 2 : 1)) {
    const fallback = imageInputs[0];
    return { locator: page.locator('input[type="file"]').nth(fallback.index), index: fallback.index, audit: { ...fallback, fallbackOrder: true } };
  }
  throw new Error(`哔哩哔哩双封面编辑器无法唯一定位 ${ratio} 上传控件：${JSON.stringify(imageInputs)}`);
}

async function uploadDualCovers(page, task) {
  const fourByThreePath = String(task.coverPath || task.cover?.path || "");
  const sixteenByNinePath = String(task.coverLandscapePath || task.coverLandscape?.path || "");
  if (!fourByThreePath || !existsSync(fourByThreePath)) throw new Error(`哔哩哔哩 4:3 正式封面不存在：${fourByThreePath || "任务未绑定封面"}`);
  if (!sixteenByNinePath || !existsSync(sixteenByNinePath)) throw new Error(`哔哩哔哩 16:9 正式封面不存在：${sixteenByNinePath || "任务未绑定封面"}`);
  if (task.cover?.requiredRatio !== "4:3" || !task.cover?.valid) throw new Error("哔哩哔哩 4:3 封面比例审计未通过");
  if (task.coverLandscape?.requiredRatio !== "16:9" || !task.coverLandscape?.valid) throw new Error("哔哩哔哩 16:9 封面比例审计未通过");
  await waitForCoverEditor(page);
  const independent = await ensureIndependentCovers(page);
  const editor = page.locator(".cover-editor").filter({ visible: true }).last();
  const newEditor = await editor.locator(".cover-editor-panel-canvas").count() > 0
    && await editor.locator('input[type="file"][accept*="image"]').count() === 1;
  let primary;
  let landscape;
  if (newEditor) {
    primary = await uploadCoverToActiveRatio(page, "4:3", fourByThreePath);
    landscape = await uploadCoverToActiveRatio(page, "16:9", sixteenByNinePath);
  } else {
    const used = new Set();
    primary = await locateRatioFileInput(page, "4:3", used);
    used.add(primary.index);
    await setLocalFileInput(page, primary.locator, fourByThreePath);
    await page.waitForTimeout(800);
    landscape = await locateRatioFileInput(page, "16:9", used);
    used.add(landscape.index);
    await setLocalFileInput(page, landscape.locator, sixteenByNinePath);
  }
  const deadline = Date.now() + 120000;
  let editorText = "";
  while (Date.now() < deadline) {
    editorText = await page.locator("body").innerText();
    if (!/上传中|处理中|封面检测中/.test(editorText)) break;
    await page.waitForTimeout(1000);
  }
  if (/上传失败|封面失败|图片不符合/.test(editorText)) throw new Error(`哔哩哔哩双封面上传失败：${editorText.slice(-320)}`);
  const newDone = editor.locator(".button.submit").filter({ visible: true }).last();
  const done = await visible(newDone)
    ? newDone
    : page.getByRole("button", { name: /^(完成|确定|保存)$/ }).filter({ visible: true }).last();
  if (!(await visible(done))) throw new Error("哔哩哔哩双封面上传后未找到“完成/保存”按钮");
  const doneDeadline = Date.now() + 120000;
  while (await done.isDisabled().catch(() => false)) {
    if (Date.now() > doneDeadline) throw new Error("哔哩哔哩双封面处理超过 120 秒仍未就绪");
    await page.waitForTimeout(1000);
  }
  await done.click();
  await editor.waitFor({ state: "hidden", timeout: 15000 });
  const savedCover = page.locator(".cover .cover-img").first();
  const savedBackground = await savedCover.evaluate((element) => getComputedStyle(element).backgroundImage).catch(() => "");
  if (!savedBackground || savedBackground === "none") throw new Error("哔哩哔哩保存双封面后主投稿页没有显示正式封面");
  return {
    coverIndependent: true,
    independentControl: independent,
    fourByThree: { path: fourByThreePath, fileName: task.cover?.fileName || basename(fourByThreePath), width: task.cover.width, height: task.cover.height, inputAudit: primary.audit || primary.inputAudit, preview: primary.preview || null },
    sixteenByNine: { path: sixteenByNinePath, fileName: task.coverLandscape?.fileName || basename(sixteenByNinePath), width: task.coverLandscape.width, height: task.coverLandscape.height, inputAudit: landscape.audit || landscape.inputAudit, preview: landscape.preview || null },
    previewCount: newEditor ? 2 : null,
    savedBackground,
  };
}

async function setCheckbox(page, pattern, checked, optional = false) {
  const checkbox = page.getByRole("checkbox", { name: pattern }).first();
  if (!(await visible(checkbox))) {
    if (optional) return { supported: false };
    throw new Error(`哔哩哔哩页面没有找到设置：${pattern}`);
  }
  const current = await checkbox.isChecked();
  if (current !== checked) await checkbox.click();
  const actual = await checkbox.isChecked();
  if (actual !== checked) throw new Error(`哔哩哔哩设置未保持为 ${checked ? "开启" : "关闭"}：${pattern}`);
  return { supported: true, checked: actual };
}

async function setRadio(page, pattern, checked, optional = false) {
  if (!checked) return { supported: false, skipped: true };
  const radio = page.getByRole("radio", { name: pattern }).first();
  if (await visible(radio)) {
    if (!(await radio.isChecked().catch(() => false))) await radio.click();
    if (!(await radio.isChecked().catch(() => false))) throw new Error(`哔哩哔哩单选设置未保持选中：${pattern}`);
    return { supported: true, checked: true };
  }
  const text = page.getByText(pattern, { exact: false }).filter({ visible: true }).last();
  if (await visible(text)) {
    await text.click();
    return { supported: true, checked: true };
  }
  if (optional) return { supported: false };
  throw new Error(`哔哩哔哩页面没有找到单选设置：${pattern}`);
}

async function fillNearbyField(page, labelPattern, value, optional = false) {
  const inventory = await fieldInventory(page);
  const found = inventory.find((item) => labelPattern.test(`${item.placeholder} ${item.nearby}`));
  if (!found) {
    if (optional) return { supported: false };
    throw new Error(`哔哩哔哩页面没有找到文本设置：${labelPattern}`);
  }
  const locator = page.locator('input:not([type="file"]), textarea, [contenteditable="true"]').nth(found.index);
  await locator.fill(String(value || ""));
  const actual = (await locator.inputValue().catch(() => locator.innerText())).trim();
  if (actual !== String(value || "").trim()) throw new Error(`哔哩哔哩文本设置回读不一致：${labelPattern}`);
  return { supported: true, value: actual };
}

async function fillFanDynamic(page, value) {
  const expected = String(value || "").trim();
  const editor = page.locator('[contenteditable="true"][data-placeholder*="动态描述"], [contenteditable="true"][data-placeholder*="热门动态"]').filter({ visible: true }).first();
  if (!(await visible(editor))) return { supported: false };
  await editor.fill(expected);
  const actual = (await editor.innerText()).trim();
  const comparable = (text) => text.replace(/\s+/g, "");
  if (comparable(actual) !== comparable(expected)) throw new Error(`哔哩哔哩粉丝动态回读不一致：${JSON.stringify(actual)}`);
  return { supported: true, value: expected, renderedValue: actual };
}

function localDateTime(value) {
  const date = new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) throw new Error(`哔哩哔哩定时发布时间无效：${value}`);
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function configurePublishing(page, task) {
  const options = task.platformOptions || {};
  let settingsText = await page.locator("body").innerText();
  if (!/可见范围|公开可见|仅自己可见/.test(settingsText)) {
    const moreSettings = page.locator(".title .label").filter({ hasText: "更多设置" }).first();
    if (!(await visible(moreSettings))) throw new Error("哔哩哔哩页面没有找到“更多设置”折叠控件");
    // 投稿按钮提示层会覆盖该区域并拦截坐标点击；DOM click 仍会触发 Vue 原生
    // 监听器，随后必须以真实设置项出现为准进行回读。
    await moreSettings.evaluate((element) => element.click());
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      settingsText = await page.locator("body").innerText();
      if (/可见范围|公开可见|仅自己可见/.test(settingsText)) break;
      await page.waitForTimeout(100);
    }
    if (!/可见范围|公开可见|仅自己可见/.test(settingsText)) throw new Error("哔哩哔哩“更多设置”点击后仍未展开");
  }
  const result = {
    visibility: await setRadio(page, task.visibility === "private" ? /仅自己可见/ : /公开可见/, true),
    commercialPromotion: await setCheckbox(page, /商业推广|增加商业推广信息/, options.commercialPromotion === true, true),
    addWatermark: await setCheckbox(page, /添加水印|开启.*水印/, options.addWatermark === true, true),
    cardEnabled: await setCheckbox(page, /卡片配置|个性化卡片/, options.cardEnabled === true, true),
    chaptersEnabled: await setCheckbox(page, /章节管理|编辑章节/, options.chaptersEnabled === true, true),
    externalSubtitles: await setCheckbox(page, /字幕设置|上传字幕/, options.externalSubtitles === true, true),
    dolbyAudio: await setCheckbox(page, /杜比音效/, options.dolbyAudio === true, true),
    hiResAudio: await setCheckbox(page, /Hi-Res|无损音质/i, options.hiResAudio === true, true),
    panorama: await setCheckbox(page, /全景视频|启用全景/, options.panorama === true, true),
    hideFromProfile: await setCheckbox(page, /个人空间.*隐藏|投稿中隐藏/, options.hideFromProfile === true, true),
    fanDynamic: await fillFanDynamic(page, options.fanDynamicText || ""),
  };
  const scheduled = task.publishMode === "scheduled";
  const timingText = scheduled ? "定时发布" : "立即发布";
  const radio = page.getByRole("radio", { name: new RegExp(timingText) }).first();
  if (await visible(radio)) {
    if (!(await radio.isChecked())) await radio.click();
  } else if (scheduled) await clickTextChoice(page, timingText);
  let scheduledAt = null;
  if (scheduled) {
    const expected = localDateTime(task.scheduledAt);
    const scheduledTime = Date.parse(String(task.scheduledAt || ""));
    const offset = scheduledTime - Date.now();
    if (!Number.isFinite(scheduledTime) || offset < 5 * 60_000 || offset > 15 * 24 * 60 * 60_000) {
      throw new Error("哔哩哔哩定时发布必须在当前时间 5 分钟后至 15 天内");
    }
    const input = page.locator('input[type="datetime-local"], input[placeholder*="时间"], input[placeholder*="日期"]').filter({ visible: true }).last();
    await input.waitFor({ state: "visible", timeout: 10000 });
    await input.fill(expected);
    await input.press("Enter").catch(() => {});
    await page.waitForTimeout(350);
    scheduledAt = (await input.inputValue()).trim();
    if (!scheduledAt.includes(expected.slice(0, 16)) && !expected.includes(scheduledAt.slice(0, 16))) {
      throw new Error(`哔哩哔哩定时发布时间回读不一致：期望 ${expected}，页面显示 ${scheduledAt || "空白"}`);
    }
  }
  return { ...result, timing: timingText, scheduledAt };
}

async function locateSubmitControl(page, task) {
  const textPattern = task.publishMode === "scheduled" ? /^(定时发布|立即投稿|投稿)$/ : /^(立即投稿|发布|投稿)$/;
  const nativeButton = page.getByRole("button", { name: textPattern }).filter({ visible: true }).last();
  if (await visible(nativeButton)) return nativeButton;
  const customButton = page.locator(".submit-add, [data-reporter-id]").filter({ visible: true }).filter({ hasText: textPattern }).last();
  if (await visible(customButton) && textPattern.test((await customButton.innerText()).trim())) return customButton;
  const exactText = page.getByText(textPattern, { exact: true }).filter({ visible: true }).last();
  return await visible(exactText) ? exactText : null;
}

async function waitForSubmitReady(page, task, timeoutMs = 8 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  let audit = {};
  while (Date.now() < deadline) {
    await guardRisk(page);
    const button = await locateSubmitControl(page, task);
    if (button && await visible(button)) {
      audit = await button.evaluate((element) => ({ text: element.innerText, disabled: Boolean(element.disabled), ariaDisabled: element.getAttribute("aria-disabled"), className: element.className }));
      if (!audit.disabled && audit.ariaDisabled !== "true" && !/(?:^|\s)(?:disabled|is-disabled)(?:\s|$)/.test(audit.className || "")) return button;
    }
    await page.waitForTimeout(1000);
  }
  const hints = await page.locator('[class*="error"]:visible, [class*="tip"]:visible').allInnerTexts().catch(() => []);
  throw new Error(`哔哩哔哩投稿按钮等待 ${Math.round(timeoutMs / 1000)} 秒后仍未就绪：${JSON.stringify({ ...audit, validationHints: hints.slice(0, 12) })}`);
}

async function prepare(page, task) {
  if (task.browser?.submitClickedAt) {
    await action("prepared", { worker: "bilibili-cdp-v2", workerVersion: 2, resumedAfterSubmit: true, coverUploaded: true, landscapeCoverUploaded: true });
    await action("confirm-publish", { worker: "bilibili-cdp-v2", workerVersion: 2, resumedAfterSubmit: true });
    const publishingTask = await action("publishing", { worker: "bilibili-cdp-v2", workerVersion: 2, resumedAfterSubmit: true, submitClickedAt: task.browser.submitClickedAt });
    return reconcile(page, publishingTask, true);
  }
  await action("preparing", { worker: "bilibili-cdp-v2", workerVersion: 2 });
  const mediaPath = String(task.media?.outputPath || "");
  if (!mediaPath || !existsSync(mediaPath)) throw new Error(`哔哩哔哩发行字幕成片不存在：${mediaPath || "未记录路径"}`);
  const workspace = await openPublishWorkspace(page, task, mediaPath);
  const input = workspace.input;
  const body = await guardRisk(page);
  const mediaStem = basename(mediaPath).replace(/\.[^.]+$/, "");
  const resumable = workspace.resumedSameTask === true
    && task.browser?.forceFreshUpload !== true
    && /基本信息|基本设置|稿件标题|视频封面|创作声明/.test(body)
    && /上传完成/.test(body)
    && body.includes(mediaStem);
  if (!resumable) await setLocalFileInput(page, input, mediaPath);
  await waitForUploadForm(page);
  const metadata = await fillMetadata(page, task);
  const partition = await configurePartition(page, task);
  const declaration = await configureOriginalityAndAi(page, task);
  const activity = await configureActivity(page, task);
  const collection = await configureCollection(page, task);
  const covers = await uploadDualCovers(page, task);
  const publishing = await configurePublishing(page, task);
  await waitForSubmitReady(page, task);
  const screenshotPath = await captureEvidence(page, "prepared").catch(() => null);
  await action("prepared", {
    worker: "bilibili-cdp-v2", workerVersion: 2, pageUrl: page.url(), forceFreshUpload: false,
    workspaceInitialization: {
      initializedFromEntry: workspace.initializedFromEntry,
      resumedSameTask: workspace.resumedSameTask,
      route: workspace.initializedFromEntry ? "投稿 > 视频投稿" : "同任务编辑页恢复",
      staleDraftPrompt: workspace.staleDraftPrompt ?? { appeared: false, choice: null },
    },
    coverUploaded: true, landscapeCoverUploaded: true, covers, screenshotPath,
    visibleAudit: { mediaFile: task.media.fileName, mediaKind: "subtitle-burned", episodeIdentity: task.description, ...metadata, ...partition, ...declaration, ...activity, ...collection, ...publishing, covers },
  });
  const queued = await action("confirm-publish", { worker: "bilibili-cdp-v2", workerVersion: 2, autoConfirmed: true });
  await publish(page, queued);
}

async function confirmFinalDialog(page) {
  const dialog = page.getByRole("dialog").last();
  if (!(await dialog.waitFor({ state: "visible", timeout: 2500 }).then(() => true).catch(() => false))) return false;
  const body = await dialog.innerText().catch(() => "");
  if (/验证码|账号风险|身份验证|安全验证/.test(body)) throw new Error(`哔哩哔哩要求人工安全验证：${body.slice(0, 240)}`);
  const confirm = dialog.getByRole("button", { name: /^(确认投稿|确认发布|确认|确定|继续)$/ }).last();
  if (await visible(confirm)) {
    await assertTaskNotCancelled("确认投稿");
    await confirm.click();
    return true;
  }
  return false;
}

async function publish(page, task) {
  if (task.browser?.submitClickedAt) return reconcile(page, task, true);
  const submitClickedAt = new Date().toISOString();
  await action("publishing", { worker: "bilibili-cdp-v2", workerVersion: 2, submitAttemptId: task.id, submitClickedAt });
  const button = await waitForSubmitReady(page, task);
  await assertTaskNotCancelled("点击投稿");
  await button.click();
  await confirmFinalDialog(page);
  const deadline = Date.now() + 120000;
  let body = "";
  while (Date.now() < deadline) {
    body = await guardRisk(page);
    if (/投稿成功|发布成功|稿件管理|审核中|定时发布/.test(body) || /upload-manager/.test(page.url())) break;
    if (/投稿失败|提交失败|发布失败/.test(body)) throw new Error(`哔哩哔哩返回投稿失败：${body.slice(-360)}`);
    await page.waitForTimeout(1000);
  }
  if (Date.now() >= deadline) throw new Error("哔哩哔哩已点击投稿但 120 秒内未识别成功回执；已记录提交标记，禁止自动重复点击");
  await reconcile(page, await getTask(), true);
}

function nextCheckAt(task, minimumMs = 10 * 60_000) {
  const scheduled = Date.parse(String(task.scheduledAt || ""));
  return new Date(Math.max(Date.now() + minimumMs, Number.isFinite(scheduled) ? scheduled : 0)).toISOString();
}

function parseBilibiliLocalTime(value) {
  const matched = String(value || "").match(/(\d{4})年(\d{2})月(\d{2})日\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!matched) return Number.NaN;
  return new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]), Number(matched[4]), Number(matched[5]), Number(matched[6])).getTime();
}

async function bilibiliArticleCards(page) {
  return page.locator(".article-card").evaluateAll((nodes) => nodes.map((node) => {
    const titleNode = node.querySelector(".meta-title .name, a.name, [class*='title'] a");
    const linkNode = titleNode?.closest("a") || node.querySelector("a[href*='/video/']");
    const dateNode = node.querySelector(".pubdate .date, .date, [class*='date']");
    const durationNode = node.querySelector(".duration");
    const pubdateNode = node.querySelector(".pubdate");
    return {
      title: (titleNode?.textContent || "").trim(),
      href: linkNode?.getAttribute("href") || "",
      dateText: (dateNode?.textContent || "").trim(),
      durationText: (durationNode?.textContent || "").trim(),
      text: (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim(),
      pubdateClass: pubdateNode?.className || "",
    };
  }));
}

async function reconcile(page, task, afterSubmit = false) {
  if (task.status === "queued_reconcile") await action("reconciling", { worker: "bilibili-cdp-v2", workerVersion: 2 });
  const submitClickedAt = Date.parse(String(task.browser?.submitClickedAt || ""));
  const knownPostId = String(task.platformPostId || task.browser?.platformPostId || "").trim();
  if (!Number.isFinite(submitClickedAt) && !knownPostId) {
    throw new Error("哔哩哔哩任务没有本任务的提交标记或平台稿件编号，不能用其他同名稿件推断发布成功");
  }
  if (!afterSubmit || !/upload-manager/.test(page.url())) await page.goto(manageUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  const needle = String(task.title || "").trim();
  const deadline = Date.now() + (afterSubmit ? 180000 : 60000);
  let card = null;
  let observedCards = [];
  while (Date.now() < deadline) {
    await page.waitForTimeout(1800);
    await guardRisk(page);
    observedCards = await bilibiliArticleCards(page);
    const sameTitle = observedCards.filter((candidate) => candidate.title === needle);
    if (knownPostId) {
      card = sameTitle.find((candidate) => candidate.href.includes(knownPostId)) ?? null;
    } else {
      const expectedTimes = [submitClickedAt, Date.parse(String(task.scheduledAt || ""))].filter(Number.isFinite);
      card = sameTitle
        .map((candidate) => {
          const candidateTime = parseBilibiliLocalTime(candidate.dateText);
          const deltas = expectedTimes.map((expected) => candidateTime - expected).filter(Number.isFinite);
          const validDeltas = deltas.filter((delta) => delta >= -2 * 60_000 && delta <= 30 * 60_000);
          return { candidate, delta: validDeltas.sort((a, b) => Math.abs(a) - Math.abs(b))[0] };
        })
        // 平台卡片只能略早于本机提交时间（允许两分钟时钟误差），不能把十几分钟前
        // 的同名稿件误认成当前任务；这曾导致 E4/E6 共用同一个 BV。
        .filter((item) => Number.isFinite(item.delta))
        .sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta))[0]?.candidate ?? null;
    }
    if (card) break;
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  }
  if (!card) {
    const audit = observedCards.slice(0, 8).map((candidate) => ({ title: candidate.title, dateText: candidate.dateText, href: candidate.href }));
    throw new Error(`哔哩哔哩稿件管理页没有找到与本任务提交时间对应的“${needle}”；已保留提交标记，不会再次点击投稿。可见稿件：${JSON.stringify(audit)}`);
  }
  const snippet = card.text;
  const postLink = card.href || null;
  const platformPostUrl = postLink ? new URL(postLink, page.url()).href : page.url();
  const platformPostId = platformPostUrl.match(/(?:BV[A-Za-z0-9]+|av\d+|aid[=\/-]?\d+)/i)?.[0] ?? snippet.match(/(?:BV[A-Za-z0-9]+|av\d+)/i)?.[0] ?? null;
  const rejected = /审核未通过|已退回|退回|不予通过/.test(snippet);
  const needsRevision = /需要修改|修改后重新提交|待修改/.test(snippet);
  const scheduled = /定时发布|待发布/.test(snippet) || task.publishMode === "scheduled" && Date.now() < Date.parse(String(task.scheduledAt || ""));
  const reviewing = /审核中|审核排队|处理中|待审核/.test(snippet);
  const published = (/已发布|通过审核|已通过/.test(snippet) || /(?:^|\s)is-success(?:\s|$)/.test(card.pubdateClass) && /\/video\/(?:BV|av)/i.test(card.href)) && !reviewing;
  const remoteStatus = rejected ? "审核退回" : needsRevision ? "需要修改" : scheduled ? "待发布" : reviewing ? "审核中" : published ? "已发布" : "平台已接收";
  const receiptScreenshotPath = await captureEvidence(page, remoteStatus.replace(/\s+/g, "-")).catch(() => null);
  const receipt = { worker: "bilibili-cdp-v2", workerVersion: 2, remoteStatus, platformPostUrl, platformPostId, receiptText: snippet, receiptScreenshotPath, reconciledAt: new Date().toISOString() };
  if (rejected) await action("rejected", receipt);
  else if (needsRevision) await action("needs-revision", receipt);
  else if (scheduled) await action("platform-scheduled", { ...receipt, scheduledText: localDateTime(task.scheduledAt), nextCheckAt: nextCheckAt(task) });
  else if (reviewing || !published) await action("platform-reviewing", { ...receipt, nextCheckAt: nextCheckAt(task) });
  else await action("published", receipt);
}

let browser;
try {
  const task = await getTask();
  browser = await playwright.chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? await browser.newContext();
  const pages = context.pages();
  const page = pages.find((candidate) => candidate.url().includes("member.bilibili.com")) ?? await context.newPage();
  if (task.status === "queued_prepare") await prepare(page, task);
  else if (task.status === "awaiting_confirmation") {
    const queued = await action("confirm-publish", { worker: "bilibili-cdp-v2", workerVersion: 2, autoConfirmed: true, resumed: true });
    await publish(page, queued);
  } else if (task.status === "queued_publish") await publish(page, task);
  else if (task.status === "queued_reconcile") await reconcile(page, task);
  else throw new Error(`任务状态 ${task.status} 不需要哔哩哔哩网页接管`);
  await browser.close();
} catch (error) {
  try { await browser?.close(); } catch {}
  const latest = await getTask().catch(() => null);
  if (latest?.status === "cancelled") console.log(`[哔哩哔哩发行 ${taskId}] 任务已取消，接管安全结束`);
  else await safeFail(error);
}

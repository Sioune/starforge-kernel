import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function args() {
  const result = {};
  for (let i = 2; i < process.argv.length; i += 1) {
    if (!process.argv[i].startsWith("--")) continue;
    const key = process.argv[i].slice(2);
    result[key] = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : "1";
  }
  return result;
}

const options = args();
const taskId = String(options.taskId || "");
const kernelApi = String(options.kernelApi || "").replace(/\/$/, "");
const cdpUrl = String(options.cdpUrl || "http://127.0.0.1:9340");
if (!taskId) throw new Error("缺少 --taskId");
if (!kernelApi) throw new Error("缺少 --kernelApi；拒绝猜测开发或生产内核地址");
throw new Error("小红书浏览器发布器已停用：请在发行中心使用人工辅助材料，并由人工回填发布结果。");

const playwrightPath = join(process.env.USERPROFILE || "C:\\Users\\赵元章", "node_modules", "playwright-core", "index.js");
if (!existsSync(playwrightPath)) throw new Error(`缺少浏览器自动化运行时：${playwrightPath}`);
const { default: playwright } = await import(pathToFileURL(playwrightPath).href);

async function request(path, init) {
  const response = await fetch(`${kernelApi}${path}`, init);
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
const visible = (locator) => locator.isVisible().catch(() => false);

async function safeFail(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.includes("登录") ? "XIAOHONGSHU_LOGIN_REQUIRED"
    : message.includes("原创声明须知") ? "XIAOHONGSHU_ORIGINAL_DECLARATION_REQUIRED"
      : message.includes("无法唯一匹配") ? "XIAOHONGSHU_RECONCILE_AMBIGUOUS"
        : message.includes("没有找到本任务") ? "XIAOHONGSHU_RECEIPT_NOT_FOUND"
          : "XIAOHONGSHU_AUTOMATION_FAILED";
  try { await action("failed", { code, message }); } catch {}
  throw error;
}

async function setLocalFileInput(page, selector, filePath, index = 0) {
  const session = await page.context().newCDPSession(page);
  try {
    const document = await session.send("DOM.getDocument", { depth: 1, pierce: true });
    const result = await session.send("DOM.querySelectorAll", { nodeId: document.root.nodeId, selector });
    const nodeId = result.nodeIds[index];
    if (!nodeId) throw new Error(`页面未找到本地文件输入控件：${selector}[${index}]`);
    await session.send("DOM.setFileInputFiles", { files: [resolve(filePath)], nodeId });
  } finally { await session.detach().catch(() => {}); }
}

async function waitForWorkspace(page) {
  let body = "";
  for (let i = 0; i < 60; i += 1) {
    body = await page.locator("body").innerText().catch(() => "");
    if ((await page.locator('input[type="file"]').count()) > 0 || /上传视频|设置封面|填写标题/.test(body)) return body;
    if (/扫码登录|手机号登录|登录后发布/.test(body) || /login|passport/i.test(page.url())) {
      throw new Error("小红书独立浏览器尚未登录，请在弹出的小红书工作区人工登录一次后重试");
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`小红书发布页未完成加载：${page.url()}；${body.replace(/\s+/g, " ").slice(0, 180)}`);
}

async function clickFirstVisible(candidates) {
  for (const candidate of candidates) {
    if (!(await visible(candidate))) continue;
    await candidate.click();
    return true;
  }
  return false;
}

async function setSwitchByLabel(page, label, desired) {
  const text = page.getByText(label, { exact: true }).first();
  if (!(await visible(text))) return false;
  const card = text.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " custom-switch-card ")][1]');
  const input = card.locator('input[type="checkbox"]').first();
  await input.waitFor({ state: "attached", timeout: 10000 });
  if ((await input.isChecked()) !== desired) {
    const switchControl = card.locator(".d-switch").first();
    await switchControl.scrollIntoViewIfNeeded();
    await switchControl.click();
    await page.waitForTimeout(350);
  }
  return (await input.isChecked()) === desired;
}

async function ensureOriginalDeclaration(page) {
  if (!(await setSwitchByLabel(page, "原创声明", true))) throw new Error("小红书原创声明开关设置失败");

  // 首次使用原创声明时，小红书会弹出一次性须知。不能用模糊文本匹配，
  // 否则隐藏模板中的“原创声明须知”会被误判成正在显示的弹窗。
  const agreementLink = page.getByText("《原创声明须知》", { exact: true }).last();
  const declarationAction = page.getByText("声明原创", { exact: true }).last();
  const modalVisible = await visible(agreementLink) || await visible(declarationAction);
  if (!modalVisible) return true;

  const agreementText = page.getByText(/我已阅读并同意/, { exact: false }).last();
  await agreementText.waitFor({ state: "visible", timeout: 10000 });
  const modalRoot = declarationAction.locator(
    'xpath=ancestor::*[descendant::*[contains(normalize-space(.), "我已阅读并同意")]][1]',
  );
  const checkbox = modalRoot.locator('input[type="checkbox"]').last();
  if (await checkbox.count()) {
    if (!(await checkbox.isChecked())) {
      // 原生 input 被小红书放在可视区域之外，直接 check 会报 outside viewport；
      // 点击其可见的 d-checkbox 容器才能触发 Vue 的正式状态更新。
      await modalRoot.locator(".d-checkbox").first().click({ force: true });
      await page.waitForFunction((element) => element instanceof HTMLInputElement && element.checked, await checkbox.elementHandle(), { timeout: 5000 });
    }
  } else {
    // 兼容平台把复选框封装成纯 div 的版本。
    await agreementText.click({ force: true });
  }

  const actionButton = page.getByRole("button", { name: "声明原创", exact: true }).last();
  if (await visible(actionButton)) await actionButton.click();
  else await declarationAction.click({ force: true });

  await declarationAction.waitFor({ state: "hidden", timeout: 30000 });
  if (!(await switchCheckedByLabel(page, "原创声明"))) throw new Error("小红书原创声明确认后未保持开启");
  return true;
}

async function switchCheckedByLabel(page, label) {
  const text = page.getByText(label, { exact: true }).first();
  if (!(await visible(text))) return false;
  const card = text.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " custom-switch-card ")][1]');
  return card.locator('input[type="checkbox"]').first().isChecked().catch(() => false);
}

async function closeTransientOverlays(page) {
  // 话题联想和时间选择器都会使用 portal 浮层；如果不关闭，底部发布控件虽然
  // 已渲染却无法被可靠审计。Escape 只关闭最上层，因此最多连续关闭四层。
  for (let index = 0; index < 4; index += 1) {
    if ((await page.locator(".d-popover:visible").count().catch(() => 0)) === 0) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
  }
  // 日期面板在部分版本里不响应 Escape；点击“更多设置”的标题空白区会提交输入值
  // 并关闭日期/话题浮层，不会切换任何业务选项。
  const outside = page.getByText("更多设置", { exact: true }).first();
  if (await visible(outside)) {
    await outside.click({ force: true });
    await page.waitForTimeout(200);
  }
  await page.locator(".d-popover:visible").first().waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
}

async function inspectPublishControl(page, expectedLabel, timeoutMs = 120000) {
  await closeTransientOverlays(page);
  const scroller = page.locator(".publish-page").first();
  if (await visible(scroller)) await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const host = page.locator("xhs-publish-btn").last();
  await host.waitFor({ state: "visible", timeout: 10000 });
  const deadline = Date.now() + timeoutMs;
  let state = null;
  // 视频处理、封面质量检查和表单联动校验都是异步完成的。按钮已经渲染并不
  // 代表表单已经可提交，不能把短暂的 submit-disabled 当成永久失败。
  while (Date.now() < deadline) {
    state = await host.evaluate((element) => ({
      submitText: element.getAttribute("submit-text") || "",
      submitDisabled: element.getAttribute("submit-disabled") === "true",
      submitLoading: element.getAttribute("submit-loading") === "true",
    }));
    if (state.submitText === expectedLabel && !state.submitDisabled && !state.submitLoading) return state;
    await page.waitForTimeout(1000);
  }
  const validationHints = await page.evaluate(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    return [...document.querySelectorAll(".d-form-item-error, .error-text, .error-message, [class*='error']")]
      .filter((element) => visible(element))
      .map((element) => (element.textContent || "").trim())
      .filter(Boolean)
      .slice(0, 8);
  }).catch(() => []);
  if (state?.submitText !== expectedLabel || state?.submitDisabled || state?.submitLoading) {
    throw new Error(`小红书${expectedLabel}控件在等待 ${Math.round(timeoutMs / 1000)} 秒后仍未就绪：${JSON.stringify({ ...state, validationHints })}`);
  }
  return state;
}

async function clickPublishControl(page, expectedLabel) {
  await inspectPublishControl(page, expectedLabel);
  // 小红书将底部按钮封装在 closed shadow DOM 中，普通 CSS/role locator 无法命中。
  // 通过无障碍树精确取得真正的提交按钮，避免用坐标误点“暂存离开”。
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes = [] } = await session.send("Accessibility.getFullAXTree");
    const node = nodes.find((item) => item.role?.value === "button" && item.name?.value === expectedLabel);
    if (!node?.backendDOMNodeId) throw new Error(`小红书页面未找到真正的“${expectedLabel}”提交按钮`);
    const resolved = await session.send("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId });
    const objectId = resolved.object?.objectId;
    if (!objectId) throw new Error(`小红书“${expectedLabel}”按钮无法解析`);
    try {
      await session.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function () { this.click(); }",
        returnByValue: true,
      });
    } finally {
      await session.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  } finally {
    await session.detach().catch(() => {});
  }
}

async function capturePageEvidence(page, outputPath) {
  // 直接走 DevTools 截取浏览器表面，绕开 Playwright 对封面画布稳定性的等待。
  const session = await page.context().newCDPSession(page);
  try {
    const shot = await session.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    });
    writeFileSync(outputPath, Buffer.from(shot.data, "base64"));
  } finally {
    await session.detach().catch(() => {});
  }
}

async function uploadCover(page, task) {
  const coverPath = String(task.coverPath || task.cover?.path || "");
  if (!coverPath || !existsSync(coverPath)) throw new Error(`小红书 3:4 封面不存在：${coverPath || "任务未绑定封面"}`);
  const editorMarker = page.getByText("AI修改", { exact: true }).first();
  const done = page.getByRole("button", { name: /完成/ }).last();
  if (!(await visible(editorMarker))) {
    const coverSection = page.locator(".cover-plugin-preview").first();
    await coverSection.waitFor({ state: "visible", timeout: 180000 });
    await coverSection.locator(".default--ai-cover-layout").first().hover();
    const editEntry = coverSection.getByText("编辑封面", { exact: true }).first();
    await editEntry.waitFor({ state: "visible", timeout: 10000 });
    await editEntry.click();
  }
  await done.waitFor({ state: "visible", timeout: 15000 });
  const uploadedThumbnail = page.locator('img[alt="已上传封面"]').first();
  if (!(await visible(uploadedThumbnail))) {
    const imageInput = page.locator('input[type="file"][accept*="image"]').last();
    await imageInput.waitFor({ state: "attached", timeout: 120000 });
    await setLocalFileInput(page, 'input[type="file"][accept*="image"]', coverPath, 0);
    await uploadedThumbnail.waitFor({ state: "visible", timeout: 60000 });
  }
  await done.click();
  // “完成”后小红书还会在后台保存封面并做质量检查；弹层真正关闭前不能
  // 继续填写主表单，否则会出现任务已准备、页面却仍停在封面编辑器的假完成。
  await editorMarker.waitFor({ state: "hidden", timeout: 120000 });
  return { coverPath, coverFileName: task.cover?.fileName || coverPath.split(/[\\/]/).pop(), coverRatio: "3:4" };
}

async function waitForVideoUpload(page) {
  await page.waitForFunction(() => {
    const text = document.body?.innerText || "";
    // “重新上传”是视频已完成后的正常操作入口，不能当作失败信号。
    if (/上传失败|上传出错|上传异常/.test(text)) throw new Error("小红书视频上传失败");
    return !/上传中\s*\d+%/.test(text) && !/视频处理中|正在处理视频/.test(text);
  }, null, { timeout: 20 * 60_000 });
  await page.waitForTimeout(1200);
}

async function fillMetadata(page, task) {
  const title = page.locator('input[placeholder*="填写标题"], textarea[placeholder*="填写标题"]').first();
  await title.waitFor({ state: "visible", timeout: 30000 });
  await title.fill(String(task.title || "").slice(0, 20));
  const body = page.locator('textarea[placeholder*="输入正文"], [contenteditable="true"]').first();
  const content = `${task.description || ""}\n${(task.hashtags || []).map((tag) => `#${String(tag).replace(/^#/, "")}`).join(" ")}`.trim();
  if (await visible(body)) await body.fill(content);

  if (task.collectionName) {
    const selectedCollection = page.getByText(task.collectionName, { exact: true }).last();
    if (!(await visible(selectedCollection))) {
      const collection = page.getByText("选择合集", { exact: true }).first();
      if (!(await visible(collection))) throw new Error("小红书页面未找到合集选择入口");
      await collection.click();
      const option = page.getByText(task.collectionName, { exact: true }).last();
      await option.waitFor({ state: "visible", timeout: 10000 });
      await option.click();
    }
  }

  await ensureOriginalDeclaration(page);

  const aiDisclosure = page.getByText(/笔记含AI合成内容|AI合成内容/).first();
  if (!(await visible(aiDisclosure))) {
    const aiRow = page.getByText("添加内容类型声明", { exact: true }).first();
    if (!(await visible(aiRow))) throw new Error("小红书页面未找到 AI 内容声明入口");
    await aiRow.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " d-select ")][1]').click();
    const option = page.getByText("笔记含AI合成内容", { exact: true }).last();
    await option.waitFor({ state: "visible", timeout: 10000 });
    await option.click();
  }
}

async function configurePublish(page, task) {
  const visibilityLabel = task.visibility === "private" ? "仅自己可见" : task.visibility === "friends" ? "仅互关好友可见" : "公开可见";
  const currentVisibility = page.locator(".d-select-description").filter({ hasText: /公开可见|仅自己可见|仅互关好友可见/ }).first();
  const currentVisibilityText = (await currentVisibility.textContent().catch(() => ""))?.trim();
  if (currentVisibilityText !== visibilityLabel) {
    await currentVisibility.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " d-select ")][1]').click();
    await page.getByText(visibilityLabel, { exact: true }).last().click();
  }

  const scheduled = task.publishMode === "scheduled";
  if (!(await setSwitchByLabel(page, "定时发布", scheduled))) throw new Error("小红书定时发布开关设置失败");
  if (scheduled) {
    const input = page.locator('.post-time-wrapper .date-picker-container input, input[placeholder*="时间"], input[type="datetime-local"]').last();
    await input.waitFor({ state: "visible", timeout: 10000 });
    const value = new Date(String(task.scheduledAt || ""));
    const pad = (part) => String(part).padStart(2, "0");
    const localValue = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}`;
    await input.fill(localValue);
    await input.press("Enter").catch(() => {});
    await page.waitForTimeout(300);
    if ((await input.inputValue()).trim() !== localValue) throw new Error(`小红书定时发布时间设置失败：期望 ${localValue}，页面显示 ${await input.inputValue()}`);
  }
  const publishButtonLabel = scheduled ? "定时发布" : "发布";
  await inspectPublishControl(page, publishButtonLabel);
  const originalDeclared = await switchCheckedByLabel(page, "原创声明");
  const aiDisclosure = await visible(page.getByText("笔记含AI合成内容", { exact: true }).first());
  const collectionSelected = task.collectionName
    ? await visible(page.getByText(task.collectionName, { exact: true }).last())
    : true;
  if (!originalDeclared) throw new Error("小红书原创声明开关未保持开启");
  if (!aiDisclosure) throw new Error("小红书 AI 合成内容声明未真正生效");
  if (!collectionSelected) throw new Error(`小红书合集“${task.collectionName}”未真正选中`);
  return {
    visibility: visibilityLabel,
    timing: scheduled ? "定时发布" : "立即发布",
    scheduledAt: scheduled ? String(task.scheduledAt || "") : null,
    originalDeclaration: "原创",
    aiDisclosure: "笔记含AI合成内容",
    collectionName: task.collectionName || null,
  };
}

async function prepare(page, task) {
  if (task.browser?.submitClickedAt) {
    await action("prepared", { worker: "xiaohongshu-cdp-v2", resumedAfterSubmit: true, coverUploaded: true });
    await action("confirm-publish", { worker: "xiaohongshu-cdp-v2", resumedAfterSubmit: true });
    const publishingTask = await action("publishing", { worker: "xiaohongshu-cdp-v2", resumedAfterSubmit: true, submitClickedAt: task.browser.submitClickedAt });
    return reconcile(page, publishingTask, true);
  }
  await action("preparing", { worker: "xiaohongshu-cdp-v1" });
  const mediaPath = String(task.media?.outputPath || "");
  if (!mediaPath || !existsSync(mediaPath)) throw new Error(`发行成片不存在：${mediaPath || "未记录路径"}`);
  const mediaName = task.media?.fileName || basename(mediaPath);
  let body = await page.locator("body").innerText().catch(() => "");
  const canResumeCurrentDraft = page.url().includes("creator.xiaohongshu.com/publish/publish") && body.includes(mediaName);
  if (!canResumeCurrentDraft) {
    await page.goto("https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=video", { waitUntil: "domcontentloaded", timeout: 60000 });
    body = await waitForWorkspace(page);
  }
  if (!body.includes(mediaName)) await setLocalFileInput(page, 'input[type="file"]', mediaPath, 0);
  await waitForVideoUpload(page);
  // 上一次执行若恰好停在原创声明弹窗，必须先完成声明才能操作被遮挡的封面区。
  await ensureOriginalDeclaration(page);
  // 小红书同时渲染标题 span 与可点击 div；显式取第一个可见节点，避免 Playwright 严格模式歧义。
  await page.getByText("设置封面", { exact: true }).first().waitFor({ state: "visible", timeout: 240000 });
  const cover = await uploadCover(page, task);
  await fillMetadata(page, task);
  const publishAudit = await configurePublish(page, task);
  const outputDir = resolve("logs", "distribution");
  mkdirSync(outputDir, { recursive: true });
  const screenshotPath = join(outputDir, `${taskId}-xiaohongshu-prepared.png`);
  const captureAttempt = capturePageEvidence(page, screenshotPath).then(() => true).catch(() => false);
  const screenshotCaptured = await Promise.race([
    captureAttempt,
    new Promise((resolveCapture) => setTimeout(() => resolveCapture(false), 5000)),
  ]);
  await action("prepared", {
    worker: "xiaohongshu-cdp-v1", screenshotPath: screenshotCaptured ? screenshotPath : null, pageUrl: page.url(), coverUploaded: true, cover,
    visibleAudit: { ...publishAudit, cover: "3:4 自定义封面" },
  });
  // 小红书通道采用全自动发布：网页表单审计通过后立即进入发布，不再停留等待人工复核。
  const queued = await action("confirm-publish", { worker: "xiaohongshu-cdp-v1", autoConfirmed: true });
  await publish(page, queued);
}

async function publish(page, task) {
  if (task.browser?.submitClickedAt) return reconcile(page, task, true);
  const submitClickedAt = new Date().toISOString();
  const publishingTask = await action("publishing", { worker: "xiaohongshu-cdp-v2", submitAttemptId: task.id, submitClickedAt });
  const label = task.publishMode === "scheduled" ? "定时发布" : "发布";
  await clickPublishControl(page, label);
  await page.waitForTimeout(5000);
  const body = await page.locator("body").innerText().catch(() => "");
  if (!/发布成功|发布完成|笔记管理/.test(body) && !/published=true|note-manager/.test(page.url())) {
    throw new Error("已点击发布，但未识别到小红书成功回执；禁止自动重复提交");
  }
  await reconcile(page, publishingTask, true);
}

function localMinute(value) {
  const date = new Date(String(value || ""));
  if (!Number.isFinite(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
}

async function xiaohongshuNoteCards(page) {
  return page.locator(".note-card").evaluateAll((nodes) => nodes.map((node) => {
    const text = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
    let noteId = "";
    try { noteId = JSON.parse(node.getAttribute("data-impression") || "{}").noteTarget?.value?.noteId || ""; } catch {}
    const duration = text.match(/\b(\d{2}):(\d{2})\b/);
    return {
      title: (node.querySelector(".note-card__title")?.textContent || "").trim(),
      text,
      noteId,
      durationSec: duration ? Number(duration[1]) * 60 + Number(duration[2]) : null,
    };
  }));
}

async function reconcile(page, task, afterSubmit = false) {
  if (task.status === "queued_reconcile") {
    await action("reconciling", { worker: "xiaohongshu-cdp-v2", reconciliation: "manual-platform-action" });
  } else if (!afterSubmit && task.status !== "reconciling") {
    throw new Error(`小红书任务状态 ${task.status} 不能执行只读平台核对`);
  }
  await page.goto("https://creator.xiaohongshu.com/new/note-manager?source=official", { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByText("笔记管理", { exact: true }).first().waitFor({ state: "visible", timeout: 30000 });
  // 小红书卡片按整秒向下显示时长（例如 74.636s 显示 01:14），必须用 floor
  // 精确匹配；若容忍 ±1 秒，同标题、同定时时间的相邻两集会再次变成歧义。
  const expectedDuration = Number.isFinite(Number(task.media?.durationMs)) ? Math.floor(Number(task.media.durationMs) / 1000) : null;
  const expectedSchedule = task.publishMode === "scheduled" ? localMinute(task.scheduledAt) : "";
  const deadline = Date.now() + (afterSubmit ? 120_000 : 30_000);
  let candidates = [];
  let observed = [];
  while (Date.now() < deadline) {
    await page.waitForTimeout(1500);
    observed = await xiaohongshuNoteCards(page);
    candidates = observed.filter((card) => card.title === String(task.title || "").trim())
      .filter((card) => expectedDuration === null || card.durationSec === expectedDuration)
      .filter((card) => !expectedSchedule || card.text.includes(expectedSchedule));
    if (candidates.length === 1) break;
    if (!afterSubmit) break;
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  }
  const audit = observed.slice(0, 8).map((card) => ({ title: card.title, durationSec: card.durationSec, noteId: card.noteId, text: card.text.slice(0, 180) }));
  if (candidates.length === 0) {
    throw new Error(`小红书笔记管理页没有找到本任务的唯一回执（标题 + 时长 + 定时时间）：${JSON.stringify(audit)}`);
  }
  if (candidates.length > 1) {
    throw new Error(`小红书笔记管理页无法唯一匹配本任务；同标题候选 ${candidates.length} 条，禁止据此判定成功：${JSON.stringify(candidates)}`);
  }
  const card = candidates[0];
  const rejected = /未通过|审核不通过/.test(card.text);
  const reviewing = /审核中/.test(card.text);
  const scheduled = /定时发布|待发布/.test(card.text);
  const platformPostUrl = card.noteId ? `https://www.xiaohongshu.com/explore/${card.noteId}` : page.url();
  const receipt = { worker: "xiaohongshu-cdp-v2", manualReconciled: !afterSubmit, platformPostId: card.noteId || null, platformPostUrl, receiptText: card.text, reconciledAt: new Date().toISOString() };
  if (rejected) await action("rejected", { ...receipt, remoteStatus: "审核未通过" });
  else if (reviewing) await action("platform-reviewing", { ...receipt, remoteStatus: "审核中", nextCheckAt: new Date(Date.now() + 60_000).toISOString() });
  else if (scheduled) await action("platform-scheduled", { ...receipt, remoteStatus: "待发布", scheduledText: expectedSchedule, nextCheckAt: task.scheduledAt || new Date(Date.now() + 60_000).toISOString() });
  else await action("published", { ...receipt, remoteStatus: "已发布" });
}

let browser;
try {
  const task = await getTask();
  browser = await playwright.chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? await browser.newContext();
  const pages = context.pages();
  const page = pages.find((item) => item.url().includes("creator.xiaohongshu.com")) ?? await context.newPage();
  if (task.status === "queued_prepare") await prepare(page, task);
  else if (task.status === "awaiting_confirmation") {
    const queued = await action("confirm-publish", { worker: "xiaohongshu-cdp-v1", autoConfirmed: true, resumed: true });
    await publish(page, queued);
  }
  else if (task.status === "queued_publish") await publish(page, task);
  else if (task.status === "queued_reconcile") await reconcile(page, task);
  else throw new Error(`任务状态 ${task.status} 不需要网页接管`);
  await browser.close();
} catch (error) {
  try { await browser?.close(); } catch {}
  await safeFail(error);
}

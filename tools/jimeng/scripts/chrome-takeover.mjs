import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { selectGenerationRecord, openBoundResultDownload, beginGenerationSubmission } from "./generation-identity.mjs";
import { readTaskGenerationRecords, readSubmissionWorkspaceName, restoreGenerationWorkspace } from "./result-collection.mjs";
import { startFreshTaskConversation, renameFreshTaskConversation, verifyNamedTaskConversation } from "./task-conversation.mjs";
import { execFileSync } from "node:child_process";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.STARFORGE_JIMENG_BROWSER_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_DIR = join(ROOT, "outputs");
mkdirSync(OUTPUT_DIR, { recursive: true });

const PLAYWRIGHT_URL = "file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js";
const { default: playwright } = await import(PLAYWRIGHT_URL);
let workerOwner = `chrome-cdp-worker:${process.pid}`;
let workerSlot = "";
let browserProfileDir = "chrome-profile";

function args() {
  const values = {};
  for (let index = 2; index < process.argv.length; index += 1) {
    const token = process.argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = process.argv[index + 1];
    values[key] = next && !next.startsWith("--") ? next : "1";
    if (values[key] === next) index += 1;
  }
  return values;
}

async function jsonFetch(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!response.ok || body?.ok === false) {
    throw new Error(`${init?.method ?? "GET"} ${url} -> ${response.status}: ${JSON.stringify(body).slice(0, 800)}`);
  }
  return body;
}

async function getTask(kernelApi, jobId) {
  const result = await jsonFetch(`${kernelApi}/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}`);
  if (!result.task) throw new Error(`任务 ${jobId} 尚未生成任务包`);
  return result.task;
}

async function claimTask(kernelApi, jobId) {
  return jsonFetch(`${kernelApi}/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner: workerOwner, workerSlot, leaseSeconds: 600 }),
  });
}

async function acquireLease(kernelApi, jobId, task) {
  // 不复用 GET 任务包中可见的旧 token。每个工作进程必须独立 claim，
  // 这样即使误启动了第二个进程，也会被内核的有效租约拒绝，不能重复操作页面。
  const claimed = await claimTask(kernelApi, jobId);
  return { leaseToken: claimed.leaseToken, reused: false };
}

async function patchTask(kernelApi, jobId, leaseToken, patch) {
  return jsonFetch(`${kernelApi}/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...patch, leaseToken }),
  });
}

async function connectPage(cdpUrl) {
  const browser = await playwright.chromium.connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? await browser.newContext();
  await context.addInitScript(() => {
    const markReady = () => document.documentElement?.setAttribute("data-starforge-jimeng-upload-bridge", "input-file-v1");
    try {
      Object.defineProperty(window, "showOpenFilePicker", {
        configurable: false,
        enumerable: false,
        value: undefined,
        writable: false,
      });
    } catch {
      try { window.showOpenFilePicker = undefined; } catch { return; }
    }
    if (typeof window.showOpenFilePicker !== "undefined") return;
    if (document.documentElement) {
      markReady();
      return;
    }
    const observer = new MutationObserver(() => {
      if (!document.documentElement) return;
      observer.disconnect();
      markReady();
    });
    observer.observe(document, { childList: true });
  });
  const pages = context.pages();
  const page = pages.find((candidate) => candidate.url().includes("jimeng.jianying.com")) ?? pages[0] ?? await context.newPage();
  return { browser, context, page };
}

async function pageSnapshot(page, label) {
  const data = await page.evaluate(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    };
    const text = (element) => String(element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    return {
      url: location.href,
      title: document.title,
      bridgeMarker: document.documentElement.getAttribute("data-starforge-jimeng-upload-bridge"),
      buttons: [...document.querySelectorAll("button")].filter(visible).map(text).filter(Boolean).slice(0, 120),
      dialogs: [...document.querySelectorAll('[role="dialog"], [class*="modal-wrapper-"]')]
        .filter(visible)
        .map((element) => ({
          role: element.getAttribute("role") || "",
          className: String(element.className ?? "").slice(0, 180),
          text: String(element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
          html: String(element.outerHTML ?? "").replace(/\s+/g, " ").slice(0, 5000),
          buttons: [...element.querySelectorAll('button, [role="button"]')]
            .filter(visible)
            .map((button) => ({
              text: text(button),
              aria: button.getAttribute("aria-label") || "",
              className: String(button.className ?? "").slice(0, 180),
            }))
            .slice(0, 30),
        }))
        .slice(0, 10),
      interactiveControls: [...document.querySelectorAll('button, [role="button"]')]
        .filter(visible)
        .map((element, index) => {
          const rect = element.getBoundingClientRect();
          return {
            index,
            tag: element.tagName,
            text: text(element),
            title: element.getAttribute("title") || "",
            aria: element.getAttribute("aria-label") || "",
            className: String(element.className ?? "").slice(0, 180),
            parentClassName: String(element.parentElement?.className ?? "").slice(0, 180),
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        })
        .slice(0, 180),
      labelledActionElements: [...document.querySelectorAll("body *")]
        .filter((element) => visible(element) && /^(重新编辑|再次生成|下载|更多)$/.test(text(element)))
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            tag: element.tagName,
            text: text(element),
            className: String(element.className ?? "").slice(0, 180),
            parentClassName: String(element.parentElement?.className ?? "").slice(0, 180),
            grandparentClassName: String(element.parentElement?.parentElement?.className ?? "").slice(0, 180),
            x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height),
          };
        })
        .slice(0, 80),
      recordBottomSlots: [...document.querySelectorAll('[class*="record-bottom-slots-"]')]
        .filter(visible)
        .map((element) => ({
          className: String(element.className ?? "").slice(0, 180),
          children: [...element.children].map((child, index) => ({
            index,
            tag: child.tagName,
            text: text(child),
            title: child.getAttribute("title") || "",
            aria: child.getAttribute("aria-label") || "",
            className: String(child.className ?? "").slice(0, 180),
            html: String(child.outerHTML ?? "").replace(/\s+/g, " ").slice(0, 1000),
          })),
        })),
      inputs: [...document.querySelectorAll("input, textarea, [contenteditable='true']")]
        .filter(visible)
        .map((element) => ({
          tag: element.tagName,
          type: element.getAttribute("type") ?? "",
          placeholder: element.getAttribute("placeholder") ?? "",
          aria: element.getAttribute("aria-label") ?? "",
          text: text(element),
          id: element.id,
          className: String(element.className ?? "").slice(0, 180),
        }))
        .slice(0, 80),
      referenceControls: [...document.querySelectorAll('[data-content-generator-references="true"] [id*="-reference-upload-"]')]
        .filter(visible)
        .map((element) => ({ tag: element.tagName, id: element.id, text: text(element) })),
      generatedRecords: [...document.querySelectorAll('[data-generated-record-key]')]
        .filter((element) => /video-record|image-record/.test(String(element.className ?? "")))
        .map((record) => ({
          key: record.getAttribute("data-generated-record-key") || "",
          handoffKey: record.getAttribute("data-generated-record-handoff-key") || "",
          className: String(record.className ?? "").slice(0, 180),
          text: String(record.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
          referenceStyle: record.querySelector('[class*="record-reference-"]')?.getAttribute("style") || "",
          controls: [...record.querySelectorAll('button, [role="button"]')].map((element, index) => ({
            index,
            tag: element.tagName,
            text: text(element),
            title: element.getAttribute("title") || "",
            aria: element.getAttribute("aria-label") || "",
            className: String(element.className ?? "").slice(0, 180),
            visible: visible(element),
          })),
          videos: [...record.querySelectorAll("video")].map((video) => ({
            src: video.currentSrc || video.src || "",
            duration: Number(video.duration || 0),
            readyState: Number(video.readyState || 0),
          })),
          ancestors: (() => {
            const items = [];
            let element = record.parentElement;
            for (let depth = 1; element && depth <= 5; depth += 1, element = element.parentElement) {
              items.push({
                depth,
                tag: element.tagName,
                className: String(element.className ?? "").slice(0, 180),
                controls: [...element.querySelectorAll(':scope > button, :scope > [role="button"], :scope > * > button, :scope > * > [role="button"]')]
                  .map((control, index) => ({
                    index,
                    tag: control.tagName,
                    text: text(control),
                    title: control.getAttribute("title") || "",
                    aria: control.getAttribute("aria-label") || "",
                    className: String(control.className ?? "").slice(0, 180),
                    visible: visible(control),
                  })),
              });
            }
            return items;
          })(),
        })),
    };
  });
  const remoteReferences = await remoteReferenceAudit(page, 0);
  const generation = await generationProgress(page);
  const screenshot = join(OUTPUT_DIR, `${label}-${Date.now()}.png`);
  await page.screenshot({ path: screenshot, fullPage: false, timeout: 30_000 }).catch(() => {});
  return { ...data, remoteReferences, generation, screenshot };
}

/**
 * 结果卡里嵌着播放器，直接点击经常被 <video> 抢走指针事件（Playwright 判定元素被遮挡而超时）。
 * 依次降级：普通点击 → force 点击 → 派发原生 click 事件；三种都失败才算失败。
 */
async function clickWithoutInterception(locator) {
  const attempts = [
    ["normal", () => locator.click({ timeout: 8_000 })],
    ["force", () => locator.click({ force: true, timeout: 8_000 })],
    ["dispatch", () => locator.evaluate((element) => {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    })],
  ];
  let lastError = null;
  for (const [label, run] of attempts) {
    try {
      await run();
      return label;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("结果卡点击失败");
}

/**
 * 长驻页面里即梦可能只渲染出空的播放器节点（<video> 没挂载），自动化就永远等不到原文件。
 * 重载页面并回到该任务所在的工作区，记录与播放器会重新挂载——实测这是可靠的恢复手段。
 */
async function rehydrateResultList(page, task) {
  if (task.submissionAttempt) {
    await restoreGenerationWorkspace(page, task);
    return; // Search other history only by the persisted nonce-bound result UUID.
  }
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
  await page.waitForTimeout(2_500);
  const labels = [task?.automation?.dedicatedSessionName, "默认创作"]
    .filter((value) => typeof value === "string" && value.trim());
  for (const label of labels) {
    const row = page.locator('[class*="workspace-row-"]:visible', { hasText: label }).first();
    if (!(await row.count())) continue;
    await row.click({ force: true }).catch(() => {});
    await page.waitForTimeout(2_500);
    if (await page.locator("[data-generated-record-key]").count()) return;
  }
  const rows = page.locator('[class*="workspace-row-"]:visible');
  const total = Math.min(await rows.count(), 8);
  for (let index = 0; index < total; index += 1) {
    await rows.nth(index).click({ force: true }).catch(() => {});
    await page.waitForTimeout(1_500);
    if (await page.locator("[data-generated-record-key]").count()) return;
  }
}

async function openGeneratePage(page, task) {
  const targetUrl = task.remoteUrl || task.pageUrl;
  if (!page.url().startsWith(targetUrl)) {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  } else {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
  }
  await page.locator('[role=combobox]:visible').filter({ hasText: /Agent 模式|视频生成|图片生成/ }).first()
    .waitFor({ state: "visible", timeout: 30_000 })
    .catch(() => {});
  await page.waitForTimeout(1_500);
  const promotionModal = page.locator('[class*="modal-wrapper-"]:visible').filter({
    hasText: /立即体验.*Seedance 2\.5 样片模式|Seedance 2\.5 样片模式.*即梦网页版全新体验/,
  }).last();
  if (await promotionModal.count()) {
    const close = promotionModal.locator('.lv-modal-close-icon').last();
    if (!(await close.count())) {
      throw new Error("检测到即梦产品体验弹层，但没有找到关闭控件；拒绝盲点页面");
    }
    await close.click({ force: true });
    await promotionModal.waitFor({ state: "hidden", timeout: 10_000 });
  }
  const marker = await page.locator('html[data-starforge-jimeng-upload-bridge="input-file-v1"]').count();
  if (!marker) {
    throw new Error('即梦上传桥未加载：缺少 data-starforge-jimeng-upload-bridge="input-file-v1"。请确认扩展已加载并刷新页面。');
  }
}

async function waitForPageStable(page, timeoutMs = 30_000) {
  await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 12_000 }).catch(() => {});
  const deadline = Date.now() + timeoutMs;
  let previous = "";
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    let state;
    try {
      state = await page.evaluate(() => ({ url: location.href, ready: document.readyState }));
    } catch {
      await page.waitForTimeout(300);
      continue;
    }
    const signature = `${state.url}|${state.ready}`;
    if (signature !== previous) {
      previous = signature;
      stableSince = Date.now();
    }
    if (state.ready === "complete" && Date.now() - stableSince >= 2_000) return state;
    await page.waitForTimeout(300);
  }
  throw new Error(`页面在 ${Math.round(timeoutMs / 1000)} 秒内未稳定，拒绝开始上传参考图`);
}

async function ensureNewConversation(page, task, kernelApi, jobId) {
  const witness = await startFreshTaskConversation(page, task, { isCurrent: async () => {
    const current = await getTask(kernelApi, jobId);
    assertUnsubmittedTask(current);
    return current.promptSha256 === task.promptSha256 && current.workerSlot === task.workerSlot;
  } });
  const stable = await waitForPageStable(page);
  let references = await safeReferenceSnapshot(page);
  if (references && references.length > 0) {
    const reader = await createJimengStateReader(page).catch(() => null);
    try { await clearReferenceImages(page, reader); } finally { await reader?.close(); }
    references = await safeReferenceSnapshot(page);
  }
  if (references === null || references.length > 0) {
    throw new Error(`新建对话后参考图区域未清空（${references?.length ?? "unknown"}），拒绝在旧任务残留上上传`);
  }
  return { reused: witness.reused, witness, url: page.url(), stableUrl: stable.url, referenceCount: references.length };
}

async function nameTaskConversation(page, task, kernelApi, jobId, leaseToken, afterSubmission = false) {
  const witness = task.automation?.conversationWitness;
  if (!witness || task.automation?.conversationWorkspace) return;
  try {
    const workspace = await renameFreshTaskConversation(page, task, witness, {
      afterSubmission,
      isCurrent: async () => {
        const current = await getTask(kernelApi, jobId);
        if (current.id !== task.id || current.promptSha256 !== task.promptSha256 || current.workerSlot !== task.workerSlot
          || current.automation?.lease?.token !== leaseToken
          || JSON.stringify(current.referenceImages) !== JSON.stringify(task.referenceImages)
          || ["completed", "failed", "cancelled", "paused", "awaiting_manual"].includes(current.state)) return false;
        if (afterSubmission) return current.boundRecord?.recordKey === task.boundRecord?.recordKey
          && current.submissionAttempt?.nonce === task.submissionAttempt?.nonce;
        return !current.submissionAttempt && !current.submittedAt && !current.boundRecord;
      },
    });
    const updated = await patchTask(kernelApi, jobId, leaseToken, { conversationWorkspace: workspace,
      conversationRenamedAt: workspace.verifiedAt, remoteUrl: workspace.pageUrl, workPageFingerprint: workspace.pageUrl });
    Object.assign(task, updated.task);
  } catch (error) {
    await page.keyboard.press("Escape").catch(() => {});
    // Some creation pages expose the ordinary conversation only after payment.
    // Naming failures after payment NEVER cause a second submission or suppress collection.
    if (!afterSubmission && !/JIMENG_CONVERSATION_NOT_CREATED|JIMENG_SHARED_WORKSPACE/.test(String(error))) throw error;
    console.log(JSON.stringify({ jobId, conversationNaming: "pending", afterSubmission, reason: String(error) }));
  }
}

async function submitReadiness(page) {
  const submit = page.locator("button.submit-button-hEPL4O:visible, button.submit-button-mPqQot:visible").last();
  if (!(await submit.count())) return { found: false, enabled: false, reason: "submit-button-not-found" };
  await page.waitForTimeout(1_000);
  const enabled = await submit.isEnabled();
  return {
    found: true,
    enabled,
    className: String(await submit.getAttribute("class") ?? ""),
    disabledAttribute: await submit.getAttribute("disabled"),
  };
}

async function selectMode(page) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let mode = page.locator('[role=combobox]:visible').filter({ hasText: /Agent 模式|视频生成|图片生成/ }).first();
    const deadline = Date.now() + 20_000;
    while (!(await mode.count()) && Date.now() < deadline) {
      await page.waitForTimeout(300);
      mode = page.locator('[role=combobox]:visible').filter({ hasText: /Agent 模式|视频生成|图片生成/ }).first();
    }
    if (!(await mode.count())) throw new Error("没有找到生成模式选择控件");
    const text = ((await mode.textContent()) || "").replace(/\s+/g, " ").trim();
    if (text.includes("视频生成")) return text;
    try {
      await mode.click();
    } catch (error) {
      lastError = error;
      await page.waitForTimeout(800);
      continue;
    }
    const optionDeadline = Date.now() + 15_000;
    while (Date.now() < optionDeadline) {
      const option = page.locator('[role=option]:visible').filter({ hasText: /^视频生成$/ }).last();
      if (await option.count()) {
        try {
          await option.click();
          await page.waitForTimeout(1_200);
          const selected = page.locator('[role=combobox]:visible').filter({ hasText: /视频生成/ }).first();
          if (await selected.count()) return ((await selected.textContent()) || "视频生成").replace(/\s+/g, " ").trim();
        } catch (error) {
          lastError = error;
        }
      }
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(800);
  }
  throw new Error(`生成模式切换失败${lastError ? `：${lastError instanceof Error ? lastError.message : String(lastError)}` : ""}`);
}
async function selectModel(page, model) {
  const visibleModel = (text) => {
    const value = String(text ?? "").replace(/\s+/g, " ").trim();
    return value.match(/即梦\s*Seedance\s*2\.5\s*[（(]\s*样片模式\s*[）)]/iu)?.[0]
      ?? value.match(/即梦\s*Seedance\s*2\.0\s*mini/iu)?.[0]
      ?? value.match(/即梦\s*Seedance\s*2\.5(?!\s*[（(]\s*样片模式)/iu)?.[0]
      ?? "";
  };
  const modelKey = (text) => String(text ?? "").toLowerCase()
    .replace(/^即梦\s*/u, "")
    .replace(/^seedance\s*/u, "")
    .replace(/[（]/gu, "(").replace(/[）]/gu, ")")
    .replace(/\s+/gu, "");
  const requestedKey = modelKey(model);
  let triggers = page.locator('[role=combobox]:visible').filter({ hasText: /Seedance/ });
  const deadline = Date.now() + 20_000;
  while (!(await triggers.count()) && Date.now() < deadline) {
    await page.waitForTimeout(300);
    triggers = page.locator('[role=combobox]:visible').filter({ hasText: /Seedance/ });
  }
  const trigger = triggers.last();
  if (!(await trigger.count())) throw new Error(`没有找到模型选择控件，目标模型：${model}`);
  const current = ((await trigger.textContent()) || "").replace(/\s+/g, " ").trim();
  const currentModel = visibleModel(current);
  if (modelKey(currentModel) === requestedKey) {
    return {
      optionText: currentModel,
      selectorText: currentModel,
      rawOptionText: current,
      rawSelectorText: current,
      rawCurrent: current,
      alreadySelected: true,
    };
  }
  await trigger.click();
  await page.waitForTimeout(300);
  const options = await page.locator('[role=option]:visible').all();
  let option;
  let rawOptionText = "";
  for (const candidate of options) {
    const raw = ((await candidate.textContent()) || "").replace(/\s+/g, " ").trim();
    if (modelKey(visibleModel(raw)) !== requestedKey) continue;
    option = candidate;
    rawOptionText = raw;
    break;
  }
  if (!option) throw new Error(`模型菜单中没有与 ${model} 完全一致的选项`);
  await option.click({ force: true });
  await page.waitForTimeout(700);
  const selected = ((await trigger.textContent()) || "").replace(/\s+/g, " ").trim();
  if (modelKey(visibleModel(selected)) !== requestedKey) throw new Error(`模型切换后页面显示为 ${selected}，不是 ${model}`);
  return { optionText: visibleModel(rawOptionText), selectorText: visibleModel(selected), rawOptionText, rawSelectorText: selected, rawCurrent: current };
}
async function configureSettings(page, task) {
  const requestedMode = "视频生成";
  const requestedAspectRatio = task.options?.aspectRatio ?? "3:4";
  const requestedResolution = String(task.options?.resolution ?? "720P").toUpperCase();
  const requestedDurationSeconds = Math.max(4, Math.min(15, Math.round(Number(task.options?.durationSeconds ?? 10))));

  const normalize = (value) => String(value ?? "").replace(/\s+/g, "").toUpperCase();
  let ratioButton = page.locator("button:visible").filter({ hasText: /^\d+:\d+.*(?:480P|720P|1080P)/ }).last();
  const ratioDeadline = Date.now() + 20_000;
  while (!(await ratioButton.count()) && Date.now() < ratioDeadline) {
    await page.waitForTimeout(300);
    ratioButton = page.locator("button:visible").filter({ hasText: /^\d+:\d+.*(?:480P|720P|1080P)/ }).last();
  }
  if (!(await ratioButton.count())) throw new Error("没有找到画幅/分辨率按钮");
  let ratioText = ((await ratioButton.textContent()) || "").replace(/\s+/g, " ").trim();
  if (!(ratioText.includes(requestedAspectRatio) && normalize(ratioText).includes(requestedResolution))) {
    let switched = false;
    for (let attempt = 0; attempt < 3 && !switched; attempt += 1) {
      // Jimeng's current radio labels use a no-box layout, so Playwright does
      // not consider the <label> itself visible even though its child tile is.
      // Target that rendered tile while retaining the input value as identity.
      const ratioRadio = page.locator(`label.lv-radio:has(input[type="radio"][value="${requestedAspectRatio}"]) > [class*="radio-"]:visible`).last();
      const resolutionValue = requestedResolution.toLowerCase();
      const resolutionRadio = page.locator(`label.lv-radio:has(input[type="radio"][value="${resolutionValue}"]) > [class*="radio-"]:visible`).last();
      if (!(await ratioRadio.count()) || !(await resolutionRadio.count())) {
        await ratioButton.click({ force: true }).catch(() => {});
        await page.waitForTimeout(500);
      }
      const visibleRatioRadio = page.locator(`label.lv-radio:has(input[type="radio"][value="${requestedAspectRatio}"]) > [class*="radio-"]:visible`).last();
      const visibleResolutionRadio = page.locator(`label.lv-radio:has(input[type="radio"][value="${resolutionValue}"]) > [class*="radio-"]:visible`).last();
      const legacyRatioOption = page.locator('[role=option]:visible').filter({ hasText: new RegExp(`^\\s*${requestedAspectRatio.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`) }).last();
      const legacyResolutionOption = page.locator('[role=option]:visible').filter({ hasText: new RegExp(`^\\s*${requestedResolution}\\s*$`, "i") }).last();
      const ratioOption = (await visibleRatioRadio.count()) ? visibleRatioRadio : legacyRatioOption;
      const resolutionOption = (await visibleResolutionRadio.count()) ? visibleResolutionRadio : legacyResolutionOption;
      if (!(await ratioOption.count())) throw new Error(`没有找到画幅选项 ${requestedAspectRatio}`);
      if (!(await resolutionOption.count())) throw new Error(`没有找到分辨率选项 ${requestedResolution}`);
      const selectedRatio = page.locator(`input[type="radio"][value="${requestedAspectRatio}"]:checked`);
      if (!(await selectedRatio.count())) {
        await ratioOption.click({ force: true });
        await page.waitForTimeout(300);
      }
      const selectedResolution = page.locator(`input[type="radio"][value="${resolutionValue}"]:checked`);
      if (!(await selectedResolution.count())) {
        await resolutionOption.click({ force: true });
        await page.waitForTimeout(500);
      }
      ratioButton = page.locator("button:visible").filter({ hasText: /^\d+:\d+.*(?:480P|720P|1080P)/ }).last();
      ratioText = ((await ratioButton.textContent()) || "").replace(/\s+/g, " ").trim();
      switched = ratioText.includes(requestedAspectRatio) && normalize(ratioText).includes(requestedResolution);
    }
    if (!switched) throw new Error(`无法切换画幅/分辨率为 ${requestedAspectRatio} ${requestedResolution}`);
    ratioText = ((await page.locator("button:visible").filter({ hasText: /^\d+:\d+.*(?:480P|720P|1080P)/ }).last().textContent()) || "").replace(/\s+/g, " ").trim();
  }
  if (!(ratioText.includes(requestedAspectRatio) && normalize(ratioText).includes(requestedResolution))) {
    throw new Error(`画幅/分辨率实际为 ${ratioText}，不是 ${requestedAspectRatio} ${requestedResolution}`);
  }

  let durationButton = page.locator("button:visible").filter({ hasText: /^\d+s$/ }).last();
  const durationDeadline = Date.now() + 20_000;
  while (!(await durationButton.count()) && Date.now() < durationDeadline) {
    await page.waitForTimeout(300);
    durationButton = page.locator("button:visible").filter({ hasText: /^\d+s$/ }).last();
  }
  if (!(await durationButton.count())) throw new Error("没有找到视频时长按钮");
  let durationText = ((await durationButton.textContent()) || "").replace(/\s+/g, " ").trim();
  let actualDuration = Number(durationText.match(/(\d+)/)?.[1]);
  if (actualDuration !== requestedDurationSeconds) {
    // The current Jimeng duration popover only opens through the normal
    // pointer-actionability path. A forced click can leave the button text
    // unchanged without mounting the spinbutton panel.
    await durationButton.click();
    await page.waitForTimeout(400);
    const durationInput = page.locator('input[role="spinbutton"]:visible').last();
    if (!(await durationInput.count())) throw new Error("没有找到视频时长输入框");
    await durationInput.fill(String(requestedDurationSeconds));
    await durationInput.press("Enter");
    actualDuration = Number(await durationInput.inputValue());
    if (actualDuration !== requestedDurationSeconds) {
      throw new Error(`时长输入框值为 ${actualDuration}，不是 ${requestedDurationSeconds}`);
    }
    await durationInput.blur();
    await page.waitForTimeout(500);
    durationText = `${actualDuration}s`;
  }
  // Both the ratio/resolution panel and the duration slider are floating layers.
  // Dismiss any still-open layer before later steps click the prompt editor.
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(200);
  const modeText = ((await page.locator('[role=combobox]:visible').filter({ hasText: /Agent 模式|视频生成|图片生成/ }).first().textContent()) || "").replace(/\s+/g, " ").trim();
  if (!modeText.includes(requestedMode) || /agent/i.test(modeText)) {
    throw new Error(`生成模式实际为 ${modeText || "未找到"}，不是 ${requestedMode}`);
  }
  return {
    requestedMode,
    modeText,
    requestedAspectRatio,
    // textContent can concatenate "3:4" and "480P" as "3:4480P".
    // Strip the resolution first so the ratio regex cannot consume its digits.
    aspectRatioText: ratioText.split(/(?:480P|720P|1080P)/i)[0].match(/\d+:\d+/)?.[0] ?? "",
    requestedResolution,
    resolutionText: ratioText.match(/(?:480P|720P|1080P)/i)?.[0] ?? "",
    requestedDurationSeconds,
    durationText,
    verifiedAt: new Date().toISOString(),
  };
}
async function referenceSnapshot(page) {
  return page.evaluate(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    };
    const scopes = [...document.querySelectorAll('[data-content-generator-references="true"]')];
    const scope = scopes.find(visible) ?? scopes[0];
    if (!scope) return [];
    const items = [...scope.querySelectorAll('[class*="reference-item-"], [class*="reference-EKnjfr"]')]
      .map((item, domIndex) => {
        const image = item.querySelector("img");
        const src = image?.currentSrc || image?.src || "";
        if (!image || !src) return null;
        return {
          domIndex,
          dataIndex: Number(item.getAttribute("data-index") ?? domIndex),
          src,
          alt: image.getAttribute("alt") ?? "",
        };
      })
      .filter(Boolean);
    return [...new Map(items.map((item) => [item.src, item])).values()];  });
}

async function safeReferenceSnapshot(page) {
  try {
    return await referenceSnapshot(page);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Execution context was destroyed|frame was detached|Target closed|Cannot find context/i.test(message)) {
      await page.waitForTimeout(750).catch(() => {});
      return null;
    }
    throw error;
  }
}

async function resolveJimengModuleObjectId(cdp) {
  const evaluated = await cdp.send("Runtime.evaluate", { expression: `(() => { const control = document.querySelector('[data-content-generator-references="true"] [id*="-reference-upload-"]'); if (!control) return null; const key = Object.keys(control).find((name) => name.startsWith('__reactFiber$')); let fiber = key ? control[key] : null; while (fiber) { const props = fiber.memoizedProps; if (props && typeof props.onChange === "function" && props.multiple === true) return props.onChange; fiber = fiber.return; } return null; })()`, returnByValue: false });
  const functionId = evaluated.result?.objectId;
  if (!functionId) throw new Error("即梦参考状态：未找到 onChange 闭包");
  const functionProps = await cdp.send("Runtime.getProperties", { objectId: functionId, ownProperties: false });
  const scopesId = functionProps.internalProperties?.find((item) => item.name === "[[Scopes]]")?.value?.objectId;
  if (!scopesId) throw new Error("即梦参考状态：未找到函数作用域");
  const scopes = await cdp.send("Runtime.getProperties", { objectId: scopesId, ownProperties: true });
  for (const scope of scopes.result.filter((item) => /^\d+$/.test(item.name))) {
    const scopeId = scope.value?.objectId;
    if (!scopeId) continue;
    const vars = await cdp.send("Runtime.getProperties", { objectId: scopeId, ownProperties: true });
    const module = vars.result.find((item) => item.name === "n" && item.value?.objectId);
    if (module) return module.value.objectId;
  }
  throw new Error("即梦参考状态：未找到模块闭包");
}
async function createJimengStateReader(page) {
  const cdp = await page.context().newCDPSession(page);
  let moduleObjectId = "";
  async function moduleId() { if (moduleObjectId) return moduleObjectId; moduleObjectId = await resolveJimengModuleObjectId(cdp); return moduleObjectId; }
  async function read() { try { const objectId = await moduleId(); const response = await cdp.send("Runtime.callFunctionOn", { objectId, functionDeclaration: `function () { const manager = this._videoGeneratorManager; const omni = manager?.omniReferenceManager; const refs = Array.isArray(omni?.data?.references) ? omni.data.references : []; return { source: "app-state", totalCount: refs.length, uploading: refs.some((item) => item?._uploading === true), refs: refs.map((item) => ({ id: String(item?.id || ""), name: String(item?.name || item?.file?.name || ""), type: String(item?.type || ""), uploadStatus: String(item?.uploadStatus || ""), url: String(item?.url || item?.uri || "") })) }; }`, returnByValue: true, awaitPromise: true }); if (!response.result?.value) throw new Error("即梦参考状态：模块返回为空"); return response.result.value; } catch (error) { moduleObjectId = ""; throw error; } }
  async function clear() { const objectId = await moduleId(); const response = await cdp.send("Runtime.callFunctionOn", { objectId, functionDeclaration: `async function () { const omni = this._videoGeneratorManager?.omniReferenceManager; const refs = Array.isArray(omni?.data?.references) ? [...omni.data.references] : []; if (refs.length > 0) await omni.removeReferenceResources(refs); return { removed: refs.length, remaining: Array.isArray(omni?.data?.references) ? omni.data.references.length : 0 }; }`, returnByValue: true, awaitPromise: true }); return response.result?.value || { removed: 0, remaining: 0 }; }
  return { read, clear, close: async () => { await cdp.detach().catch(() => {}); } };
}
async function readJimengReferenceState(page) { const reader = await createJimengStateReader(page); try { return await reader.read(); } finally { await reader.close(); } }
async function remoteReferenceAudit(page, expectedCount) {
  try {
    const state = await readJimengReferenceState(page);
    const refs = Array.isArray(state.refs) ? state.refs : [];
    const fingerprints = refs.map((item) => createHash("sha256").update(String(item.id || item.name || item.url)).digest("hex"));
    const uniqueCount = new Set(fingerprints).size;
    return { expectedCount, receivedCount: refs.length, uniqueCount, duplicateCount: refs.length - uniqueCount, fingerprints, fingerprintMode: "app-state", order: refs.map((item) => item.name), verifiedAt: new Date().toISOString() };
  } catch {}
  let urls = [];
  for (let attempt = 0; attempt < 600; attempt += 1) {
    urls = await page.evaluate(() => [...new Set(
      [...document.querySelectorAll('[data-content-generator-references="true"] [class*="reference-item-"] img, [data-content-generator-references="true"] [class*="reference-EKnjfr"] img')]
        .map((image) => image.currentSrc || image.src)
        .filter((src) => /^(?:https?:|blob:)/.test(src) && (/^blob:/.test(src) || /dreamina-sign\.byteimg\.com|byteimg\.com/i.test(src))),
    )]);
    if (!expectedCount || urls.length >= expectedCount) break;
    await page.waitForTimeout(500);
  }
  const fingerprints = urls.map((url) => createHash("sha256").update(url.split("?")[0]).digest("hex"));
  const uniqueCount = new Set(fingerprints).size;
  return {
    expectedCount,
    receivedCount: urls.length,
    uniqueCount,
    duplicateCount: urls.length - uniqueCount,
    fingerprints,
    fingerprintMode: "remote-url",
    verifiedAt: new Date().toISOString(),
  };
}

async function generationProgress(page) {
  const text = await page.locator("body").innerText();
  const percentMatch = text.match(/(\d{1,3})\s*%/);
  const percent = percentMatch ? Number(percentMatch[1]) : null;
  const videoCount = await page.locator("video").count();
  const generating = /造梦中|生成中/.test(text);
  return { generating, percent, videoCount };
}

function referenceMimeType(filePath) {
  const extension = extname(filePath).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".webp") return "image/webp";
  if (extension === ".gif") return "image/gif";
  if (extension === ".bmp") return "image/bmp";
  return "image/jpeg";
}

async function visualFingerprints(page, sources) {
  return page.evaluate(async (sourceList) => {
    function bitsToHex(bits) {
      let output = "";
      for (let offset = 0; offset < bits.length; offset += 8) {
        let value = 0;
        for (let bit = 0; bit < 8; bit += 1) value = (value << 1) | (bits[offset + bit] ?? 0);
        output += value.toString(16).padStart(2, "0");
      }
      return output;
    }

    async function fingerprint(source) {
      const image = new Image();
      image.decoding = "async";
      image.src = source;
      if (typeof image.decode === "function") {
        await image.decode();
      } else {
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error("image load failed"));
        });
      }
      const canvas = document.createElement("canvas");
      canvas.width = 17;
      canvas.height = 16;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("canvas context unavailable");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const gray = new Array(canvas.width * canvas.height);
      for (let index = 0; index < gray.length; index += 1) {
        const offset = index * 4;
        gray[index] = pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114;
      }
      let sum = 0;
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) sum += gray[y * 17 + x];
      }
      const average = sum / 256;
      const aBits = new Array(256);
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) aBits[y * 16 + x] = gray[y * 17 + x] >= average ? 1 : 0;
      }
      const dBits = new Array(256);
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) dBits[y * 16 + x] = gray[y * 17 + x] > gray[y * 17 + x + 1] ? 1 : 0;
      }
      return {
        ahash: bitsToHex(aBits),
        dhash: bitsToHex(dBits),
        width: image.naturalWidth || image.width,
        height: image.naturalHeight || image.height,
      };
    }

    const result = [];
    for (let index = 0; index < sourceList.length; index += 1) {
      try {
        result.push({ ok: true, ...(await fingerprint(sourceList[index])) });
      } catch (error) {
        result.push({ ok: false, error: String(error?.message || error) });
      }
    }
    return result;
  }, sources);
}

async function localVisualFingerprints(page, paths) {
  const sources = paths.map((filePath) => {
    const bytes = readFileSync(filePath);
    return `data:${referenceMimeType(filePath)};base64,${bytes.toString("base64")}`;
  });
  const fingerprints = await visualFingerprints(page, sources);
  const failed = fingerprints.findIndex((item) => item.ok !== true);
  if (failed >= 0) {
    throw new Error(`无法生成本地参考图视觉指纹：第 ${failed + 1} 张 ${fingerprints[failed]?.error ?? "unknown error"}`);
  }
  return fingerprints;
}

function hexBitDistance(left, right) {
  if (left.length !== right.length) return Number.MAX_SAFE_INTEGER;
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    let value = Number.parseInt(left[index], 16) ^ Number.parseInt(right[index], 16);
    while (value) {
      distance += value & 1;
      value >>= 1;
    }
  }
  return distance;
}

function visualDistance(left, right) {
  const ahashDistance = hexBitDistance(left.ahash, right.ahash);
  const dhashDistance = hexBitDistance(left.dhash, right.dhash);
  const leftAspect = left.width > 0 && left.height > 0 ? left.width / left.height : 1;
  const rightAspect = right.width > 0 && right.height > 0 ? right.width / right.height : 1;
  const aspectPenalty = Math.min(48, Math.round(Math.abs(Math.log(leftAspect / rightAspect)) * 24));
  return ahashDistance + dhashDistance + aspectPenalty;
}

async function auditReferenceOrder(page, paths, localFingerprints, reader = null) {
  const appState = reader ? await reader.read().catch(() => null) : await readJimengReferenceState(page).catch(() => null);
  const base = {
    expectedCount: paths.length,
    receivedCount: appState?.totalCount ?? 0,
    uniqueCount: 0,
    duplicateCount: 0,
    fingerprints: paths.map((filePath) => createHash("sha256").update(readFileSync(filePath)).digest("hex")),
    fingerprintMode: "visual-ahash+dhash-v1",
    orderVerified: false,
    expectedOrder: paths.map((_, index) => index + 1),
    order: [],
    matching: [],
    verifiedAt: new Date().toISOString(),
  };
  if (appState) {
    const expectedNames = paths.map((filePath) => basename(filePath, extname(filePath)));
    const actualNames = appState.refs.map((item) => String(item.name || "").replace(/\.(jpe?g|png|webp|bmp|gif|tiff?)$/i, ""));
    const order = actualNames.map((name) => {
      const index = expectedNames.indexOf(name);
      return index >= 0 ? index + 1 : 0;
    });
    const orderVerified = actualNames.length === expectedNames.length && actualNames.every((name, index) => name === expectedNames[index]);
    return {
      ...base,
      receivedCount: appState.totalCount,
      uniqueCount: new Set(appState.refs.map((item) => item.id || item.name)).size,
      duplicateCount: appState.totalCount - new Set(appState.refs.map((item) => item.id || item.name)).size,
      fingerprintMode: "app-state+file-name",
      order,
      orderVerified,
      reason: orderVerified ? "" : `即梦内部参考顺序为 ${actualNames.join(", ")}，期望 ${expectedNames.join(", ")}`,
    };
  }
  let snapshot = await safeReferenceSnapshot(page);
  if (snapshot === null) {
    await page.waitForTimeout(1_000);
    snapshot = await safeReferenceSnapshot(page);
  }
  if (snapshot === null) throw new Error("页面导航后仍未恢复，无法审计参考图顺序");
  base.receivedCount = snapshot.length;
  if (snapshot.length !== paths.length) {
    return { ...base, reason: `DOM 参考图数量 ${snapshot.length} 与任务期望 ${paths.length} 不一致` };
  }
  const remoteFingerprints = await visualFingerprints(page, snapshot.map((item) => item.src));
  const failed = remoteFingerprints.findIndex((item) => item.ok !== true);
  if (failed >= 0) {
    return { ...base, reason: `无法读取页面第 ${failed + 1} 张参考图视觉指纹：${remoteFingerprints[failed]?.error ?? "unknown error"}` };
  }
  const matches = [];
  const usedLocal = new Set();
  let orderVerified = true;
  let reason = "";
  for (let pageIndex = 0; pageIndex < remoteFingerprints.length; pageIndex += 1) {
    const remote = remoteFingerprints[pageIndex];
    const scores = localFingerprints.map((local, localIndex) => ({
      localIndex,
      distance: visualDistance(local, remote),
    })).sort((left, right) => left.distance - right.distance);
    const best = scores[0];
    const second = scores[1];
    const margin = second ? second.distance - best.distance : Number.MAX_SAFE_INTEGER;
    const exact = best.distance === 0 && best.localIndex === pageIndex;
    const accepted = best.localIndex === pageIndex
      && !usedLocal.has(best.localIndex)
      && best.distance <= 96
      && (exact || margin >= 10);
    if (!accepted) orderVerified = false;
    if (!reason && !accepted) {
      if (best.localIndex !== pageIndex) reason = `页面第 ${pageIndex + 1} 张匹配到任务第 ${best.localIndex + 1} 张`;
      else if (usedLocal.has(best.localIndex)) reason = `任务第 ${best.localIndex + 1} 张被重复匹配`;
      else if (best.distance > 96) reason = `页面第 ${pageIndex + 1} 张与任务第 ${pageIndex + 1} 张视觉距离 ${best.distance} 过大`;
      else reason = `页面第 ${pageIndex + 1} 张的匹配不够唯一：最佳 ${best.distance}，次佳 ${second?.distance ?? "n/a"}`;
    }
    usedLocal.add(best.localIndex);
    matches.push({
      pageIndex,
      dataIndex: snapshot[pageIndex].dataIndex,
      localIndex: best.localIndex,
      distance: best.distance,
      margin,
      accepted,
    });
  }
  const uniqueCount = new Set(remoteFingerprints.map((item) => `${item.ahash}:${item.dhash}`)).size;
  return {
    ...base,
    uniqueCount,
    duplicateCount: snapshot.length - uniqueCount,
    order: matches.map((item) => item.localIndex + 1),
    matching: matches,
    orderVerified,
    reason: orderVerified ? "" : reason,
    maxAcceptedDistance: 96,
    verifiedAt: new Date().toISOString(),
  };
}

async function clearReferenceImages(page, reader = null) {
  if (reader) {
    try {
      const state = await reader.read();
      if (state.totalCount === 0) return { removed: 0, source: 'app-state' };
    } catch {}
  }
  if (reader) {
    try {
      const result = await reader.clear();
      if (result.remaining === 0) return { removed: result.removed, source: "app-state" };
    } catch {}
  }
  let removed = 0;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const snapshot = await safeReferenceSnapshot(page);
    if (snapshot === null) continue;
    const before = snapshot.length;
    if (before === 0) return { removed };
    const clicked = await page.evaluate(() => {
      const scopes = [...document.querySelectorAll('[data-content-generator-references="true"]')];
      const scope = scopes.find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return getComputedStyle(candidate).display !== "none" && rect.width > 0 && rect.height > 0;
      }) ?? scopes[0];
      if (!scope) return false;
      const candidates = [...scope.querySelectorAll('[class*="reference-item-"], [class*="reference-EKnjfr"]')]
        .filter((candidate) => candidate.querySelector("img") && !candidate.parentElement?.closest('[class*="reference-item-"]'));
      const item = candidates.reverse().find((candidate) => candidate.querySelector('[class*="remove-button-"]'));
      const remove = item?.querySelector('[class*="remove-button-"]');
      if (!remove) return false;
      remove.click();
      return true;
    });
    if (!clicked) throw new Error("发现旧参考图，但没有找到对应删除按钮；拒绝在脏 composer 上继续上传");
    const deadline = Date.now() + 10_000;
    let current = before;
    while (current >= before && Date.now() < deadline) {
      await page.waitForTimeout(200);
      const next = await safeReferenceSnapshot(page);
      if (next !== null) current = next.length;
    }
    if (current >= before) throw new Error(`删除旧参考图后 DOM 数量仍为 ${current}`);
    removed += 1;
  }
  throw new Error("清理旧参考图超过安全次数限制");
}
async function waitForReferenceCount(page, expectedCount, onProgress, mode, timeoutMs = 120_000, reader = null) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  while (Date.now() < deadline) {
    const state = reader ? await reader.read().catch(() => null) : null;
    const snapshot = state ? null : await safeReferenceSnapshot(page);
    if (!state && snapshot === null) continue;
    const count = state ? state.totalCount : snapshot.length;
    if (count !== lastCount) {
      lastCount = count;
      await onProgress({ uploaded: count, expected: expectedCount, mode, phase: "uploading" });
    }
    if (count >= expectedCount) return count;
    await page.waitForTimeout(250);
  }
  const state = reader ? await reader.read().catch(() => null) : null;
  const snapshot = state ? null : await safeReferenceSnapshot(page);
  const count = state ? state.totalCount : (snapshot?.length ?? lastCount);
  throw new Error(`${mode} 上传超时：${count}/${expectedCount}`);
}

function randomInteger(minimum, maximum) {
  return Math.floor(Math.random() * (maximum - minimum + 1)) + minimum;
}

async function humanPause(page, minimum = 700, maximum = 1_800) {
  await page.waitForTimeout(randomInteger(minimum, maximum));
}

async function humanHover(page, locator) {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  const box = await locator.boundingBox();
  if (!box) return null;
  const x = box.x + box.width * (0.35 + Math.random() * 0.3);
  const y = box.y + box.height * (0.35 + Math.random() * 0.3);
  const startX = box.x + box.width * (0.1 + Math.random() * 0.2);
  const startY = box.y + box.height * (0.1 + Math.random() * 0.2);
  await page.mouse.move(startX, startY, { steps: randomInteger(5, 12) });
  await page.mouse.move(x, y, { steps: randomInteger(3, 8) });
  await page.mouse.move(x + randomInteger(-2, 2), y + randomInteger(-2, 2), { steps: 2 });
  await page.mouse.move(x, y, { steps: 2 });
  await humanPause(page, 450, 1_100);
  return { x, y };
}

async function chooseReferenceFilesNative(page, paths) {
  const folder = dirname(paths[0]);
  const names = paths.map((filePath) => basename(filePath));
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.bringToFront");
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false });
    const root = page.locator('[data-content-generator-references="true"]:visible').last();
    const control = root.locator('[id*="-reference-upload-"]:visible').first();
    if (!(await control.count())) throw new Error("没有找到可见的参考图上传控件");
    await humanHover(page, control);
    const box = await control.boundingBox();
    if (!box) throw new Error("无法取得参考图上传控件坐标");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await page.waitForTimeout(350);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await page.waitForTimeout(120);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    await page.waitForTimeout(800);
    execFileSync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", join(ROOT, "scripts", "native-select-files.ps1"),
      "-Folder", folder,
      "-NamesCsv", names.join(","),
    ], { encoding: "utf8", timeout: 120_000, windowsHide: true });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function chooseReferenceFilesFiber(page, paths) {
  const cdp = await page.context().newCDPSession(page);
  const inputId = "__starforge-jimeng-upload-input";
  try {
    await cdp.send("Runtime.enable");
    const callback = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const control = document.querySelector('[data-content-generator-references="true"] [id*="-reference-upload-"]');
        if (!control) return null;
        const key = Object.keys(control).find((name) => name.startsWith('__reactFiber$'));
        let fiber = key ? control[key] : null;
        while (fiber) {
          const props = fiber.memoizedProps;
          if (props && typeof props.onChange === "function" && props.multiple === true) return props.onChange;
          fiber = fiber.return;
        }
        return null;
      })()`,
      returnByValue: false,
    });
    const callbackId = callback.result?.objectId;
    if (!callbackId) throw new Error("即梦上传桥：未找到参考图 onChange 回调");
    const input = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        let input = document.getElementById(${JSON.stringify(inputId)});
        if (!input) {
          input = document.createElement('input');
          input.type = 'file';
          input.multiple = true;
          input.id = ${JSON.stringify(inputId)};
          input.style.position = 'fixed';
          input.style.left = '-10000px';
          input.setAttribute('aria-hidden', 'true');
          document.body.appendChild(input);
        }
        input.value = '';
        return input;
      })()`,
      returnByValue: false,
    });
    const inputObjectId = input.result?.objectId;
    if (!inputObjectId) throw new Error("即梦上传桥：无法创建临时文件输入");
    await page.locator(`#${inputId}`).setInputFiles(paths);
    const invoked = await cdp.send("Runtime.callFunctionOn", {
      objectId: callbackId,
      functionDeclaration: "async function(input){ return this(Array.from(input.files)); }",
      arguments: [{ objectId: inputObjectId }],
      awaitPromise: true,
      returnByValue: true,
    });
    if (invoked.exceptionDetails) {
      throw new Error(`即梦上传桥回调失败：${invoked.exceptionDetails.text ?? "unknown error"}`);
    }
  } finally {
    await page.evaluate((id) => document.getElementById(id)?.remove(), inputId).catch(() => {});
    await cdp.detach().catch(() => {});
  }
}
async function chooseReferenceFiles(page, control, paths) {
  const point = await humanHover(page, control);
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 20_000 });
  if (point) await page.mouse.move(point.x, point.y, { steps: 2 });
  await control.click({ force: true });
  const chooser = await chooserPromise;
  await humanPause(page, 350, 900);
  await chooser.setFiles(paths);
}

async function waitForUploadIdle(page, expectedCount, onProgress, mode, timeoutMs = 45_000, reader = null) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const state = reader ? await reader.read().catch(() => null) : null;
    const snapshot = state ? null : await safeReferenceSnapshot(page);
    const count = state ? state.totalCount : snapshot?.length;
    if (typeof count === "number") {
      if (count !== lastCount) {
        lastCount = count;
        stableSince = Date.now();
        await onProgress({ uploaded: count, expected: expectedCount, mode, phase: "uploading" });
      }
      if (lastCount >= expectedCount && Date.now() - stableSince >= 4_000) return lastCount;
    }
    await page.waitForTimeout(500);
  }
  const state = reader ? await reader.read().catch(() => null) : null;
  const snapshot = state ? null : await safeReferenceSnapshot(page);
  throw new Error(`${mode} 上传后等待队列空闲超时：${state ? state.totalCount : (snapshot?.length ?? lastCount)}/${expectedCount}`);
}

async function uploadReferences(page, task, options = {}) {
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : async () => {};
  const paths = task.referenceImages.map((item) => item.uploadPath).filter(Boolean);
  if (paths.length !== task.referenceImages.length) throw new Error("任务包存在缺失的 uploadPath");
  if (paths.length === 0) {
    return { count: 0, uploadMode: "none", audit: await remoteReferenceAudit(page, 0), resumedFrom: 0, uploadedThisRun: 0 };
  }

  const reader = await createJimengStateReader(page).catch(() => null);
  try {
  const localFingerprints = await localVisualFingerprints(page, paths);
  await clearReferenceImages(page, reader);
  await onProgress({ uploaded: 0, expected: paths.length, mode: "human-batch", phase: "cleared" });

  const uploadChunk = async (filePaths, expectedAfter, mode, chunkNumber) => {
    const root = page.locator('[data-content-generator-references="true"]:visible').last();
    const control = root.locator('[id*="-reference-upload-"]:visible').first();
    if (!(await control.count())) throw new Error("没有找到可见的参考图上传控件");
    await chooseReferenceFilesFiber(page, filePaths);
    await waitForReferenceCount(page, expectedAfter, onProgress, mode, 180_000, reader);
    await waitForPageStable(page);
    const settledCount = await waitForUploadIdle(page, expectedAfter, onProgress, mode, 180_000, reader);
    if (settledCount !== expectedAfter) {
      throw new Error(`${mode} 第 ${chunkNumber} 组稳定计数为 ${settledCount}，本组期望 ${expectedAfter}`);
    }
    await humanPause(page, 1_600, 3_200);
  };

  let batchFallbackReason = "";
  let index = 0;
  let chunkNumber = 0;
  let consecutiveFailures = 0;
  const maxChunkAttempts = Math.max(6, paths.length * 2);
  while (index < paths.length && chunkNumber < maxChunkAttempts) {
    chunkNumber += 1;
    const batchSize = paths.length <= 9 ? paths.length : Math.min(randomInteger(6, 7), paths.length - index);
    const batchEnd = index + batchSize;
    try {
      await uploadChunk(paths.slice(index, batchEnd), batchEnd, "human-batch", chunkNumber);
      index = batchEnd;
      consecutiveFailures = 0;
      if (index < paths.length) await humanPause(page, 2_200, 4_500);
      continue;
    } catch (error) {
      batchFallbackReason = error instanceof Error ? error.message : String(error);
      await humanPause(page, 1_800, 3_800);
    }

    const state = reader ? await reader.read().catch(() => null) : null;
    const snapshot = state ? null : await safeReferenceSnapshot(page);
    const currentCount = state ? state.totalCount : (snapshot?.length ?? 0);
    if (currentCount > 0 && currentCount <= paths.length) {
      const prefixAudit = await auditReferenceOrder(
        page,
        paths.slice(0, currentCount),
        localFingerprints.slice(0, currentCount),
        reader,
      ).catch(() => null);
      if (prefixAudit?.orderVerified) {
        index = currentCount;
        consecutiveFailures = 0;
        await onProgress({ uploaded: index, expected: paths.length, mode: "human-batch", phase: "resumed" });
        if (index >= paths.length) break;
        continue;
      }
    }

    consecutiveFailures += 1;
    if (currentCount < index) {
      await clearReferenceImages(page, reader).catch(() => {});
      index = 0;
    }
    if (consecutiveFailures >= 3) break;
  }

  if (index >= paths.length) {
    const audit = await auditReferenceOrder(page, paths, localFingerprints, reader);
    if (!audit.orderVerified) throw new Error(`人类式分组上传顺序校验失败：${audit.reason}`);
    await onProgress({ uploaded: paths.length, expected: paths.length, mode: "human-batch", phase: "verified" });
    return {
      count: paths.length,
      uploadMode: "human-batch",
      audit,
      resumedFrom: 0,
      uploadedThisRun: paths.length,
    };
  }

  await clearReferenceImages(page, reader);
  await onProgress({ uploaded: 0, expected: paths.length, mode: "serial", phase: "fallback", reason: batchFallbackReason });
  for (let index = 0; index < paths.length; index += 1) {
    await uploadChunk([paths[index]], index + 1, "serial", index + 1);
  }
  const audit = await auditReferenceOrder(page, paths, localFingerprints, reader);
  if (!audit.orderVerified) throw new Error(`逐张上传顺序校验失败：${audit.reason}`);
  audit.batchFallbackReason = batchFallbackReason;
  await onProgress({ uploaded: paths.length, expected: paths.length, mode: "serial", phase: "verified" });
  return {
    count: paths.length,
    uploadMode: "serial",
    audit,
    resumedFrom: 0,
    uploadedThisRun: paths.length,
  };
  } finally {
    await reader?.close();
  }
}
async function fillPrompt(page, prompt) {
  const selector = "textarea:visible, [contenteditable='true']:visible";
  const candidates = page.locator(selector);
  const count = await candidates.count();
  if (count === 0) throw new Error("没有找到提示词输入框");
  let chosen = null;
  let chosenArea = 0;
  for (let index = 0; index < count; index += 1) {
    const candidate = candidates.nth(index);
    const box = await candidate.boundingBox();
    const area = box ? box.width * box.height : 0;
    if (area > chosenArea) {
      chosen = candidate;
      chosenArea = area;
    }
  }
  if (!chosen) throw new Error("没有找到可填写的提示词输入框");
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(200);
  await chosen.click({ force: true });
  await chosen.fill(prompt);
  const audit = await auditPrompt(page, prompt);
  if (!audit.canonicalMatch) throw new Error(`提示词写入后正文不一致：期望 ${audit.expectedLength} 字符，实际 ${audit.actualLength} 字符`);
  return { area: chosenArea, ...audit };
}

async function auditPrompt(page, prompt) {
  const candidates = page.locator("textarea:visible, [contenteditable='true']:visible");
  const count = await candidates.count();
  if (count === 0) throw new Error("没有找到提示词输入框");
  let chosen = null;
  let chosenArea = 0;
  for (let index = 0; index < count; index += 1) {
    const candidate = candidates.nth(index);
    const box = await candidate.boundingBox();
    const area = box ? box.width * box.height : 0;
    if (area > chosenArea) {
      chosen = candidate;
      chosenArea = area;
    }
  }
  if (!chosen) throw new Error("没有找到可核验的提示词输入框");
  const tagName = await chosen.evaluate((element) => element.tagName);
  const actualRaw = tagName === "TEXTAREA" || tagName === "INPUT"
    ? await chosen.inputValue()
    : await chosen.evaluate((element) => {
      // ProseMirror represents pasted newlines as sibling block nodes. Chromium's
      // innerText inserts an extra layout newline between those blocks, so using it
      // directly makes an unchanged prompt appear to contain blank lines. Serialize
      // the editor document by block instead; empty blocks remain empty entries and
      // therefore intentional blank lines are still preserved.
      if (element.classList.contains("ProseMirror") && element.children.length > 0) {
        return [...element.children]
          .map((child) => String(child.innerText ?? child.textContent ?? "").replace(/\r\n?/g, "\n"))
          .join("\n");
      }
      return element.innerText;
    });
  const normalizeLineEndings = (value) => String(value ?? "").replace(/\r\n?/g, "\n");
  const actual = normalizeLineEndings(actualRaw);
  const expected = normalizeLineEndings(prompt);
  const canonicalize = (value) => value.replace(/\s+/gu, "");
  const actualCanonical = canonicalize(actual);
  const expectedCanonical = canonicalize(expected);
  return {
    exactMatch: actual === expected,
    canonicalMatch: actualCanonical === expectedCanonical,
    actualLength: actual.length,
    expectedLength: expected.length,
    actualSha256: createHash("sha256").update(actual, "utf8").digest("hex"),
    expectedSha256: createHash("sha256").update(expected, "utf8").digest("hex"),
    actualCanonicalSha256: createHash("sha256").update(actualCanonical, "utf8").digest("hex"),
    expectedCanonicalSha256: createHash("sha256").update(expectedCanonical, "utf8").digest("hex"),
    area: chosenArea,
  };
}

async function readCreditInfo(page) {
  return page.evaluate(() => {
    const toNumber = (text) => {
      const normalized = String(text ?? "").replace(/[^\d.]/g, "");
      const value = Number(normalized);
      return Number.isFinite(value) && value > 0 ? value : null;
    };
    const textOf = (element) => String(element?.textContent ?? "").replace(/\s+/g, " ").trim();
    const actual = [...document.querySelectorAll('[class*="actual-credits-"]')].map((element) => toNumber(textOf(element))).filter((value) => value != null);
    const original = [...document.querySelectorAll('[class*="original-credits-"]')].map((element) => toNumber(textOf(element))).filter((value) => value != null);
    const labelled = [...document.body.innerText.matchAll(/(\d+(?:\.\d+)?)\s*积分/g)].map((match) => Number(match[1]));
    const dialogTexts = [...document.querySelectorAll('[role="dialog"], [class*="modal-"], [class*="dialog-"]')]
      .filter((element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; })
      .map((element) => String(element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 5);
    return {
      actualCredits: [...new Set(actual)],
      originalCredits: [...new Set(original)],
      labelledCredits: labelled.slice(0, 20),
      maxActualCredits: actual.length ? Math.max(...actual) : null,
      dialogTexts,
    };
  });
}

async function hasSubmittedRecord(page, prompt) {
  const expected = String(prompt ?? "").replace(/\s+/gu, "");
  if (expected.length < 8) return { checked: false, reason: "prompt-too-short" };
  const snippet = expected.slice(0, 32);
  return page.evaluate(({ expectedPrompt, searchSnippet }) => {
    const normalize = (value) => String(value ?? "").replace(/\s+/gu, "");
    const records = [...document.querySelectorAll('[data-generated-record-key]')]
      .filter((element) => /video-record|image-record/.test(String(element.className ?? "")));
    const nearHits = [];
    const exactHits = [];
    for (const record of records) {
      const isVisible = (element) => {
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      };
      // 即梦会把当前尚未提交的活动编辑器也包在 video-record 节点中。
      // 该节点已经包含完整提示词和参考图，但没有生成结果/进度/历史操作，
      // 不能把它当成已提交记录，否则 prepare 后的首次提交会被误判为重复。
      const activeEditor = [...record.querySelectorAll(".ProseMirror")]
        .some(isVisible);
      const hasResultVideo = record.querySelectorAll("video").length > 0;
      const hasGenerationState = [...record.querySelectorAll(
        '[class*="record-loading-animation"], [class*="generating"], [class*="progress"]',
      )].some(isVisible);
      const hasHistoryControls = [...record.querySelectorAll("button, [role=button], div")]
        .some((element) => isVisible(element) && /^(重新编辑|再次生成|下载)$/.test(String(element.textContent ?? "").trim()));
      if (activeEditor && !hasResultVideo && !hasGenerationState && !hasHistoryControls) continue;
      if (!hasResultVideo && !hasGenerationState && !hasHistoryControls) continue;
      const recordText = normalize(record.textContent);
      const exact = recordText.includes(expectedPrompt);
      const candidates = [...record.querySelectorAll("span, p, div")]
        .map((element, domIndex) => ({ domIndex, text: normalize(element.textContent) }))
        .filter((candidate) => candidate.text.includes(searchSnippet));
      const nearest = candidates.sort((left, right) => Math.abs(left.text.length - expectedPrompt.length) - Math.abs(right.text.length - expectedPrompt.length))[0];
      if (!exact && !nearest) continue;
      const detail = {
        recordKey: record.getAttribute("data-generated-record-key") || "",
        handoffKey: record.getAttribute("data-generated-record-handoff-key") || "",
        className: String(record.className ?? "").slice(0, 90),
        promptLength: nearest?.text.length ?? recordText.length,
        expectedLength: expectedPrompt.length,
      };
      if (exact) exactHits.push(detail);
      else nearHits.push(detail);
    }
    return {
      checked: true,
      matchMode: "exact-normalized-prompt",
      promptSnippet: searchSnippet.slice(0, 12),
      recordCount: records.length,
      hitCount: exactHits.length,
      exactHitCount: exactHits.length,
      nearHitCount: nearHits.length,
      hitClasses: exactHits.slice(0, 3).map((hit) => hit.className),
      exactHits,
      nearHits: nearHits.slice(0, 3),
    };
  }, { expectedPrompt: expected, searchSnippet: snippet });
}

async function releaseLease(kernelApi, jobId, leaseToken) {
  if (!leaseToken) return "";
  await jsonFetch(`${kernelApi}/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ leaseToken }),
  }).catch(() => {});
  return "";
}

// STARFORGE_SUBMISSION_GUARD_V1: committed platform work may only be inspected/collected.
function hasPersistedSubmission(task) {
  return Boolean(task.submissionAttempt || task.submittedAt || ["submitted", "awaiting_collection", "collecting_result", "completed"].includes(task.state)
    || ["submitted", "conversation_renamed", "result_watch_installed", "result_detected", "result_collected"].includes(task.automation?.checkpoint));
}
function assertUnsubmittedTask(task) {
  if (hasPersistedSubmission(task)) throw new Error("JIMENG_ALREADY_SUBMITTED: 原任务已有提交标记，只允许 watch/回收，禁止再次准备、上传或付费提交");
  if (["completed", "failed", "cancelled", "paused", "awaiting_manual"].includes(task.state)) throw new Error("JIMENG_TASK_NOT_ACTIVE: 原任务已终止或等待人工，禁止继续准备/提交");
}
async function main() {
  const options = args();
  const command = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "inspect";
  const jobId = options.jobId;
  const kernelApi = options.kernelApi;
  const cdpUrl = options.cdpUrl ?? "http://127.0.0.1:9222";
  workerSlot = options.workerSlot === "B" ? "B" : "A";
  workerOwner = `jimeng-worker-${workerSlot}:${process.pid}`;
  browserProfileDir = options.profileDir ?? (workerSlot === "B" ? "chrome-profile-2" : "chrome-profile");
  if (!jobId) throw new Error("必须提供 --jobId");
  if (!kernelApi) throw new Error("必须提供 --kernelApi；拒绝猜测开发或生产内核地址");
  const task = await getTask(kernelApi, jobId);
  if (!["inspect", "watch", "recover-submitted"].includes(command)) assertUnsubmittedTask(task);
  if (task.workerSlot && task.workerSlot !== workerSlot) {
    throw new Error(`任务固定绑定工作位 ${task.workerSlot}，当前进程是工作位 ${workerSlot}，已拒绝跨页接管`);
  }
  const { browser, page } = await connectPage(cdpUrl);
  let leaseToken = "";
  try {
    if (command === "login") {
      await page.goto("https://jimeng.jianying.com/ai-tool/login", { waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(2_000);
      console.log(JSON.stringify(await pageSnapshot(page, `login-${jobId}`), null, 2));
      return;
    }
    if (command === "inspect") {
      await openGeneratePage(page, task);
      let settingsDebug = null;
      let durationDebug = null;
      let configuredSettings = null;
      if (options.configureSettings === "1") {
        await selectMode(page);
        await selectModel(page, task.browserModel);
        configuredSettings = await configureSettings(page, task);
        await page.waitForTimeout(1_500);
      }
      if (options.openSettings === "1") {
        // Settings controls are only mounted in the dedicated video composer.
        // Debug calls may start from a freshly-created Agent-mode conversation,
        // so enter the requested mode/model before inspecting the live popover.
        await selectMode(page);
        await selectModel(page, task.browserModel);
        const settings = page.locator("button:visible").filter({ hasText: /^\d+:\d+.*(?:480P|720P|1080P)/ }).last();
        if (!(await settings.count())) throw new Error("没有找到画幅/分辨率按钮");
        await settings.click({ force: true });
        await page.waitForTimeout(500);
        settingsDebug = await page.evaluate(() => [...document.querySelectorAll("body *")]
          .filter((element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            const text = String(element.textContent ?? "").replace(/\s+/g, "").trim();
            return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0
              && (/^(?:21:9|16:9|4:3|1:1|3:4|9:16|480P|720P|1080P|1|2|3|4)$/.test(text)
                || (element.matches("label.lv-radio") && element.querySelector('input[type="radio"]')));
          })
          .map((element) => ({
            tag: element.tagName,
            text: String(element.textContent ?? "").replace(/\s+/g, " ").trim(),
            className: String(element.className ?? "").slice(0, 240),
            role: element.getAttribute("role") || "",
            inputValue: element.querySelector('input[type="radio"]')?.getAttribute("value") || "",
            inputChecked: Boolean(element.querySelector('input[type="radio"]')?.checked),
            html: element.outerHTML.slice(0, 800),
            parentHtml: element.parentElement?.outerHTML.slice(0, 1600) ?? "",
            grandparentHtml: element.parentElement?.parentElement?.outerHTML.slice(0, 2400) ?? "",
          })));
      }
      if (options.openDuration === "1") {
        await page.keyboard.press("Escape").catch(() => {});
        const duration = page.locator("button:visible").filter({ hasText: /^\d+s$/ }).last();
        if (!(await duration.count())) throw new Error("没有找到视频时长按钮");
        await duration.click();
        await page.waitForTimeout(500);
        durationDebug = await page.evaluate(() => {
          const visible = (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
          };
          const describe = (element) => ({
            tag: element.tagName,
            text: String(element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
            type: element.getAttribute("type") || "",
            role: element.getAttribute("role") || "",
            value: "value" in element ? element.value : "",
            min: element.getAttribute("min") || "",
            max: element.getAttribute("max") || "",
            step: element.getAttribute("step") || "",
            placeholder: element.getAttribute("placeholder") || "",
            ariaValueNow: element.getAttribute("aria-valuenow") || "",
            className: String(element.className ?? "").slice(0, 240),
            html: element.outerHTML.slice(0, 1200),
          });
          const durationButton = [...document.querySelectorAll("button")]
            .filter(visible)
            .findLast((element) => /^\d+s$/.test(String(element.textContent ?? "").replace(/\s+/g, "").trim()));
          const ancestors = [];
          for (let element = durationButton; element && ancestors.length < 6; element = element.parentElement) {
            ancestors.push(describe(element));
          }
          return {
            activeElement: document.activeElement ? describe(document.activeElement) : null,
            durationButton: durationButton ? describe(durationButton) : null,
            ancestors,
            inputsAndSliders: [...document.querySelectorAll("input, [class*='slider']")].filter(visible).map(describe),
            secondLabels: [...document.querySelectorAll("body *")]
              .filter((element) => visible(element) && /^\d+(?:\.\d+)?s$/i.test(String(element.textContent ?? "").replace(/\s+/g, "").trim()))
              .map(describe)
              .slice(0, 80),
            popoverCandidates: [...document.querySelectorAll('[class*="popover"], [class*="popup"], [class*="tooltip"], [class*="duration"], [role="slider"], [role="spinbutton"], [role="listbox"], [role="menu"]')]
              .filter(visible)
              .map(describe)
              .slice(0, 80),
          };
        });
      }
      if (options.openResultMenu === "1") {
        const more = page.locator('[data-generate-ssr-operation="more"]:visible, [class*="record-bottom-slots-"] > [class*="operation-button-"]:visible').first();
        if (!(await more.count())) throw new Error("没有找到结果卡更多操作按钮");
        await more.click();
        await page.waitForTimeout(500);
      }
      if (options.openResultVideo === "1") {
        let videoCard = null;
        const cardDeadline = Date.now() + 25_000;
        while (Date.now() < cardDeadline) {
          const matched = await hasSubmittedRecord(page, task.prompt);
          const recordKey = matched.exactHits?.[0]?.recordKey || "";
          const record = recordKey
            ? page.locator(`[data-generated-record-key="${recordKey}"]`)
            : page.locator('[data-generated-record-key]');
          const candidate = record.locator('[class*="video-card-container-"]:visible').first();
          if (await candidate.count()) {
            videoCard = candidate;
            break;
          }
          await page.waitForTimeout(1_000);
        }
        if (!videoCard) {
          await rehydrateResultList(page, task);
          const matched = await hasSubmittedRecord(page, task.prompt);
          const recordKey = matched.exactHits?.[0]?.recordKey || "";
          const record = recordKey
            ? page.locator(`[data-generated-record-key="${recordKey}"]`)
            : page.locator('[data-generated-record-key]');
          videoCard = record.locator('[class*="video-card-container-"]:visible').first();
        }
        if (!(await videoCard.count())) throw new Error("没有找到结果视频卡片");
        const video = videoCard.locator("video").first();
        await clickWithoutInterception((await video.count()) ? video : videoCard);
        await page.waitForTimeout(3_000);
      }
      const snapshot = await pageSnapshot(page, `inspect-${jobId}`);
      console.log(JSON.stringify({ ok: true, jobId, taskState: task.state, configuredSettings, settingsDebug, durationDebug, ...snapshot }, null, 2));
      return;
    }
    if (command === "resume-prompt") {
      const claimed = await acquireLease(kernelApi, jobId, task);
      leaseToken = claimed.leaseToken;
      // Resume from the live editor without navigating or touching references. This is
      // intentionally narrower than `prepare`: it is safe after an upload completed
      // but the post-upload kernel checkpoint failed.
      const uploadAudit = await remoteReferenceAudit(page, task.referenceImages.length);
      if (uploadAudit.receivedCount !== task.referenceImages.length
        || uploadAudit.uniqueCount !== task.referenceImages.length
        || uploadAudit.duplicateCount !== 0) {
        throw new Error(`恢复提示词前参考图审计失败：期望 ${task.referenceImages.length}，实际 ${uploadAudit.receivedCount}，唯一 ${uploadAudit.uniqueCount}`);
      }
      const promptResult = await fillPrompt(page, task.prompt);
      // Jimeng may recompute duration after the prompt body changes. Re-apply
      // settings at the final prepared-state boundary, then prove that doing so
      // did not disturb the already uploaded references or prompt.
      const finalSettings = await configureSettings(page, task);
      const finalUploadAudit = await remoteReferenceAudit(page, task.referenceImages.length);
      if (finalUploadAudit.receivedCount !== task.referenceImages.length
        || finalUploadAudit.uniqueCount !== task.referenceImages.length
        || finalUploadAudit.duplicateCount !== 0) {
        throw new Error(`最终参数复核后参考图审计失败：期望 ${task.referenceImages.length}，实际 ${finalUploadAudit.receivedCount}，唯一 ${finalUploadAudit.uniqueCount}`);
      }
      const finalPromptAudit = await auditPrompt(page, task.prompt);
      if (!finalPromptAudit.canonicalMatch || finalPromptAudit.expectedSha256 !== task.promptSha256) {
        throw new Error(`最终参数复核后提示词全文审计失败：${JSON.stringify(finalPromptAudit)}`);
      }
      const readiness = await submitReadiness(page);
      await patchTask(kernelApi, jobId, leaseToken, {
        state: "awaiting_confirmation",
        uploadedReferenceCount: finalUploadAudit.receivedCount,
        uploadAudit: finalUploadAudit,
        generationSettingsAudit: finalSettings,
        promptHash: task.promptSha256,
        automationCheckpoint: "prompt_filled",
        error: "",
      });
      leaseToken = await releaseLease(kernelApi, jobId, leaseToken);
      console.log(JSON.stringify({
        ok: true,
        jobId,
        command: "resume-prompt",
        uploaded: finalUploadAudit.receivedCount,
        uploadAudit: finalUploadAudit,
        selectedSettings: finalSettings,
        promptResult,
        finalPromptAudit,
        submitReadiness: readiness,
        checkpoint: "prompt_filled",
        next: "确认模型、附件和积分后，由接管线程提交。",
        snapshot: await pageSnapshot(page, `prepared-${jobId}`),
      }, null, 2));
      return;
    }
    if (command === "upload-test") {
      const claimed = await acquireLease(kernelApi, jobId, task);
      leaseToken = claimed.leaseToken;
      await openGeneratePage(page, task);
      const conversation = await ensureNewConversation(page, task, kernelApi, jobId);
      Object.assign(task, (await patchTask(kernelApi, jobId, leaseToken, { conversationWitness: conversation.witness })).task);
      const selectedMode = await selectMode(page);
      const modelAudit = await selectModel(page, task.browserModel);
      const selectedSettings = await configureSettings(page, task);
      await waitForPageStable(page);
      await nameTaskConversation(page, task, kernelApi, jobId, leaseToken);
      await waitForPageStable(page);
      const requestedLimit = options.limit == null ? task.referenceImages.length : Math.max(1, Math.floor(Number(options.limit)));
      const uploadTask = requestedLimit < task.referenceImages.length
        ? { ...task, referenceImages: task.referenceImages.slice(0, requestedLimit) }
        : task;
      const result = await uploadReferences(page, uploadTask, {
        onProgress: async (progress) => console.log(JSON.stringify({ jobId, referenceUpload: progress })),
      });
      leaseToken = await releaseLease(kernelApi, jobId, leaseToken);
      console.log(JSON.stringify({
        ok: true,
        jobId,
        command: "upload-test",
        conversation,
        selectedMode,
        modelAudit,
        selectedSettings,
        result,
        snapshot: await pageSnapshot(page, `upload-test-${jobId}`),
      }, null, 2));
      return;
    }
    if (command === "submit") {
      const claimed = await acquireLease(kernelApi, jobId, task);
      leaseToken = claimed.leaseToken;
      const submit = page.locator("button.submit-button-hEPL4O:visible, button.submit-button-mPqQot:visible").last();
      if (!(await submit.count())) throw new Error("没有找到生成提交按钮");
      const selectedSettings = await configureSettings(page, task);
      const before = await pageSnapshot(page, `before-submit-${jobId}`);
      const uploadAudit = await remoteReferenceAudit(page, task.referenceImages.length);
      if (uploadAudit.receivedCount !== task.referenceImages.length || uploadAudit.uniqueCount !== task.referenceImages.length || uploadAudit.duplicateCount !== 0) {
        throw new Error(`提交前参考图审计失败：期望 ${task.referenceImages.length}，实际 ${uploadAudit.receivedCount}，唯一 ${uploadAudit.uniqueCount}`);
      }
      const promptAudit = await auditPrompt(page, task.prompt);
      if (!promptAudit.canonicalMatch || promptAudit.expectedSha256 !== task.promptSha256) {
        throw new Error(`提交前提示词全文审计失败：${JSON.stringify(promptAudit)}`);
      }
      // Same prompt may intentionally generate a new take. Only this job's intent fences payment.
      const duplicateCheck = await hasSubmittedRecord(page, task.prompt);
      const maxCredits = Number(task.confirmationPolicy?.maxCreditsPerVideo ?? 300);
      const creditBefore = await readCreditInfo(page);
      const preClickCredits = Math.max(creditBefore.maxActualCredits ?? 0, ...(creditBefore.labelledCredits.length ? creditBefore.labelledCredits : [0]));
      if (preClickCredits > maxCredits) {
        await patchTask(kernelApi, jobId, leaseToken, {
          state: "awaiting_confirmation",
          estimatedCredits: preClickCredits,
          error: `页面预计需要 ${preClickCredits} 积分，超过自动确认上限 ${maxCredits}，已停在人工确认`,
        });
        throw new Error(`页面预计需要 ${preClickCredits} 积分，超过自动确认上限 ${maxCredits}，已停在人工确认`);
      }
      // Durable intent BEFORE the first potentially paid click. A crash may only collect this attempt.
      assertUnsubmittedTask(await getTask(kernelApi, jobId));
      await nameTaskConversation(page, task, kernelApi, jobId, leaseToken);
      if (task.automation?.conversationWorkspace) await verifyNamedTaskConversation(page, task, task.automation.conversationWorkspace);
      const baselineRecordKeys = await page.evaluate(() => [...new Set(
        [...document.querySelectorAll("[data-generated-record-key]")]
          .filter(record => !record.querySelector(".ProseMirror"))
          .map(record => record.getAttribute("data-generated-record-key")).filter(Boolean)
      )]);
      if (task.automation?.conversationWitness && baselineRecordKeys.length)
        throw new Error("JIMENG_CREATE_NOT_FRESH: 任务新对话已混入生成记录，禁止向历史或另一线程分组付费提交");
      const workspaceName = await readSubmissionWorkspaceName(page);
      const submissionAttempt = await beginGenerationSubmission({ task, baselineRecordKeys, pageUrl: page.url(), workspaceName, nonce: randomUUID(),
        getTask: () => getTask(kernelApi, jobId),
        persist: async (submissionAttempt) => (await patchTask(kernelApi, jobId, leaseToken, { submissionAttempt, generationSettingsAudit: selectedSettings })).task,
        click: async () => {
          if (task.automation?.conversationWorkspace) await verifyNamedTaskConversation(page, task, task.automation.conversationWorkspace);
          await submit.click();
        },
      });
      await page.waitForTimeout(1_500);
      const creditAfter = await readCreditInfo(page);
      const dialogCredits = Math.max(creditAfter.maxActualCredits ?? 0, ...(creditAfter.labelledCredits.length ? creditAfter.labelledCredits : [0]));
      const requiredCredits = Math.max(preClickCredits, dialogCredits);
      if (requiredCredits > maxCredits) {
        await patchTask(kernelApi, jobId, leaseToken, {
          state: "awaiting_confirmation",
          estimatedCredits: requiredCredits,
          error: `确认弹层显示需要 ${requiredCredits} 积分，超过自动确认上限 ${maxCredits}，已停在人工确认`,
        });
        throw new Error(`确认弹层显示需要 ${requiredCredits} 积分，超过自动确认上限 ${maxCredits}，已停在人工确认`);
      }
      const confirmation = page.locator('[role="dialog"]:visible button:visible, [class*="modal-wrapper-"]:visible button:visible')
        .filter({ hasText: /^(确认生成|继续生成|立即生成|确认)$/ }).last();
      if (await confirmation.count()) {
        const current = await getTask(kernelApi, jobId);
        if (current.submissionAttempt?.nonce !== submissionAttempt.nonce || current.submittedAt
          || ["completed", "failed", "cancelled", "paused", "awaiting_manual"].includes(current.state))
          throw new Error("提交期间任务已变化，禁止继续确认");
        await confirmation.click();
      }
      await page.waitForTimeout(2_000);
      const afterClickText = await page.locator("body").innerText();
      if (/积分不足|没有足够.{0,8}积分|升级会员.{0,12}积分|没有相关权益/.test(afterClickText)) {
        throw new Error("即梦账号积分不足或没有对应权益，生成未开始；请充值/升级账号或切换其他视频通路");
      }
      const submittedAt = new Date().toISOString();
      const freshMatches = await hasSubmittedRecord(page, task.prompt);
      const newRecord = selectGenerationRecord({ ...task, submissionAttempt }, freshMatches.exactHits ?? []);
      const submitted = await patchTask(kernelApi, jobId, leaseToken, {
        state: "submitted",
        submittedAt,
        ...(newRecord ? { boundRecord: { recordKey: newRecord.recordKey, handoffKey: newRecord.handoffKey, submissionNonce: submissionAttempt.nonce } } : {}),
        estimatedCredits: requiredCredits,
        promptHash: task.promptSha256,
        uploadAudit,
        promptAudit,
        generationSettingsAudit: selectedSettings,
        creditAudit: { maxCredits, preClickCredits, dialogCredits, requiredCredits, detail: creditBefore },
        duplicateCheck,
        automationCheckpoint: "submitted",
        workPageFingerprint: page.url(),
      });
      Object.assign(task, submitted.task);
      if (task.boundRecord) await nameTaskConversation(page, task, kernelApi, jobId, leaseToken, true);
      leaseToken = await releaseLease(kernelApi, jobId, leaseToken);
      console.log(JSON.stringify({
        ok: true,
        jobId,
        requiredCredits,
        maxCredits,
        creditAudit: { preClickCredits, dialogCredits },
        duplicateCheck,
        selectedSettings,
        submittedAt,
        url: page.url(),
        before,
        after: await pageSnapshot(page, `submitted-${jobId}`),
      }, null, 2));
      return;
    }
    if (command === "recover-submitted") {
      if (!task.submissionAttempt) throw new Error("JIMENG_RESULT_IDENTITY_REQUIRED: 不能凭同文旧片或 --force 伪造本任务提交；请人工核对");
      const claimed = await acquireLease(kernelApi, jobId, task);
      leaseToken = claimed.leaseToken;
      await restoreGenerationWorkspace(page, task);
      const record = selectGenerationRecord(task, await readTaskGenerationRecords(page, task));
      if (!record) throw new Error("本次提交的新结果尚未出现，仅继续等待原任务；不重新付费");
      await patchTask(kernelApi, jobId, leaseToken, {
        ...(!task.submittedAt ? { state: "submitted", submittedAt: task.submissionAttempt.startedAt } : {}),
        automationCheckpoint: "submitted", boundRecord: { recordKey: record.recordKey,
          handoffKey: record.handoffKey, submissionNonce: task.submissionAttempt.nonce },
      });
      leaseToken = await releaseLease(kernelApi, jobId, leaseToken);
      console.log(JSON.stringify({ ok: true, jobId, recordKey: record.recordKey, recovered: true }));
      return;
    }
    if (command === "watch") {
      const claimed = await acquireLease(kernelApi, jobId, task);
      leaseToken = claimed.leaseToken;
      if (!task.submissionAttempt) {
        await patchTask(kernelApi, jobId, leaseToken, { state: "awaiting_manual", error: "历史任务缺少提交身份，必须人工核对原结果；不会按相同提示词回收旧片，也不会重新付费提交" });
        throw new Error("JIMENG_RESULT_IDENTITY_REQUIRED: 请人工核对历史任务原结果");
      }
      await restoreGenerationWorkspace(page, task);
      const timeoutMs = Number(options.timeoutMs ?? 900_000);
      if (task.state === "collecting_result" && !task.remoteMediaUrl && !task.resultPath) {
        await patchTask(kernelApi, jobId, leaseToken, {
          state: "awaiting_collection",
          error: "",
          automationCheckpoint: "result_watch_installed",
        });
      }
      const heartbeat = setInterval(() => {
        void jsonFetch(`${kernelApi}/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}/heartbeat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ leaseToken, leaseSeconds: 600 }),
        }).catch(() => {});
      }, 60_000);
      const deadline = Date.now() + timeoutMs;
      // 记录卡出现了但播放器没挂载时，只有重载页面才会补上 <video>。
      const rehydrateAfterMisses = 4;
      const rehydrateCooldownMs = 45_000;
      let videoMisses = 0;
      let recordMisses = 0;
      let lastRehydrateAt = 0;
      let sawMatchedRecord = false;
      let conversationNamingAttempted = false;
      const expectedReferenceCount = task.referenceImages.length;
      const readExactRecord = () => readTaskGenerationRecords(page, task);
      try {
        while (Date.now() < deadline) {
          await page.waitForTimeout(3_000);
          const records = await readExactRecord().catch((error) => {
            if (/Execution context was destroyed|Cannot find context|Target closed/i.test(String(error?.message ?? error))) {
              return null;
            }
            throw error;
          });
          let record;
          try { record = selectGenerationRecord(task, records ?? []); }
          catch (error) {
            await patchTask(kernelApi, jobId, leaseToken, { state: "awaiting_manual", error: String(error) });
            throw error;
          }
          if (record && !task.boundRecord) {
            const boundRecord = { recordKey: record.recordKey, handoffKey: record.handoffKey, submissionNonce: task.submissionAttempt.nonce };
            const updated = await patchTask(kernelApi, jobId, leaseToken, {
              boundRecord, ...(!task.submittedAt ? { state: "submitted", submittedAt: task.submissionAttempt.startedAt } : {}),
              automationCheckpoint: "submitted",
            });
            Object.assign(task, updated.task);
          }
          if (!record) {
            recordMisses += 1;
            if (recordMisses >= rehydrateAfterMisses && Date.now() - lastRehydrateAt >= rehydrateCooldownMs) {
              lastRehydrateAt = Date.now();
              recordMisses = 0;
              await rehydrateResultList(page, task);
            }
            continue;
          }
          if (!conversationNamingAttempted && task.boundRecord) {
            conversationNamingAttempted = true;
            await nameTaskConversation(page, task, kernelApi, jobId, leaseToken, true);
          }
          recordMisses = 0;
          sawMatchedRecord = true;
          if (record.ambiguous) {
            throw new Error(`任务提示词全文与参考图数量命中多个结果卡，拒绝自动选择：${JSON.stringify(record.candidates)}`);
          }
          if (!task.boundRecord && record.referenceCount !== expectedReferenceCount) {
            throw new Error(`精确提示词记录参考图数量为 ${record.referenceCount}，期望 ${expectedReferenceCount}`);
          }
          const resultVideos = record.videos.filter((video) =>
            !/record-loading-animation|\/jimeng\/static\/media\//i.test(video.src),
          );
          const targetVideo = resultVideos.find((video) => video.readyState > 0 && video.duration > 0) ?? resultVideos.find((video) => video.src);
          if (!targetVideo) {
            const remoteFailure = await page.evaluate((recordKey) => {
              const copies = [...document.querySelectorAll("[data-generated-record-key]")]
                .filter((element) => element.getAttribute("data-generated-record-key") === recordKey);
              const statusNodes = copies.flatMap((element) => [...element.querySelectorAll("[data-ccfmp-feed-data-status]")]);
              return {
                copyrightBlocked: statusNodes.some((element) => element.getAttribute("data-ccfmp-feed-data-status") === "error"
                  && /生成的视频里包含受版权保护元素/u.test(element.textContent ?? "")),
                otherResultPending: statusNodes.some((element) => element.getAttribute("data-ccfmp-feed-data-status") !== "error")
                  || copies.some((element) => Boolean(element.querySelector('[class*="record-loading-animation"], [class*="generating"], [class*="progress"]'))),
              };
            }, record.recordKey);
            if (remoteFailure.copyrightBlocked && !remoteFailure.otherResultPending) {
              const message = "即梦明确拒绝此镜：生成的视频里包含受版权保护元素。请检查本镜提示词与参考图的版权风险，修改输入并人工确认后再决定是否重新提交；系统不会重复生成。";
              await patchTask(kernelApi, jobId, leaseToken, { state: "failed", error: message,
                automationCheckpoint: "result_watch_installed" });
              throw new Error(message);
            }
            videoMisses += 1;
            if (videoMisses >= rehydrateAfterMisses && Date.now() - lastRehydrateAt >= rehydrateCooldownMs) {
              lastRehydrateAt = Date.now();
              videoMisses = 0;
              await rehydrateResultList(page, task);
            }
            continue;
          }
          videoMisses = 0;

          const downloadDir = join(OUTPUT_DIR, "jimeng-downloads");
          mkdirSync(downloadDir, { recursive: true });
          const targetPath = join(downloadDir, `${jobId}-${Date.now()}.mp4`);
          const originalDownload = await openBoundResultDownload(page, record, targetVideo, clickWithoutInterception);
          const downloadPromise = page.waitForEvent("download", { timeout: 30000 }).catch(() => null);
          await clickWithoutInterception(originalDownload);
          const download = await downloadPromise;
          if (!download) throw new Error("未捕获本次结果下载，保留原任务仅重试回收，不捡取下载目录的旧文件");
          const suggestedFilename = download.suggestedFilename();
          await download.saveAs(targetPath);
          const failure = await download.failure();
          if (failure) throw new Error(`原文件下载失败：${failure}`);
          const browserDownload = null;
          const bytes = statSync(targetPath).size;
          if (bytes < 100_000) throw new Error(`结果原文件过小：${bytes} bytes`);
          const downloadSource = "bound-record-download-button";
          await patchTask(kernelApi, jobId, leaseToken, {
            state: "collecting_result",
            automationCheckpoint: "result_detected",
            workPageFingerprint: page.url(),
            resultSource: {
              downloadSource,
              recordIndex: record.recordIndex,
              recordKey: record.recordKey,
              submissionNonce: task.submissionAttempt.nonce,
              sha256: createHash("sha256").update(readFileSync(targetPath)).digest("hex"),
              handoffKey: record.handoffKey,
              videoIndex: targetVideo.videoIndex,
              cardSrc: targetVideo.src,
              duration: targetVideo.duration,
              bytes,
              suggestedFilename,
              browserDownload,
            },
          });
          try {
            await jsonFetch(task.resultCallback.url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ token: task.resultCallback.token, localPath: targetPath }),
            });
          } catch (error) {
            await patchTask(kernelApi, jobId, leaseToken, {
              state: "awaiting_collection",
              error: `原文件回调失败，等待重试：${error instanceof Error ? error.message : String(error)}`,
              automationCheckpoint: "result_watch_installed",
            }).catch(() => {});
            throw error;
          }
          leaseToken = await releaseLease(kernelApi, jobId, leaseToken);
          console.log(JSON.stringify({
            ok: true,
            jobId,
            source: downloadSource,
            recordKey: record.recordKey,
            handoffKey: record.handoffKey,
            cardSrc: targetVideo.src,
            duration: targetVideo.duration,
            bytes,
            localPath: targetPath,
          }, null, 2));
          return;
        }
        const message = sawMatchedRecord
          ? `等待 ${Math.round(timeoutMs / 1000)} 秒仍未取得可下载的即梦原文件：记录卡已出现但始终没有可播放的视频（已自动重载页面重挂播放器）。请打开即梦页面确认；若已经出片，下载后在分镜里上传并设为优选，再点“确认已人工处理”结案，不必重新生成。`
          : `等待 ${Math.round(timeoutMs / 1000)} 秒仍未找到本次提交的即梦结果${task.boundRecord ? `（编号 ${task.boundRecord.recordKey}）` : ""}；已按原会话和结果身份查找，只重试原任务回收，禁止重新付费生成。`;
        await patchTask(kernelApi, jobId, leaseToken, {
          state: task.submittedAt ? "awaiting_collection" : "awaiting_manual",
          error: message,
          automationCheckpoint: "result_watch_installed",
        }).catch(() => {});
        throw new Error(message);
      } finally {
        clearInterval(heartbeat);
      }
    }
    const claimed = await acquireLease(kernelApi, jobId, task);
    leaseToken = claimed.leaseToken;
    await openGeneratePage(page, task);
    const conversation = await ensureNewConversation(page, task, kernelApi, jobId);
    Object.assign(task, (await patchTask(kernelApi, jobId, leaseToken, { conversationWitness: conversation.witness })).task);
    await waitForPageStable(page);
    const selectedMode = await selectMode(page);
    const modelAudit = await selectModel(page, task.browserModel);
    const selectedModel = modelAudit.selectorText;
    let selectedSettings = await configureSettings(page, task);
    await waitForPageStable(page);
    await nameTaskConversation(page, task, kernelApi, jobId, leaseToken);
    const nonRegressingState = ["awaiting_confirmation", "submitted", "awaiting_collection", "collecting_result", "completed"].includes(task.state);
    await patchTask(kernelApi, jobId, leaseToken, {
      ...(nonRegressingState ? {} : { state: "filling" }),
      selectedModel: task.browserModel,
      modelAudit: {
        requestedModel: task.browserModel,
        optionText: modelAudit.optionText,
        selectorText: modelAudit.selectorText,
        verifiedAt: new Date().toISOString(),
      },
      generationSettingsAudit: selectedSettings,
      automationCheckpoint: "model_selected",
    });
    const uploadResult = await uploadReferences(page, task, {
      onProgress: async ({ uploaded, expected, mode, phase }) => {
        await patchTask(kernelApi, jobId, leaseToken, {
          ...(nonRegressingState ? {} : { state: "filling" }),
          uploadedReferenceCount: uploaded,
          automationCheckpoint: undefined,
          uploadAudit: {
            expectedCount: expected,
            receivedCount: uploaded,
            uniqueCount: uploaded,
            duplicateCount: Math.max(0, uploaded - expected),
            fingerprints: [],
            fingerprintMode: "manual",
            verifiedAt: new Date().toISOString(),
          },
        });
        console.log(JSON.stringify({ jobId, referenceUpload: { uploaded, expected, mode, phase } }));
      },
    });
    await patchTask(kernelApi, jobId, leaseToken, {
      ...(nonRegressingState ? {} : { state: "filling" }),
      uploadedReferenceCount: uploadResult.count,
      uploadAudit: uploadResult.audit,
      automationCheckpoint: "references_uploaded",
    });
    // 即梦会在参考图上传完成后把视频时长重置到最小值（当前为 4s）。
    // 必须在上传后再次应用并审计设置，避免内核记录 10s、最终页面却实际提交 4s。
    selectedSettings = await configureSettings(page, task);
    await patchTask(kernelApi, jobId, leaseToken, {
      generationSettingsAudit: selectedSettings,
      automationCheckpoint: "references_uploaded",
    });
    const promptResult = await fillPrompt(page, task.prompt);
    // Prompt edits can make Jimeng recompute the duration. The final prepared
    // state must therefore be re-audited after both uploads and prompt entry.
    selectedSettings = await configureSettings(page, task);
    const finalUploadAudit = await remoteReferenceAudit(page, task.referenceImages.length);
    if (finalUploadAudit.receivedCount !== task.referenceImages.length
      || finalUploadAudit.uniqueCount !== task.referenceImages.length
      || finalUploadAudit.duplicateCount !== 0) {
      throw new Error(`最终参数复核后参考图审计失败：期望 ${task.referenceImages.length}，实际 ${finalUploadAudit.receivedCount}，唯一 ${finalUploadAudit.uniqueCount}`);
    }
    const finalPromptAudit = await auditPrompt(page, task.prompt);
    if (!finalPromptAudit.canonicalMatch || finalPromptAudit.expectedSha256 !== task.promptSha256) {
      throw new Error(`最终参数复核后提示词全文审计失败：${JSON.stringify(finalPromptAudit)}`);
    }
    const readiness = await submitReadiness(page);
    await patchTask(kernelApi, jobId, leaseToken, {
      state: "awaiting_confirmation",
      remoteUrl: page.url(),
      uploadedReferenceCount: finalUploadAudit.receivedCount,
      uploadAudit: finalUploadAudit,
      generationSettingsAudit: selectedSettings,
      promptHash: task.promptSha256,
      automationCheckpoint: "prompt_filled",
    });
    leaseToken = await releaseLease(kernelApi, jobId, leaseToken);
    console.log(JSON.stringify({
      ok: true,
      jobId,
      selectedMode,
      selectedModel,
      selectedSettings,
      conversation,
      uploaded: uploadResult.count,
      promptResult,
      finalPromptAudit,
      submitReadiness: readiness,
      checkpoint: "prompt_filled",
      next: "确认模型、附件和积分后，由接管线程提交。",
      snapshot: await pageSnapshot(page, `prepared-${jobId}`),
    }, null, 2));
  } catch (error) {
    if (leaseToken) {
      try {
        await jsonFetch(`${kernelApi}/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}/release`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ leaseToken }),
        });
      } catch {}
    }
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error) }, null, 2));
  process.exitCode = 1;
});

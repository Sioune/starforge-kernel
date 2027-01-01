import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";

// 拆镜 API 会经由因果/文本模块加载 SQLite；与其他拆镜测试一样先隔离数据目录。
const temporaryRoot = realpathSync(tmpdir());
const testDataDir = mkdtempSync(join(temporaryRoot, "starforge-episode-causality-api-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  KERNEL_DATA_DIR: testDataDir,
  KERNEL_MEDIA_RESOURCE_DB: join(testDataDir, "media-resources.sqlite"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
  KERNEL_JIMENG_AUTO_TAKEOVER: "0",
  KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0",
});
const { db, all, run, toJson, nowIso, openWorkspace } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { createDrama, createEpisode, getEpisode, listShots } = await import("../domain.ts");
const { createJob } = await import("../engine/runner.ts");
const { buildUserPrompt } = await import("./shot-resplit.ts");
const { api } = await import("../api.ts");

// 本测试只走显式提交/读取接口，禁止任何真实网络或模型调用。
globalThis.fetch = async () => { throw new Error("Tests forbid network and paid generation"); };
// API 请求会通过服务工作区缓存打开额外 SQLite 连接，这些连接要到进程退出时才释放；
// Windows 上不能在 after 里立即删除仍被占用的目录，因此关闭主连接后延到 exit 清理。
after(() => {
  try { openWorkspace("", testDataDir).db.close(); } catch { /* 连接可能已关闭 */ }
  db.close();
});
process.once("exit", () => {
  if (dirname(testDataDir) !== temporaryRoot
    || !basename(testDataDir).startsWith("starforge-episode-causality-api-")) return;
  try {
    rmSync(testDataDir, { recursive: true, force: true });
  } catch {
    // 仅允许清理本测试 mkdtemp 目录；若系统仍在释放句柄则交由 OS 回收临时目录。
  }
});

const SOURCE_SCRIPT = "【场次一 · 书案】顾长风站在桌案前翻开旧册，逐页查找一条重要记录。";
const source = {
  code: "E01",
  title: "查旧册",
  synopsis: "顾长风在书案前翻开旧册查找记录。",
  sourceScript: SOURCE_SCRIPT,
  durationSec: 90,
};
const settings = { minSeconds: 10, maxSeconds: 15, targetSeconds: 30, narrativeEnhancement: false };

function makeShot(title = "查找旧证") {
  return {
    title,
    durationSec: 10,
    logline: "顾长风翻开桌上的旧册查找记录。",
    firstFrame: "顾长风立在桌案前，目光落在合上的旧册上。",
    beats: [{ startSec: 0, endSec: 10, action: "顾长风伸手翻开桌上的旧册，逐页查找记录并停在一条名册前。" }],
    performance: "顾长风呼吸沉稳，眉心逐渐收紧，目光停在册页上。",
    camera: "中景固定机位，沿书案轴线缓慢推近册页。",
    lastFrame: "顾长风用手指压住记录，目光停在册页末尾。",
    dialogue: [],
    narration: [],
    focusCharacters: [],
    cognitionTasks: [],
    imagePrompt: "顾长风立在桌案前，目光落在合上的旧册上，中景固定机位。",
    videoPrompt: "起始画面：顾长风立在桌案前，目光落在合上的旧册上。动作过程：0-10秒 顾长风伸手翻开桌上的旧册，逐页查找记录并停在一条名册前。摄影：中景固定机位，沿书案轴线缓慢推近册页。结束画面：顾长风用手指压住记录，目光停在册页末尾。时长约 10 秒，动作连贯自然，人物形象前后一致。",
  };
}

function formalStoryPlan(summary = "顾长风在书案前翻开旧册查找记录", cueCode = "SH001") {
  return {
    version: 1,
    derived: false,
    needsReview: true,
    warnings: [],
    scenes: [{
      id: "scene-1",
      order: 1,
      title: "书案查证",
      summary: "顾长风在书案前翻开旧册查找重要记录。",
      sourceQuote: "顾长风站在桌案前翻开旧册",
      shotCodes: ["SH001"],
    }],
    nodes: [{
      id: "fact-1",
      kind: "fact",
      sceneId: "scene-1",
      character: "顾长风",
      summary,
      sourceQuote: "顾长风站在桌案前翻开旧册",
      cues: [{ shotCode: cueCode, startSec: 0, endSec: 8, evidence: "顾长风伸手翻开旧册并停在记录前" }],
      prerequisites: [],
      intentionalSuspense: false,
      suspenseReason: "",
      expectsReaction: false,
    }],
  };
}

let sequence = 0;
function fixture(options: {
  enginePreferences?: Record<string, string>;
  sourceScript?: string;
  productionContract?: unknown;
} = {}) {
  const drama = createDrama({
    title: "因果接口隔离测试",
    ...(options.enginePreferences ? { enginePreferences: options.enginePreferences } : {}),
    ...(options.productionContract ? { productionContract: options.productionContract } : {}),
  });
  const episode = createEpisode({
    dramaId: drama.id,
    code: `E${++sequence}`,
    title: "查旧册",
    synopsis: "顾长风在书案前翻开旧册查找记录。",
    sourceScript: options.sourceScript ?? SOURCE_SCRIPT,
  });
  return { drama, episode };
}

function postJson(path: string, body: unknown) {
  return api.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: toJson(body),
  });
}

async function readCausality(episodeId: string) {
  const response = await api.request(`/episodes/${episodeId}/causality`);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    causality: {
      status: string; derived: boolean; stale: boolean; revision: number;
      plan: { nodes: Array<{ id: string; summary: string; verification?: string; cues: Array<{ shotCode: string }> }>; scenes: Array<{ shotCodes: string[] }> };
    };
  };
}

test("提交分镜与 storyPlan 会规范化绑定、读回、确认并局部修订，且不影响另一集", async () => {
  const f1 = fixture();
  const f2 = fixture();
  const originalScript = getEpisode(f1.episode.id)!.sourceScript;

  const applied1 = await postJson(`/episodes/${f1.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [makeShot()], storyPlan: formalStoryPlan("甲集事实：顾长风查旧册", "1") },
  });
  assert.equal(applied1.status, 200, await applied1.clone().text());
  const applied1Body = await applied1.json() as any;
  assert.equal(applied1Body.applied, true);
  assert.equal(applied1Body.causality.derived, false);
  assert.equal(applied1Body.causality.status, "pending");
  assert.equal(applied1Body.causality.plan.nodes[0].cues[0].shotCode, "SH001");
  assert.equal(applied1Body.causality.plan.nodes[0].verification, "pending");
  assert.deepEqual(applied1Body.causality.plan.scenes[0].shotCodes, ["SH001"]);
  assert.equal(getEpisode(f1.episode.id)!.sourceScript, originalScript, "应用拆镜不得改动原剧本");
  assert.equal(listShots(f1.episode.id).length, 1);
  assert.equal(listShots(f1.episode.id)[0]!.title, "查找旧证");

  const read1 = await readCausality(f1.episode.id);
  assert.equal(read1.causality.derived, false);
  assert.equal(read1.causality.plan.nodes[0]!.summary, "甲集事实：顾长风查旧册");
  assert.equal(read1.causality.plan.nodes[0]!.cues[0]!.shotCode, "SH001");

  const confirmed1 = await postJson(`/episodes/${f1.episode.id}/causality/plan`, {
    plan: read1.causality.plan,
    confirm: true,
  });
  assert.equal(confirmed1.status, 200, await confirmed1.clone().text());
  const confirmed1Body = await confirmed1.json() as any;
  assert.equal(confirmed1Body.causality.status, "confirmed");
  assert.equal(confirmed1Body.causality.derived, false);
  assert.ok(confirmed1Body.causality.plan.nodes.every((node: any) => node.verification === "confirmed"));

  const revised1 = await postJson(`/episodes/${f1.episode.id}/causality/revise`, {
    nodes: [{ id: "fact-1", summary: "甲集人工修订：顾长风查到旧名册。" }],
    confirm: true,
  });
  assert.equal(revised1.status, 200, await revised1.clone().text());
  const revised1Body = await revised1.json() as any;
  assert.equal(revised1Body.causality.status, "confirmed");
  assert.equal(revised1Body.causality.plan.nodes[0].summary, "甲集人工修订：顾长风查到旧名册。");
  assert.equal(revised1Body.causality.plan.nodes[0].cues[0].shotCode, "SH001");

  const applied2 = await postJson(`/episodes/${f2.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [makeShot("乙集旧镜")], storyPlan: formalStoryPlan("乙集事实：保持不变") },
  });
  assert.equal(applied2.status, 200, await applied2.clone().text());
  const applied2Body = await applied2.json() as any;
  assert.equal(applied2Body.causality.plan.nodes[0].summary, "乙集事实：保持不变");
  const read2Before = await readCausality(f2.episode.id);
  await postJson(`/episodes/${f1.episode.id}/causality/plan`, {
    plan: read1.causality.plan,
    confirm: true,
  });
  const read2After = await readCausality(f2.episode.id);
  assert.equal(read2After.causality.revision, read2Before.causality.revision);
  assert.equal(read2After.causality.plan.nodes[0]!.summary, "乙集事实：保持不变");
  assert.equal(read2After.causality.status, "pending");
  assert.equal(listShots(f2.episode.id)[0]!.title, "乙集旧镜");
});

test("本机 codex 完成回执传递并规范化正式 storyPlan，应用后读回不吞计划", async () => {
  const f = fixture();
  const job = createJob({
    capability: "text",
    targetType: "episode",
    targetId: f.episode.id,
    profileId: "text-codex-local",
    request: {
      prompt: buildUserPrompt(source, settings),
      options: { taskRole: "episode-resplit", resplit: settings, resplitAttempt: 0 },
    },
  });
  assert.ok(job.ok);
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?",
    toJson({ kind: "text", text: toJson({ shots: [makeShot()], storyPlan: formalStoryPlan("回执中的正式事实", "1") }) }),
    nowIso(), job.job.id);
  const originalScript = getEpisode(f.episode.id)!.sourceScript;
  const task = await postJson(`/episodes/${f.episode.id}/resplit/codex/${job.job.id}`, {});
  assert.equal(task.status, 200, await task.clone().text());
  const taskBody = await task.json() as any;
  assert.equal(taskBody.status, "succeeded");
  assert.equal(taskBody.plan.storyPlan.derived, false);
  assert.equal(taskBody.plan.storyPlan.nodes[0].cues[0].shotCode, "SH001");
  assert.deepEqual(taskBody.plan.storyPlan.scenes[0].shotCodes, ["SH001"]);
  assert.equal(getEpisode(f.episode.id)!.sourceScript, originalScript);

  const applied = await postJson(`/episodes/${f.episode.id}/resplit/apply`, {
    ...settings,
    plan: taskBody.plan,
  });
  assert.equal(applied.status, 200, await applied.clone().text());
  const appliedBody = await applied.json() as any;
  assert.equal(appliedBody.causality.derived, false);
  assert.equal(appliedBody.causality.plan.nodes[0].summary, "回执中的正式事实");
  assert.equal(appliedBody.causality.plan.nodes[0].cues[0].shotCode, "SH001");
  assert.equal(getEpisode(f.episode.id)!.sourceScript, originalScript);
  const readBack = await readCausality(f.episode.id);
  assert.equal(readBack.causality.derived, false);
  assert.equal(readBack.causality.plan.nodes[0]!.summary, "回执中的正式事实");
});

test("旧格式方案派生计划明确标记待核对，且不静默覆盖已有的有效正式计划", async () => {
  const legacy = fixture();
  const legacyApplied = await postJson(`/episodes/${legacy.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [makeShot()] },
  });
  assert.equal(legacyApplied.status, 200, await legacyApplied.clone().text());
  const legacyBody = await legacyApplied.json() as any;
  assert.equal(legacyBody.causality.derived, true);
  assert.equal(legacyBody.causality.status, "pending");
  assert.ok(legacyBody.causality.plan.needsReview);
  assert.ok(legacyBody.causality.plan.nodes.every((node: any) => node.derived === true && node.verification === "pending"));
  assert.ok(legacyBody.causality.plan.warnings.some((warning: string) => warning.includes("待核对")));

  const formal = fixture();
  const formalApplied = await postJson(`/episodes/${formal.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [makeShot()], storyPlan: formalStoryPlan("必须保留的正式计划") },
  });
  assert.equal(formalApplied.status, 200, await formalApplied.clone().text());
  const formalBody = await formalApplied.json() as any;
  assert.equal(formalBody.causality.derived, false);
  const confirmed = await postJson(`/episodes/${formal.episode.id}/causality/plan`, {
    plan: formalBody.causality.plan,
    confirm: true,
  });
  assert.equal(confirmed.status, 200);

  const legacyOverwrite = await postJson(`/episodes/${formal.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [makeShot("新镜但无因果计划")] },
  });
  assert.equal(legacyOverwrite.status, 200, await legacyOverwrite.clone().text());
  const overwriteBody = await legacyOverwrite.json() as any;
  assert.equal(overwriteBody.applied, true);
  assert.equal(overwriteBody.causality.derived, false);
  assert.equal(overwriteBody.causality.plan.nodes[0].summary, "必须保留的正式计划");
  assert.match(overwriteBody.causalityWarning, /不会静默覆盖/);
  assert.equal(getEpisode(formal.episode.id)!.sourceScript, SOURCE_SCRIPT);
});

test("传入错误分镜方案仍按既有规则拒绝，且不改动分镜、原剧本与因果计划", async () => {
  const f = fixture();
  const applied = await postJson(`/episodes/${f.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [makeShot()], storyPlan: formalStoryPlan("有效计划") },
  });
  assert.equal(applied.status, 200, await applied.clone().text());
  const beforeShots = listShots(f.episode.id).map((shot) => shot.title);
  const beforeCausality = await readCausality(f.episode.id);
  const originalScript = getEpisode(f.episode.id)!.sourceScript;
  const bad = await postJson(`/episodes/${f.episode.id}/resplit/apply`, {
    ...settings,
    plan: { shots: [{ title: "无效", durationSec: 10, prompt: "没有结构" }] },
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json() as any;
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error.code, "PLAN_INVALID");
  assert.deepEqual(listShots(f.episode.id).map((shot) => shot.title), beforeShots);
  assert.equal(getEpisode(f.episode.id)!.sourceScript, originalScript);
  const afterCausality = await readCausality(f.episode.id);
  assert.equal(afterCausality.causality.revision, beforeCausality.causality.revision);
  assert.equal(afterCausality.causality.plan.nodes[0]!.summary, "有效计划");
});

test("preview 使用本次覆盖时长且 productionBrief 不混入项目旧 pacing，预览不改原剧本", async () => {
  const f = fixture({
    enginePreferences: { automationMode: "deepseek", "kernel.engine.episode-resplit.text": "text-local" },
    productionContract: {
      genre: "测试项目题材",
      pacing: { minShotSeconds: 6, maxShotSeconds: 12, targetEpisodeSeconds: 120, defaultAssemblySpeed: 1.2 },
      dialogue: { dialogueFirst: true, narrationPolicy: "旁白只在画面与对白都无法交代时使用。" },
    },
  });
  const beforeScript = getEpisode(f.episode.id)!.sourceScript;
  const response = await postJson(`/episodes/${f.episode.id}/resplit/preview`, {
    minSeconds: 10,
    maxSeconds: 15,
    targetSeconds: 30,
    profileId: "text-local",
    narrativeEnhancement: false,
  });
  // 本地占位文本不是合法拆镜 JSON，预览应失败且不产生任何分镜或剧本改动。
  assert.equal(response.status, 502);
  assert.equal(getEpisode(f.episode.id)!.sourceScript, beforeScript);
  assert.equal(listShots(f.episode.id).length, 0);

  const rows = all<{ request_json: string }>(
    "SELECT request_json FROM durable_text_invocations WHERE json_extract(scope_json,'$.targetId')=? ORDER BY created_at DESC",
    f.episode.id,
  );
  assert.ok(rows.length > 0, "预览应通过本地占位文本入口执行，而不是真实模型");
  const request = JSON.parse(rows[0]!.request_json) as { prompt: string; options?: { codexSystemPrompt?: string } };
  const userPrompt = request.prompt;
  const systemPrompt = request.options?.codexSystemPrompt ?? "";
  assert.match(userPrompt, /目标总时长：30 秒/);
  assert.match(userPrompt, /单镜仍需保持 10–15 秒/);
  assert.doesNotMatch(userPrompt, /目标总时长：120 秒|6–12 秒/);
  assert.match(systemPrompt, /不得超过 30 秒/);
  assert.match(systemPrompt, /项目级生产契约/);
  assert.match(systemPrompt, /测试项目题材/);
  assert.doesNotMatch(systemPrompt, /不得超过 120 秒|6–12 秒/);
});

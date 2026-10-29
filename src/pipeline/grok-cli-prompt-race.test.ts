import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GROK_CLI_SCOPE } from "../providers/grok-cli-oauth.ts";

const dir = mkdtempSync(join(tmpdir(), "starforge-grok-cli-prompt-race-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { api } = await import("../api.ts");
const { getJobExecution, tick: tickJobs } = await import("../engine/runner.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { getEpisodePipeline, getPipelineExecutionSnapshot, startEpisodePipeline, tickEpisodePipelines } = await import("./episode-pipeline.ts");

const tokenDir = join(dir, "grok-cli-tokens");
mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
chmodSync(tokenDir, 0o700);
const tokenPath = join(tokenDir, "oauth.json");
writeFileSync(tokenPath, JSON.stringify({
  version: 1,
  accessToken: "access-token-secret",
  refreshToken: "refresh-token-secret",
  expiresAt: Date.now() + 3_600_000,
  tokenType: "Bearer",
  scope: GROK_CLI_SCOPE,
  obtainedAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}));
chmodSync(tokenPath, 0o600);
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
upsertProfile({
  id: "text-grok-cli",
  label: "Grok CLI 测试",
  capability: "text",
  adapter: "grok-cli",
  enabled: true,
  priority: 50,
  config: {
    baseUrl: "https://cli-chat-proxy.grok.com/v1",
    model: "grok-4.7",
    tokenDir,
  },
  transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
  features: {},
});

const keyframeModel = {
  panels: [
    { position: "左上", role: "First", description: "空房间门关着，固定机位，光线平稳。" },
    { position: "右上", role: "过渡1", description: "人走到门前伸手，固定机位，光线平稳。" },
    { position: "左下", role: "过渡2", description: "门被推开一条缝，固定机位，光线平稳。" },
    { position: "右下", role: "Last", description: "人站在打开的门口，固定机位，光线平稳。" },
  ],
  prompt: "四格连续进入房间，保持固定机位。",
};
const immediatePrompt = [
  "左上（First）：空房间门关着，固定机位，光线平稳。",
  "右上（过渡1）：人走到门前伸手，固定机位，光线平稳。",
  "左下（过渡2）：门被推开一条缝，固定机位，光线平稳。",
  "右下（Last）：人站在打开的门口，固定机位，光线平稳。",
].join("\n");

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  run("UPDATE episode_pipelines SET status='paused' WHERE status='running'");
  const drama = createDrama({
    title: "grok-cli 关键帧提示词竞态",
    enginePreferences: { automationMode: "deepseek", "kernel.engine.pipeline.text": "text-grok-cli" },
  });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "进门" });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "进门", durationMs: 8000,
    prompt: "人从关着的门走到打开的门口。",
    specJson: toJson({ camera: "固定机位", firstFrame: "门关着", lastFrame: "门打开" }),
  });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: "deepseek", textProfileId: "text-grok-cli" });
  const row = get<{ id: string; config_json: string }>("SELECT id, config_json FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const config = { ...JSON.parse(row.config_json), textProfileId: "text-grok-cli", reviewProfileId: "text-grok-cli", autoReviewEnabled: false };
  run("UPDATE episode_pipelines SET stage='write-keyframe-prompts', config_json=?, state_json='{}', active_job_id=NULL WHERE id=?",
    toJson(config), row.id);
  return { drama, episode, shot };
}

function childOf(episodeId: string) {
  return get<{ id: string; status: string; stage: string; error_json: string | null; active_job_id: string | null }>(
    "SELECT id, status, stage, error_json, active_job_id FROM episode_shot_pipelines WHERE episode_id=?", episodeId);
}

function textJobs(shotId: string) {
  return all<{ id: string; status: string; profile_id: string; capability: string }>(
    "SELECT id, status, profile_id, capability FROM jobs WHERE target_type='shot' AND target_id=?", shotId);
}

async function localFetch(input: string | URL | Request, init?: RequestInit) {
  const url = String(input instanceof Request ? input.url : input);
  assert.match(url, /^http:\/\/fixture\.local\/api\//u);
  assert.doesNotMatch(url, /\/generate/u, "测试不能创建付费图片或视频任务");
  return api.request(url.replace("/api/", "/"), init);
}

async function tickPipeline() {
  const original = globalThis.fetch;
  globalThis.fetch = localFetch;
  try {
    await tickEpisodePipelines("http://fixture.local");
    for (let attempt = 0; attempt < 100 && getPipelineExecutionSnapshot().lanes.some((lane) => lane.active); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(getPipelineExecutionSnapshot().lanes.every((lane) => !lane.active), "流水线检查点应在断言前结束");
  } finally {
    globalThis.fetch = original;
  }
}

function pause(episodeId: string) {
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episodeId);
}

test("DeepSeek 模式下 grok-cli 关键帧提示词等待后台任务，误隔离也不丢成功结果", { concurrency: 1 }, async (t) => {
  await t.test("后台 write-prompt 记为进行中任务，成功后写入提示词", async () => {
    const f = fixture();
    try {
      await tickPipeline();
      const view = getEpisodePipeline(f.episode.id)!;
      const child = childOf(f.episode.id);
      assert.ok(child, "应建立单镜检查点");
      assert.equal(view.status, "running");
      assert.notEqual(view.error?.code, "PROMPT_FAILED");
      assert.notEqual(child.error_json && JSON.parse(child.error_json).code, "PROMPT_FAILED");
      assert.equal(child.status, "running");
      assert.ok(child.active_job_id);
      assert.equal(getShot(f.shot.id)!.keyframePrompt.trim(), "");
      const jobs = textJobs(f.shot.id);
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].profile_id, "text-grok-cli");
      assert.equal(jobs[0].capability, "text");
      assert.equal(jobs[0].status, "queued");
      const execution = getJobExecution(jobs[0].id)!;
      assert.equal(execution.request.options?.autoApplyPrompt, true);
      assert.equal(execution.request.options?.promptTarget, "keyframe");
      assert.equal((execution.request.options?.pipelineOwner as { shotNodeId?: string } | undefined)?.shotNodeId, child.id);
      run("UPDATE jobs SET status='succeeded', output_json=?, error_json=NULL, finished_at=?, progress=1 WHERE id=?",
        toJson({ kind: "text", text: JSON.stringify(keyframeModel) }), new Date().toISOString(), jobs[0].id);
      await tickPipeline();
      const saved = getShot(f.shot.id)!;
      assert.match(saved.keyframePrompt, /空房间门关着/);
      assert.equal(saved.keyframePanels.length, 4);
      const after = getEpisodePipeline(f.episode.id)!;
      const checkpoint = childOf(f.episode.id)!;
      assert.notEqual(after.error?.code, "PROMPT_FAILED");
      assert.notEqual(checkpoint.status, "attention");
      assert.equal(textJobs(f.shot.id).filter((job) => job.capability === "image" || job.capability === "video").length, 0);
    } finally { pause(f.episode.id); }
  });

  await t.test("任务执行中被误标 PROMPT_FAILED 后，成功结果仍然落库并解除隔离", async () => {
    const f = fixture();
    const adapter = getAdapter("grok-cli");
    assert.ok(adapter?.run);
    const original = adapter.run!;
    try {
      await tickPipeline();
      const child = childOf(f.episode.id)!;
      const jobId = child.active_job_id!;
      adapter.run = async () => {
        run("UPDATE episode_shot_pipelines SET status='attention', error_json=? WHERE id=?",
          toJson({ code: "PROMPT_FAILED", message: "提示词没有返回可用结果" }), child.id);
        return { ok: true, output: { kind: "text", text: JSON.stringify(keyframeModel) } };
      };
      const worked = await tickJobs(() => {}, "external-text");
      assert.equal(worked.did, true);
      if (worked.did) assert.equal(worked.status, "succeeded");
      assert.equal(get<{ status: string }>("SELECT status FROM episode_shot_pipelines WHERE id=?", child.id)?.status, "attention");
      assert.match(getShot(f.shot.id)!.keyframePrompt, /空房间门关着/);
      await tickPipeline();
      const checkpoint = childOf(f.episode.id)!;
      assert.notEqual(JSON.parse(checkpoint.error_json || "null")?.code, "PROMPT_FAILED");
      assert.notEqual(checkpoint.status, "attention");
      assert.match(getShot(f.shot.id)!.keyframePrompt, /空房间门关着/);
      assert.equal(textJobs(f.shot.id).filter((job) => job.id !== jobId && (job.capability === "image" || job.capability === "video")).length, 0);
    } finally {
      adapter.run = original;
      pause(f.episode.id);
    }
  });

  await t.test("人工暂停后的成功任务不把提示词写回分镜", async () => {
    const f = fixture();
    const adapter = getAdapter("grok-cli");
    assert.ok(adapter?.run);
    const original = adapter.run!;
    try {
      await tickPipeline();
      const child = childOf(f.episode.id)!;
      adapter.run = async () => {
        run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
        run("UPDATE episode_shot_pipelines SET status='attention', error_json=? WHERE id=?",
          toJson({ code: "PROMPT_FAILED", message: "提示词没有返回可用结果" }), child.id);
        return { ok: true, output: { kind: "text", text: JSON.stringify(keyframeModel) } };
      };
      const worked = await tickJobs(() => {}, "external-text");
      assert.equal(worked.did, true);
      if (worked.did) assert.equal(worked.status, "succeeded");
      assert.equal(getShot(f.shot.id)!.keyframePrompt.trim(), "");
    } finally {
      adapter.run = original;
      pause(f.episode.id);
    }
  });

  await t.test("同步返回的 prompt 仍直接落库，不创建后台任务", async () => {
    const f = fixture();
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if ((init?.method ?? "GET") === "POST" && /\/shots\/[^/]+\/write-prompt$/u.test(url.split("?")[0]!)) {
        return Response.json({ ok: true, mode: "immediate", prompt: immediatePrompt, panels: keyframeModel.panels });
      }
      return localFetch(input, init);
    };
    try {
      await tickEpisodePipelines("http://fixture.local");
      for (let attempt = 0; attempt < 100 && getPipelineExecutionSnapshot().lanes.some((lane) => lane.active); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const saved = getShot(f.shot.id)!;
      assert.match(saved.keyframePrompt, /空房间门关着/);
      assert.equal(textJobs(f.shot.id).length, 0);
      const view = getEpisodePipeline(f.episode.id)!;
      assert.notEqual(view.error?.code, "PROMPT_FAILED");
      assert.notEqual(childOf(f.episode.id)?.status, "attention");
    } finally {
      globalThis.fetch = original;
      pause(f.episode.id);
    }
  });
});

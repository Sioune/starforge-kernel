import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-episode-pacing-"));
process.env.KERNEL_DATA_DIR = dir;
const { db } = await import("../db.ts");
const { resolveEpisodePacing, explicitPacingOverride, episodePacingSource } = await import("../shared/episode-pacing.ts");
const { createDrama, createEpisode, updateDrama } = await import("../domain.ts");
const { createShot } = await import("../domain.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { startEpisodePipeline, resetEpisodePipeline, resumeEpisodePipeline, pauseEpisodePipeline } = await import("./episode-pipeline.ts");
const { buildSystemPrompt, buildUserPrompt } = await import("../import/shot-resplit.ts");

seedProfilesIfEmpty();

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("pacing priority is explicit override > current project > defaults", () => {
  const project = { minShotSeconds: 6, maxShotSeconds: 12, targetEpisodeSeconds: 120 };
  assert.deepEqual(resolveEpisodePacing(undefined, project), { minSeconds: 6, maxSeconds: 12, targetSeconds: 120 });
  assert.deepEqual(resolveEpisodePacing(undefined, undefined), { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 });
  // Explicit 10/15/90 must win over a 6/12/120 project, not be ignored as "defaults".
  assert.deepEqual(resolveEpisodePacing({ minSeconds: 10, maxSeconds: 15, targetSeconds: 90 }, project),
    { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 });
  assert.deepEqual(resolveEpisodePacing({ minSeconds: "5", maxSeconds: "", targetSeconds: "60" }, project),
    { minSeconds: 5, maxSeconds: 12, targetSeconds: 60 });
  assert.deepEqual(resolveEpisodePacing({ minSeconds: 20, maxSeconds: 8 }, project),
    { minSeconds: 20, maxSeconds: 20, targetSeconds: 120 });
  assert.deepEqual(explicitPacingOverride({ minSeconds: undefined, maxSeconds: "12", targetSeconds: null }), { maxSeconds: 12 });
  assert.equal(episodePacingSource(undefined, project), "project");
  assert.equal(episodePacingSource({ minSeconds: 10 }, project), "manual");
  assert.equal(episodePacingSource(undefined, undefined), "default");
  // 非法值不能当成有效覆盖，也不能让 project 索引接受任意键。
  assert.deepEqual(
    resolveEpisodePacing({ minSeconds: -5, maxSeconds: true, targetSeconds: Number.NaN }, project),
    { minSeconds: 6, maxSeconds: 12, targetSeconds: 120 },
  );
  assert.deepEqual(
    resolveEpisodePacing({ minSeconds: [15] as unknown as number, maxSeconds: { value: 20 } as unknown as number }, project),
    { minSeconds: 6, maxSeconds: 12, targetSeconds: 120 },
  );
  assert.deepEqual(
    resolveEpisodePacing(undefined, { minShotSeconds: false, maxShotSeconds: ["20"], targetEpisodeSeconds: -30 }),
    { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 },
  );
  assert.equal(episodePacingSource({ minSeconds: -1, maxSeconds: true, targetSeconds: Number.NaN }, project), "project");
  assert.deepEqual(
    explicitPacingOverride({ minSeconds: -1, maxSeconds: true, targetSeconds: [60] as unknown as number }),
    {},
  );
});

test("fresh start uses project pacing and explicit override wins", () => {
  const drama = createDrama({
    title: "时长测试项目",
    productionContract: { pacing: { minShotSeconds: 6, maxShotSeconds: 12, targetEpisodeSeconds: 120, defaultAssemblySpeed: 1.2 } },
  });
  const ep = createEpisode({ dramaId: drama.id, title: "项目设置生效" });
  const started = startEpisodePipeline(ep.id, {});
  assert.ok(started);
  assert.deepEqual(
    [started.config.minSeconds, started.config.maxSeconds, started.config.targetSeconds],
    [6, 12, 120],
  );

  const ep2 = createEpisode({ dramaId: drama.id, title: "显式覆盖" });
  const overridden = startEpisodePipeline(ep2.id, { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 });
  assert.ok(overridden);
  assert.deepEqual(
    [overridden.config.minSeconds, overridden.config.maxSeconds, overridden.config.targetSeconds],
    [10, 15, 90],
  );

  // Prompt must stay consistent with the effective config, no hidden 90 second hardcode.
  const options = { minSeconds: 6, maxSeconds: 12, targetSeconds: 120 };
  const system = buildSystemPrompt(options);
  const user = buildUserPrompt({
    code: "E01", title: "测试", synopsis: "测试剧情。", sourceScript: "对白：甲：测试。", durationSec: 45,
  }, options);
  assert.match(system, /不得超过 120 秒/);
  assert.match(user, /目标总时长：120 秒/);
  assert.doesNotMatch(user, /目标总时长：90 秒/);
});

test("reset from-script drops historical pacing and follows current project setting or explicit override", () => {
  const drama = createDrama({
    title: "重置时长项目",
    productionContract: { pacing: { minShotSeconds: 10, maxShotSeconds: 15, targetEpisodeSeconds: 90, defaultAssemblySpeed: 1.2 } },
  });
  const ep = createEpisode({ dramaId: drama.id, title: "从剧本重跑" });
  createShot({ episodeId: ep.id, title: "旧分镜", durationMs: 10000 });
  const started = startEpisodePipeline(ep.id, { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 });
  assert.ok(started);
  assert.equal(started.config.targetSeconds, 90);
  // Old confirmed settings stay untouched by merely editing project settings.
  updateDrama(drama.id, {
    productionContract: {
      ...drama.productionContract,
      pacing: { minShotSeconds: 6, maxShotSeconds: 12, targetEpisodeSeconds: 120, defaultAssemblySpeed: 1.2 },
    },
  });
  const paused = pauseEpisodePipeline(ep.id);
  assert.ok(paused);
  assert.equal(paused.status, "paused");
  const reset = resetEpisodePipeline(ep.id, "from-script", {}, "测试从剧本重跑");
  assert.ok(reset);
  assert.deepEqual(
    [reset.config.minSeconds, reset.config.maxSeconds, reset.config.targetSeconds],
    [6, 12, 120],
  );

  const ep2 = createEpisode({ dramaId: drama.id, title: "重跑显式覆盖" });
  const started2 = startEpisodePipeline(ep2.id, {});
  assert.ok(started2);
  const paused2 = pauseEpisodePipeline(ep2.id);
  assert.ok(paused2);
  assert.equal(paused2.status, "paused");
  const overridden = resetEpisodePipeline(ep2.id, "from-script", { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 }, "测试覆盖");
  assert.ok(overridden);
  assert.deepEqual(
    [overridden.config.minSeconds, overridden.config.maxSeconds, overridden.config.targetSeconds],
    [10, 15, 90],
  );
});

test("resume keeps confirmed historical pacing even when project setting changes", () => {
  const drama = createDrama({
    title: "续跑历史项目",
    productionContract: { pacing: { minShotSeconds: 6, maxShotSeconds: 12, targetEpisodeSeconds: 120, defaultAssemblySpeed: 1.2 } },
  });
  const ep = createEpisode({ dramaId: drama.id, title: "续跑保留" });
  const started = startEpisodePipeline(ep.id, { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 });
  assert.ok(started);
  assert.equal(started.config.targetSeconds, 90);
  const paused = pauseEpisodePipeline(ep.id);
  assert.ok(paused);
  assert.equal(paused.status, "paused");
  assert.deepEqual(
    [paused.config.minSeconds, paused.config.maxSeconds, paused.config.targetSeconds],
    [10, 15, 90],
  );
  updateDrama(drama.id, {
    productionContract: {
      ...drama.productionContract,
      pacing: { minShotSeconds: 8, maxShotSeconds: 20, targetEpisodeSeconds: 60, defaultAssemblySpeed: 1.2 },
    },
  });
  const resumed = resumeEpisodePipeline(ep.id, {});
  assert.ok(resumed);
  assert.deepEqual(
    [resumed.config.minSeconds, resumed.config.maxSeconds, resumed.config.targetSeconds],
    [10, 15, 90],
  );
});

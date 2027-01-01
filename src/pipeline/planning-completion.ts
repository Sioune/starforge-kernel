import { createHash } from "node:crypto";
import { all, fromJson } from "../db.ts";
import { getEpisode, listShots, type Shot } from "../domain.ts";
import { assetCoverageBasis } from "../assets/asset-coverage-basis.ts";
import { buildUserPrompt, extractJson, validateResplitPlan, type ResplitOptions } from "../import/shot-resplit.ts";
import { seriesPromptContext } from "../narrative/series-director.ts";

export type PlanningStage = "resplit" | "mount-assets";
export type PlanningCompletion = {
  runId: string; stage: PlanningStage; sourceSignature: string; shotsSignature: string;
  acceptedAt: string; settings?: Pick<ResplitOptions, "minSeconds" | "maxSeconds" | "targetSeconds" | "narrativeEnhancement">;
  sourceJobId?: string; legacyRequestId?: string;
};
const signature = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function planningSource(episodeId: string) {
  const episode = getEpisode(episodeId);
  if (!episode) return;
  const directorContext = seriesPromptContext(episodeId).trim();
  return { code: episode.code, title: episode.title, synopsis: episode.synopsis,
    sourceScript: episode.sourceScript, durationSec: Math.round(episode.durationMs / 1000),
    // 缺失时不添加字段，保证旧项目规划指纹不变。
    ...(directorContext ? { seriesPromptContext: directorContext } : {}) };
}
const planFields = ["title", "durationSec", "logline", "firstFrame", "beats", "performance", "camera",
  "dialogue", "narration", "lastFrame", "focusCharacters", "cognitionTasks", "imagePrompt", "videoPrompt"];
function planContent(spec: Record<string, unknown>) { return planFields.map(key => spec[key] ?? null); }
export function planningShotsSignature(shots: Shot[]) {
  return signature(shots.map(shot => [shot.id, shot.code, shot.ord, shot.title, shot.durationMs, shot.prompt,
    planContent(fromJson(shot.specJson, {}))]));
}
export function planningCompletion(episodeId: string, runId: string, stage: PlanningStage,
  acceptedAt: string, settings?: PlanningCompletion["settings"]): PlanningCompletion | undefined {
  const source = planningSource(episodeId), shots = listShots(episodeId);
  if (!source || !shots.length || (stage === "mount-assets" && !shots.every(shot => assetCoverageBasis(shot.id) === "current"))) return;
  return { runId, stage, sourceSignature: signature(source), shotsSignature: planningShotsSignature(shots), acceptedAt, settings };
}
export function planningCompletionCurrent(episodeId: string, runId: string, receipt?: PlanningCompletion) {
  const source = planningSource(episodeId), shots = listShots(episodeId);
  return Boolean(receipt && receipt.runId === runId && source && shots.length
    && receipt.sourceSignature === signature(source) && receipt.shotsSignature === planningShotsSignature(shots)
    && (receipt.stage !== "mount-assets" || shots.every(shot => assetCoverageBasis(shot.id) === "current")));
}

/** Older releases logged only a generic successful HTTP apply. Recover a split
 * only with that run's accepted write, exact complete stored plan, current source
 * and hard validation. Mere shot presence, a returned plan or arbitrary edits do
 * not certify completion. This reader neither applies a plan nor creates jobs. */
export function legacyPlanningCompletion(episodeId: string, runId: string, startedAt: string) {
  const source = planningSource(episodeId), shots = listShots(episodeId);
  if (!source || !shots.length) return;
  const applied = all<{ request_id: string; created_at: string }>(`SELECT request_id,created_at FROM automation_manual_interventions
    WHERE run_id=? AND target_type='episode' AND target_id=? AND action='POST:episode:apply' AND outcome='accepted'
    AND created_at>=? ORDER BY created_at DESC`, runId, episodeId, startedAt)
    .find(receipt => shots.every(shot => Date.parse(shot.createdAt) >= Date.parse(receipt.created_at)
      && Date.parse(shot.createdAt) - Date.parse(receipt.created_at) < 60_000));
  if (!applied) return;
  for (const job of all<{ id: string; input_json: string; output_json: string; finished_at: string }>(`SELECT id,input_json,output_json,finished_at FROM jobs
    WHERE target_type='episode' AND target_id=? AND capability='text' AND status='succeeded'
      AND json_extract(input_json,'$.options.taskRole')='episode-resplit' AND created_at>=? AND finished_at<=?
    ORDER BY finished_at DESC,rowid DESC`, episodeId, startedAt, applied.created_at)) {
    const input = fromJson<{ prompt?: string; options?: { resplit?: ResplitOptions; pipelineOwner?: { runId?: string } } }>(job.input_json, {});
    const output = fromJson<{ kind?: string; text?: string }>(job.output_json, {}), options = input.options?.resplit;
    if (!options || output.kind !== "text" || !input.prompt?.startsWith(buildUserPrompt(source, options))
      || input.options?.pipelineOwner && input.options.pipelineOwner.runId !== runId) continue;
    try {
      const valid = validateResplitPlan(extractJson(output.text ?? ""), options, source);
      if (valid.problems.length || valid.shots.length !== shots.length
        || options.targetSeconds && valid.shots.reduce((n, shot) => n + shot.durationSec, 0) > options.targetSeconds
        || shots.some((shot, index) => shot.title !== valid.shots[index]!.title
          || shot.durationMs !== Math.round(valid.shots[index]!.durationSec * 1000)
          || shot.prompt !== valid.shots[index]!.videoPrompt
          || signature(planContent(fromJson(shot.specJson, {}))) !== signature(planContent(valid.shots[index]!)))) continue;
      return { ...planningCompletion(episodeId, runId, "resplit", applied.created_at, {
        minSeconds: options.minSeconds, maxSeconds: options.maxSeconds, targetSeconds: options.targetSeconds,
        narrativeEnhancement: options.narrativeEnhancement })!, sourceJobId: job.id, legacyRequestId: applied.request_id };
    } catch { /* Keep unproven/stale/malformed plans stopped. */ }
  }
}

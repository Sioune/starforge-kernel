import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const root = resolve(import.meta.dirname, "..");

function run(command, args) {
  console.log(`\n> ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
  throw new Error(`Node.js 22+ is required; current version is ${process.versions.node}`);
}

const revision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
const worktree = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
const dirty = worktree.status === 0 && worktree.stdout.trim().length > 0;
if (dirty && !process.argv.includes("--allow-dirty")) {
  throw new Error("Working tree is dirty. Commit the release or rerun with --allow-dirty for local verification only.");
}

const npmCli = process.env.npm_execpath
  ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
if (!existsSync(npmCli)) throw new Error(`npm CLI not found: ${npmCli}`);
run(process.execPath, [npmCli, "run", "typecheck"]);
run(process.execPath, [
  "--import", "./scripts/test-runtime-isolation.mjs",
  "--test",
  "--test-concurrency=2",
  "src/db.test.ts",
  "src/performance/performance-stages.test.ts",
  "src/performance/media-readonly.test.ts",
  "src/performance/file-task-index.test.ts",
  "src/performance/background-scheduling.test.ts",
  "src/performance/scoped-scheduling.test.ts",
  "src/engine/job-list.test.ts",
  "src/engine/durable-invoke.test.ts",
  "src/engine/runner-reliability.test.ts",
  "src/engine/process-identity.test.ts",
  "src/engine/provider-process-owner.test.ts",
  "src/engine/codex-image-receipt.test.ts",
  "src/providers/codex-thread-read.test.ts",
  "src/engine/result-receipts.test.ts",
  "src/runtime/process-watchdog.test.ts",
  "src/runtime/media-work.test.ts",
  "src/runtime/media-process-metrics.test.ts",
  "src/runtime/machine-media-resources.test.ts",
  "src/runtime/media-queue-runtime.test.ts",
  "src/runtime/fair-work-pump.test.ts",
  "src/workflow/auto-review.test.ts",
  "src/workflow/review-context.test.ts",
  "src/workflow/review-rules.test.ts",
  "src/workflow/review-repair.test.ts",
  "web/src/review-evidence.test.ts",
  "web/src/asset-story-controls.test.ts",
  "web/src/progressive-feed.test.ts",
  "web/src/read-request.test.ts",
  "web/src/polling.test.ts",
  "web/src/latest-read.test.ts",
  "web/src/project-write-fence.test.ts",
  "src/shared/automation-mode.test.ts",
  "src/shared/pipeline-mode.test.ts",
  "src/shared/assembly-advice.test.ts",
  "src/shots/style-guard.test.ts",
  "src/shots/scene-continuity.test.ts",
  "src/shots/keyframe-readiness.test.ts",
  "src/shots/keyframe-panels.test.ts",
  "src/shots/keyframe-first-frame.test.ts",
  "src/shots/keyframe-image-qc.test.ts",
  "src/shots/keyframe-manual-review.test.ts",
  "src/shots/prompt-writer-qc.test.ts",
  "src/shots/video-prompt-contract.test.ts",
  "src/shots/video-prompt-normalize.test.ts",
  "src/shots/video-prompt-audio.test.ts",
  "src/shots/image-safety-adaptation.test.ts",
  "src/shots/prop-continuity.test.ts",
  "src/shots/rejection-asset-recovery.test.ts",
  "src/shots/remediation-reconciliation.test.ts",
  "src/shots/rejection-recovery-runtime.test.ts",
  "src/shots/manual-video-edit.test.ts",
  "src/shots/reference-media-runtime.test.ts",
  "src/shots/identity-media-runtime.test.ts",
  "src/shots/video-identity-review.test.ts",
  "src/shots/video-upload-management.test.ts",
  "src/runtime.test.ts",
  "src/system-tools.test.ts",
  "src/distribution/status.test.ts",
  "src/distribution/resubmit.test.ts",
  "src/distribution/cancellation.test.ts",
  "src/providers/adapters/jimeng-browser.test.ts",
  "src/providers/adapters/jimeng-media-runtime.test.ts",
  "src/providers/adapters/provider-media-runtime.test.ts",
  "src/providers/adapters/mock-media-runtime.test.ts",
  "src/providers/takeover-owner.test.ts",
  "src/providers/adapters/deepseek-chat.test.ts",
  "src/providers/codex-output-schema.test.ts",
  "src/distribution/douyin-reconcile-window.test.ts",
  "src/assets/brief-writer.test.ts",
  "src/assets/asset-feedback.test.ts",
  "src/assets/asset-review-contract.test.ts",
  "src/assets/continuity-contract.test.ts",
  "src/assets/asset-mounting.test.ts",
  "src/assets/shot-reference-choice.test.ts",
  "src/assets/formal-correction.test.ts",
  "src/assets/asset-coverage-basis.test.ts",
  "src/import/episode-import.test.ts",
  "src/import/shot-resplit.test.ts",
  "src/pipeline/episode-pipeline.test.ts",
  "src/pipeline/retry-ledger.test.ts",
  "src/pipeline/keyframe-replan-recovery.test.ts",
  "src/pipeline/runtime-asset-discovery.test.ts",
  "src/assets/asset-discovery-output-repair.test.ts",
  "src/assets/mounted-asset-reconciliation.test.ts",
  "src/assets/prop-appearance.test.ts",
  "src/assets/scene-asset-binding.test.ts",
  "src/shots/keyframe-strategy-audit.test.ts",
  "src/pipeline/pipeline-resume-config.test.ts",
  "src/pipeline/video-prompt-recovery.test.ts",
  "src/pipeline/asset-preparation-recovery.test.ts",
  "src/pipeline/recovery-policy.test.ts",
  "src/pipeline/execution-metrics.test.ts",
  "src/pipeline/manual-interventions.test.ts",
  "src/pipeline/review-technical-recovery.test.ts",
  "src/pipeline/reliability-stage-a.test.ts",
  "src/pipeline/shot-scheduler.test.ts",
  "src/pipeline/shot-checkpoint-resume.test.ts",
  "src/pipeline/assembly-delivery-runtime.test.ts",
  "src/pipeline/master-render-version-recovery.test.ts",
  "src/pipeline/delivery-checkpoint-closure.test.ts",
  "src/pipeline/assembly-qc-recovery.test.ts",
  "src/pipeline/director-checkpoint-recovery.test.ts",
  "src/pipeline/director-regeneration-recovery.test.ts",
  "src/pipeline/video-result-recovery.test.ts",
  "src/episodes/episode-management.test.ts",
  "src/assembly/subtitles.test.ts",
  "src/assembly/media-runtime.test.ts",
  "src/assembly/advisor.test.ts",
  "src/assembly/character-labels.test.ts",
  "src/assembly/recap.test.ts",
  "src/assembly/recap-bgm.test.ts",
  "src/assembly/recap-template.test.ts",
]);
run(process.execPath, ["scripts/audit-environment-boundaries.mjs"]);
run(process.execPath, ["scripts/audit-api-contract.mjs"]);
run(process.execPath, ["scripts/audit-distribution-platforms.mjs", "--check-runtime"]);
run(process.execPath, [npmCli, "run", "build:web"]);

for (const script of [
  "scripts/audit-distribution-platforms.mjs",
  "scripts/audit-api-contract.mjs",
  "scripts/audit-environment-boundaries.mjs",
  "scripts/audit-automation-recovery.mjs",
  "scripts/bilibili-publisher.mjs",
  "scripts/douyin-publisher.mjs",
  "scripts/kuaishou-publisher.mjs",
  "scripts/xiaohongshu-publisher.mjs",
  "scripts/backup-database.mjs",
  "scripts/relocate-data-paths.mjs",
  "scripts/start-production.mjs",
  "scripts/verify-project-preferences-browser.mjs",
  "scripts/verify-media-metrics-browser.mjs",
  "scripts/verify-shot-checkpoint-resume-browser.mjs",
]) {
  run(process.execPath, ["--check", script]);
}

const indexPath = join(root, "dist", "web", "index.html");
if (!existsSync(indexPath)) throw new Error(`Missing production frontend: ${indexPath}`);

const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = {
  name: packageJson.name,
  version: packageJson.version,
  revision: revision.status === 0 ? revision.stdout.trim() : null,
  dirty,
  node: process.versions.node,
  verifiedAt: new Date().toISOString(),
};
writeFileSync(join(root, "dist", "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log("\nRelease verification passed.");
console.log(JSON.stringify(manifest, null, 2));

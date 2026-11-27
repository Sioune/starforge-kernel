import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from "./release-source-fingerprint.mjs";
import { PYTHON_EXECUTABLE } from "../src/system-tools.ts";

const root = resolve(import.meta.dirname, "..");
const argument = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const systemBrowser = process.argv.includes("--system-browser"), systemPressure = process.argv.includes("--system-pressure");
const systemWorkbench = process.argv.includes("--system-workbench");
const systemEpisodeActions = process.argv.includes("--system-episode-actions");
const systemMediaSoak = process.argv.includes("--system-media-soak");
const systemReviewQueue = process.argv.includes("--system-review-queue");
const systemDistribution = process.argv.includes("--system-distribution");
const systemPassivePages = process.argv.includes("--system-passive-pages");
const systemPerformanceRecovery = process.argv.includes("--system-performance-recovery");
const systemProductionStartupShadow = process.argv.includes("--system-production-startup-shadow");
const systemProductionBackgroundShadow = process.argv.includes("--system-production-background-shadow");
const backgroundIdleOption = "--system-production-background-shadow-wait-idle-minutes";
const backgroundIdleMinutes = argument(backgroundIdleOption);
if (process.argv.includes(backgroundIdleOption) && (!systemProductionBackgroundShadow
  || !Number.isSafeInteger(Number(backgroundIdleMinutes)) || Number(backgroundIdleMinutes) < 1 || Number(backgroundIdleMinutes) > 1440))
  throw new Error("Background natural idle admission requires the background shadow gate and 1–1440 minutes");
if (systemProductionBackgroundShadow && ["--system-production-background-shadow-out", "--system-production-background-shadow-db", "--system-production-background-shadow-tasks"].some(name => !argument(name)))
  throw new Error("Production background shadow requires explicit private evidence, read-only source database and task-package directory");
if (systemProductionStartupShadow && ["--system-production-startup-shadow-out", "--system-production-startup-shadow-db", "--system-production-startup-shadow-tasks"].some(name => !argument(name)))
  throw new Error("Production startup shadow requires explicit private evidence, read-only source database and task-package directory");
if (systemPerformanceRecovery && (!argument("--system-performance-recovery-out") || !argument("--system-performance-recovery-baseline")))
  throw new Error("Performance recovery acceptance requires explicit evidence output and immutable baseline source");
if (systemBrowser && !argument("--system-browser-out")) throw new Error("--system-browser requires an explicit --system-browser-out evidence directory");
if (systemPressure && !argument("--system-pressure-out")) throw new Error("--system-pressure requires an explicit --system-pressure-out evidence file");
if (systemWorkbench && !argument("--system-workbench-out")) throw new Error("--system-workbench requires an explicit --system-workbench-out evidence directory");
if (systemEpisodeActions && !argument("--system-episode-actions-out")) throw new Error("--system-episode-actions requires an explicit --system-episode-actions-out evidence directory");
if (systemMediaSoak && !argument("--system-media-soak-out")) throw new Error("--system-media-soak requires an explicit --system-media-soak-out evidence file");
if (systemReviewQueue && !argument("--system-review-queue-out")) throw new Error("--system-review-queue requires an explicit --system-review-queue-out evidence file");
if (systemDistribution && !argument("--system-distribution-out")) throw new Error("--system-distribution requires an explicit --system-distribution-out evidence directory");
if (systemPassivePages && !argument("--system-passive-pages-out")) throw new Error("--system-passive-pages requires an explicit --system-passive-pages-out evidence directory");
const mediaSoakSeconds = Number(argument("--system-media-soak-seconds") ?? 3600);
if (systemMediaSoak && (!Number.isInteger(mediaSoakSeconds) || mediaSoakSeconds < 3600 || mediaSoakSeconds > 7200))
  throw new Error("Release media soak acceptance requires 3600–7200 actual seconds; shorter pilots do not count");

function run(command, args, extraEnv = {}) {
  assertReleaseSourceUnchanged(root, sourceFingerprint);
  console.log(`\n> ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: false,
    env: { ...process.env, ...extraEnv },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  assertReleaseSourceUnchanged(root, sourceFingerprint);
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
const sourceFingerprint = releaseSourceFingerprint(root);
if (process.platform === 'win32') run(process.execPath, ['scripts/patch-codex-windows-hide.mjs', '--check']);

const npmCli = process.env.npm_execpath
  ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
if (!existsSync(npmCli)) throw new Error(`npm CLI not found: ${npmCli}`);
run(process.execPath, [npmCli, "run", "typecheck"]);
run(process.execPath, [
  "--import", "./scripts/test-runtime-isolation.mjs",
  "--test",
  "--test-concurrency=2",
  "src/pipeline/keyframe-text-limit-removal.test.ts",
  "src/pipeline/unsubmitted-image-recovery.test.ts",
  "web/src/task-result-read.test.ts",
  "web/src/task-job-snapshots.test.ts",
  "web/src/keyframe-selection-state.test.ts",
  "web/src/keyframe-qc-retry.test.ts",
  "web/src/subtitle-edit.test.ts",
  "web/src/prompt-result-tracking.test.ts",
  "scripts/release-source-fingerprint.test.mjs",
  "scripts/service-supervisor.test.mjs",
  "scripts/background-launch.test.mjs",
  "scripts/performance-release-guard.test.mjs",
  "scripts/checkpoint-stop-probe.test.mjs",
  "scripts/final-api-stop.test.mjs",
  "scripts/publish-performance-release.test.mjs",
  "scripts/background-isolation.test.mjs",
  "src/db.test.ts",
  "src/performance/recovery-recheck.test.ts",
  "src/runtime/media-process-budget.test.ts",
  "src/performance/performance-stages.test.ts",
  "src/performance/background-observability.test.ts",
  "src/performance/episode-content-revision.test.ts",
  "src/runtime/api-process-priority.test.ts",
  "src/engine/admission-batch.test.ts",
  "src/performance/cost-revision.test.ts",
  "src/performance/cost-display.test.ts",
  "src/performance/statistics-reader.test.ts",
  "src/performance/closed-wait-cache.test.ts",
  "src/performance/entity-summary.test.ts",
  "src/performance/automation-display.test.ts",
  "src/performance/asset-navigation.test.ts",
  "src/performance/media-readonly.test.ts",
  "src/performance/file-task-index.test.ts",
  "src/performance/background-scheduling.test.ts",
  "src/pipeline/shot-continuation-evidence.test.ts",
  "src/performance/scoped-scheduling.test.ts",
  "src/engine/job-list.test.ts",
  "src/engine/durable-invoke.test.ts",
  "src/engine/runner-reliability.test.ts",
  "src/engine/runner-failure.test.ts",
  "src/engine/jimeng-input-eligibility.test.ts",
  "src/shared/jimeng-recovery.test.ts",
  "src/engine/process-identity.test.ts",
  "src/engine/provider-process-owner.test.ts",
  "src/engine/codex-image-receipt.test.ts",
  "src/engine/codex-image-rate-limit.test.ts",
  "src/engine/codex-image-retry-api.test.ts",
  "src/engine/provider-rate-limit.test.ts",
  "src/providers/codex-thread-read.test.ts",
  "src/providers/codex-runtime-env.test.ts",
  "src/engine/result-receipts.test.ts",
  "src/engine/prompt-result-handoff.test.ts",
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
  "web/src/asset-candidate-access.test.ts",
  "web/src/progressive-feed.test.ts",
  "web/src/read-request.test.ts",
  "web/src/shared-read-pool.test.ts",
  "web/src/pipeline-content-refresh.test.ts",
  "web/src/character-label-draft.test.ts",
  "web/src/polling.test.ts",
  "web/src/latest-read.test.ts",
  "web/src/project-write-fence.test.ts",
  "web/src/pipeline-task-entries.test.ts",
  "web/src/pipeline-save-events.test.ts",
  "web/src/pipeline-attention.test.ts",
  "src/pipeline/keyframe-round.test.ts",
  "src/pipeline/image-attempt-limit.test.ts",
  "src/pipeline/keyframe-round-integration.test.ts",
  "src/pipeline/manual-keyframe-continuation.test.ts",
  "src/pipeline/manual-keyframe-continuation-boundaries.test.ts",
  "src/pipeline/manual-keyframe-qc.test.ts",
  "src/pipeline/manual-keyframe-qc-boundaries.test.ts",
  "src/pipeline/manual-keyframe-qc-runtime.test.ts",
  "src/pipeline/keyframe-qc-rate-limit.test.ts",
  "src/engine/manual-keyframe-request.test.ts",
  "web/src/asset-nav-window.test.ts",
  "web/src/draft-read-fence.test.ts",
  "web/src/coalesced-writer.test.ts",
  "src/shared/automation-mode.test.ts",
  "src/shared/pipeline-mode.test.ts",
  "src/shared/assembly-advice.test.ts",
  "src/shared/character-label-style.test.ts",
  "src/shared/character-label-cues.test.ts",
  "src/shared/automatic-image-limit.test.ts",
  "src/shots/style-guard.test.ts",
  "src/shots/scene-continuity.test.ts",
  "src/shots/scene-background.test.ts",
  "src/shots/keyframe-readiness.test.ts",
  "src/shots/keyframe-panels.test.ts",
  "src/shots/keyframe-first-frame.test.ts",
  "src/shots/keyframe-image-qc.test.ts",
  "src/shots/keyframe-manual-review.test.ts",
  "src/shots/prompt-writer-qc.test.ts",
  "src/shots/video-prompt-contract.test.ts",
  "src/pipeline/video-prompt-dependency-runtime.test.ts",
  "src/pipeline/video-prompt-shared-account.test.ts",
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
  "src/distribution/task-feed.test.ts",
  "src/distribution/resubmit.test.ts",
  "src/distribution/cancellation.test.ts",
  "src/providers/adapters/jimeng-browser.test.ts",
  "src/providers/adapters/jimeng-media-runtime.test.ts",
  "src/providers/adapters/jimeng-generation-identity.test.ts",
  "tools/jimeng/scripts/generation-identity.test.mjs",
  "tools/jimeng/scripts/result-collection.test.mjs",
  "tools/jimeng/scripts/renamed-conversation-recovery.test.mjs",
  "tools/jimeng/scripts/task-conversation.test.mjs",
  "tools/jimeng/scripts/reference-upload.test.mjs",
  "tools/jimeng/scripts/reference-upload-current-ui.test.mjs",
  "tools/jimeng/scripts/reference-fingerprint.test.mjs",
  "tools/jimeng/scripts/submission-context.test.mjs",
  "tools/jimeng/scripts/generation-credits.test.mjs",
  "src/providers/adapters/provider-media-runtime.test.ts",
  "src/providers/adapters/mock-media-runtime.test.ts",
  "src/providers/takeover-owner.test.ts",
  "src/providers/takeover-pump.test.ts",
  "src/providers/takeover-cooldown.test.ts",
  "src/providers/takeover-wrapper.test.ts",
  "src/providers/takeover-launch.test.ts",
  "src/providers/takeover-crash-runtime.test.ts",
  "src/providers/adapters/deepseek-chat.test.ts",
  "src/providers/codex-output-schema.test.ts",
  "src/providers/codex-text-execution.test.ts",
  "src/providers/codex-text-quiescence.test.ts",
  "src/distribution/douyin-reconcile-window.test.ts",
  "src/assets/brief-writer.test.ts",
  "src/assets/asset-feedback.test.ts",
  "src/assets/asset-brief-gate.test.ts",
  "src/pipeline/asset-brief-policy-handoff.test.ts",
  "src/assets/location-evidence-normalization.test.ts",
  "src/assets/asset-review-contract.test.ts",
  "src/assets/continuity-contract.test.ts",
  "src/assets/asset-mounting.test.ts",
  "src/assets/shot-reference-choice.test.ts",
  "src/assets/manual-asset-ref-removal.test.ts",
  "src/assets/formal-correction.test.ts",
  "src/assets/asset-coverage-basis.test.ts",
  "src/import/episode-import.test.ts",
  "src/import/shot-resplit.test.ts",
  "src/cognition/dialogue-naturalness.test.ts",
  "src/cognition/character-cognition.test.ts",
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
  "src/pipeline/episode-cancellation-resume.test.ts",
  "src/pipeline/cancelled-prompt-resume.test.ts",
  "src/pipeline/video-prompt-recovery.test.ts",
  "src/pipeline/asset-preparation-recovery.test.ts",
  "src/pipeline/asset-audit-resume.test.ts",
  "src/pipeline/asset-preparation-branches.test.ts",
  "src/pipeline/legacy-dependency-skip-recovery.test.ts",
  "src/pipeline/recovery-policy.test.ts",
  "src/pipeline/execution-metrics.test.ts",
  "src/pipeline/manual-interventions.test.ts",
  "src/pipeline/planning-completion.test.ts",
  "src/pipeline/review-technical-recovery.test.ts",
  "src/pipeline/completed-keyframe-dependency.test.ts",
  "src/pipeline/manual-asset-handoff.test.ts",
  "src/pipeline/reliability-stage-a.test.ts",
  "src/pipeline/shot-scheduler.test.ts",
  "src/pipeline/shot-checkpoint-resume.test.ts",
  "src/pipeline/identity-decisions.test.ts",
  "src/pipeline/checkpoint-messages.test.ts",
  "src/pipeline/assembly-delivery-runtime.test.ts",
  "src/pipeline/master-render-version-recovery.test.ts",
  "src/pipeline/delivery-checkpoint-closure.test.ts",
  "src/pipeline/assembly-qc-recovery.test.ts",
  "src/pipeline/director-checkpoint-recovery.test.ts",
  "src/pipeline/director-regeneration-recovery.test.ts",
  "src/pipeline/video-result-recovery.test.ts",
  "src/pipeline/video-preparation-handoff.test.ts",
  "src/episodes/episode-management.test.ts",
  "src/assembly/subtitles.test.ts",
  "src/assembly/speech-match.test.ts",
  "src/assembly/speech-alignment.test.ts",
  "src/assembly/upscale.test.ts",
  "src/assembly/feature-download.test.ts",
  "src/assembly/avc-track-config.test.ts",
  "src/assembly/render-input-version.test.ts",
  "src/assembly/media-runtime.test.ts",
  "src/assembly/render-coverage.test.ts",
  "src/assembly/advisor.test.ts",
  "src/assembly/character-labels.test.ts",
  "src/assembly/character-label-batch.test.ts",
  "src/assembly/status-read-context.test.ts",
  "src/assembly/recap.test.ts",
  "src/assembly/recap-bgm.test.ts",
  "src/assembly/recap-template.test.ts",
]);
run(PYTHON_EXECUTABLE, ["-B", "scripts/subtitle-speech.test.py", "-v"]);
run(process.execPath, ["scripts/audit-environment-boundaries.mjs"]);
run(process.execPath, ["scripts/audit-api-contract.mjs"]);
run(process.execPath, ["scripts/audit-distribution-platforms.mjs", "--check-runtime"]);
run(process.execPath, [npmCli, "run", "build:web"]);

for (const script of [
  "tools/jimeng/scripts/platform-failure.mjs",
  "tools/jimeng/scripts/chrome-takeover.mjs",
  "tools/jimeng/scripts/reference-fingerprint.mjs",
  "scripts/audit-distribution-platforms.mjs",
  "scripts/audit-api-contract.mjs",
  "scripts/audit-environment-boundaries.mjs",
  "scripts/audit-automation-recovery.mjs",
  "scripts/bilibili-publisher.mjs",
  "scripts/douyin-publisher.mjs",
  "scripts/kuaishou-publisher.mjs",
  "scripts/xiaohongshu-publisher.mjs",
  "scripts/backup-database.mjs",
  "scripts/validate-e05-picture-tail.mjs",
  "scripts/relocate-data-paths.mjs",
  "scripts/start-production.mjs",
  "scripts/service-supervisor.mjs",
  "scripts/verify-project-preferences-browser.mjs",
  "scripts/verify-media-metrics-browser.mjs",
  "scripts/verify-shot-checkpoint-resume-browser.mjs",
  "scripts/benchmark-system-performance.mjs",
  "scripts/verify-system-pages-browser.mjs",
  "scripts/verify-system-passive-pages.mjs",
  "scripts/verify-system-assembly-browser.mjs",
  "scripts/verify-system-assembly-writes.mjs",
  "scripts/verify-system-workbench-writes.mjs",
  "scripts/verify-system-episode-actions.mjs",
  "scripts/benchmark-scoped-write-pressure.mjs",
  "scripts/release-source-fingerprint.mjs",
  "scripts/verify-system-review-queue.mjs",
  "scripts/verify-system-distribution-writes.mjs",
  "scripts/verify-performance-recovery.mjs",
  "scripts/verify-production-startup-shadow.mjs",
  "scripts/background-isolation.mjs",
  "scripts/benchmark-background.mjs",
  "scripts/background-replay-protocol.mjs",
  "scripts/benchmark-task-discovery.mjs",
  "scripts/stage-performance-release.mjs",
  "scripts/performance-release-guard.mjs",
]) {
  run(process.execPath, ["--check", script]);
}
if (process.platform === "win32") run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "$ErrorActionPreference='Stop'; foreach($path in @('scripts/publish-performance-release.ps1','scripts/final-api-stop.ps1')) { $tokens=$null; $syntaxErrors=$null; [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) $path),[ref]$tokens,[ref]$syntaxErrors) | Out-Null; if($syntaxErrors.Count) { throw ($syntaxErrors | Out-String) } }"]);

const indexPath = join(root, "dist", "web", "index.html");
if (!existsSync(indexPath)) throw new Error(`Missing production frontend: ${indexPath}`);
// Explicit opt-in system acceptance uses the package just built above, creates
// fresh private data, and fails verification if any browser/pressure case fails.
// Omitting these flags is not evidence that system acceptance has happened.
if (systemBrowser) run(process.execPath, ["scripts/verify-system-assembly-writes.mjs", "--out", resolve(argument("--system-browser-out"))]);
if (systemWorkbench) run(process.execPath, ["scripts/verify-system-workbench-writes.mjs", "--out", resolve(argument("--system-workbench-out"))]);
if (systemWorkbench) run(process.execPath, ["scripts/verify-system-identity-handoff.mjs", "--out", resolve(argument("--system-workbench-out"), "identity-handoff")]);
if (systemEpisodeActions) run(process.execPath, ["scripts/verify-system-episode-actions.mjs", "--out", resolve(argument("--system-episode-actions-out"))]);
if (systemPressure) run(process.execPath, ["scripts/benchmark-scoped-write-pressure.mjs", "--out", resolve(argument("--system-pressure-out")),
  "--seconds", argument("--system-pressure-seconds") ?? "30"]);
if (systemReviewQueue) run(process.execPath, ["scripts/verify-system-review-queue.mjs", "--out", resolve(argument("--system-review-queue-out"))]);
if (systemDistribution) run(process.execPath, ["scripts/verify-system-distribution-writes.mjs", "--out", resolve(argument("--system-distribution-out"))]);
if (systemPassivePages) run(process.execPath, ["scripts/verify-system-passive-pages.mjs", "--out", resolve(argument("--system-passive-pages-out"))]);
if (systemPerformanceRecovery) run(process.execPath, ["scripts/verify-performance-recovery.mjs",
  "--out", resolve(argument("--system-performance-recovery-out")),
  "--baseline", resolve(argument("--system-performance-recovery-baseline"))]);
if (systemProductionStartupShadow) run(process.execPath, ["scripts/verify-production-startup-shadow.mjs",
  "--out", resolve(argument("--system-production-startup-shadow-out")),
  "--db", resolve(argument("--system-production-startup-shadow-db")),
  "--tasks", resolve(argument("--system-production-startup-shadow-tasks"))]);
if (systemProductionBackgroundShadow) run(process.execPath, ["scripts/benchmark-background.mjs", "--candidate-only", "--root", root,
  "--rounds", "10", "--gap-ms", "750",
  "--out", resolve(argument("--system-production-background-shadow-out")),
  "--db", resolve(argument("--system-production-background-shadow-db")),
  "--tasks", resolve(argument("--system-production-background-shadow-tasks")),
  ...(backgroundIdleMinutes === undefined ? [] : ["--wait-idle-minutes", backgroundIdleMinutes])]);
if (systemMediaSoak) run(process.execPath, ["--import", "./scripts/test-runtime-isolation.mjs", "--test",
  "--test-name-pattern=持续多剧后段交付", "src/pipeline/assembly-delivery-runtime.test.ts"], {
    STARFORGE_DELIVERY_SOAK_SECONDS: String(mediaSoakSeconds), STARFORGE_DELIVERY_SOAK_OUT: resolve(argument("--system-media-soak-out")),
  });

const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = {
  name: packageJson.name,
  version: packageJson.version,
  revision: revision.status === 0 ? revision.stdout.trim() : null,
  dirty,
  sourceFingerprint: assertReleaseSourceUnchanged(root, sourceFingerprint),
  node: process.versions.node,
  verifiedAt: new Date().toISOString(),
  systemAcceptance: { actualBackendAssemblyUi: systemBrowser ? "passed" : "not-run", actualBackendWorkbenchUi: systemWorkbench ? "passed" : "not-run",
    performanceRecovery: systemPerformanceRecovery ? "passed" : "not-run",
    productionStartupShadow: systemProductionStartupShadow ? "passed" : "not-run",
    productionBackgroundShadow: systemProductionBackgroundShadow ? "passed" : "not-run",
    actualBackendEpisodeActions: systemEpisodeActions ? "passed" : "not-run",
    sustainedActualMediaDelivery: systemMediaSoak ? "passed" : "not-run",
    durableAuditQueue: systemReviewQueue ? "passed" : "not-run",
    actualBackendDistributionUi: systemDistribution ? "passed" : "not-run",
    passivePageNavigation: systemPassivePages ? "passed" : "not-run",
    committedDependencyPressure: systemPressure ? "passed" : "not-run" },
};
writeFileSync(join(root, "dist", "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log("\nRelease verification passed.");
console.log(JSON.stringify(manifest, null, 2));

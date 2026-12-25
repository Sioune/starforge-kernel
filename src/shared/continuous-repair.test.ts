import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTINUOUS_REPAIR_ATTEMPT_LIMIT,
  continuousRepairEnabled,
} from "./continuous-repair.ts";
import { automaticImageLimit } from "./automatic-image-limit.ts";
import { keyframeImageLimit, newKeyframeRound, recordKeyframeGeneration, recordKeyframeQc, keyframeRoundFailed } from "../pipeline/keyframe-round.ts";
import { assetImageAttemptLimit } from "../pipeline/asset-preparation-policy.ts";
import { assetOutputDiagnostic, assetOutputRepairRequest } from "../assets/asset-discovery-output-repair.ts";
import type { WorkerRequest } from "../providers/types.ts";

test("连续修复开关只在显式开启时解除次数终止，不修改旧默认预算", () => {
  const previous = process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
  try {
    delete process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
    assert.equal(continuousRepairEnabled(), false);
    assert.equal(automaticImageLimit({}), 4);
    process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = "1";
    assert.equal(continuousRepairEnabled(), true);
    assert.equal(automaticImageLimit({}), CONTINUOUS_REPAIR_ATTEMPT_LIMIT);
    assert.equal(assetImageAttemptLimit(undefined), CONTINUOUS_REPAIR_ATTEMPT_LIMIT);
    let round = newKeyframeRound("round-continuous", new Date().toISOString(), 0);
    for (let i = 0; i < 4; i += 1) {
      round = recordKeyframeGeneration(round, `job-${i}`, `sig-${i}`);
      round = recordKeyframeQc(round, `job-${i}`, `asset-${i}`, "failed");
    }
    assert.equal(keyframeImageLimit(round), CONTINUOUS_REPAIR_ATTEMPT_LIMIT);
    assert.equal(keyframeRoundFailed(round), false);
    round = recordKeyframeGeneration(round, "job-4", "sig-4");
    assert.equal(round.generations.length, 5, "old 4-image cap must not stop the next paid attempt");
    let request = { prompt: "base", options: { taskRole: "runtime-asset-discovery" } } as unknown as WorkerRequest;
    let diagnostic = assetOutputDiagnostic(request, "sig", "source-job", "schema mismatch", "bad text");
    for (let i = 1; i <= 3; i += 1) {
      request = assetOutputRepairRequest(request, diagnostic);
      diagnostic = assetOutputDiagnostic(request, "sig", "source-job", "schema mismatch", "bad text");
    }
    assert.equal(diagnostic.attempt, 3);
    assert.ok(assetOutputRepairRequest(request, diagnostic), "the old three-repair cap must not stop a fourth diagnosis-led text repair");
  } finally {
    if (previous === undefined) delete process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
    else process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = previous;
  }
});

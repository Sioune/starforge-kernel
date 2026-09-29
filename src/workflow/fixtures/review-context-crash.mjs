// Isolated test process. No real provider invocation is allowed.
import assert from "node:assert/strict";
import { getAdapter } from "../../providers/adapters/index.ts";
import { runAutoReview } from "../auto-review.ts";
import { runKeyframeImageQc } from "../../shots/keyframe-image-qc.ts";
import { runVideoIdentityQc } from "../../shots/video-identity-qc.ts";

const input = JSON.parse(process.argv[2]);

getAdapter("codex-agent").run = async (_context, request) => {
  assert.ok(request.prompt.includes(input.expectedInstruction ?? "核对耳侧固定银饰"));
  process.stdout.write("review-followup-restored\n");
  process.exit(77); // Do not unwind finally or settle the durable invocation.
};
if (input.mode === "keyframe") await runKeyframeImageQc(input.shotId, input.assetId);
else if (input.mode === "video-identity") await runVideoIdentityQc(input.shotId, input.assetId);
else await runAutoReview(input);
process.exit(78);

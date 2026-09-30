import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { get, run, toJson, nowIso, fromJson } from "../db.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition } from "../engine/job-business-owner.ts";
import type { ProviderProfile } from "../providers/types.ts";
import type { AutoReviewInput } from "./auto-review.ts";
import { REVIEW_CONTRACT_VERSION, needsEvidenceReview, type ReviewFinding } from "./review-rules.ts";

const digest = (value: unknown) => createHash("sha256").update(toJson(value)).digest("hex");
export async function autoReviewInputSignature(input: AutoReviewInput, profile: ProviderProfile | undefined): Promise<string> {
  const images = await Promise.all((input.imagePaths ?? []).map(async path => {
    try { const s = await stat(path); return [path, s.size, s.mtimeMs, s.ctimeMs, s.ino]; }
    catch { return [path, "unreadable"]; }
  }));
  return digest({ contract: REVIEW_CONTRACT_VERSION, kind: input.kind, content: input.content, rubric: input.rubric,
    profile, images });
}

export type ReviewContextClaim = { scopeKey: string; inputSignature: string; token: string; findings?: ReviewFinding[]; outputCorrection?: string };

/** Explicit audit action only. A new input discards old instructions; a resumed identical
 * audit retains them even if the server died between claim and response. */
export function reviewContextKey(input: AutoReviewInput, inputSignature: string): string {
  return digest({ kind: input.kind, owner: currentJobBusinessOwner() ?? null,
    scope: input.scope ? { dramaId: input.scope.dramaId, targetType: input.scope.targetType,
      targetId: input.scope.targetId, taskRole: input.scope.taskRole } : { anonymousInput: inputSignature } });
}

export function claimReviewContext(input: AutoReviewInput, inputSignature: string): ReviewContextClaim {
  const scopeKey = reviewContextKey(input, inputSignature);
  const token = randomUUID();
  run(`INSERT INTO workflow_review_contexts(scope_key,input_signature,claim_token,findings_json,updated_at)
    VALUES(?,?,?,NULL,?) ON CONFLICT(scope_key) DO UPDATE SET
      findings_json=CASE WHEN workflow_review_contexts.input_signature=excluded.input_signature
        THEN workflow_review_contexts.findings_json ELSE NULL END,
      input_signature=excluded.input_signature,claim_token=excluded.claim_token,updated_at=excluded.updated_at`,
    scopeKey, inputSignature, token, nowIso());
  const row = get<{ findings_json: string | null }>("SELECT findings_json FROM workflow_review_contexts WHERE scope_key=?", scopeKey)!;
  const stored = fromJson<ReviewFinding[] | { findings?: ReviewFinding[]; outputCorrection?: string } | undefined>(row.findings_json, undefined);
  return { scopeKey, inputSignature, token,
    findings: Array.isArray(stored) ? stored : stored?.findings,
    outputCorrection: !Array.isArray(stored) && typeof stored?.outputCorrection === "string" ? stored.outputCorrection : undefined };
}

export function settleReviewContext(claim: ReviewContextClaim, findings: ReviewFinding[] | undefined,
  preserve: boolean, outputError?: string): boolean {
  if (jobBusinessOwnerDisposition(currentJobBusinessOwner()) !== "runnable") return false;
  // Keep a tombstone on success so a late older failure cannot recreate pending findings.
  const pendingFindings = needsEvidenceReview(findings) ? findings : preserve ? claim.findings : undefined;
  const outputCorrection = outputError?.trim().slice(0, 2000) || (preserve ? claim.outputCorrection : undefined);
  const pending = outputCorrection ? toJson({ findings: pendingFindings, outputCorrection })
    : pendingFindings ? toJson(pendingFindings) : null;
  return Number(run(`UPDATE workflow_review_contexts SET findings_json=?,updated_at=?
    WHERE scope_key=? AND input_signature=? AND claim_token=?`,
    pending,
    nowIso(), claim.scopeKey, claim.inputSignature, claim.token).changes) === 1;
}

import type { DatabaseSync } from "node:sqlite";

export const PROMPT_HANDOFF_PREDICATE = `status='succeeded' AND target_type='shot' AND capability='text'
  AND CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.options.autoResultHandoff')=1 ELSE 0 END`;

/** Only newly authorized handoffs are indexed; archival writers are never a
 * periodic full-history scan or an implicit authorization to replay work. */
export function installPromptHandoffIndex(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_auto_prompt_handoff
    ON jobs(COALESCE(finished_at,created_at) DESC,id DESC) WHERE ${PROMPT_HANDOFF_PREDICATE}`);
}

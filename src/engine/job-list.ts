/** Only presentation metadata is decoded for polling; execution still reads original job rows. */
export const COMPLETED_JOB_PREDICATE = "status IN ('succeeded','failed','cancelled')";
const jsonSource = (column: string) => `CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END`;
const input = jsonSource('input_json');
const profile = jsonSource('profile_snapshot_json');
const output = jsonSource('output_json');
const optionKeys = ['taskRole','taskKind','assetBriefTask','promptTarget','mountingAttempt',
  'resplitAttempt','assetBriefAttempt','promptAttempt','retryOfJobId'];

/** Whitelisted projection: never materialize prompts, reference manifests, provider secrets or raw output. */
export const JOB_LIST_PROJECTION = `id, drama_id, capability, profile_id, target_type, target_id,
  status, attempt, remote_task_id, progress, error_json, cost_micros, priority, prioritized_at,
  created_at, started_at, finished_at,
  json_object('label',json_extract(${profile},'$.label'),
    'adapter',json_extract(${profile},'$.adapter'),'capability',json_extract(${profile},'$.capability')) AS profile_snapshot_json,
  json_object('options',json_object(${optionKeys.map(key => `'${key}',json_extract(${input},'$.options.${key}')`).join(',')},
    'resplit',CASE WHEN json_type(${input},'$.options.resplit') IS NOT NULL
      AND json_type(${input},'$.options.resplit') NOT IN ('null','false')
      AND json_extract(${input},'$.options.resplit') IS NOT 0
      AND json_extract(${input},'$.options.resplit') IS NOT '' THEN 1 ELSE NULL END)) AS input_json,
  CASE WHEN output_json IS NOT NULL AND json_valid(output_json) THEN
    json_object('kind',json_extract(${output},'$.kind'),'assetId',json_extract(${output},'$.assetId'),
      'path',json_extract(${output},'$.path')) ELSE NULL END AS output_json`;

export function normalizeListRow<T extends {input_json: string}>(row: T): T {
  const request = JSON.parse(row.input_json) as { options: Record<string, unknown> };
  // Missing JSON keys must remain undefined, not null: lane classification uses !== undefined.
  for (const key of Object.keys(request.options)) if (request.options[key] === null) delete request.options[key];
  return { ...row, input_json: JSON.stringify(request) };
}

export function jobListQuery(options: {
  limit: number; targetId?: string; scope: 'all' | 'active' | 'completed'; dramaId?: string; summary?: boolean;
  before?: { time: string; id: string };
}) {
  const clauses: string[] = [], params: Array<string | number> = [];
  if (options.targetId) { clauses.push('target_id=?'); params.push(options.targetId); }
  if (options.dramaId) { clauses.push('drama_id=?'); params.push(options.dramaId); }
  if (options.scope === 'active') clauses.push("status IN ('queued','running')");
  if (options.scope === 'completed') clauses.push(COMPLETED_JOB_PREDICATE);
  if (options.before) {
    if (options.scope !== 'completed') throw new Error('历史游标仅用于完成记录');
    clauses.push('(COALESCE(finished_at, created_at), id) < (?, ?)');
    params.push(options.before.time, options.before.id);
  }
  const order = options.scope === 'active'
    ? "CASE WHEN status='queued' AND priority>0 THEN 0 WHEN status='running' THEN 1 ELSE 2 END, prioritized_at DESC, created_at DESC, id DESC"
    : options.scope === 'completed' ? 'COALESCE(finished_at, created_at) DESC, id DESC' : 'created_at DESC, id DESC';
  // Pin the verified ordering index instead of allowing a status-only index + wide temporary sort.
  // A scoped target lookup is already small and should use its target index.
  const index = options.scope === 'active' ? undefined : options.targetId ? 'idx_jobs_target_recent'
    : options.scope === 'completed' ? (options.dramaId ? 'idx_jobs_drama_completed_recent' : 'idx_jobs_completed_recent')
    : options.dramaId ? 'idx_jobs_drama_recent' : 'idx_jobs_recent';
  return { sql: `SELECT ${options.summary ? JOB_LIST_PROJECTION : '*'} FROM jobs${index ? ` INDEXED BY ${index}` : ''}
    ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`,
    params: [...params, Math.max(1, Math.min(500, Math.floor(options.limit) || 50))] };
}

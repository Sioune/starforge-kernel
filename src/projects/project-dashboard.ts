import { get } from "../db.ts";

type CountRow = { total: number; complete?: number; ready?: number; active?: number; attention?: number; failed?: number };

const count = (value: unknown) => Number(value ?? 0);

/** 项目首页的一次性聚合，避免前端跨项目拼装统计。 */
export function getProjectDashboard(dramaId: string) {
  const episodes = get<CountRow>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN EXISTS (
              SELECT 1 FROM assemblies a
              JOIN assembly_renders ar ON ar.assembly_id=a.id
              WHERE a.episode_id=e.id AND ar.status='succeeded'
            ) THEN 1 ELSE 0 END) AS complete
       FROM episodes e WHERE e.drama_id=?`,
    dramaId,
  );
  const shots = get<CountRow>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM assets a WHERE a.shot_id=s.id AND a.kind='video' AND a.selected=1) THEN 1 ELSE 0 END) AS complete,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM assets a WHERE a.shot_id=s.id AND a.kind='image' AND a.selected=1) THEN 1 ELSE 0 END) AS ready
       FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE e.drama_id=?`,
    dramaId,
  );
  const assets = get<CountRow>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) AS complete,
            SUM(CASE WHEN status IN ('draft','generated','generating') THEN 1 ELSE 0 END) AS attention
       FROM asset_items WHERE drama_id=?`,
    dramaId,
  );
  const jobs = get<CountRow>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status IN ('queued','running') THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS complete,
            SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
       FROM jobs WHERE drama_id=?`,
    dramaId,
  );
  const pipelines = get<CountRow>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN p.status='running' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN p.status='attention' THEN 1 ELSE 0 END) AS attention,
            SUM(CASE WHEN p.status='completed' THEN 1 ELSE 0 END) AS complete
       FROM episode_pipelines p JOIN episodes e ON e.id=p.episode_id WHERE e.drama_id=?`,
    dramaId,
  );
  const deliveries = get<CountRow>(
    `SELECT COUNT(DISTINCT a.id) AS total,
            COUNT(DISTINCT CASE WHEN ar.status='succeeded' THEN a.id END) AS complete,
            COUNT(DISTINCT CASE WHEN st.status='succeeded' THEN a.id END) AS ready
       FROM assemblies a
       JOIN episodes e ON e.id=a.episode_id
       LEFT JOIN assembly_renders ar ON ar.assembly_id=a.id
       LEFT JOIN assembly_subtitle_tracks st ON st.assembly_id=a.id
      WHERE e.drama_id=?`,
    dramaId,
  );
  const storage = get<{ bytes: number; files: number }>(
    "SELECT COALESCE(SUM(bytes),0) AS bytes, COUNT(*) AS files FROM assets WHERE drama_id=?",
    dramaId,
  );
  return {
    dramaId,
    episodes: { total: count(episodes?.total), complete: count(episodes?.complete) },
    shots: { total: count(shots?.total), keyframes: count(shots?.ready), videos: count(shots?.complete) },
    assets: { total: count(assets?.total), approved: count(assets?.complete), pending: count(assets?.attention) },
    jobs: { total: count(jobs?.total), active: count(jobs?.active), completed: count(jobs?.complete), failed: count(jobs?.failed) },
    pipelines: { total: count(pipelines?.total), running: count(pipelines?.active), attention: count(pipelines?.attention), completed: count(pipelines?.complete) },
    deliveries: { assemblies: count(deliveries?.total), rendered: count(deliveries?.complete), subtitled: count(deliveries?.ready) },
    storage: { bytes: count(storage?.bytes), files: count(storage?.files) },
  };
}

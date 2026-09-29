import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

// This audit intentionally does not import application modules, initialize queues,
// open provider secrets or write to the target database.
const arg = process.argv.indexOf("--db");
if (arg < 0 || !process.argv[arg + 1]) throw new Error("Usage: node scripts/audit-automation-recovery.mjs --db <kernel.sqlite>");
const dbPath = resolve(process.argv[arg + 1]);
const db = new DatabaseSync(dbPath, { readOnly: true });
db.exec("PRAGMA query_only=ON");
const rows = db.prepare(`SELECT p.episode_id,p.status,p.stage,p.error_json,e.code,d.title AS drama
  FROM episode_pipelines p JOIN episodes e ON e.id=p.episode_id JOIN dramas d ON d.id=e.drama_id
  ORDER BY p.updated_at DESC`).all();
const counts = {};
const missing = db.prepare(`SELECT s.code FROM shots s WHERE s.episode_id=? AND NOT EXISTS
  (SELECT 1 FROM assets a WHERE a.shot_id=s.id AND a.kind='video' AND a.selected=1) ORDER BY s.ord`);
const results = rows.filter(row => row.status !== "completed").map(row => {
  let error = {}; try { error = JSON.parse(row.error_json || "{}"); } catch { /* malformed old record remains visible */ }
  const missingVideos = missing.all(row.episode_id).map(shot => shot.code);
  let handling = "须按当前输入、原任务与证据重新判定；不因更新自动批准";
  if (row.status === "cancelled" || row.status === "paused") handling = "保持用户停止决定，发布不恢复、不生成";
  else if (error.code === "ASSET_PREPARATION_EXHAUSTED") handling = "按资产类型新契约复审/修改设计稿；面部不套全身要求，母系统缺失不冒充已有；失败稿不批准";
  else if (error.code === "PROP_STORY_CONTINUITY_BLOCKED") handling = "核验上一镜有效画面证据与明确状态转移；合法飞行→落地可继续，无来由道具仍拦截；独立镜继续";
  else if (error.code === "VIDEO_PROMPT_REPAIR_REQUIRED") handling = "仅清除已知流程冗余文字；真实台词/剧情错误独立修复，技术失败重审原稿";
  else if (error.code === "ASSEMBLY_QC_FAILED") handling = missingVideos.length
    ? "确实缺少优选视频：不能冒充交付；人工续跑后先补齐，历史跳过不算完成"
    : "重新技术QC；素材过期可同步、越界只求有效交集，保留人工剪辑，不自动吞真实错误";
  else if (error.code === "ASSEMBLY_DIRECTOR_FAILED") handling = "异步提取原片视觉证据；技术错误有界退避，不凭空通过；找不到真实源片仍需修复";
  return { episodeId: row.episode_id, drama: row.drama, episode: row.code, status: row.status, stage: row.stage,
    originalCode: error.code ?? null, missingRegisteredPreferredVideos: missingVideos,
    proposedHandling: handling, changed: false, automaticResume: false };
});
for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), dbPath, readOnly: true, counts,
  note: "这是历史停点分类与新策略映射，不代表已修复、已重新审核或已真实续跑；媒体文件是否有效还须实际QC。", results }, null, 2));
db.close();

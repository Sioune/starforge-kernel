PRAGMA foreign_keys = ON;

-- 三级结构：漫剧 → 剧集 → 分镜
CREATE TABLE IF NOT EXISTS dramas (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episodes (
  id         TEXT PRIMARY KEY,
  drama_id   TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  title      TEXT NOT NULL,
  ord        INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (drama_id, code)
);

CREATE TABLE IF NOT EXISTS shots (
  id              TEXT PRIMARY KEY,
  episode_id      TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  code            TEXT NOT NULL,
  title           TEXT NOT NULL,
  ord             INTEGER NOT NULL,
  duration_ms     INTEGER NOT NULL DEFAULT 5000,
  prompt          TEXT NOT NULL DEFAULT '',
  negative_prompt TEXT NOT NULL DEFAULT '',
  keyframe_prompt TEXT NOT NULL DEFAULT '',
  keyframe_panels_json TEXT NOT NULL DEFAULT '[]',
  video_prompt    TEXT NOT NULL DEFAULT '',
  video_prompt_model TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (episode_id, code)
);

-- 供应商组合：配置 + 传递模式，二者作为一套组合保存
CREATE TABLE IF NOT EXISTS provider_profiles (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  capability    TEXT NOT NULL,
  adapter       TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  priority      INTEGER NOT NULL DEFAULT 100,
  config_json   TEXT NOT NULL DEFAULT '{}',
  secret_ref    TEXT,
  transfer_json TEXT NOT NULL DEFAULT '{}',
  features_json TEXT NOT NULL DEFAULT '{}',
  pricing_json  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_profiles_capability
  ON provider_profiles (capability, enabled, priority);

-- 记录用户主动删除过的默认组合。否则服务重启时默认种子会把它再次创建。
CREATE TABLE IF NOT EXISTS provider_profile_tombstones (
  id         TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
);

-- 任务：固化 profile 快照，保证历史可复现
CREATE TABLE IF NOT EXISTS jobs (
  id                    TEXT PRIMARY KEY,
  capability            TEXT NOT NULL,
  profile_id            TEXT NOT NULL,
  profile_snapshot_json TEXT NOT NULL,
  target_type           TEXT NOT NULL,
  target_id             TEXT NOT NULL,
  input_json            TEXT NOT NULL,
  status                TEXT NOT NULL,
  attempt               INTEGER NOT NULL DEFAULT 0,
  remote_task_id        TEXT,
  progress              REAL,
  output_json           TEXT,
  error_json            TEXT,
  cost_micros           INTEGER NOT NULL DEFAULT 0,
  priority              INTEGER NOT NULL DEFAULT 0,
  prioritized_at        TEXT,
  created_at            TEXT NOT NULL,
  started_at            TEXT,
  finished_at           TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status, created_at);

-- 剧集级持久化流水线：从原始剧本一直推进到安全总装与字幕成片。
-- 业务检查点和正在等待的 job 都落库，关闭页面或重启内核后仍可续跑。
CREATE TABLE IF NOT EXISTS episode_pipelines (
  id             TEXT PRIMARY KEY,
  episode_id     TEXT NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'paused', -- running | paused | attention | completed
  stage          TEXT NOT NULL DEFAULT 'resplit',
  config_json    TEXT NOT NULL DEFAULT '{}',
  state_json     TEXT NOT NULL DEFAULT '{}',
  active_job_id  TEXT REFERENCES jobs(id),
  progress       REAL NOT NULL DEFAULT 0,
  message        TEXT NOT NULL DEFAULT '',
  error_json     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  started_at     TEXT,
  finished_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_episode_pipelines_status
  ON episode_pipelines (status, updated_at);

-- 产物
CREATE TABLE IF NOT EXISTS assets (
  id          TEXT PRIMARY KEY,
  job_id      TEXT REFERENCES jobs(id),
  shot_id     TEXT REFERENCES shots(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  mime        TEXT NOT NULL DEFAULT '',
  path        TEXT NOT NULL,
  bytes       INTEGER NOT NULL DEFAULT 0,
  width       INTEGER,
  height      INTEGER,
  duration_ms INTEGER,
  sha256      TEXT NOT NULL DEFAULT '',
  selected    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assets_shot ON assets (shot_id, kind, created_at);

-- 分镜参考资产
CREATE TABLE IF NOT EXISTS shot_references (
  id         TEXT PRIMARY KEY,
  shot_id    TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  label      TEXT NOT NULL DEFAULT '',
  asset_id   TEXT REFERENCES assets(id),
  created_at TEXT NOT NULL
);
-- 应用级设置（键值），例如参考图外链（图床）配置
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

-- ── 资产库 ────────────────────────────────────────────────────────
-- 资产条目：一个"可生成、可批准、可复用"的视觉锚点
CREATE TABLE IF NOT EXISTS asset_items (
  id                TEXT PRIMARY KEY,
  drama_id          TEXT,                     -- NULL = 全局共享（视觉母系统）
  kind              TEXT NOT NULL,            -- character | location | prop | visual-system
  category          TEXT NOT NULL DEFAULT '', -- 三级业务分类：主要角色/核心场景/关键道具等
  entity_code       TEXT NOT NULL DEFAULT '',
  entity_name       TEXT NOT NULL,
  item_type         TEXT NOT NULL,            -- identity-face | stage-outfit | location-master | prop-master | style-master
  variant           TEXT NOT NULL DEFAULT 'A',
  seq               INTEGER NOT NULL DEFAULT 0,
  uid               TEXT NOT NULL DEFAULT '', -- 展示用：P-XX-A-06，系统生成可改
  title             TEXT NOT NULL,
  prompt            TEXT NOT NULL DEFAULT '',
  negative_prompt   TEXT NOT NULL DEFAULT '',
  aspect_ratio      TEXT NOT NULL DEFAULT '2:3',
  spec_json         TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'draft', -- draft|generating|generated|approved|archived
  approved_asset_id TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_items_drama ON asset_items (drama_id, kind, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_items_uid ON asset_items (uid) WHERE uid <> '';

-- 依赖：生成下游前必须已有上游，且（required 时）必须已批准
CREATE TABLE IF NOT EXISTS asset_dependencies (
  id            TEXT PRIMARY KEY,
  item_id       TEXT NOT NULL REFERENCES asset_items(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES asset_items(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'reference',
  required      INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  UNIQUE (item_id, depends_on_id)
);

-- 驳回：必填理由，未解决的会回流到下次生成的提示词
CREATE TABLE IF NOT EXISTS asset_rejections (
  id          TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,          -- asset-item | shot
  target_id   TEXT NOT NULL,
  asset_id    TEXT,
  reason      TEXT NOT NULL,
  resolved    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_rejections_target
  ON asset_rejections (target_type, target_id, resolved);

-- 分镜引用资产
CREATE TABLE IF NOT EXISTS shot_asset_refs (
  id         TEXT PRIMARY KEY,
  shot_id    TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  item_id    TEXT NOT NULL REFERENCES asset_items(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (shot_id, item_id, role)
);

-- 资产事件审计：谁在什么时候把哪一张批成了正式版、又换成了哪一张
-- 批准本来是最该可追溯的动作，之前却完全没有记录，这里补上。
CREATE TABLE IF NOT EXISTS asset_events (
  id               TEXT PRIMARY KEY,
  item_id          TEXT NOT NULL REFERENCES asset_items(id) ON DELETE CASCADE,
  action           TEXT NOT NULL,   -- approved | unapproved | rejected | rejection_cancelled | rejection_restored | candidate_deleted
  asset_id         TEXT,            -- 本次动作针对的候选图
  previous_asset_id TEXT,           -- 被替换掉的上一张正式版（批准时用）
  reason           TEXT NOT NULL DEFAULT '',
  actor            TEXT NOT NULL DEFAULT 'local-user',
  detail_json      TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_events_item ON asset_events (item_id, created_at DESC);


-- ── 独立总装模块 ─────────────────────────────────────────────────
-- 一个剧集对应一份可版本化、非破坏剪辑清单（EDL）。
CREATE TABLE IF NOT EXISTS assemblies (
  id            TEXT PRIMARY KEY,
  episode_id    TEXT NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'draft', -- draft | ready | rendering | rendered | failed
  canvas_width  INTEGER NOT NULL DEFAULT 834,
  canvas_height INTEGER NOT NULL DEFAULT 1112,
  fps           INTEGER NOT NULL DEFAULT 24,
  edl_json      TEXT NOT NULL DEFAULT '{}',
  qc_json       TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assembly_renders (
  id            TEXT PRIMARY KEY,
  assembly_id   TEXT NOT NULL REFERENCES assemblies(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'queued', -- queued | running | succeeded | failed
  progress      REAL,
  output_path   TEXT,
  width         INTEGER,
  height        INTEGER,
  duration_ms   INTEGER,
  source_edl_hash TEXT NOT NULL DEFAULT '',
  priority      INTEGER NOT NULL DEFAULT 0,
  prioritized_at TEXT,
  error_json    TEXT,
  created_at    TEXT NOT NULL,
  started_at    TEXT,
  finished_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_assembly_renders_status
  ON assembly_renders (status, created_at);

-- 总装字幕轨：以分镜结构化对白为底稿，映射到最终 EDL 时间轴。
-- source_edl_hash 用于发现字幕生成后又修改了剪辑的情况，避免烧录错位字幕。
CREATE TABLE IF NOT EXISTS assembly_subtitle_tracks (
  id              TEXT PRIMARY KEY,
  assembly_id     TEXT NOT NULL UNIQUE REFERENCES assemblies(id) ON DELETE CASCADE,
  source_render_id TEXT REFERENCES assembly_renders(id) ON DELETE SET NULL,
  source_edl_hash TEXT NOT NULL DEFAULT '',
  alignment_mode  TEXT NOT NULL DEFAULT 'structured', -- structured | speech-aligned
  status          TEXT NOT NULL DEFAULT 'draft', -- draft | queued | running | succeeded | failed
  progress        REAL,
  priority        INTEGER NOT NULL DEFAULT 0,
  prioritized_at TEXT,
  cues_json       TEXT NOT NULL DEFAULT '[]',
  style_json      TEXT NOT NULL DEFAULT '{}',
  srt_path        TEXT,
  ass_path        TEXT,
  output_path     TEXT,
  error_json      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  started_at      TEXT,
  finished_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_assembly_subtitle_tracks_status
  ON assembly_subtitle_tracks (status, updated_at);


-- AI 总装对话：保留用户问题和 AI 的结构化剪辑建议，便于复盘。
CREATE TABLE IF NOT EXISTS assembly_ai_messages (
  id            TEXT PRIMARY KEY,
  assembly_id   TEXT NOT NULL REFERENCES assemblies(id) ON DELETE CASCADE,
  role          TEXT NOT NULL, -- user | assistant
  content       TEXT NOT NULL,
  payload_json  TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assembly_ai_messages
  ON assembly_ai_messages (assembly_id, created_at);

-- 自动总装导演运行记录：run_key 保证服务重启或流水线重试时不会重复应用同一轮剪辑。
CREATE TABLE IF NOT EXISTS assembly_automation_runs (
  run_key       TEXT PRIMARY KEY,
  assembly_id   TEXT NOT NULL REFERENCES assemblies(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'running', -- running | succeeded | failed
  result_json   TEXT NOT NULL DEFAULT '{}',
  error_json    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  finished_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_assembly_automation_runs
  ON assembly_automation_runs (assembly_id, kind, updated_at DESC);

-- 每次保存 EDL 前保留上一版，AI 中段切除或手工误操作都可恢复。
CREATE TABLE IF NOT EXISTS assembly_edl_history (
  id          TEXT PRIMARY KEY,
  assembly_id TEXT NOT NULL REFERENCES assemblies(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  edl_json    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'draft',
  qc_json     TEXT NOT NULL DEFAULT '{}',
  reason      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assembly_edl_history
  ON assembly_edl_history (assembly_id, created_at DESC);

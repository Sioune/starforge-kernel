PRAGMA foreign_keys = ON;

-- 三级结构：漫剧 → 剧集 → 分镜
CREATE TABLE IF NOT EXISTS dramas (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  engine_preferences_json TEXT NOT NULL DEFAULT '{}',
  production_contract_json TEXT NOT NULL DEFAULT '{}',
  production_contract_version INTEGER NOT NULL DEFAULT 1,
  production_contract_hash TEXT NOT NULL DEFAULT '',
  template_source_drama_id TEXT,
  recap_template_id TEXT NOT NULL DEFAULT 'original',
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

-- Cross-shot evidence walks chronological order, rather than the authored codes.
CREATE INDEX IF NOT EXISTS idx_episodes_drama_order ON episodes(drama_id, ord);
CREATE INDEX IF NOT EXISTS idx_shots_episode_order ON shots(episode_id, ord);

-- 人工对本镜道具剧情连续性的最终裁定；独立于提示词和 QC 输入版本。
CREATE TABLE IF NOT EXISTS shot_prop_continuity_decisions (
  id            TEXT PRIMARY KEY,
  shot_id       TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  action        TEXT NOT NULL CHECK(action IN ('approve','revoke')),
  note          TEXT NOT NULL DEFAULT '',
  findings_json TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shot_prop_continuity_decisions
  ON shot_prop_continuity_decisions(shot_id);

-- 剧情因果计划：显式记录场次、人物目标/阻碍/触发/决定/反应/结果与观众必懂事实，
-- 以原剧本与分镜指纹校验版本，过期后必须重新核对。
CREATE TABLE IF NOT EXISTS episode_causality_plans (
  id          TEXT PRIMARY KEY,
  episode_id  TEXT NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE,
  drama_id    TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  plan_json   TEXT NOT NULL DEFAULT '{}',
  source_hash TEXT NOT NULL DEFAULT '',
  shots_hash  TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending',
  derived     INTEGER NOT NULL DEFAULT 0,
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_episode_causality_plans_drama
  ON episode_causality_plans (drama_id, updated_at DESC);

-- 导演预演画布人工编辑：关系、证据/备注、节点位置、音效标记与参考音轨标签。
CREATE TABLE IF NOT EXISTS episode_previs_manuals (
  episode_id  TEXT PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  drama_id    TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  manual_json TEXT NOT NULL DEFAULT '{}',
  source_hash TEXT NOT NULL DEFAULT '',
  shots_hash  TEXT NOT NULL DEFAULT '',
  revision    INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_episode_previs_manuals_drama
  ON episode_previs_manuals (drama_id, updated_at DESC);

-- 独立观众盲审：第一步只存按顺序的可见/可听材料与复述，第二步才对照原剧本/因果事实。
CREATE TABLE IF NOT EXISTS blind_audience_reviews (
  id              TEXT PRIMARY KEY,
  episode_id      TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  drama_id        TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  mode            TEXT NOT NULL DEFAULT 'previs',
  status          TEXT NOT NULL DEFAULT 'draft',
  packet_json     TEXT NOT NULL DEFAULT '{}',
  mapping_json    TEXT NOT NULL DEFAULT '{}',
  retelling_json  TEXT,
  comparison_json TEXT,
  input_hash      TEXT NOT NULL DEFAULT '',
  plot_hash       TEXT NOT NULL DEFAULT '',
  reviewed_visual INTEGER NOT NULL DEFAULT 0,
  degraded_reason TEXT,
  profile_label   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blind_audience_episode
  ON blind_audience_reviews (episode_id, mode, created_at DESC);

-- 人物认知系统：与既有分镜、提示词和媒体产物解耦。
-- 档案记录“观众应如何记住角色”，剧集计划记录本集认知节奏，台账累计熟悉度。
CREATE TABLE IF NOT EXISTS character_cognition_profiles (
  id                    TEXT PRIMARY KEY,
  drama_id              TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  character_name        TEXT NOT NULL,
  asset_item_id         TEXT,
  role_tier             TEXT NOT NULL DEFAULT 'supporting',
  identity_hook         TEXT NOT NULL DEFAULT '',
  voice_hook            TEXT NOT NULL DEFAULT '',
  behavior_hook         TEXT NOT NULL DEFAULT '',
  relationship_hook     TEXT NOT NULL DEFAULT '',
  first_episode_ord     INTEGER,
  source_json           TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE (drama_id, character_name)
);

CREATE INDEX IF NOT EXISTS idx_character_cognition_profiles_drama
  ON character_cognition_profiles (drama_id, role_tier, character_name);

CREATE TABLE IF NOT EXISTS episode_cognition_plans (
  id          TEXT PRIMARY KEY,
  episode_id  TEXT NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE,
  enabled     INTEGER NOT NULL DEFAULT 0,
  version     TEXT NOT NULL DEFAULT 'character-cognition-v1',
  source_hash TEXT NOT NULL DEFAULT '',
  plan_json   TEXT NOT NULL DEFAULT '{}',
  qc_json     TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS character_familiarity_ledger (
  id                 TEXT PRIMARY KEY,
  drama_id           TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  episode_id         TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  character_name     TEXT NOT NULL,
  familiarity_before REAL NOT NULL DEFAULT 0,
  familiarity_after  REAL NOT NULL DEFAULT 0,
  exposure_count     INTEGER NOT NULL DEFAULT 0,
  evidence_json      TEXT NOT NULL DEFAULT '[]',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (episode_id, character_name)
);

CREATE INDEX IF NOT EXISTS idx_character_familiarity_drama
  ON character_familiarity_ledger (drama_id, character_name, episode_id);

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
  drama_id              TEXT REFERENCES dramas(id) ON DELETE CASCADE,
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
-- idx_jobs_drama_status 由 db.ts 在旧库补齐 drama_id 后创建，避免旧版本启动时
-- schema.sql 先于轻量迁移执行而报 "no such column: drama_id"。

-- 剧集级持久化流水线：从原始剧本一直推进到安全总装与字幕成片。
-- 业务检查点和正在等待的 job 都落库，关闭页面或重启内核后仍可续跑。
CREATE TABLE IF NOT EXISTS episode_pipelines (
  id             TEXT PRIMARY KEY,
  episode_id     TEXT NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE,
  run_id         TEXT NOT NULL DEFAULT '',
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

-- 每次“重置自动化”先保存完整快照。当前表仍只保留每集一个活动流水线，
-- 历史运行代次在这里只读留档，避免重跑时抹掉错误、总装引用和审计证据。
CREATE TABLE IF NOT EXISTS episode_pipeline_archives (
  id            TEXT PRIMARY KEY,
  pipeline_id   TEXT NOT NULL,
  episode_id    TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  run_id        TEXT NOT NULL,
  reset_mode    TEXT NOT NULL,
  reason        TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_episode_pipeline_archives_episode
  ON episode_pipeline_archives (episode_id, created_at DESC);

-- 分镜级子流水线：一条父流水线下每个分镜一行，随父流水线的运行代次隔离。
CREATE TABLE IF NOT EXISTS episode_shot_pipelines (
  id                 TEXT PRIMARY KEY,
  parent_pipeline_id TEXT NOT NULL,
  scope_shot_id      TEXT NOT NULL,
  episode_id         TEXT NOT NULL,
  run_id             TEXT NOT NULL,
  status             TEXT NOT NULL,
  stage              TEXT NOT NULL,
  config_json        TEXT NOT NULL,
  state_json         TEXT NOT NULL,
  active_job_id      TEXT,
  progress           REAL NOT NULL,
  message            TEXT NOT NULL,
  error_json         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  started_at         TEXT,
  finished_at        TEXT,
  UNIQUE(parent_pipeline_id,run_id,scope_shot_id),
  FOREIGN KEY(parent_pipeline_id) REFERENCES episode_pipelines(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_shot_pipeline_parent_run
  ON episode_shot_pipelines(parent_pipeline_id,run_id,status);

-- 产物
CREATE TABLE IF NOT EXISTS assets (
  id          TEXT PRIMARY KEY,
  drama_id    TEXT REFERENCES dramas(id) ON DELETE CASCADE,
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

-- 外部回传视频的可恢复删除记录；解除候选挂载，保留文件和历史引用。
CREATE TABLE IF NOT EXISTS shot_video_upload_removals (
  asset_id      TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  shot_id       TEXT NOT NULL,
  drama_id      TEXT NOT NULL,
  was_selected  INTEGER NOT NULL DEFAULT 0,
  removed_at    TEXT NOT NULL
);

-- 视频人物身份 QC：基于真实首/中/尾帧和正式人物资产做独立审计。
CREATE TABLE IF NOT EXISTS video_identity_qc (
  asset_id     TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  shot_id      TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | running | passed | failed | error
  report_json  TEXT NOT NULL DEFAULT '{}',
  error_json   TEXT,
  profile_id   TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  finished_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_video_identity_qc_shot
  ON video_identity_qc (shot_id, status, updated_at DESC);

-- 关键帧候选图 QC：每一张候选独立留档，避免把最后一次审核结果写回整条分镜后
-- 无法区分哪张通过、哪张失败。warning 表示硬门禁通过但仍有构图类提醒。
CREATE TABLE IF NOT EXISTS keyframe_image_qc (
  asset_id        TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  shot_id         TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | running | passed | warning | failed | error
  report_json     TEXT NOT NULL DEFAULT '{}',
  error_json      TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  profile_id      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_keyframe_image_qc_shot
  ON keyframe_image_qc (shot_id, status, updated_at DESC);

-- 人工复核单独留痕，不把 AI 的失败报告改写成通过；决定仅对当时的图与连续性上下文生效。
CREATE TABLE IF NOT EXISTS keyframe_manual_reviews (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK(decision IN ('approve','revoke')),
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  continuity_signature TEXT NOT NULL,
  qc_snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_keyframe_manual_reviews_asset
  ON keyframe_manual_reviews (asset_id, created_at DESC);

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
CREATE INDEX IF NOT EXISTS idx_asset_items_page ON asset_items (drama_id, kind, category, entity_name, variant, seq, id);
CREATE INDEX IF NOT EXISTS idx_assets_selected ON assets (shot_id, kind, selected);
-- UID 是创作项目内的可读编号；内部稳定身份始终使用 asset_items.id。
-- 不同漫剧可以拥有相同的 P-XX-A-06，避免第二部剧被第一部剧的编号占用。
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_items_drama_uid
  ON asset_items (drama_id, uid) WHERE drama_id IS NOT NULL AND uid <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_items_shared_uid
  ON asset_items (uid) WHERE drama_id IS NULL AND uid <> '';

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
CREATE INDEX IF NOT EXISTS idx_shot_asset_refs_item ON shot_asset_refs (item_id, shot_id);

-- Keep user unmount intent separate from generated prompts and library lifetime.
-- No asset FK: deleting/recreating a library variant must not undo that choice.
CREATE TABLE IF NOT EXISTS shot_asset_ref_exclusions (
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  item_type TEXT NOT NULL,
  entity_code TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (shot_id, item_id)
);

-- 数据库级项目边界：前端或 AI 即便传错 ID，也不能把另一部剧的资产挂到当前分镜。
CREATE TRIGGER IF NOT EXISTS trg_shot_asset_refs_same_drama_insert
BEFORE INSERT ON shot_asset_refs
BEGIN
  SELECT CASE WHEN
    (SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=NEW.shot_id) IS NULL
    OR (SELECT drama_id FROM asset_items WHERE id=NEW.item_id) IS NULL
    OR (SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=NEW.shot_id)
       <> (SELECT drama_id FROM asset_items WHERE id=NEW.item_id)
  THEN RAISE(ABORT, 'CROSS_DRAMA_ASSET_REFERENCE') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_shot_asset_refs_same_drama_update
BEFORE UPDATE OF shot_id, item_id ON shot_asset_refs
BEGIN
  SELECT CASE WHEN
    (SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=NEW.shot_id) IS NULL
    OR (SELECT drama_id FROM asset_items WHERE id=NEW.item_id) IS NULL
    OR (SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=NEW.shot_id)
       <> (SELECT drama_id FROM asset_items WHERE id=NEW.item_id)
  THEN RAISE(ABORT, 'CROSS_DRAMA_ASSET_REFERENCE') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_asset_dependencies_same_drama_insert
BEFORE INSERT ON asset_dependencies
BEGIN
  SELECT CASE WHEN
    (SELECT drama_id FROM asset_items WHERE id=NEW.item_id) IS NULL
    OR (SELECT drama_id FROM asset_items WHERE id=NEW.depends_on_id) IS NULL
    OR (SELECT drama_id FROM asset_items WHERE id=NEW.item_id)
       <> (SELECT drama_id FROM asset_items WHERE id=NEW.depends_on_id)
  THEN RAISE(ABORT, 'CROSS_DRAMA_ASSET_DEPENDENCY') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_asset_dependencies_same_drama_update
BEFORE UPDATE OF item_id, depends_on_id ON asset_dependencies
BEGIN
  SELECT CASE WHEN
    (SELECT drama_id FROM asset_items WHERE id=NEW.item_id) IS NULL
    OR (SELECT drama_id FROM asset_items WHERE id=NEW.depends_on_id) IS NULL
    OR (SELECT drama_id FROM asset_items WHERE id=NEW.item_id)
       <> (SELECT drama_id FROM asset_items WHERE id=NEW.depends_on_id)
  THEN RAISE(ABORT, 'CROSS_DRAMA_ASSET_DEPENDENCY') END;
END;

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
  business_owner_json TEXT,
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
CREATE TABLE IF NOT EXISTS assembly_subtitle_alignments (
  id TEXT PRIMARY KEY,
  assembly_id TEXT NOT NULL REFERENCES assemblies(id) ON DELETE CASCADE,
  render_id TEXT NOT NULL REFERENCES assembly_renders(id) ON DELETE CASCADE,
  input_version TEXT NOT NULL,
  cues_hash TEXT NOT NULL,
  output_cues_hash TEXT,
  cues_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  progress REAL NOT NULL DEFAULT 0,
  phase TEXT,
  result_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(assembly_id, input_version, cues_hash)
);
CREATE INDEX IF NOT EXISTS idx_subtitle_alignment_queue ON assembly_subtitle_alignments(status,created_at);

CREATE TABLE IF NOT EXISTS assembly_subtitle_tracks (
  id              TEXT PRIMARY KEY,
  assembly_id     TEXT NOT NULL UNIQUE REFERENCES assemblies(id) ON DELETE CASCADE,
  source_render_id TEXT REFERENCES assembly_renders(id) ON DELETE SET NULL,
  source_edl_hash TEXT NOT NULL DEFAULT '',
  alignment_mode  TEXT NOT NULL DEFAULT 'structured', -- structured | speech-aligned
  business_owner_json TEXT,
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

-- ── 发行中心 ─────────────────────────────────────────────────────
-- 平台账号不保存登录凭据；登录态由各平台独立浏览器工作区持有。
CREATE TABLE IF NOT EXISTS distribution_channels (
  id            TEXT PRIMARY KEY,
  drama_id      TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL, -- kuaishou | douyin | bilibili | ...
  account_label TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  config_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (drama_id, platform)
);

-- 一个发行任务固定绑定一版总装成片，之后总装再渲染也不会悄悄换片。
CREATE TABLE IF NOT EXISTS distribution_tasks (
  id                 TEXT PRIMARY KEY,
  drama_id           TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  platform           TEXT NOT NULL,
  render_id          TEXT NOT NULL REFERENCES assembly_renders(id) ON DELETE RESTRICT,
  subtitle_track_id  TEXT REFERENCES assembly_subtitle_tracks(id) ON DELETE RESTRICT,
  media_kind         TEXT NOT NULL DEFAULT 'subtitle-burned',
  status             TEXT NOT NULL DEFAULT 'draft',
  title              TEXT NOT NULL DEFAULT '',
  description        TEXT NOT NULL DEFAULT '',
    hashtags_json      TEXT NOT NULL DEFAULT '[]',
    cover_path         TEXT,
    cover_landscape_path TEXT,
    platform_options_json TEXT NOT NULL DEFAULT '{}',
  publish_mode       TEXT NOT NULL DEFAULT 'immediate', -- immediate | scheduled
  scheduled_at       TEXT,
  visibility         TEXT NOT NULL DEFAULT 'public', -- public | friends | private
  author_declaration TEXT NOT NULL DEFAULT 'ai-generated',
  collection_name    TEXT NOT NULL DEFAULT '',
  interaction_json   TEXT NOT NULL DEFAULT '{}',
  browser_json       TEXT NOT NULL DEFAULT '{}',
  platform_post_id   TEXT,
  platform_post_url  TEXT,
  error_json         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  prepared_at        TEXT,
  published_at       TEXT,
  priority           INTEGER NOT NULL DEFAULT 0,
  prioritized_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_distribution_tasks_drama_status
  ON distribution_tasks (drama_id, platform, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_distribution_tasks_render
  ON distribution_tasks (render_id, platform, created_at DESC);

-- 驳回修复周期：每次驳回自动重写关键帧提示词，并独立审计理由是否真正被吸收。
CREATE TABLE IF NOT EXISTS prompt_remediation_cycles (
  id                      TEXT PRIMARY KEY,
  shot_id                 TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  trigger_asset_id        TEXT,
  trigger_media_kind      TEXT NOT NULL,
  target                  TEXT NOT NULL DEFAULT 'keyframe',
  status                  TEXT NOT NULL DEFAULT 'queued',
  rejection_ids_json      TEXT NOT NULL DEFAULT '[]',
  rejection_snapshot_json TEXT NOT NULL DEFAULT '[]',
  job_id                  TEXT,
  profile_id              TEXT NOT NULL DEFAULT '',
  audit_json              TEXT NOT NULL DEFAULT '{}',
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_prompt_remediation_shot
  ON prompt_remediation_cycles (shot_id, target, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompt_remediation_reconcile
  ON prompt_remediation_cycles (id)
  WHERE status IN ('ready','audit_failed','failed') AND target='keyframe';

-- 分镜级人工片段精剪：清单与输出均可追溯；不会自动优选或提交第三方任务。
CREATE TABLE IF NOT EXISTS shot_video_edits (
  id              TEXT PRIMARY KEY,
  shot_id         TEXT REFERENCES shots(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT 'queued', -- queued | running | succeeded | failed
  segments_json   TEXT NOT NULL DEFAULT '[]',
  output_asset_id TEXT NOT NULL,
  progress_text   TEXT NOT NULL DEFAULT '',
  error_text      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  started_at      TEXT,
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_shot_video_edits_shot
  ON shot_video_edits (shot_id, created_at DESC);

-- 总装阶段的人物标注（新人物首次出场时的“姓名 + 职务/简介”名片）。
-- 按项目维护；字幕轨生成时并入 cues，渲染时以独立 ASS 样式烧进成片。
CREATE TABLE IF NOT EXISTS character_labels (
  id              TEXT PRIMARY KEY,
  drama_id        TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  character_name  TEXT NOT NULL,
  subtitle        TEXT NOT NULL DEFAULT '',
  enabled         INTEGER NOT NULL DEFAULT 1,
  style_id        TEXT NOT NULL DEFAULT 'card-dark',
  anchor          TEXT NOT NULL DEFAULT 'bottom-left',
  hold_ms         INTEGER NOT NULL DEFAULT 3600,
  fade_ms         INTEGER NOT NULL DEFAULT 400,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (drama_id, character_name)
);
CREATE INDEX IF NOT EXISTS idx_character_labels_drama ON character_labels(drama_id);

-- 总装片头片尾：前情回顾 / 下集预告（关键帧快闪 + 卡点 BGM + 封面过渡）。
CREATE TABLE IF NOT EXISTS assembly_recaps (
  id                TEXT PRIMARY KEY,
  drama_id          TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  episode_id        TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL, -- recap | preview
  source_episode_id TEXT REFERENCES episodes(id) ON DELETE SET NULL,
  business_owner_json TEXT,
  status            TEXT NOT NULL DEFAULT 'draft', -- draft | queued | running | succeeded | failed
  progress          REAL,
  config_json       TEXT NOT NULL DEFAULT '{}',
  output_path       TEXT,
  error_json        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  started_at        TEXT,
  finished_at       TEXT,
  UNIQUE (episode_id, kind)
);

-- Local media execution receipts; they never authorize another external paid submission.
CREATE TABLE IF NOT EXISTS media_work_runs (
  id TEXT PRIMARY KEY,
  work_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  input_version TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  owner_token TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_birth TEXT,
  business_owner_json TEXT,
  child_processes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_media_work_live ON media_work_runs(work_key)
  WHERE status='running';
CREATE UNIQUE INDEX IF NOT EXISTS idx_media_work_target_live ON media_work_runs(kind,target_id)
  WHERE status='running';
CREATE INDEX IF NOT EXISTS idx_media_work_recent ON media_work_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_work_business_run ON media_work_runs
  (CASE WHEN json_valid(business_owner_json) THEN json_extract(business_owner_json,'$.runId') END);

-- One receipt per actual local process. Logical/nested media parents do not
-- duplicate process time; old works without these receipts remain unmeasured.
CREATE TABLE IF NOT EXISTS media_process_observations (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES media_work_runs(id) ON DELETE CASCADE,
  owner_token TEXT NOT NULL,
  run_id TEXT,
  executable_kind TEXT NOT NULL,
  resource_units INTEGER NOT NULL,
  phase TEXT NOT NULL,
  queued_at_ms INTEGER NOT NULL,
  acquired_at_ms INTEGER,
  started_at_ms INTEGER,
  finished_at_ms INTEGER,
  timing_quality TEXT NOT NULL DEFAULT 'observed'
);
CREATE INDEX IF NOT EXISTS idx_media_process_run ON media_process_observations(run_id,work_id);
CREATE INDEX IF NOT EXISTS idx_media_process_work ON media_process_observations(work_id,phase);
CREATE INDEX IF NOT EXISTS idx_media_process_active ON media_process_observations(phase,work_id)
  WHERE finished_at_ms IS NULL;

-- A full semantic asset inventory's confirmed story/reference basis, not a quality pass.
CREATE TABLE IF NOT EXISTS shot_asset_coverage (
  shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
  input_signature TEXT NOT NULL,
  source TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

-- One mutable review checkpoint per business target/run, not an approval or generation job.
CREATE TABLE IF NOT EXISTS workflow_review_contexts (
  scope_key TEXT PRIMARY KEY,
  input_signature TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  findings_json TEXT,
  updated_at TEXT NOT NULL
);

-- Observed execution facts, not paid-generation accounting. Partial historical runs
-- cannot be used as evidence of unattended completion.
CREATE TABLE IF NOT EXISTS automation_run_observations (
  run_id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL,
  drama_id TEXT NOT NULL,
  coverage TEXT NOT NULL,
  observation_version INTEGER NOT NULL DEFAULT 1,
  run_scope TEXT NOT NULL,
  execution_mode TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  status TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_automation_observation_drama ON automation_run_observations(drama_id,observed_at);
CREATE TABLE IF NOT EXISTS automation_manual_interventions (
  request_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES automation_run_observations(run_id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  PRIMARY KEY(run_id,request_id)
);
CREATE INDEX IF NOT EXISTS idx_manual_intervention_request ON automation_manual_interventions(request_id);
-- Independently verified revisions never replace a shared original in place.
CREATE TABLE IF NOT EXISTS asset_correction_variants (
  correction_key TEXT PRIMARY KEY,
  source_item_id TEXT NOT NULL REFERENCES asset_items(id) ON DELETE CASCADE,
  source_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  -- Keep a tombstone when a user deletes the revision: do not recreate it silently.
  replacement_item_id TEXT NOT NULL,
  audit_job_id TEXT NOT NULL,
  correction_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_observation_episode ON automation_run_observations(episode_id,finished_at);
CREATE TABLE IF NOT EXISTS automation_wait_observations (
  run_id TEXT NOT NULL REFERENCES automation_run_observations(run_id),
  target_key TEXT NOT NULL,
  level TEXT NOT NULL,
  category TEXT NOT NULL,
  since_at TEXT NOT NULL,
  totals_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(run_id,target_key)
);
CREATE TABLE IF NOT EXISTS automation_recovery_observations (
  run_id TEXT NOT NULL REFERENCES automation_run_observations(run_id),
  issue_key TEXT NOT NULL,
  input_version TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts_technical INTEGER NOT NULL DEFAULT 0,
  attempts_content INTEGER NOT NULL DEFAULT 0,
  observed_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_evidence TEXT,
  resolution_job_id TEXT,
  PRIMARY KEY(run_id,issue_key,input_version,first_seen_at)
);

-- ── 调度、恢复与回执 ─────────────────────────────────────────────
-- 业务表全部在本文件定义，服务启动时一次建好；请求处理和后台任务执行过程中不建表，
-- 也不判断表是否存在。

-- 上游额度/鉴权恢复后的自动接续记录：每个卡点一行，记尝试次数与下次接续时间。
CREATE TABLE IF NOT EXISTS upstream_recovery (
  target_id    TEXT PRIMARY KEY,
  attempts     INTEGER NOT NULL,
  next_at      TEXT NOT NULL,
  last_code    TEXT,
  last_message TEXT,
  updated_at   TEXT NOT NULL
);

-- 人工确认的「人物/场景/道具对应关系」回执，一次决定一行，全部保留。
CREATE TABLE IF NOT EXISTS shot_identity_decisions (
  id           TEXT PRIMARY KEY,
  shot_id      TEXT NOT NULL,
  token        TEXT NOT NULL UNIQUE,
  receipt_json TEXT NOT NULL
);

-- 任务结果推进的回执：GET 读到同一版本时直接复用，不重复对账。
CREATE TABLE IF NOT EXISTS job_result_receipts (
  job_id        TEXT PRIMARY KEY,
  version       TEXT NOT NULL,
  response_json TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- 自动化运行事件（进度、恢复、人工暂停/恢复/取消/启动）。
CREATE TABLE IF NOT EXISTS automation_runtime_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id  TEXT NOT NULL,
  run_id      TEXT NOT NULL,
  target_id   TEXT,
  kind        TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_events_run
  ON automation_runtime_events(run_id,created_at);

-- Codex 生图回执：每次尝试一行，只存线程号与执行状态，不存提示词、图片、配置或凭据。
CREATE TABLE IF NOT EXISTS codex_image_receipts (
  job_id           TEXT NOT NULL,
  attempt          INTEGER NOT NULL,
  input_key        TEXT NOT NULL,
  thread_id        TEXT,
  started_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  tool_completed   INTEGER NOT NULL DEFAULT 0,
  turn_completed   INTEGER NOT NULL DEFAULT 0,
  blocked_reason   TEXT,
  output_json      TEXT,
  tool_started     INTEGER NOT NULL DEFAULT 0,
  turn_status      TEXT,
  terminal_error   TEXT,
  runtime_key      TEXT,
  requested_model  TEXT,
  probe_at         INTEGER,
  execution_error  TEXT,
  last_stream_error TEXT,
  reconnect_count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(job_id,attempt)
);

-- 持久化的文本调用：排队、执行、中断都落库，进程重启后按原输入接续。
CREATE TABLE IF NOT EXISTS durable_text_invocations (
  id                  TEXT PRIMARY KEY,
  request_key         TEXT NOT NULL,
  account_key         TEXT,
  idempotency_key     TEXT,
  scope_json          TEXT NOT NULL,
  profile_json        TEXT NOT NULL,
  request_json        TEXT NOT NULL,
  status              TEXT NOT NULL,
  attempt             INTEGER NOT NULL DEFAULT 0,
  owner_id            TEXT,
  process_id          INTEGER,
  process_token       TEXT,
  lease_id            TEXT,
  created_at          INTEGER NOT NULL,
  started_at          INTEGER,
  heartbeat_at        INTEGER,
  finished_at         INTEGER,
  queue_deadline_at   INTEGER NOT NULL,
  execution_deadline_at INTEGER,
  deadline_at         INTEGER NOT NULL,
  timeout_ms          INTEGER NOT NULL,
  max_attempts        INTEGER NOT NULL,
  result_json         TEXT,
  adapter_settled_at  INTEGER,
  retry_authorized_at INTEGER,
  superseded_by       TEXT,
  recovery_next_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_durable_text_request
  ON durable_text_invocations(request_key,status,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_text_active_request
  ON durable_text_invocations(request_key) WHERE status IN ('queued','running','interrupted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_text_idempotency
  ON durable_text_invocations(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_durable_text_activity
  ON durable_text_invocations(status,process_id,adapter_settled_at);

-- 供应商账号名额：正在占用的租约、排队中的申请，以及各进程的持有者身份。
CREATE TABLE IF NOT EXISTS provider_account_leases (
  id            TEXT PRIMARY KEY,
  account_key   TEXT NOT NULL,
  owner_id      TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  process_id    INTEGER NOT NULL,
  process_token TEXT,
  capacity      INTEGER NOT NULL,
  acquired_at   INTEGER NOT NULL,
  heartbeat_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_provider_account_leases_account
  ON provider_account_leases(account_key);
CREATE TABLE IF NOT EXISTS provider_process_owners (
  process_id    INTEGER PRIMARY KEY,
  process_token TEXT NOT NULL,
  registered_at INTEGER NOT NULL,
  os_birth      TEXT
);
CREATE TABLE IF NOT EXISTS provider_account_waiters (
  sequence     INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key  TEXT NOT NULL,
  task_id      TEXT NOT NULL,
  owner_id     TEXT NOT NULL,
  task_kind    TEXT NOT NULL,
  process_id   INTEGER NOT NULL,
  process_token TEXT NOT NULL,
  capacity     INTEGER NOT NULL,
  requested_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  UNIQUE(account_key,task_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_waiters_fifo
  ON provider_account_waiters(account_key,sequence);

-- 即梦网页自动接管：每次接管尝试一行；两张唯一索引保证同一个任务、同一个浏览器工作位
-- 同时只有一个接管所有者。
CREATE TABLE IF NOT EXISTS jimeng_takeover_attempts (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL,
  slot           TEXT NOT NULL,
  owner_token    TEXT NOT NULL,
  worker_json    TEXT NOT NULL,
  action         TEXT NOT NULL,
  status         TEXT NOT NULL,
  parent_pid     INTEGER NOT NULL,
  parent_birth   TEXT NOT NULL,
  child_pid      INTEGER,
  child_birth    TEXT,
  attempt        INTEGER NOT NULL,
  failure_streak INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  exit_code      INTEGER,
  error          TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jimeng_takeover_active_task
  ON jimeng_takeover_attempts(task_id) WHERE status IN ('reserved','running');
CREATE UNIQUE INDEX IF NOT EXISTS idx_jimeng_takeover_active_slot
  ON jimeng_takeover_attempts(slot) WHERE status IN ('reserved','running');
CREATE TABLE IF NOT EXISTS jimeng_takeover_worker_health (
  slot        TEXT PRIMARY KEY,
  worker_json TEXT NOT NULL,
  health_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assembly_upscale_runs (
  id          TEXT PRIMARY KEY,
  assembly_id TEXT NOT NULL,
  feature_id  TEXT NOT NULL,
  status      TEXT NOT NULL,
  command     TEXT NOT NULL,
  input_path  TEXT NOT NULL,
  output_path TEXT,
  exit_code   INTEGER,
  error       TEXT,
  log_tail    TEXT,
  started_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_assembly_upscale_runs_lookup ON assembly_upscale_runs(assembly_id, started_at DESC);

-- 跨集叙事导演：项目级提示模式（默认 advisory，不落默许行）与每集导演意图草稿。
CREATE TABLE IF NOT EXISTS drama_director_modes (
  drama_id   TEXT PRIMARY KEY REFERENCES dramas(id) ON DELETE CASCADE,
  mode       TEXT NOT NULL DEFAULT 'advisory' CHECK(mode IN ('advisory','strict')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episode_series_briefs (
  episode_id          TEXT PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  drama_id            TEXT NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  brief_json          TEXT NOT NULL DEFAULT '{}',
  source_hash         TEXT NOT NULL DEFAULT '',
  previous_episode_id TEXT,
  previous_hash       TEXT NOT NULL DEFAULT '',
  revision            INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

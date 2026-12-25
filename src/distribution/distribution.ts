import { existsSync } from "node:fs";
import { basename } from "node:path";
import { assemblyFormalDeliveryReady, assemblyUpscaleInfo } from "../assembly/upscale.ts";
import { assemblyDeliveryMode } from "../assembly/upscale-state.ts";
import { getAssemblySubtitleTrack } from "../assembly/subtitles.ts";
import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { distributionPoster, findBilibiliPosters, findKuaishouPoster } from "./posters.ts";
import { canCancelDistributionTask, type DistributionTaskStatus } from "./status.ts";

export type { DistributionTaskStatus } from "./status.ts";

export const DISTRIBUTION_PLATFORMS = ["kuaishou", "xiaohongshu", "douyin", "bilibili"] as const;
export type DistributionPlatform = typeof DISTRIBUTION_PLATFORMS[number];

/**
 * Publishing must point at the exact final subtitle render that passed the
 * latest pipeline delivery QC. This is deliberately stricter than the legacy
 * "formal upscale ready" check, and can be enabled without breaking old tests
 * and historical direct exports while production safeguards are rolled out.
 */
export function deliveryReceiptCurrent(assemblyId: string): boolean {
  const pipeline = get<{ status: string; state_json: string }>(
    `SELECT p.status,p.state_json FROM episode_pipelines p JOIN assemblies a ON a.episode_id=p.episode_id
     WHERE a.id=? ORDER BY p.updated_at DESC,p.rowid DESC LIMIT 1`, assemblyId);
  if (!pipeline || pipeline.status !== "completed") return false;
  const state = fromJson<{
    completionTarget?: string; assemblyId?: string; subtitleTrackId?: string; deliveryQc?: {
      checkedAt?: string; masterReady?: boolean; subtitleReady?: boolean; subtitleStale?: boolean;
    };
  }>(pipeline.state_json, {});
  if (state.completionTarget !== "subtitled-final" || state.assemblyId !== assemblyId
    || !state.deliveryQc?.checkedAt || state.deliveryQc.masterReady !== true
    || state.deliveryQc.subtitleReady !== true || state.deliveryQc.subtitleStale !== false) return false;
  const track = getAssemblySubtitleTrack(assemblyId);
  if (!track || track.id !== state.subtitleTrackId || track.status !== "succeeded"
    || !track.files.video || track.stale || track.renderStale || track.outputRole === "feature") return false;
  // The live track computes stale/renderStale from the current EDL, subtitle
  // input version and packaging inputs; those are the authoritative freshness
  // fences. Do not use updated_at as a proxy: a harmless metadata write after
  // delivery used to turn a valid finished film into a false negative.
  return true;
}

export function distributionDeliveryReady(assemblyId: string): boolean {
  if (!assemblyFormalDeliveryReady(assemblyId)) return false;
  return process.env.KERNEL_DELIVERY_RECEIPT_REQUIRED !== "1" || deliveryReceiptCurrent(assemblyId);
}

export type DistributionTaskAction =
  | "prepare-assisted"
  | "manual-published"
  | "manual-rejected"
  | "manual-needs-revision"
  | "queue-prepare"
  | "preparing"
  | "prepared"
  | "confirm-publish"
  | "publishing"
  | "reconcile-manual"
  | "reconciling"
  | "platform-reviewing"
  | "platform-scheduled"
  | "published"
  | "rejected"
  | "needs-revision"
  | "failed"
  | "reset-remote-deleted"
  | "cancel"
  | "pin"
  | "unpin";

type ChannelRow = {
  id: string; drama_id: string; platform: string; account_label: string; enabled: number;
  config_json: string; created_at: string; updated_at: string;
};

type TaskRow = {
  id: string; drama_id: string; platform: string; render_id: string; subtitle_track_id: string | null;
  media_kind: "subtitle-burned" | "master"; status: DistributionTaskStatus;
  title: string; description: string; hashtags_json: string; cover_path: string | null; cover_landscape_path: string | null;
  platform_options_json: string;
  publish_mode: "immediate" | "scheduled"; scheduled_at: string | null; visibility: "public" | "friends" | "private";
  author_declaration: string; collection_name: string; interaction_json: string; browser_json: string;
  platform_post_id: string | null; platform_post_url: string | null; error_json: string | null;
  created_at: string; updated_at: string; prepared_at: string | null; published_at: string | null;
  priority: number; prioritized_at: string | null;
  file_name?: string; media_output_path?: string | null; drama_title?: string; episode_code?: string; episode_title?: string;
  assembly_id?: string; media_duration_ms?: number | null;
};

type TaskListReads = {
  formal: Map<string, boolean>;
  posters: Map<string, ReturnType<typeof distributionPoster>>;
};

export type DistributionInteraction = { allowDuet: boolean; allowDownload: boolean; showInLocal: boolean };
export type DistributionPlatformOptions = {
  configurationVersion?: number;
  collectionPolicy?: "required" | "omit";
  partitionPrimary?: string;
  partitionSecondary?: string;
  syncDynamic?: boolean;
  commentsEnabled?: boolean;
  danmakuEnabled?: boolean;
  allowRepost?: boolean;
  coverIndependent?: boolean;
  aiDisclosure?: string;
  originality?: string;
  creationStatement?: string;
  activityName?: string;
  /** @deprecated B站活动过去被误当成“参与话题”；仅用于迁移旧任务。 */
  participatingTopic?: string;
  synopsis?: string;
  fanDynamicText?: string;
  commercialPromotion?: boolean;
  addWatermark?: boolean;
  cardEnabled?: boolean;
  chaptersEnabled?: boolean;
  externalSubtitles?: boolean;
  dolbyAudio?: boolean;
  hiResAudio?: boolean;
  panorama?: boolean;
  hideFromProfile?: boolean;
};

const BILIBILI_ACTIVITY_NAME = "影视未来星企划";

function sanitizeBilibiliHashtags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map(String).map((tag) => tag.replace(/^#/, "").trim()).filter((tag) => tag && tag !== BILIBILI_ACTIVITY_NAME))];
}

function normalizeBilibiliPlatformOptions(options: DistributionPlatformOptions = {}): DistributionPlatformOptions {
  const hasActivityName = Object.prototype.hasOwnProperty.call(options, "activityName");
  const activityName = hasActivityName
    ? String(options.activityName ?? "").trim()
    : String(options.participatingTopic ?? BILIBILI_ACTIVITY_NAME).trim();
  const { participatingTopic: _legacyParticipatingTopic, ...rest } = options;
  return { ...rest, activityName };
}

type DistributionChannelConfig = {
  collectionName: string;
  hashtags: string[];
  authorDeclaration: string;
  visibility: string;
  interaction: DistributionInteraction;
  publishUrl: string;
  platformOptions?: DistributionPlatformOptions;
};

const DEFAULT_INTERACTION: DistributionInteraction = { allowDuet: true, allowDownload: true, showInLocal: true };
const DEFAULT_KUAISHOU_CONFIG: DistributionChannelConfig = {
  collectionName: "星火仓",
  hashtags: ["AI漫剧", "原创", "科幻", "末世"],
  authorDeclaration: "ai-generated",
  visibility: "public",
  interaction: DEFAULT_INTERACTION,
  publishUrl: "https://cp.kuaishou.com/article/publish/video?tabType=1",
};
const DEFAULT_XIAOHONGSHU_CONFIG: DistributionChannelConfig = {
  collectionName: "流放垃圾星 我把废品炼成了星舰",
  hashtags: ["AI漫剧howto", "AI漫剧", "原创", "科幻", "末世"],
  authorDeclaration: "original-ai-generated",
  visibility: "public",
  interaction: DEFAULT_INTERACTION,
  publishUrl: "https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=video",
};
const DEFAULT_DOUYIN_CONFIG: DistributionChannelConfig = {
  collectionName: "流放垃圾星 我把废品炼成了星舰",
  hashtags: ["AI漫剧", "原创", "科幻", "末世"],
  authorDeclaration: "ai-generated",
  visibility: "public",
  interaction: DEFAULT_INTERACTION,
  publishUrl: "https://creator.douyin.com/creator-micro/content/upload?enter_from=dou_web",
  platformOptions: { collectionPolicy: "required" },
};
const DEFAULT_BILIBILI_CONFIG: DistributionChannelConfig = {
  collectionName: "流放垃圾星 我把废品炼成了星舰",
  hashtags: ["星舰", "字幕版", "末世", "科幻", "AI漫剧"],
  authorDeclaration: "ai-generated",
  visibility: "public",
  interaction: DEFAULT_INTERACTION,
  publishUrl: "https://member.bilibili.com/platform/upload-manager/article",
  platformOptions: {
    configurationVersion: 4,
    partitionPrimary: "影视",
    partitionSecondary: "",
    creationStatement: "含AI生成内容",
    activityName: BILIBILI_ACTIVITY_NAME,
    synopsis: "公元3226年，危机供应链工程师林见星被流放到即将停氧的K-19垃圾星。面对三千名被企业放弃的居民，她意外唤醒遵循物质与能源守恒的“熵逆仓”，将废舰残骸重构为氧气阀、能源网与防御设施。从独自求生到带领众人建立星火仓，她必须在三十天内对抗管制官与企业舰队，揭开垃圾星深处沉睡的生态母舰，并把整颗废星炼成驶向自由的星舰。",
    fanDynamicText: "看漫剧，玩漫硅\nmancha.siounexzhao.com",
    syncDynamic: true,
    commentsEnabled: true,
    danmakuEnabled: true,
    allowRepost: false,
    coverIndependent: true,
    commercialPromotion: false,
    addWatermark: false,
    cardEnabled: false,
    chaptersEnabled: false,
    externalSubtitles: false,
    dolbyAudio: false,
    hiResAudio: false,
    panorama: false,
    hideFromProfile: false,
    aiDisclosure: "含AI生成内容",
    originality: "自制",
  },
};

const PLATFORM_DEFAULTS = {
  kuaishou: { accountLabel: "星火实验室", config: DEFAULT_KUAISHOU_CONFIG, label: "快手" },
  xiaohongshu: { accountLabel: "汗小仙", config: DEFAULT_XIAOHONGSHU_CONFIG, label: "小红书" },
  douyin: { accountLabel: "耿梗人", config: DEFAULT_DOUYIN_CONFIG, label: "抖音" },
  bilibili: { accountLabel: "B站账号", config: DEFAULT_BILIBILI_CONFIG, label: "哔哩哔哩" },
} satisfies Record<DistributionPlatform, { accountLabel: string; config: DistributionChannelConfig; label: string }>;

function publicChannel(row: ChannelRow) {
  return {
    id: row.id,
    dramaId: row.drama_id,
    platform: row.platform as DistributionPlatform,
    accountLabel: row.account_label,
    enabled: Boolean(row.enabled),
    config: fromJson<Record<string, unknown>>(row.config_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicTask(row: TaskRow, reads?: TaskListReads) {
  // A synchronous list observes each assembly once. Explicit prepare/publish
  // calls do not receive this context and always validate current media again.
  let formalReady = true;
  if (row.assembly_id) {
    if (reads?.formal.has(row.assembly_id)) formalReady = reads.formal.get(row.assembly_id)!;
    else {
      // Existing task history keeps the historical readiness flag; strict
      // delivery-receipt enforcement applies to choosing/creating new work.
      formalReady = assemblyFormalDeliveryReady(row.assembly_id);
      reads?.formal.set(row.assembly_id, formalReady);
    }
  }
  const poster = (path: string | null, ratio: "3:4" | "4:3" | "16:9") => {
    const key = `${ratio}:${path ?? ""}`;
    if (reads?.posters.has(key)) return structuredClone(reads.posters.get(key)!);
    const result = distributionPoster(path, ratio);
    reads?.posters.set(key, result);
    return result;
  };
  return {
    id: row.id,
    dramaId: row.drama_id,
    platform: row.platform as DistributionPlatform,
    renderId: row.render_id,
    subtitleTrackId: row.subtitle_track_id,
    mediaKind: row.media_kind,
    status: row.status,
    title: row.title,
    description: row.description,
    hashtags: fromJson<string[]>(row.hashtags_json, []),
    coverPath: row.cover_path,
    cover: poster(row.cover_path, row.platform === "bilibili" ? "4:3" : "3:4"),
    coverLandscapePath: row.cover_landscape_path,
    coverLandscape: poster(row.cover_landscape_path, "16:9"),
    platformOptions: fromJson<DistributionPlatformOptions>(row.platform_options_json, {}),
    publishMode: row.publish_mode,
    scheduledAt: row.scheduled_at,
    visibility: row.visibility,
    authorDeclaration: row.author_declaration,
    collectionName: row.collection_name,
    interaction: fromJson<DistributionInteraction>(row.interaction_json, DEFAULT_INTERACTION),
    browser: fromJson<Record<string, unknown>>(row.browser_json, {}),
    platformPostId: row.platform_post_id,
    platformPostUrl: row.platform_post_url,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    media: {
      fileName: row.file_name || (row.media_output_path ? basename(row.media_output_path) : ""),
      exists: Boolean(formalReady && row.media_output_path && existsSync(row.media_output_path)),
      outputPath: formalReady ? row.media_output_path ?? null : null,
      durationMs: row.media_duration_ms ?? null,
    },
    dramaTitle: row.drama_title ?? "",
    episodeCode: row.episode_code ?? "",
    episodeTitle: row.episode_title ?? "",
    assemblyId: row.assembly_id ?? "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    preparedAt: row.prepared_at,
    publishedAt: row.published_at,
    pinned: Number(row.priority || 0) > 0,
    prioritizedAt: row.prioritized_at,
  };
}

function migrateEditableBilibiliTasks(dramaId: string) {
  const defaults = DEFAULT_BILIBILI_CONFIG.platformOptions ?? {};
  const targetVersion = Number(defaults.configurationVersion ?? 0);
  const rows = all<{ id: string; platform_options_json: string }>(
    `SELECT id,platform_options_json FROM distribution_tasks
      WHERE drama_id=? AND platform='bilibili'
        AND status IN ('draft','queued_prepare','preparing','failed','awaiting_confirmation','rejected','needs_revision')`,
    dramaId,
  );
  for (const row of rows) {
    const current = fromJson<DistributionPlatformOptions>(row.platform_options_json, {});
    if (Number(current.configurationVersion ?? 0) >= targetVersion) continue;
    run(
      `UPDATE distribution_tasks
          SET hashtags_json=?,author_declaration=?,platform_options_json=?,updated_at=?
        WHERE id=?`,
      toJson(sanitizeBilibiliHashtags(DEFAULT_BILIBILI_CONFIG.hashtags)), DEFAULT_BILIBILI_CONFIG.authorDeclaration,
      toJson(normalizeBilibiliPlatformOptions({ ...current, ...defaults })), nowIso(), row.id,
    );
  }
}

export function ensureDistributionChannel(dramaId: string, platform: DistributionPlatform = "kuaishou") {
  const existing = get<ChannelRow>("SELECT * FROM distribution_channels WHERE drama_id=? AND platform=?", dramaId, platform);
  if (existing) {
    if (platform === "bilibili") {
      migrateEditableBilibiliTasks(dramaId);
      const config = fromJson<DistributionChannelConfig>(existing.config_json, DEFAULT_BILIBILI_CONFIG);
      const version = Number(config.platformOptions?.configurationVersion ?? 0);
      if (version < Number(DEFAULT_BILIBILI_CONFIG.platformOptions?.configurationVersion ?? 0)) {
        // 旧版 B 站通道只有通用短视频字段。升级到实际投稿页字段；账号、启用状态及已提交任务不变。
        const migrated: DistributionChannelConfig = {
          ...config,
          hashtags: sanitizeBilibiliHashtags(DEFAULT_BILIBILI_CONFIG.hashtags),
          authorDeclaration: DEFAULT_BILIBILI_CONFIG.authorDeclaration,
          visibility: config.visibility || DEFAULT_BILIBILI_CONFIG.visibility,
          publishUrl: DEFAULT_BILIBILI_CONFIG.publishUrl,
          platformOptions: normalizeBilibiliPlatformOptions({
            ...config.platformOptions,
            ...DEFAULT_BILIBILI_CONFIG.platformOptions,
          }),
        };
        run("UPDATE distribution_channels SET config_json=?,updated_at=? WHERE id=?", toJson(migrated), nowIso(), existing.id);
        return publicChannel(get<ChannelRow>("SELECT * FROM distribution_channels WHERE id=?", existing.id)!);
      }
    }
    return publicChannel(existing);
  }
  const now = nowIso();
  const id = newId("dch");
  const defaults = PLATFORM_DEFAULTS[platform];
  const config = defaults.config;
  run(
    "INSERT INTO distribution_channels (id,drama_id,platform,account_label,enabled,config_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    id, dramaId, platform, defaults.accountLabel, 1, toJson(config), now, now,
  );
  return publicChannel(get<ChannelRow>("SELECT * FROM distribution_channels WHERE id=?", id)!);
}

export function listDistributionChannels(dramaId: string) {
  const existing = all<ChannelRow>("SELECT * FROM distribution_channels WHERE drama_id=? ORDER BY platform", dramaId);
  const drama = get<{ created_at: string }>("SELECT created_at FROM dramas WHERE id=?", dramaId);
  if (!drama) return [];
  // Browsing must not create channels or migrate editable Bilibili tasks. Defaults
  // are a read projection; explicit channel saves / task preparation persist them.
  return (Object.keys(PLATFORM_DEFAULTS) as DistributionPlatform[]).sort().map(platform => {
    const row = existing.find(channel => channel.platform === platform);
    const defaults = PLATFORM_DEFAULTS[platform];
    return publicChannel(row ?? { id: `default:${dramaId}:${platform}`, drama_id: dramaId, platform,
      account_label: defaults.accountLabel, enabled: 1, config_json: toJson(defaults.config),
      created_at: drama.created_at, updated_at: drama.created_at });
  });
}

export function updateDistributionChannel(dramaId: string, platform: DistributionPlatform, patch: {
  accountLabel?: string; enabled?: boolean; config?: Record<string, unknown>;
}) {
  const current = ensureDistributionChannel(dramaId, platform);
  const mergedConfig = { ...current.config, ...(patch.config ?? {}) } as DistributionChannelConfig;
  const nextConfig = platform === "bilibili"
    ? {
        ...mergedConfig,
        hashtags: sanitizeBilibiliHashtags(mergedConfig.hashtags),
        platformOptions: normalizeBilibiliPlatformOptions(mergedConfig.platformOptions),
      }
    : mergedConfig;
  run(
    "UPDATE distribution_channels SET account_label=?, enabled=?, config_json=?, updated_at=? WHERE drama_id=? AND platform=?",
    patch.accountLabel?.trim() ?? current.accountLabel,
    patch.enabled === undefined ? (current.enabled ? 1 : 0) : (patch.enabled ? 1 : 0),
    toJson(nextConfig), nowIso(), dramaId, platform,
  );
  return ensureDistributionChannel(dramaId, platform);
}

export function listDistributionCandidates(dramaId: string, platform: DistributionPlatform = "kuaishou") {
  const rows = all<{
    render_id: string; assembly_id: string; subtitle_track_id: string; output_path: string; width: number | null; height: number | null;
    duration_ms: number | null; finished_at: string; drama_title: string; episode_code: string; episode_title: string;
    task_id: string | null; task_status: string | null;
  }>(
    `SELECT r.id AS render_id, a.id AS assembly_id, st.id AS subtitle_track_id, st.output_path, r.width, r.height, r.duration_ms, st.finished_at,
            d.title AS drama_title, e.code AS episode_code, e.title AS episode_title,
            dt.id AS task_id, dt.status AS task_status
       FROM assembly_renders r
       JOIN assemblies a ON a.id=r.assembly_id
       JOIN episodes e ON e.id=a.episode_id
       JOIN dramas d ON d.id=e.drama_id
       JOIN assembly_subtitle_tracks st ON st.assembly_id=a.id AND st.status='succeeded'
         AND st.source_render_id=r.id AND st.output_path IS NOT NULL
       LEFT JOIN distribution_tasks dt ON dt.render_id=r.id AND dt.platform=? AND dt.status<>'cancelled'
      WHERE d.id=? AND r.status='succeeded' AND r.output_path IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM assembly_renders newer
          JOIN assembly_subtitle_tracks newer_st ON newer_st.source_render_id=newer.id
            AND newer_st.status='succeeded' AND newer_st.output_path IS NOT NULL
           WHERE newer.assembly_id=r.assembly_id AND newer.status='succeeded' AND newer.output_path IS NOT NULL
             AND COALESCE(newer.finished_at,newer.created_at) > COALESCE(r.finished_at,r.created_at)
        )
      ORDER BY e.ord DESC`,
    platform, dramaId,
  );
  return rows.filter(row => distributionDeliveryReady(row.assembly_id)).map((row) => {
    const final=assemblyDeliveryMode(row.assembly_id)==="upscale" ? assemblyUpscaleInfo(row.assembly_id).final : null;
    const bilibiliCovers = platform === "bilibili" ? findBilibiliPosters(row.episode_code, row.episode_title) : null;
    const cover = bilibiliCovers?.fourByThree ?? findKuaishouPoster(row.episode_code, row.episode_title);
    return ({
    renderId: row.render_id,
    subtitleTrackId: row.subtitle_track_id,
    mediaKind: "subtitle-burned" as const,
    assemblyId: row.assembly_id,
    fileName: basename(row.output_path),
    fileExists: existsSync(row.output_path),
    width: final?.width ?? row.width,
    height: final?.height ?? row.height,
    durationMs: final?.durationMs ?? row.duration_ms,
    finishedAt: row.finished_at,
    dramaTitle: row.drama_title,
    episodeCode: row.episode_code,
    episodeTitle: row.episode_title,
    taskId: row.task_id,
    taskStatus: row.task_status,
    cover,
    coverLandscape: bilibiliCovers?.sixteenByNine ?? null,
  });
  });
}

function taskSelect(where: string) {
  return `SELECT dt.*, CASE WHEN dt.media_kind='subtitle-burned' THEN st.output_path ELSE r.output_path END AS media_output_path,
                 r.duration_ms AS media_duration_ms,
                 d.title AS drama_title, e.code AS episode_code, e.title AS episode_title,
                 a.id AS assembly_id
            FROM distribution_tasks dt
            JOIN assembly_renders r ON r.id=dt.render_id
            LEFT JOIN assembly_subtitle_tracks st ON st.id=dt.subtitle_track_id
            JOIN assemblies a ON a.id=r.assembly_id
            JOIN episodes e ON e.id=a.episode_id
            JOIN dramas d ON d.id=e.drama_id
           ${where}`;
}

export function getDistributionTask(id: string) {
  const row = get<TaskRow>(taskSelect("WHERE dt.id=?"), id);
  return row ? publicTask(row) : null;
}

export function listDistributionTasks(dramaId?: string, platform?: DistributionPlatform) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (dramaId) { conditions.push("dt.drama_id=?"); params.push(dramaId); }
  if (platform) { conditions.push("dt.platform=?"); params.push(platform); }
  const rows = all<TaskRow>(
    taskSelect(`${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY dt.updated_at DESC LIMIT 200`),
    ...params,
  );
  const reads: TaskListReads = { formal: new Map(), posters: new Map() };
  return rows.map(row => publicTask(row, reads));
}

/** Notification data only. Binding is not proof of a valid poster or a current
 * formal delivery; those checks remain in detail and explicit publishing. */
export function listDistributionTaskSummaries(options: {
  dramaId?: string; platform?: DistributionPlatform; status?: string; limit?: number;
} = {}) {
  const conditions: string[] = [], params: unknown[] = [];
  if (options.dramaId) { conditions.push("dt.drama_id=?"); params.push(options.dramaId); }
  if (options.platform) { conditions.push("dt.platform=?"); params.push(options.platform); }
  if (options.status) { conditions.push("dt.status=?"); params.push(options.status); }
  const requested = Number(options.limit ?? 200);
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(500, Math.floor(requested))) : 200;
  const rows = all<Pick<TaskRow, "id" | "drama_id" | "platform" | "status" | "error_json" | "priority" |
    "prioritized_at" | "created_at" | "updated_at" | "published_at" | "drama_title" | "episode_code" |
    "episode_title"> & { cover_bound: number; landscape_bound: number }>(`
    SELECT dt.id,dt.drama_id,dt.platform,dt.status,dt.error_json,dt.priority,dt.prioritized_at,
           dt.created_at,dt.updated_at,dt.published_at,
           CASE WHEN length(trim(COALESCE(dt.cover_path,'')))>0 THEN 1 ELSE 0 END AS cover_bound,
           CASE WHEN length(trim(COALESCE(dt.cover_landscape_path,'')))>0 THEN 1 ELSE 0 END AS landscape_bound,
           d.title AS drama_title,e.code AS episode_code,e.title AS episode_title
      FROM distribution_tasks dt
      JOIN assembly_renders r ON r.id=dt.render_id
      JOIN assemblies a ON a.id=r.assembly_id
      JOIN episodes e ON e.id=a.episode_id
      JOIN dramas d ON d.id=e.drama_id
      ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY dt.updated_at DESC,dt.id DESC LIMIT ?`, ...params, limit);
  return rows.map(row => ({
    id: row.id, dramaId: row.drama_id, platform: row.platform as DistributionPlatform, status: row.status,
    dramaTitle: row.drama_title ?? "", episodeCode: row.episode_code ?? "", episodeTitle: row.episode_title ?? "",
    createdAt: row.created_at, updatedAt: row.updated_at, publishedAt: row.published_at,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    pinned: Number(row.priority || 0) > 0, prioritizedAt: row.prioritized_at,
    coverBound: Boolean(row.cover_bound), coverLandscapeBound: Boolean(row.landscape_bound), view: "summary" as const,
  }));
}

export function listPendingDistributionTasks(limit = 10, platform?: DistributionPlatform) {
  // 小红书是纯人工辅助通道，任何状态都不得进入浏览器发行队列。
  if (platform === "xiaohongshu") return [];
  const platformClause = platform ? " AND dt.platform=?" : " AND dt.platform<>'xiaohongshu'";
  return all<TaskRow>(
    taskSelect(`WHERE dt.status IN ('queued_prepare','awaiting_confirmation','queued_publish','queued_reconcile')${platformClause} ORDER BY dt.priority DESC, COALESCE(dt.prioritized_at,dt.updated_at) ASC, dt.updated_at ASC LIMIT ?`),
    ...(platform ? [platform] : []), Math.max(1, Math.min(50, limit)),
  ).map(row => publicTask(row));
}

/**
 * 服务重启会终止正在控制浏览器的子进程。准备中任务回到准备队列；核对中任务
 * 回到只读核对队列；已经写入 submitClickedAt 的提交中任务也只回到核对队列，
 * 绝不重新点击发布。这样既能自动恢复，也不会永久卡住或重复发布。
 */
export function recoverInterruptedDistributionTasks() {
  const rows = all<{ id: string; status: DistributionTaskStatus; browser_json: string }>(
    "SELECT id,status,browser_json FROM distribution_tasks WHERE platform<>'xiaohongshu' AND status IN ('preparing','publishing','reconciling')",
  );
  const now = nowIso();
  for (const row of rows) {
    const currentBrowser = fromJson<Record<string, unknown>>(row.browser_json, {});
    const nextStatus: DistributionTaskStatus = row.status === "preparing"
      ? "queued_prepare"
      : row.status === "reconciling" || typeof currentBrowser.submitClickedAt === "string"
        ? "queued_reconcile"
        : "queued_publish";
    const browser = {
      ...currentBrowser,
      checkpoint: "restart_recovered",
      checkpointAt: now,
      recoveredFrom: row.status,
      message: nextStatus === "queued_reconcile"
        ? "服务重启后已转入只读平台核对；不会再次点击发布。"
        : "服务重启后已自动恢复到原发行队列。",
    };
    run(
      "UPDATE distribution_tasks SET status=?,browser_json=?,error_json=NULL,updated_at=? WHERE id=?",
      nextStatus,
      toJson(browser),
      now,
      row.id,
    );
  }
  return rows.length;
}

/**
 * 快手定时任务到点后重新进入只读核对队列。核对只读取作品管理页，绝不再次点击发布。
 * nextCheckAt 允许平台仍显示“待发布”时以低频继续检查，避免每个服务 tick 都占用浏览器。
 */
export function queueDueDistributionReconciliations(limit = 4) {
  const now = nowIso();
  const rows = all<{ id: string }>(
    `SELECT id FROM distribution_tasks
      WHERE platform<>'xiaohongshu' AND status IN ('platform_scheduled','platform_reviewing')
        AND COALESCE(json_extract(browser_json,'$.nextCheckAt'),scheduled_at,updated_at) <= ?
      ORDER BY COALESCE(json_extract(browser_json,'$.nextCheckAt'),scheduled_at,updated_at) ASC
      LIMIT ?`,
    now, Math.max(1, Math.min(20, limit)),
  );
  let queued = 0;
  for (const row of rows) {
    const result = transitionDistributionTask(row.id, "reconcile-manual", { reason: "scheduled-auto-check" });
    if (result.ok) queued += 1;
  }
  return queued;
}

/**
 * 将升级前仍处于自动发布/平台核对流程的小红书任务收口到人工辅助状态。
 * 历史已发布、已取消和明确人工处理结果保持不变；自动化错误不再阻塞人工发布。
 */
export function migrateXiaohongshuTasksToAssisted() {
  const rows = all<{ id: string; status: DistributionTaskStatus; browser_json: string }>(
    `SELECT id,status,browser_json FROM distribution_tasks
      WHERE platform='xiaohongshu'
        AND status NOT IN ('draft','awaiting_manual_publish','published','rejected','needs_revision','cancelled')`,
  );
  const now = nowIso();
  for (const row of rows) {
    const previous = fromJson<Record<string, unknown>>(row.browser_json, {});
    const browser = {
      ...previous,
      manualOnly: true,
      checkpoint: "assisted_mode_migrated",
      checkpointAt: now,
      migratedFromStatus: row.status,
      message: "小红书已切换为人工辅助发行；系统不会打开或核对小红书网站。",
    };
    run(
      `UPDATE distribution_tasks
          SET status='awaiting_manual_publish',browser_json=?,error_json=NULL,
              prepared_at=COALESCE(prepared_at,?),updated_at=?
        WHERE id=?`,
      toJson(browser), now, now, row.id,
    );
  }
  return rows.length;
}

/**
 * 升级旧发行任务：快手不允许继续拿无字幕母版冒充发行文件。
 * 能找到匹配字幕轨时补绑定；已经准备过错误媒体的任务退回失败态，必须重新上传复核。
 */
export function repairDistributionSubtitleBindings() {
  const rows = all<{ id: string; status: DistributionTaskStatus; subtitle_track_id: string | null; matching_track_id: string | null }>(
    `SELECT dt.id,dt.status,dt.subtitle_track_id,
            (SELECT st.id FROM assembly_subtitle_tracks st
              JOIN assembly_renders r ON r.assembly_id=st.assembly_id
             WHERE r.id=dt.render_id AND st.source_render_id=dt.render_id
               AND st.status='succeeded' AND st.output_path IS NOT NULL LIMIT 1) AS matching_track_id
       FROM distribution_tasks dt
      WHERE dt.platform IN ('kuaishou','xiaohongshu','douyin','bilibili') AND dt.status NOT IN ('platform_reviewing','platform_scheduled','queued_reconcile','reconciling','published','rejected','cancelled')`,
  );
  let rebound = 0;
  let blocked = 0;
  for (const row of rows) {
    if (!row.matching_track_id) {
      run(
        "UPDATE distribution_tasks SET subtitle_track_id=NULL,media_kind='subtitle-burned',status='failed',error_json=?,updated_at=? WHERE id=?",
        toJson({ code: "SUBTITLE_BURNED_MEDIA_REQUIRED", message: "平台发行必须使用内嵌字幕版；请先在总装完成字幕烧录" }), nowIso(), row.id,
      );
      blocked += 1;
      continue;
    }
    const preparedWithWrongMedia = !row.subtitle_track_id && ["preparing", "awaiting_confirmation", "queued_publish", "publishing"].includes(row.status);
    run(
      `UPDATE distribution_tasks SET subtitle_track_id=?,media_kind='subtitle-burned',
         status=CASE WHEN ? THEN 'failed' ELSE status END,
         error_json=CASE WHEN ? THEN ? ELSE error_json END,updated_at=? WHERE id=?`,
      row.matching_track_id,
      preparedWithWrongMedia ? 1 : 0,
      preparedWithWrongMedia ? 1 : 0,
      toJson({ code: "WRONG_MEDIA_REQUIRES_REUPLOAD", message: "此前上传的是无字幕母版，已改绑内嵌字幕版；请重新准备到平台" }),
      nowIso(), row.id,
    );
    rebound += 1;
  }
  return { rebound, blocked };
}

export function repairDistributionCoverBindings() {
  const rows = all<{ id: string; platform: DistributionPlatform; cover_path: string | null; cover_landscape_path: string | null; episode_code: string; episode_title: string }>(
    `SELECT dt.id,dt.platform,dt.cover_path,dt.cover_landscape_path,e.code AS episode_code,e.title AS episode_title
       FROM distribution_tasks dt
       JOIN assembly_renders r ON r.id=dt.render_id
       JOIN assemblies a ON a.id=r.assembly_id
       JOIN episodes e ON e.id=a.episode_id
      WHERE dt.platform IN ('kuaishou','xiaohongshu','douyin','bilibili') AND dt.status NOT IN ('platform_reviewing','platform_scheduled','queued_reconcile','reconciling','published','rejected','cancelled')`,
  );
  let rebound = 0;
  let invalid = 0;
  for (const row of rows) {
    const requiredRatio = row.platform === "bilibili" ? "4:3" : "3:4";
    const current = distributionPoster(row.cover_path, requiredRatio);
    const matched = current?.valid
      ? current
      : row.platform === "bilibili"
        ? findBilibiliPosters(row.episode_code, row.episode_title).fourByThree
        : findKuaishouPoster(row.episode_code, row.episode_title);
    const currentLandscape = row.platform === "bilibili" ? distributionPoster(row.cover_landscape_path, "16:9") : null;
    const matchedLandscape = row.platform === "bilibili"
      ? currentLandscape?.valid ? currentLandscape : findBilibiliPosters(row.episode_code, row.episode_title).sixteenByNine
      : null;
    if (matched?.valid && (row.platform !== "bilibili" || matchedLandscape?.valid)) {
      if (matched.path !== row.cover_path || matchedLandscape?.path !== row.cover_landscape_path) {
        run("UPDATE distribution_tasks SET cover_path=?,cover_landscape_path=?,updated_at=? WHERE id=?", matched.path, matchedLandscape?.path ?? null, nowIso(), row.id);
        rebound += 1;
      }
    } else {
      invalid += 1;
    }
  }
  return { rebound, invalid };
}

/**
 * 统一发行任务的标题/描述语义：作品标题是剧名，作品描述是当前视频的
 * “季号 + 集号 + 集名”。只修复尚未提交平台的任务，避免篡改历史发布记录。
 */
export function repairPendingDistributionMetadata() {
  const rows = all<{
    id: string; title: string; description: string; drama_title: string;
    season_no: number | null; episode_code: string; episode_title: string;
  }>(
    `SELECT dt.id,dt.title,dt.description,d.title AS drama_title,
            e.season_no,e.code AS episode_code,e.title AS episode_title
       FROM distribution_tasks dt
       JOIN dramas d ON d.id=dt.drama_id
       JOIN assembly_renders r ON r.id=dt.render_id
       JOIN assemblies a ON a.id=r.assembly_id
       JOIN episodes e ON e.id=a.episode_id
      WHERE dt.platform IN ('kuaishou','xiaohongshu','douyin','bilibili')
        AND dt.status NOT IN ('platform_reviewing','platform_scheduled','queued_reconcile','reconciling','published','rejected','cancelled')`,
  );
  let repaired = 0;
  for (const row of rows) {
    const seasonCode = `S${String(Math.max(1, Number(row.season_no ?? 1))).padStart(2, "0")}`;
    const expectedTitle = row.drama_title.slice(0, 20);
    const expectedDescription = `${seasonCode} ${row.episode_code.trim()} ${row.episode_title.trim()}`;
    if (row.title === expectedTitle && row.description === expectedDescription) continue;
    run(
      "UPDATE distribution_tasks SET title=?,description=?,updated_at=? WHERE id=?",
      expectedTitle, expectedDescription, nowIso(), row.id,
    );
    repaired += 1;
  }
  return repaired;
}

/** 抖音定时发布默认档：次日 20:00（本地时区，满足平台「至少提前 2 小时」要求）。 */
export function nextEveningSchedule(from = new Date()): string {
  const target = new Date(from.getTime());
  target.setDate(target.getDate() + 1);
  target.setHours(20, 0, 0, 0);
  return target.toISOString();
}

/**
 * 新建任务的默认发布模式。
 *
 * 抖音的实际工作流是定时发布，且平台要求至少提前 2 小时；默认走定时能避免
 * 「立即发布」被顺手提交（历史上 E19 就是默认立即发布被当天发了出去）。
 * 其它平台维持原有默认值，需要定时的仍可在编辑区改。
 */
export function defaultPublishModeForPlatform(platform: DistributionPlatform): "immediate" | "scheduled" {
  return platform === "douyin" ? "scheduled" : "immediate";
}

export function createDistributionTask(input: { dramaId: string; platform: DistributionPlatform; renderId: string }) {
  const render = get<{ drama_id: string; drama_title: string; status: string; output_path: string | null; subtitle_track_id: string | null; subtitle_output_path: string | null; season_no: number | null; episode_code: string; episode_title: string }>(
    `SELECT d.id AS drama_id, d.title AS drama_title, r.status, r.output_path, st.id AS subtitle_track_id, st.output_path AS subtitle_output_path,
            e.season_no, e.code AS episode_code, e.title AS episode_title
       FROM assembly_renders r JOIN assemblies a ON a.id=r.assembly_id
       JOIN episodes e ON e.id=a.episode_id JOIN dramas d ON d.id=e.drama_id
       LEFT JOIN assembly_subtitle_tracks st ON st.assembly_id=a.id AND st.status='succeeded' AND st.source_render_id=r.id
       WHERE r.id=?`, input.renderId,
  );
  if (!render) return { ok: false as const, error: "成片不存在" };
  const owner=get<{ assembly_id: string }>("SELECT assembly_id FROM assembly_renders WHERE id=?",input.renderId);
  if (owner && !distributionDeliveryReady(owner.assembly_id)) return {ok:false as const,error:"成片尚无最新的交付终检凭证，或仍待超分；请先完成当前流程的交付 QC 后再发行"};
  if (render.drama_id !== input.dramaId) return { ok: false as const, error: "不能跨项目创建发行任务" };
  if (render.status !== "succeeded" || !render.output_path || !existsSync(render.output_path)) {
    return { ok: false as const, error: "只能发行文件存在的已完成成片" };
  }
  if (!render.subtitle_track_id || !render.subtitle_output_path || !existsSync(render.subtitle_output_path)) {
    return { ok: false as const, error: "平台发行必须使用内嵌字幕版；请先在总装完成字幕烧录" };
  }
  // 创建接口保持幂等：页面重复点击、网络超时重试或旧页面未及时刷新时，
  // 返回同一条在用任务，而不是为同一成片生成两个发行任务。
  const existing = get<{ id: string }>(
    `SELECT id FROM distribution_tasks
      WHERE platform=? AND render_id=? AND status<>'cancelled'
      ORDER BY created_at DESC LIMIT 1`,
    input.platform, input.renderId,
  );
  if (existing) return { ok: true as const, task: getDistributionTask(existing.id)!, reused: true as const };
  const bilibiliCovers = input.platform === "bilibili" ? findBilibiliPosters(render.episode_code, render.episode_title) : null;
  const cover = bilibiliCovers?.fourByThree ?? findKuaishouPoster(render.episode_code, render.episode_title);
  if (!cover) return { ok: false as const, error: `未找到 ${render.episode_code} 对应封面；请放入 data/assets/posters` };
  if (!cover.valid) {
    const ratio = input.platform === "bilibili" ? "4:3" : "3:4";
    return { ok: false as const, error: `${PLATFORM_DEFAULTS[input.platform].label}封面必须为 ${ratio}；当前 ${cover.fileName} 是 ${cover.width ?? "?"}×${cover.height ?? "?"}` };
  }
  const coverLandscape = bilibiliCovers?.sixteenByNine ?? null;
  if (input.platform === "bilibili" && !coverLandscape?.valid) {
    return { ok: false as const, error: `哔哩哔哩还需要 ${render.episode_code} 对应的 16:9 封面；请将命名含 _16x9 的正式封面放入 data/assets/posters` };
  }
  const channel = ensureDistributionChannel(input.dramaId, input.platform);
  const defaults = PLATFORM_DEFAULTS[input.platform];
  const config = channel.config as DistributionChannelConfig;
  const configuredHashtags = Array.isArray(config.hashtags) ? config.hashtags.map(String) : defaults.config.hashtags;
  const hashtags = input.platform === "bilibili" ? sanitizeBilibiliHashtags(configuredHashtags) : configuredHashtags;
  const now = nowIso();
  const id = newId("dst");
  // 抖音的实际工作流是定时发布，且平台要求至少提前 2 小时；新建任务默认给次日 20:00，
  // 避免「立即发布」被顺手提交（历史上 E19 就是这样被当天发了出去）。其它平台维持原行为。
  const defaultPublishMode = defaultPublishModeForPlatform(input.platform);
  const defaultScheduledAt = defaultPublishMode === "scheduled" ? nextEveningSchedule() : null;
  const seasonCode = `S${String(Math.max(1, Number(render.season_no ?? 1))).padStart(2, "0")}`;
  const episodeLine = `${seasonCode} ${render.episode_code.trim()} ${render.episode_title.trim()}`;
  // 各发行平台保持同一套任务元数据：标题为剧名，描述为当前集信息。
  // 平台适配器只负责把字段放进各自页面，不再各自产生不同文案。
  const title = render.drama_title.slice(0, 20);
  // 所有平台的作品描述都统一指向当前发布视频，避免把剧名或平台标题误当描述。
  // 例：S01 E14 藏在婴儿箱里的眼睛。
  const description = episodeLine;
  run(
    `INSERT INTO distribution_tasks
      (id,drama_id,platform,render_id,subtitle_track_id,media_kind,status,title,description,hashtags_json,cover_path,cover_landscape_path,platform_options_json,publish_mode,scheduled_at,visibility,author_declaration,collection_name,interaction_json,browser_json,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, input.dramaId, input.platform, input.renderId, render.subtitle_track_id, "subtitle-burned", "draft", title, description, toJson(hashtags), cover.path, coverLandscape?.path ?? null,
    toJson(input.platform === "bilibili" ? normalizeBilibiliPlatformOptions(config.platformOptions) : (config.platformOptions ?? {})), defaultPublishMode, defaultScheduledAt,
    String(config.visibility || "public"), String(config.authorDeclaration || "ai-generated"),
    String(config.collectionName || ""), toJson(config.interaction ?? DEFAULT_INTERACTION),
    toJson({ checkpoint: "draft_created", publishUrl: config.publishUrl }), now, now,
  );
  return { ok: true as const, task: getDistributionTask(id)! };
}

export function updateDistributionTask(id: string, patch: {
  title?: string; description?: string; hashtags?: string[]; coverPath?: string | null; coverLandscapePath?: string | null;
  publishMode?: "immediate" | "scheduled"; scheduledAt?: string | null;
  visibility?: "public" | "friends" | "private"; authorDeclaration?: string;
  collectionName?: string; interaction?: DistributionInteraction; platformOptions?: DistributionPlatformOptions;
}) {
  const current = getDistributionTask(id);
  if (!current) return { ok: false as const, error: "发行任务不存在" };
  if (!["draft", "failed", "awaiting_confirmation", "awaiting_manual_publish", "rejected", "needs_revision"].includes(current.status)) {
    return { ok: false as const, error: "当前状态不能修改发行内容" };
  }
  const publishMode = patch.publishMode ?? current.publishMode;
  const scheduledAt = publishMode === "scheduled" ? (patch.scheduledAt ?? current.scheduledAt) : null;
  if (publishMode === "scheduled" && !scheduledAt) return { ok: false as const, error: "定时发布必须填写发布时间" };
  if (current.platform === "douyin" && publishMode === "scheduled" && scheduledAt) {
    const scheduledTime = Date.parse(scheduledAt);
    if (!Number.isFinite(scheduledTime)) return { ok: false as const, error: "抖音定时发布时间无效" };
    const offset = scheduledTime - Date.now();
    if (offset < 2 * 60 * 60_000) return { ok: false as const, error: "抖音定时发布必须设置在至少 2 小时后" };
    if (offset > 14 * 24 * 60 * 60_000) return { ok: false as const, error: "抖音定时发布不能超过 14 天" };
  }
  if (current.platform === "bilibili" && publishMode === "scheduled" && scheduledAt) {
    const scheduledTime = Date.parse(scheduledAt);
    if (!Number.isFinite(scheduledTime)) return { ok: false as const, error: "哔哩哔哩定时发布时间无效" };
    const offset = scheduledTime - Date.now();
    if (offset < 5 * 60_000) return { ok: false as const, error: "哔哩哔哩定时发布必须设置在至少 5 分钟后" };
    if (offset > 15 * 24 * 60 * 60_000) return { ok: false as const, error: "哔哩哔哩定时发布不能超过 15 天" };
  }
  const nextHashtags = current.platform === "bilibili"
    ? sanitizeBilibiliHashtags(patch.hashtags ?? current.hashtags)
    : (patch.hashtags ?? current.hashtags);
  const nextPlatformOptions = current.platform === "bilibili"
    ? normalizeBilibiliPlatformOptions(patch.platformOptions ?? current.platformOptions)
    : (patch.platformOptions ?? current.platformOptions);
  run(
    `UPDATE distribution_tasks SET title=?,description=?,hashtags_json=?,cover_path=?,cover_landscape_path=?,platform_options_json=?,publish_mode=?,scheduled_at=?,
       visibility=?,author_declaration=?,collection_name=?,interaction_json=?,error_json=NULL,updated_at=? WHERE id=?`,
    patch.title?.trim() ?? current.title,
    patch.description?.trim() ?? current.description,
    toJson(nextHashtags),
    patch.coverPath === undefined ? current.coverPath : patch.coverPath,
    patch.coverLandscapePath === undefined ? current.coverLandscapePath : patch.coverLandscapePath,
    toJson(nextPlatformOptions),
    publishMode, scheduledAt,
    patch.visibility ?? current.visibility,
    patch.authorDeclaration?.trim() ?? current.authorDeclaration,
    patch.collectionName?.trim() ?? current.collectionName,
    toJson(patch.interaction ?? current.interaction), nowIso(), id,
  );
  // 用户在任务里调整的平台默认项按 dramaId + platform 回写到发行通道，
  // 下一集沿用；标题和描述仍始终从当前剧集重新生成，绝不串集。
  const channel = ensureDistributionChannel(current.dramaId, current.platform);
  updateDistributionChannel(current.dramaId, current.platform, {
    config: {
      ...channel.config,
      hashtags: nextHashtags,
      visibility: patch.visibility ?? current.visibility,
      authorDeclaration: patch.authorDeclaration?.trim() ?? current.authorDeclaration,
      collectionName: patch.collectionName?.trim() ?? current.collectionName,
      interaction: patch.interaction ?? current.interaction,
      platformOptions: nextPlatformOptions,
    },
  });
  return { ok: true as const, task: getDistributionTask(id)! };
}

export function transitionDistributionTask(id: string, action: DistributionTaskAction, detail: Record<string, unknown> = {}) {
  const current = getDistributionTask(id);
  if (!current) return { ok: false as const, error: "发行任务不存在" };
  if (action === "cancel") {
    if (!canCancelDistributionTask(current.status)) {
      return { ok: false as const, error: current.status === "published" ? "任务已经发布完成，不能取消" : "任务已经取消" };
    }
    const now = nowIso();
    const remoteMayContinue = typeof current.browser.submitClickedAt === "string"
      || Boolean(current.platformPostId || current.platformPostUrl)
      || ["publishing", "queued_reconcile", "reconciling", "platform_reviewing", "platform_scheduled"].includes(current.status);
    const manualPlatformActionMayExist = current.platform === "xiaohongshu" && current.status === "awaiting_manual_publish";
    const reason = String(detail.reason ?? "用户取消发行任务").trim() || "用户取消发行任务";
    const cancellation = {
      requestedAt: now,
      previousStatus: current.status,
      reason,
      remoteMayContinue,
      manualPlatformActionMayExist,
      platformActionRequired: remoteMayContinue || manualPlatformActionMayExist,
      note: remoteMayContinue || manualPlatformActionMayExist
        ? "Starforge 已停止后续处理；平台端已提交或人工操作的内容不会被本地取消，请在对应平台确认并按需撤回。"
        : "任务在平台最终提交前取消；Starforge 不会继续处理。",
    };
    const browser = {
      ...current.browser,
      checkpoint: "cancel",
      checkpointAt: now,
      cancelledAt: now,
      cancellation,
    };
    run(
      `UPDATE distribution_tasks
          SET status='cancelled',browser_json=?,error_json=NULL,priority=0,prioritized_at=NULL,updated_at=?
        WHERE id=?`,
      toJson(browser), now, id,
    );
    return { ok: true as const, task: getDistributionTask(id)! };
  }
  const xiaohongshuActions: DistributionTaskAction[] = [
    "prepare-assisted", "manual-published", "manual-rejected", "manual-needs-revision",
  ];
  if (current.platform === "xiaohongshu" && !xiaohongshuActions.includes(action)) {
    return { ok: false as const, error: "小红书已改为人工辅助发行，禁止浏览器自动发布或平台自动核对" };
  }
  if (current.platform !== "xiaohongshu" && xiaohongshuActions.includes(action)) {
    return { ok: false as const, error: "人工辅助反馈操作仅适用于小红书任务" };
  }
  if (action === "prepare-assisted") {
    if (!(current.status === "draft" || current.status === "failed" || current.status === "rejected" || current.status === "needs_revision" || current.status === "awaiting_manual_publish")) {
      return { ok: false as const, error: `当前状态 ${current.status} 不能生成小红书辅助材料` };
    }
    const cover = distributionPoster(current.coverPath, "3:4");
    if (!current.media.exists) return { ok: false as const, error: "内嵌字幕成片文件不存在，不能生成人工发布材料" };
    if (!cover?.exists || !cover.valid) return { ok: false as const, error: "小红书 3:4 封面不存在或比例不合格" };
    const now = nowIso();
    const browser = {
      ...current.browser,
      manualOnly: true,
      checkpoint: "prepare-assisted",
      checkpointAt: now,
      message: "辅助材料已就绪，等待人工上传发布并回填结果。系统不会访问小红书网站。",
    };
    run(
      `UPDATE distribution_tasks
          SET status='awaiting_manual_publish',browser_json=?,error_json=NULL,prepared_at=?,updated_at=?
        WHERE id=?`,
      toJson(browser), now, now, id,
    );
    return { ok: true as const, task: getDistributionTask(id)! };
  }
  if (action === "manual-published" || action === "manual-rejected" || action === "manual-needs-revision") {
    if (current.status !== "awaiting_manual_publish") {
      return { ok: false as const, error: "只有等待人工发布的小红书任务可以提交人工反馈" };
    }
    const now = nowIso();
    const outcome = action === "manual-published" ? "published" : action === "manual-rejected" ? "rejected" : "needs_revision";
    const feedback = String(detail.feedback ?? "").trim() || (outcome === "published" ? "人工确认发布成功" : outcome === "rejected" ? "人工确认平台未通过" : "人工确认需要修改");
    const platformPostUrl = typeof detail.platformPostUrl === "string" ? detail.platformPostUrl.trim() : "";
    const browser = {
      ...current.browser,
      manualOnly: true,
      checkpoint: action,
      checkpointAt: now,
      manualFeedback: { outcome, feedback, confirmedAt: now, source: "human" },
      message: "结果由人工反馈记录，未使用 AI 或浏览器访问平台核对。",
    };
    run(
      `UPDATE distribution_tasks
          SET status=?,browser_json=?,error_json=NULL,
              published_at=CASE WHEN ?='published' THEN ? ELSE published_at END,
              platform_post_url=CASE WHEN ?<>'' THEN ? ELSE platform_post_url END,updated_at=?
        WHERE id=?`,
      outcome, toJson(browser), outcome, now, platformPostUrl, platformPostUrl, now, id,
    );
    return { ok: true as const, task: getDistributionTask(id)! };
  }
  if (action === "reset-remote-deleted") {
    if (current.platform !== "douyin") return { ok: false as const, error: "目前只有抖音通道支持平台删除后的原任务重发" };
    if (!(["failed", "platform_scheduled", "published"] as DistributionTaskStatus[]).includes(current.status)) {
      return { ok: false as const, error: "只有已发布、核对失败或平台待发布的抖音任务可以声明平台内容已删除并重置重发" };
    }
    const cover = distributionPoster(current.coverPath);
    if (!current.media.exists) return { ok: false as const, error: "字幕成片文件已经不存在，不能重新发布" };
    if (!cover?.exists || !cover.valid) return { ok: false as const, error: "抖音 3:4 正式封面不存在或比例不合格，不能重新发布" };
    const now = nowIso();
    const history = Array.isArray(current.browser.resubmissionHistory)
      ? current.browser.resubmissionHistory.slice(-4)
      : [];
    const previousSubmission = {
      resetAt: now,
      reason: String(detail.reason ?? "用户确认抖音平台原待发布作品已删除"),
      previousStatus: current.status,
      submitClickedAt: current.browser.submitClickedAt ?? null,
      platformPostId: current.platformPostId,
      platformPostUrl: current.platformPostUrl,
      receiptText: current.browser.receiptText ?? null,
      receiptScreenshotPath: current.browser.receiptScreenshotPath ?? null,
    };
    const browser = {
      checkpoint: "reset-remote-deleted",
      checkpointAt: now,
      publishUrl: current.browser.publishUrl ?? PLATFORM_DEFAULTS.douyin.config.publishUrl,
      forceFreshUpload: true,
      coverUploaded: false,
      resubmissionOfSameTask: true,
      resubmissionHistory: [...history, previousSubmission],
    };
    // 复用原 task id，但撤销旧的“已经点击发布”锁。旧回执写进 history，既允许
    // 平台已删除后的真实重发，也不会伪造第二条 Starforge 发行任务。
    // 回到 draft 而不是直接排队重发：重新提交前必须先让用户确认发布时间与参数。
    run(
      `UPDATE distribution_tasks
          SET status='draft',browser_json=?,platform_post_id=NULL,platform_post_url=NULL,
              error_json=NULL,prepared_at=NULL,published_at=NULL,priority=0,prioritized_at=NULL,updated_at=?
        WHERE id=?`,
      toJson(browser), now, id,
    );
    return { ok: true as const, task: getDistributionTask(id)! };
  }
  if (action === "pin" || action === "unpin") {
    if (current.status !== "queued_prepare") return { ok: false as const, error: "只有尚未执行的排队任务可以置顶或取消置顶" };
    const pinned = action === "pin";
    run(
      "UPDATE distribution_tasks SET priority=?,prioritized_at=?,updated_at=? WHERE id=?",
      pinned ? 100 : 0, pinned ? nowIso() : null, nowIso(), id,
    );
    return { ok: true as const, task: getDistributionTask(id)! };
  }
  if (action === "queue-prepare" || action === "confirm-publish") {
    const coverRatio = current.platform === "bilibili" ? "4:3" : "3:4";
    const cover = distributionPoster(current.coverPath, coverRatio);
    const landscapeCover = current.platform === "bilibili" ? distributionPoster(current.coverLandscapePath, "16:9") : null;
    const platformLabel = PLATFORM_DEFAULTS[current.platform].label;
    if (!cover?.exists) return { ok: false as const, error: `${platformLabel}发行封面不存在；请将本集封面放入 data/assets/posters` };
    if (!cover.valid) return { ok: false as const, error: `${platformLabel}封面必须为 ${coverRatio}；当前是 ${cover.width ?? "?"}×${cover.height ?? "?"}` };
    if (current.platform === "bilibili" && (!landscapeCover?.exists || !landscapeCover.valid)) {
      return { ok: false as const, error: `哔哩哔哩发行还必须提供 16:9 封面；当前文件${landscapeCover?.exists ? `是 ${landscapeCover.width ?? "?"}×${landscapeCover.height ?? "?"}` : "不存在"}` };
    }
    if (current.platform === "bilibili" && current.platformOptions.coverIndependent === false) {
      return { ok: false as const, error: "哔哩哔哩双封面必须勾选“去除等比例关系”，才能分别上传 4:3 与 16:9 封面" };
    }
    if (action === "confirm-publish" && current.browser.coverUploaded !== true) {
      return { ok: false as const, error: `${platformLabel}封面尚未上传或未通过网页复核，不能公开发布` };
    }
    if (action === "confirm-publish" && current.platform === "bilibili" && current.browser.landscapeCoverUploaded !== true) {
      return { ok: false as const, error: "哔哩哔哩 16:9 封面尚未上传或未通过网页复核，不能投稿" };
    }
  }
  if (action === "published" && current.platform === "bilibili") {
    const platformPostId = String(detail.platformPostId ?? current.platformPostId ?? "").trim();
    if (!platformPostId) {
      return { ok: false as const, error: "哔哩哔哩稿件没有 BV/av 编号，不能仅凭管理页或同名标题判定已发布" };
    }
    const duplicate = get<{ id: string; description: string }>(
      "SELECT id,description FROM distribution_tasks WHERE platform='bilibili' AND platform_post_id=? AND id<>? LIMIT 1",
      platformPostId,
      id,
    );
    if (duplicate) {
      return {
        ok: false as const,
        error: `哔哩哔哩稿件 ${platformPostId} 已绑定任务 ${duplicate.id}（${duplicate.description}），不能重复绑定到当前任务`,
      };
    }
  }
  const transitions: Record<DistributionTaskAction, { from: DistributionTaskStatus[]; to: DistributionTaskStatus }> = {
    "prepare-assisted": { from: [], to: "awaiting_manual_publish" },
    "manual-published": { from: [], to: "published" },
    "manual-rejected": { from: [], to: "rejected" },
    "manual-needs-revision": { from: [], to: "needs_revision" },
    "queue-prepare": { from: ["draft", "failed", "awaiting_confirmation", "rejected", "needs_revision"], to: "queued_prepare" },
    preparing: { from: ["queued_prepare"], to: "preparing" },
    prepared: { from: ["queued_prepare", "preparing", "awaiting_confirmation"], to: "awaiting_confirmation" },
    "confirm-publish": { from: ["awaiting_confirmation"], to: "queued_publish" },
    publishing: { from: ["queued_publish"], to: "publishing" },
    "reconcile-manual": { from: ["awaiting_confirmation", "failed", "platform_reviewing", "platform_scheduled", "rejected", "needs_revision"], to: "queued_reconcile" },
    reconciling: { from: ["queued_reconcile"], to: "reconciling" },
    "platform-reviewing": { from: ["queued_publish", "publishing", "queued_reconcile", "reconciling", "awaiting_confirmation"], to: "platform_reviewing" },
    "platform-scheduled": { from: ["queued_publish", "publishing", "queued_reconcile", "reconciling", "awaiting_confirmation"], to: "platform_scheduled" },
    published: { from: ["queued_publish", "publishing", "awaiting_confirmation", "queued_reconcile", "reconciling", "platform_reviewing", "platform_scheduled"], to: "published" },
    rejected: { from: ["queued_publish", "publishing", "queued_reconcile", "reconciling", "platform_reviewing", "platform_scheduled"], to: "rejected" },
    "needs-revision": { from: ["queued_publish", "publishing", "queued_reconcile", "reconciling", "platform_reviewing", "platform_scheduled"], to: "needs_revision" },
    failed: { from: ["queued_prepare", "preparing", "awaiting_confirmation", "queued_publish", "publishing", "queued_reconcile", "reconciling", "platform_reviewing"], to: "failed" },
    "reset-remote-deleted": { from: [], to: "queued_prepare" },
    cancel: { from: [], to: "cancelled" },
    pin: { from: [], to: "queued_prepare" },
    unpin: { from: [], to: "queued_prepare" },
  };
  const transition = transitions[action];
  if (!transition.from.includes(current.status as DistributionTaskStatus)) {
    return { ok: false as const, error: `当前状态 ${current.status} 不能执行 ${action}` };
  }
  const now = nowIso();
  let browserBase = { ...current.browser };
  if (action === "queue-prepare" && !browserBase.submitClickedAt) {
    const {
      cover: _cover,
      landscapeCover: _landscapeCover,
      visibleAudit: _visibleAudit,
      screenshotPath: _screenshotPath,
      code: _code,
      message: _message,
      ...retainedBrowser
    } = browserBase;
    browserBase = { ...retainedBrowser, coverUploaded: false, landscapeCoverUploaded: false };
  }
  const browser = { ...browserBase, ...detail, checkpoint: action, checkpointAt: now };
  const error = action === "failed" ? toJson({ code: String(detail.code ?? "PUBLISH_FAILED"), message: String(detail.message ?? "平台发布失败") }) : null;
  run(
    `UPDATE distribution_tasks SET status=?, browser_json=?, error_json=?, prepared_at=CASE WHEN ?='prepared' THEN ? ELSE prepared_at END,
       published_at=CASE WHEN ?='published' THEN ? ELSE published_at END,
       platform_post_id=COALESCE(?,platform_post_id), platform_post_url=COALESCE(?,platform_post_url), updated_at=? WHERE id=?`,
    transition.to, toJson(browser), error, action, now, action, now,
    typeof detail.platformPostId === "string" ? detail.platformPostId : null,
    typeof detail.platformPostUrl === "string" ? detail.platformPostUrl : null,
    now, id,
  );
  return { ok: true as const, task: getDistributionTask(id)! };
}

import { db, get } from "../db.ts";
import { createEpisode, createShot } from "../domain.ts";

export type ScriptSegment = {
  label: string;
  startSec: number;
  endSec: number;
  body: string;
};

export type PlannedShot = {
  code: string;
  title: string;
  prompt: string;
  durationMs: number;
};

export type PlannedEpisode = {
  code: string;
  title: string;
  ord: number;
  synopsis: string;
  durationMs: number;
  seasonNo: number | null;
  seasonLabel: string;
  sourceKey: string;
  sourceScript: string;
  shots: PlannedShot[];
};

export type ImportPlan = {
  episodes: PlannedEpisode[];
  summary: {
    episodes: number;
    shots: number;
    alreadyExists: string[];
    warnings: string[];
    totalDurationMs: number;
  };
};

export type ImportOptions = { createShots: boolean };

export type PlanResult =
  | { ok: true; plan: ImportPlan }
  | { ok: false; error: { code: string; message: string; detail?: unknown } };

/**
 * 解析剧本分段。源数据形如：
 *
 *   **0–3秒｜冷开场**
 *   巨型垃圾压缩墙合拢。...
 *
 *   **3–35秒｜能力出现**
 *   ...
 *
 * 时间码与分段名都是可选的，缺省时仍按段拆分。
 */
export function parseScriptSegments(script: string): ScriptSegment[] {
  const lines = String(script ?? "").split(/\r?\n/);
  const segments: (ScriptSegment & { bodyLines: string[] })[] = [];
  let current: (ScriptSegment & { bodyLines: string[] }) | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const header = /^\*\*(.+?)\*\*$/.exec(line);
    if (header) {
      if (current) segments.push(current);
      const parts = header[1].split(/[｜|]/);
      const range = /(\d+)\s*[–—\-~至]\s*(\d+)/.exec(parts[0]);
      current = {
        label: parts.slice(1).join("｜").trim(),
        startSec: range ? Number(range[1]) : 0,
        endSec: range ? Number(range[2]) : 0,
        body: "",
        bodyLines: [],
      };
      continue;
    }
    if (current) current.bodyLines.push(rawLine);
  }
  if (current) segments.push(current);

  return segments.map((s) => ({
    label: s.label,
    startSec: s.startSec,
    endSec: s.endSec,
    body: s.bodyLines.join("\n").trim(),
  }));
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 解析导入文档并生成执行计划（不写库） */
export function planEpisodeImport(document: unknown, options: ImportOptions): PlanResult {
  const root = document as { episodes?: unknown } | null;
  if (!root || typeof root !== "object" || !Array.isArray(root.episodes)) {
    return {
      ok: false,
      error: { code: "INVALID_DOCUMENT", message: "文件里没有 episodes 数组，请确认是本工具的剧集 JSON。" },
    };
  }
  if (root.episodes.length === 0) {
    return { ok: false, error: { code: "EMPTY_DOCUMENT", message: "episodes 是空数组，没有可导入的内容。" } };
  }

  const episodes: PlannedEpisode[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  root.episodes.forEach((item, index) => {
    const row = item as Record<string, unknown>;
    const title = asString(row.title);
    if (!title) {
      warnings.push(`第 ${index + 1} 条缺少 title，已跳过`);
      return;
    }
    const ord = asNumber(row.episodeOrder) ?? index + 1;
    const code = asString(row.displayCode) || `E${String(ord).padStart(2, "0")}`;
    if (seen.has(code)) {
      warnings.push(`${code} 在文件里重复出现，已跳过后面那条`);
      return;
    }
    seen.add(code);

    const durationMs = Math.max(0, Math.round(asNumber(row.durationMs) ?? 0));
    const sourceScript = asString(row.sourceScript);
    const synopsis = asString(row.synopsis);

    const shots: PlannedShot[] = [];
    if (options.createShots) {
      const segments = parseScriptSegments(sourceScript);
      if (segments.length === 0) {
        // 没有分段脚本时，用梗概兜底成一个分镜，避免整集没有可生产单元
        shots.push({
          code: "SH001",
          title: title.slice(0, 60),
          prompt: synopsis || title,
          durationMs: durationMs || 5000,
        });
      } else {
        segments.forEach((segment, i) => {
          const declared = Math.max(0, (segment.endSec - segment.startSec) * 1000);
          shots.push({
            code: `SH${String(i + 1).padStart(3, "0")}`,
            title: segment.label || `镜头 ${i + 1}`,
            prompt: segment.body || synopsis || title,
            durationMs: declared || (durationMs ? Math.round(durationMs / segments.length) : 5000),
          });
        });
      }
    }

    episodes.push({
      code,
      title,
      ord,
      synopsis,
      durationMs,
      seasonNo: asNumber(row.seasonNo),
      seasonLabel: asString(row.seasonLabel),
      sourceKey: asString(row.sourceKey),
      sourceScript,
      shots,
    });
  });

  if (episodes.length === 0) {
    return { ok: false, error: { code: "NO_VALID_EPISODE", message: "没有任何一条能导入的剧集（都缺少标题）。" } };
  }

  // 脚本声明的总时长与该集 durationMs 不一致时提示出来，避免默默丢信息
  const mismatched = episodes.filter((e) => {
    if (!e.durationMs || e.shots.length === 0) return false;
    const declared = e.shots.reduce((sum, s) => sum + s.durationMs, 0);
    return Math.abs(declared - e.durationMs) > 1000;
  });
  if (mismatched.length > 0) {
    warnings.push(
      `${mismatched.length} 集的脚本分段总时长与该集 durationMs 不一致（例如 ${mismatched[0].code}：脚本 ${Math.round(
        mismatched[0].shots.reduce((s, x) => s + x.durationMs, 0) / 1000,
      )} 秒 vs 标注 ${Math.round(mismatched[0].durationMs / 1000)} 秒），分镜时长按脚本原值导入，可后续调整`,
    );
  }

  return {
    ok: true,
    plan: {
      episodes,
      summary: {
        episodes: episodes.length,
        shots: episodes.reduce((sum, e) => sum + e.shots.length, 0),
        alreadyExists: [],
        warnings,
        totalDurationMs: episodes.reduce((sum, e) => sum + e.durationMs, 0),
      },
    },
  };
}

export type ExecuteResult = {
  episodesCreated: number;
  shotsCreated: number;
  skippedEpisodes: string[];
};

/** 执行导入；已存在的剧集编号默认跳过，不覆盖已产出的内容 */
export function executeEpisodeImport(dramaId: string, plan: ImportPlan): ExecuteResult {
  const existing = new Set(
    (
      db.prepare("SELECT code FROM episodes WHERE drama_id=?").all(dramaId) as { code: string }[]
    ).map((r) => r.code),
  );

  const result: ExecuteResult = { episodesCreated: 0, shotsCreated: 0, skippedEpisodes: [] };
  const ordered = [...plan.episodes].sort((a, b) => a.ord - b.ord);

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const planned of ordered) {
      if (existing.has(planned.code)) {
        result.skippedEpisodes.push(planned.code);
        continue;
      }
      const episode = createEpisode({
        dramaId,
        code: planned.code,
        title: planned.title,
        ord: planned.ord,
        synopsis: planned.synopsis,
        sourceScript: planned.sourceScript,
        seasonNo: planned.seasonNo,
        seasonLabel: planned.seasonLabel,
        sourceKey: planned.sourceKey,
        durationMs: planned.durationMs,
      });
      result.episodesCreated += 1;
      for (const shot of planned.shots) {
        createShot({
          episodeId: episode.id,
          code: shot.code,
          title: shot.title,
          ord: Number(shot.code.replace(/\D/g, "")) || 1,
          durationMs: shot.durationMs,
          prompt: shot.prompt,
        });
        result.shotsCreated += 1;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return result;
}

/** 预览时标注哪些编号已存在 */
export function annotateExisting(dramaId: string, plan: ImportPlan): ImportPlan {
  const existing = (
    db.prepare("SELECT code FROM episodes WHERE drama_id=?").all(dramaId) as { code: string }[]
  ).map((r) => r.code);
  return { ...plan, summary: { ...plan.summary, alreadyExists: existing } };
}

export function episodeExists(episodeId: string): boolean {
  return Boolean(get<{ id: string }>("SELECT id FROM episodes WHERE id=?", episodeId));
}